import { join } from "node:path";
import type { ProposedTask, Relation, MaterializeResult, AdoptionResult, ProposedChild, Task } from "../../shared/types.ts";
import { AcceptanceInputError, applyAcceptanceOps, criteriaForTask, readDraftCriteria, sameCriteria, tidyDraftCriteria, type AcceptanceCriterion } from "../../features/requirements/shared/acceptance.ts";
import { qualityCriteria, QualityInputError, type QualityConfig } from "../../features/quality/shared/quality.ts";
import { newRequestId } from "@infodb/p3-shared/node/fsutil.ts";
import { InputError } from "../inputError.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { hierarchyNow, reopenAncestors } from "../requestStatus.ts";
import { archivedRequestIds, inheritFrom } from "../hierarchy.ts";
import { childBody, childrenVersion, draftProblems, splitMarker } from "./split.ts";
import { observeMaterialize } from "../systemObservations.ts";
import { checkRepoTarget, planWorkstreams, workstreamPatch } from "../workTargets.ts";
import { StaleInputError } from "./input.ts";
import { DraftConflictError, ChildConflictError, ChildDraftsChangedError } from "./errors.ts";
import type { PreflightInputs } from "./inputs.ts";
import type { PreflightRuns } from "./runs.ts";

/** 案の操作: タスク案と子の案の編集・確かめ・タスク化・子の採用 */
export class DraftOps {
  constructor(
    private ws: Workspace,
    private runs: PreflightRuns,
    private inputs: PreflightInputs,
  ) {}

  /**
   * タスク案を直す（案のファイルを読み直してから書く）。opts.expectedTitle: 編集を始めたときの題。今の題と違えば（外で
   * 変わった）DraftConflictError で書かない。画面から題を変えるときは必ず渡す。CLI・内部の呼び出しは渡さなくてよい
   * （その場合は確かめない）。期待値はファイルに書かない。読んでから書くまでの間に外のプロセスが書くことまでは防げない
   */
  async updateDraft(
    requestId: string,
    runId: string,
    key: string,
    patch: Partial<Omit<ProposedTask, "acceptanceCriteria">> & { acceptanceCriteria?: { id?: string | null; text: string }[] },
    opts: { expectedTitle?: string; expectedCriteria?: AcceptanceCriterion[]; actor?: string } = {},
  ) {
    const run = await this.ws.preflight.get(requestId, runId);
    const draft = run?.drafts.find((d) => d.key === key);
    if (!run || !draft) throw new InputError(`${runId}/${key} not found`);
    if (opts.expectedTitle !== undefined && draft.title !== opts.expectedTitle) throw new DraftConflictError(draft);
    // 基準を変えるときは、編集を始めたときの基準と今の基準を比べる（同じ題のまま他で基準が変わっても上書きしない）
    if (opts.expectedCriteria !== undefined && !sameCriteria(draft.acceptanceCriteria, opts.expectedCriteria)) throw new DraftConflictError(draft, "criteria");
    // 作業先は作業先にできる参照先だけ（変える前に断る）
    if ("repo" in patch) checkRepoTarget(this.ws, patch.repo);
    // 基準は並び全体の置き換え（id は残し、無い項目に振る。空の並びは基準なし）。直せば読めなかった理由も消える
    const { acceptanceCriteria: rawCriteria, acceptanceProblems: _p, ...rest } = patch;
    const criteria = rawCriteria !== undefined ? tidyDraftCriteria(rawCriteria) : undefined;
    // 基準が読めないとき、置き換えないならファイルの元の値のまま書き戻す
    const rawCriteriaFile = await this.ws.preflight.rawDraftField(requestId, runId, key, "acceptanceCriteria");
    // 以前の案の置き換え（supersedes）は使わないが、案を直してもファイルから消さない（履歴として残す）
    const rawSupersedes = await this.ws.preflight.rawDraftField(requestId, runId, key, "supersedes");
    const next: ProposedTask = {
      ...draft,
      ...rest,
      key,
      ...(rawCriteria !== undefined ? { acceptanceCriteria: criteria!.length ? criteria : undefined, acceptanceProblems: undefined } : {}),
    };
    const keep: Record<string, unknown> = {
      ...(rawCriteria === undefined && readDraftCriteria(rawCriteriaFile).problems ? { acceptanceCriteria: rawCriteriaFile } : {}),
      ...(rawSupersedes !== undefined ? { supersedes: rawSupersedes } : {}),
    };
    if (Object.keys(keep).length) await this.ws.preflight.saveDraftRaw(requestId, runId, next, keep);
    else await this.ws.preflight.saveDraft(requestId, runId, next);
    // 応答は保存したファイルを再読込と同じ規則で読み直したもの（読めない理由を二重にせず、読めた値も再読込と揃える）
    const saved = await this.ws.preflight.loadDraft(requestId, runId, key);
    if (!saved) throw new Error(`${runId}/${key} not found`);
    return saved;
  }

  /** タスク化の前に見せるもの: 採用する案と、評価対象が今の要望と同じか（ファイルは変えない） */
  async previewMaterialize(requestId: string, runId: string) {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run) throw new NotFoundError(runId);
    const inputMatch = await this.inputs.inputMatch(requestId, run, { fresh: true });
    if (run.children) {
      // 分割の run: 採用する子の案・その版・問題・途中経過（親は残す・子だけ作る・子の Preflight はまだ）
      const included = run.children.filter((c) => c.include);
      return {
        mode: "children" as const,
        include: included.map((c) => c.key),
        materialized: [],
        inputMatch,
        version: childrenVersion(run.children),
        problems: draftProblems(run, this.ws.tasksOf(requestId).list().map((t) => t.id)),
        adoption: run.adoption ?? null,
      };
    }
    return {
      mode: "tasks" as const,
      include: run.drafts.filter((d) => d.include).map((d) => d.key),
      materialized: run.materialized ?? [],
      inputMatch,
    };
  }

  /** 子の案を直す（題・本文・採否。案のファイルを読み直してから書く）。採用を始めた案は変えない */
  async updateChild(requestId: string, runId: string, key: string, patch: Partial<Pick<ProposedChild, "title" | "description" | "include">>, opts: { expectedTitle?: string } = {}) {
    const run = await this.ws.preflight.get(requestId, runId);
    const child = run?.children?.find((c) => c.key === key);
    if (!run || !child) throw new NotFoundError(`${runId}/${key}`);
    if (run.adoption) throw new InputError(`${runId} は子の採用を始めています（案は変えられません）`);
    if (opts.expectedTitle !== undefined && child.title !== opts.expectedTitle) throw new ChildConflictError(child);
    const next = { ...child, ...patch, key };
    await this.ws.preflight.saveChild(requestId, runId, next);
    return next;
  }

  /**
   * 子の案の採用: 選んだ子の案ごとに、親の下に下書きの子の要望を作る（子のタスク化・Preflight は始めない。親のタスク・履歴は変えない）。
   *   - 直前に要望をディスクから読み直す。評価対象（題・本文）・始めたときの子の集合が
   *     違えば StaleInputError（別の run から採用した・子を足した・外した）、version（確認のときの案の版）が違えば ChildDraftsChangedError。
   *     どちらも何も書かない
   *   - 書く前に子の ID を予約して run.json の adoption に残し、子は splitFrom（<run>/<案>）を付けて決めた ID で作る。途中で落ちても、
   *     同じ採用をもう一度頼めば予約した ID を使い、splitFrom が一致する子は作り直さずに続ける。予約した ID に別のもの（splitFrom が
   *     違う・読めない）があれば上書きせず、その案を競合として止める
   *   - 結果は作った・失敗・未実行。全部を取り消すために作った子を消さない
   */
  async adopt(requestId: string, runId: string, actor = "preflight", opts: { version?: string } = {}): Promise<AdoptionResult> {
    this.runs.requireId(requestId);
    return this.runs.reserving(requestId, () => this.adoptReserved(requestId, runId, actor, opts));
  }

  private async adoptReserved(requestId: string, runId: string, actor: string, opts: { version?: string }): Promise<AdoptionResult> {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run || run.status !== "completed") throw new InputError("完了した preflight のみ採用できます");
    if (!run.children) throw new InputError(`${runId} は子の案の run ではありません（タスク案は p3 accept でタスク化します）`);
    if (run.adoption?.done) throw new InputError(`既に採用済みです: ${Object.values(run.adoption.reserved).join(", ")}`);
    const problems = draftProblems(run, this.ws.tasksOf(requestId).list().map((t) => t.id));
    if (problems.length) throw new InputError(`子の案に問題があるので採用しません（直すか再評価してください）: ${problems.join(" / ")}`);
    const match = await this.inputs.inputMatch(requestId, run, { fresh: true });
    if (match.status !== "same") throw new StaleInputError(requestId, runId, match);
    const resuming = !!run.adoption;
    if (!resuming && opts.version !== undefined && opts.version !== childrenVersion(run.children)) throw new ChildDraftsChangedError(runId);
    // 新しい採用は案のキーの数の順（C1, C2, C10）に作り、その順で親の表示順に足す。キーの順は実行の順を表さない
    const keys = run.adoption?.keys ?? run.children.filter((c) => c.include).map((c) => c.key).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (!keys.length) throw new InputError("採用した子の案がありません");

    // ID の予約（書く前に run.json に残す）
    const state = run.adoption ?? { reserved: {}, created: [], keys, done: false };
    const taken = new Set([...this.ws.requests.list().map((r) => r.id), ...this.ws.requests.errors.keys(), ...(await archivedRequestIds(this.ws)), ...Object.values(state.reserved)]);
    for (const k of keys) {
      if (state.reserved[k]) continue;
      let id = newRequestId();
      while (taken.has(id)) id = newRequestId();
      taken.add(id);
      state.reserved[k] = id;
    }
    run.adoption = state;
    await this.ws.preflight.save(run);

    const parent = this.ws.requests.require(requestId);
    const result: AdoptionResult = { created: [], failed: [], pending: [] };
    for (const [i, key] of keys.entries()) {
      const id = state.reserved[key];
      const marker = splitMarker(runId, key);
      try {
        if (!state.created.includes(key)) {
          const c = run.children.find((x) => x.key === key);
          if (!c) throw new Error(`子の案 ${key} がありません`);
          const there = await this.ws.requests.peek(id);
          if ("item" in there) {
            // 作った直後に落ちた: 同じ採用で作ったものなら使う（上書きしない）
            if (there.item.splitFrom !== marker || there.item.parent !== requestId) {
              result.failed.push({ key, error: `予約した ${id} に別の要望があります（上書きしません）`, code: "conflict" });
              result.pending = keys.slice(i + 1);
              break;
            }
            await this.ws.requests.reload(id);
          } else if ("error" in there) {
            result.failed.push({ key, error: `予約した ${id} のファイルが読めません（上書きしません）: ${there.error}`, code: "conflict" });
            result.pending = keys.slice(i + 1);
            break;
          } else {
            const input = inheritFrom(parent, { title: c.title, body: childBody(parent, c, runId, state.reserved), status: "draft", areas: [], splitFrom: marker });
            const made = await this.ws.requests.createAt(id, input, actor);
            if (!made) throw new Error(`${id} を作れませんでした（既にあります）`);
          }
          // 作ったことを残す前に親の表示順に足す（落ちてやり直しても、足してあれば重ねない）
          await this.appendChildOrder(requestId, id, actor);
          state.created.push(key);
          await this.ws.preflight.save(run);
          this.ws.emit({ type: "changed", kind: "request", request: id });
        }
        result.created.push({ key, id });
      } catch (e) {
        result.failed.push({ key, error: (e as Error).message, code: "error" });
        result.pending = keys.slice(i + 1);
        break;
      }
    }
    if (!result.failed.length) {
      // 親は開始前なら進行中にする（親のタスク・本文は変えない）
      if (["draft", "preflight", "reviewed"].includes(parent.status)) await this.ws.requests.update(requestId, { status: "active" }, { actor });
      state.done = true;
      await this.ws.preflight.save(run);
      const up = await reopenAncestors(this.ws, requestId, actor);
      for (const a of up.reopened) this.ws.emit({ type: "changed", kind: "request", request: a });
      if (up.reopened.length) result.reopenedAncestors = up.reopened;
    }
    this.ws.emit({ type: "changed", kind: "request", request: requestId });
    return result;
  }

  /**
   * 採用で作った子を親の表示順（childOrder）の末尾に足す。今の並び（保存した順と、そこに無い子の作成順）を
   * そのまま前に残すので、既存の兄弟・人が保存した順は変わらない。既に並んでいれば何もしない
   */
  private async appendChildOrder(parentId: string, childId: string, actor: string) {
    await this.ws.requests.reload(parentId);
    const parent = this.ws.requests.require(parentId);
    if (parent.childOrder?.includes(childId)) return;
    const now = hierarchyNow(this.ws).children(parentId).map((c) => c.id).filter((id) => id !== childId);
    await this.ws.requests.update(parentId, { childOrder: [...now, childId] }, { actor });
  }

  /**
   * タスク化: 採用されたタスク案を、要望のフォルダの tasks/T00x.md として書き出し、関係を張る。
   *   - 同じ run 内の dependsOn → depends_on（要望の中なので相対参照 T00x）
   * 既存のタスクは変えない（タスク化した後の要望は再評価しないので、置き換えは持たない）。途中経過は run.json の materialization に残し、
   * 途中で失敗したら同じ呼び出しでやり直せる（作った案は作り直さず、割り当てるブランチも同じ）。以前の版が残したアーカイブの指定の残りは実行しない。
   *
   * 評価対象（タイトル・本文）が今の要望と違う・確かめられない run からはタスク化しない（StaleInputError。やり直しも同じ）。
   * 直前に要望をディスクから読み直して比べ、断るときは何も書かない
   */
  async materialize(requestId: string, runId: string, actor = "preflight"): Promise<MaterializeResult> {
    this.runs.requireId(requestId);
    return this.runs.reserving(requestId, () => this.materializeReserved(requestId, runId, actor));
  }

  private async materializeReserved(requestId: string, runId: string, actor: string): Promise<MaterializeResult> {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run || run.status !== "completed") throw new InputError("完了した preflight のみタスク化できます");
    if (run.children) throw new InputError(`${runId} は子の要望の案の run です（タスクではなく子を作ります。p3 accept で採用します）`);
    const resuming = run.materialization && !run.materialization.done;
    if (!resuming && run.materialized?.length) throw new InputError(`既にタスク化済みです: ${run.materialized.join(", ")}`);
    const match = await this.inputs.inputMatch(requestId, run, { fresh: true });
    if (match.status !== "same") throw new StaleInputError(requestId, runId, match);
    const tasks = this.ws.tasksOf(requestId);
    // 品質基準はタスクを作る時点の今の基準を足す（読めなければ何も作らずに断る）
    const quality = this.ws.project.quality;
    if (quality?.state === "invalid") throw new QualityInputError("quality_unreadable", `project.yaml の品質基準が読めないためタスク化できません。ファイルを直してください: ${quality.problems.join(" / ")}`);
    const standards = quality?.state === "set" ? quality.config : undefined;
    const drafts = resuming ? run.drafts.filter((d) => d.key in run.materialization!.created || d.include) : run.drafts.filter((d) => d.include);
    if (!drafts.length) throw new InputError("採用したタスク案がありません");
    // 作った記録と依存はキーで引くので、重なっていれば何も書かずに断る（手で足した案のファイルなど）
    const repeated = [...new Set(drafts.map((d) => d.key))].map((key) => drafts.filter((d) => d.key === key)).filter((same) => same.length > 1);
    if (repeated.length) {
      throw new InputError(
        `タスク案のキーが重なっています: ${repeated.map((same) => `${same[0].key}（${same.map((d) => d.title).join(" / ")}）`).join("、")}。` +
          `${join(this.ws.preflight.runDir(requestId, runId), "drafts")} の案の key を直してからタスク化してください`,
      );
    }

    // 基準が読めない案はタスク化しない（まだ作っていない案だけ。直してからやり直す）
    const unreadable = drafts.filter((d) => d.acceptanceProblems?.length && !(resuming && d.key in run.materialization!.created));
    if (unreadable.length) {
      throw new AcceptanceInputError(
        `受け入れ基準が読めないタスク案があります。直してからタスク化してください（p3 criteria <D> --req ${requestId} --run ${runId}、画面の案の詳細）: ` +
          unreadable.map((d) => `${d.key}: ${d.acceptanceProblems!.join(" / ")}`).join("; "),
      );
    }
    // 作業先: 手で直した案も、変える前に確かめる。割り当てるブランチもここで決めて run に残す（やり直しでも同じ）
    for (const d of drafts) checkRepoTarget(this.ws, d.repo);
    const draftRepo = (d: ProposedTask) => d.repo ?? null;
    const plan =
      resuming && run.materialization!.workstreams
        ? run.materialization!.workstreams
        : planWorkstreams(
            this.ws,
            requestId,
            drafts.map(draftRepo).filter((r): r is string => !!r),
          );

    if (!resuming) {
      run.materialization = { created: {}, done: false, workstreams: plan };
      await this.ws.preflight.save(run);
    }
    const state = run.materialization!;

    const keyToId = new Map<string, string>();
    const created: Task[] = [];

    for (const d of drafts) {
      const marker = `> preflight: ${runId} / ${d.key}`;
      // やり直しでは、前回作ったタスク（本文の印で分かる。D1 と D10 を取り違えないよう行ごとに比べる）を使う
      const made = tasks.get(state.created[d.key] ?? "") ?? tasks.list().find((t) => t.body.split("\n").some((line) => line.trimEnd() === marker));
      const t =
        made ??
        (await tasks.create(
          {
            title: d.title,
            status: "todo",
            repo: draftRepo(d),
            labels: [],
            areas: d.areas,
            outputs: [],
            relations: [],
            // 案の受け入れ基準を ID ごと写し、作業先に当てはまる今の品質基準を足す（採用した案だけ。やり直しで作ったタスクは上書きしない）
            ...withQuality(criteriaForTask(d.acceptanceCriteria), standards, draftRepo(d)),
            body: `${d.description}\n\n${marker}`,
          },
          actor,
        ));
      if (state.created[d.key] !== t.id) {
        state.created[d.key] = t.id;
        await this.ws.preflight.save(run);
      }
      keyToId.set(d.key, t.id);
      created.push(t);
    }
    // 依存は全タスクの ID が決まってから張る
    for (const d of drafts) {
      const id = keyToId.get(d.key)!;
      const cur = tasks.require(id);
      const deps: Relation[] = [...new Set(d.dependsOn.map((k) => keyToId.get(k)))]
        .filter((t): t is string => !!t && t !== id && !cur.relations.some((r) => r.type === "depends_on" && r.target === t))
        .map((target) => ({ type: "depends_on", target, origin: "preflight" }));
      if (deps.length) {
        const t = await tasks.update(id, { relations: [...cur.relations, ...deps] }, { actor });
        created[created.findIndex((c) => c.id === id)] = t;
      }
    }

    await this.ws.requests.update(
      requestId,
      {
        status: "active",
        areas: [...new Set([...this.ws.requests.require(requestId).areas, ...(run.assessment?.areas ?? [])])],
        // 採用した案の作業先の分だけブランチを割り当てる（既にあるものは変えない。作業先なしは割り当てない）
        ...workstreamPatch(this.ws, requestId, plan),
      },
      { actor },
    );
    run.materialized = created.map((t) => t.id);
    await this.ws.preflight.save(run);

    state.done = true;
    await this.ws.preflight.save(run);
    // 観測: 採用した評価の妥当性と採用率（タスク化を保存できてから。記録できなくてもタスク化はそのまま）
    const observationSkipped = await observeMaterialize({ ws: this.ws }, run, actor);

    this.ws.emit({ type: "changed", kind: "task", request: requestId });
    this.ws.emit({ type: "changed", kind: "request", request: requestId });
    // 子の要望をタスク化した: 対応済の祖先を進行中に戻す（完了済の祖先は警告）
    const up = await reopenAncestors(this.ws, requestId, actor);
    for (const a of up.reopened) this.ws.emit({ type: "changed", kind: "request", request: a });
    return {
      tasks: created,
      ...(up.reopened.length ? { reopenedAncestors: up.reopened } : {}),
      ...(up.warnings.length ? { warnings: up.warnings } : {}),
      ...(observationSkipped.length ? { observationSkipped } : {}),
    };
  }
}

/** 案の基準に、作業先に当てはまる品質基準を足す（同じ品質 ID は二重に足さない。上限を超えれば断る） */
function withQuality(state: ReturnType<typeof criteriaForTask>, config: QualityConfig | undefined, repo: string | null) {
  if (!config) return state;
  const add = qualityCriteria(config, repo).filter((c) => !(state.acceptanceCriteria ?? []).some((x) => x.quality?.id === c.quality.id));
  if (!add.length) return state;
  return applyAcceptanceOps(state, add.map((c) => ({ op: "add" as const, text: c.text, quality: c.quality })), { now: new Date().toISOString() });
}

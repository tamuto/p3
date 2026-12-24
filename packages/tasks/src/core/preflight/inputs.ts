import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { PreflightRun, Request, PreflightInput, FixedAttachment, InputMatch, RunLiveness, UiRerenderState } from "../../shared/types.ts";
import { currentAnswers, RequirementInputError, requirementInputOf } from "../../features/requirements/shared/clarify.ts";
import { qualitySnapshot } from "../../features/quality/shared/quality.ts";
import { dataFs, nowIso, writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { hierarchyNow } from "../requestStatus.ts";
import { renderCarryover, selectCarryover } from "./carryover.ts";
import type { PreflightJob } from "./engine.ts";
import { claimRunId } from "../runIds.ts";
import { refScope } from "../repoRefs.ts";
import { extractXlsx, XlsxError } from "./xlsx.ts";
import { UI_DIR } from "./uiMaterials.ts";
import { compareFamily, compareInput, inputHash, normalizeInput, renderRequestSnapshot, runInput, runInputLoader, staleAnswers } from "./input.ts";
import { changedLabel } from "../../shared/preflightInput.ts";
import { preflightClosedReason } from "../../shared/preflightClosed.ts";
import { currentOwner } from "./owner.ts";
import { PreflightBusyError, PreflightClosedError } from "./errors.ts";
import { logRun } from "./runLog.ts";

/** ステータスを動かすのはタスク化する前の要望だけ */
export const isEarly = (s: Request["status"]) => s === "draft" || s === "preflight" || s === "reviewed";

/** 評価対象を固定したもの（fix の結果）と、作った run（open の結果） */
export type FixedInput = Awaited<ReturnType<PreflightInputs["fix"]>>;
export type OpenedRun = Awaited<ReturnType<PreflightInputs["open"]>>;

/**
 * 入力の固定: 評価対象・引き継ぎ・メモ・添付を run に固定し、今の要望と同じかを比べる。
 * 実行中かどうかは持たない（runs に聞く）
 */
export class PreflightInputs {
  constructor(
    private ws: Workspace,
    private runs: {
      busy: (requestId: string) => Promise<string | undefined>;
      get: (requestId: string, runId: string) => Promise<PreflightRun | undefined>;
      liveness: (run: PreflightRun) => RunLiveness;
      rerenderState: (requestId: string, run: PreflightRun) => Promise<UiRerenderState>;
    },
  ) {}

  /** 次の Preflight に引き継ぐもの（画面・CLI で実行前に見せる） */
  carryover(requestId: string) {
    this.ws.requests.require(requestId);
    return selectCarryover(this.ws, requestId);
  }

  /** 以前の本文への回答（鍵 `<run>/Q1` と理由。表示に使う。input.ts の staleAnswers） */
  staleAnswers(requestId: string) {
    return staleAnswers(this.ws.requests.require(requestId), runInputLoader(this.ws.preflight, requestId));
  }

  /** Preflight へのメモを書き足す */
  async addNote(requestId: string, body: string, actor?: string) {
    const r = this.ws.requests.require(requestId);
    // 書いた時点の要望のタイトル・本文の識別子（後で本文が書き換えられたら、このメモは渡さない。carryover.ts）
    const note = await this.ws.notes.add(requestId, body, actor, inputHash({ title: r.title, body: r.body }));
    this.ws.emit({ type: "changed", kind: "note", request: requestId });
    return note;
  }

  /** タスク化した後の要望なら PreflightClosedError（始める前に呼ぶ。メモを足す前に確かめる入口からも使う） */
  async assertOpen(requestId: string): Promise<void> {
    const reason = preflightClosedReason(this.ws.requests.require(requestId).status, await this.ws.preflight.list(requestId));
    if (reason) throw new PreflightClosedError(reason);
  }

  /** 評価対象を固定する（ディスクから読み直す）。同じ要望の Preflight が動いていれば PreflightBusyError */
  async fix(requestId: string) {
    // 評価対象はディスクから読み直して固定する（監視していない外部の編集も取り込む）。この後に変わっても、この run は固定した内容で評価する
    await this.ws.requests.reload(requestId);
    const current = this.ws.requests.require(requestId);
    // タスク化した後の要望は再評価しない（ディスクの最新の状態と記録から決める）
    await this.assertOpen(requestId);
    const text = normalizeInput(current);
    // 親子の評価対象も固定する: 子なら親の目的、親なら今の子（分割の採用・子のタスク化の直前に比べる。input.ts の compareFamily）
    const parent = current.parent ? this.ws.requests.get(current.parent) : undefined;
    const kids = hierarchyNow(this.ws).children(requestId);
    // 確認事項への回答も固定する（壊れていれば始めない: 評価の資料と比べる対象が決まらない）
    if (current.requirementProblems?.length) {
      throw new RequirementInputError(`${requestId} の確認事項への回答のファイルの値が読めないため、Preflight を始められません。request.md を直してください: ${current.requirementProblems.join(" / ")}`);
    }
    // 以前の本文への回答（元の run の後でタイトル・本文が書き換えられた回答）は渡さない（消さない。要望 261209-69y8s）
    const stale = await staleAnswers(current, runInputLoader(this.ws.preflight, requestId));
    const requirement = requirementInputOf(current, stale);
    // 指示（job.request）にも request.md・input と同じ回答だけを渡す
    const request: Request = { ...current, ...text, clarifyAnswers: currentAnswers(current, stale) };
    if (!request.clarifyAnswers) delete request.clarifyAnswers;
    const input: PreflightInput = {
      ...text,
      ...(parent ? { parent: { id: parent.id, hash: inputHash(parent) } } : {}),
      children: kids.map((c) => ({ id: c.id, hash: inputHash(c) })),
      ...(requirement ? { requirement } : {}),
    };
    const busy = await this.runs.busy(requestId);
    if (busy) throw new PreflightBusyError(busy);
    return { request, input, parent, kids };
  }

  /**
   * 新しい run の番号と保存先を確保する。番号が使われていれば作り直し、既にある run のフォルダには触れない
   * （この後で失敗したときに消すのは、ここで作ったフォルダだけになる）
   */
  private async reserveRun(requestId: string): Promise<string> {
    const stamp = nowIso().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    for (;;) {
      const id = `PF-${stamp}-${randomBytes(2).toString("hex")}`;
      if (!claimRunId(id)) continue;
      const dir = this.ws.preflight.runDir(requestId, id);
      await dataFs.mkdir(join(dir, ".."), { recursive: true });
      try {
        await dataFs.mkdir(dir);
        return id;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  }

  /** run を作る: 前回の結果とメモ・参照先・添付を固定し、要望を評価中にする（エンジンによらず同じ） */
  async open(fixed: FixedInput, engine: PreflightRun["engine"], actor?: string) {
    const { request, input, parent, kids } = fixed;
    const requestId = request.id;
    const id = await this.reserveRun(requestId);
    // 前回の結果とその後のメモ。開始の時点で選んで固定する（実行中に足されたメモは次回に回る）
    const carry = await selectCarryover(this.ws, requestId);
    const carryover = renderCarryover(carry);
    // 読む参照先は始めるときに決める（読めないものは理由を記録に残す。このマシンのパスは残さない）
    const refs = this.ws.refs();
    const run: PreflightRun = {
      id,
      requestId,
      engine,
      status: "running",
      startedAt: nowIso(),
      startedBy: actor,
      previous: carry.previous?.id,
      notes: carry.notes.length ? carry.notes.map((n) => n.id) : undefined,
      log: [],
      drafts: [],
      scope: refs.map(refScope),
      ui: { status: "generating", targets: [], items: [], problems: [] },
      input,
      before: request.status,
      ...(engine === "local" ? { local: { before: request.status } } : {}),
    };
    // 実行しているプロセスの記録（codex / mock）。手元のエージェントの run はプロセスを跨いで待つので記録しない
    const owner = engine === "local" ? undefined : currentOwner();
    if (owner) run.owner = owner;
    const runDir = this.ws.preflight.runDir(requestId, id);
    // 添付は始める時点のものを run の中にコピーして固定する。途中で変わったら始めない（原本は残るので、そのまま再試行できる）
    try {
      const fixedAttachments = await this.ws.attachments.snapshot(requestId, runDir);
      if (fixedAttachments.length) run.attachments = fixedAttachments;
    } catch (e) {
      await dataFs.rm(runDir, { recursive: true, force: true });
      throw e;
    }
    await this.ws.preflight.save(run);
    if (carryover) await writeFileAtomic(join(runDir, "carryover.md"), carryover);
    const carried = carryover ? { text: carryover, previous: carry.previous, notes: carry.notes } : undefined;
    if (carry.previous) logRun(this.ws, run, { kind: "info", text: `前回 ${carry.previous.id} の結果を引き継ぎます` });
    if (carry.previous && carry.requestChange) {
      const m = carry.requestChange.match;
      logRun(this.ws, run, {
        kind: "info",
        text: m.status === "changed"
          ? `前回の評価のあとで要望の${changedLabel(m.changed)}が変わりました。今の内容を基準に評価し、変わったことを資料として渡します`
          : `前回が何を評価したか確かめられません（${m.reason ?? "不明"}）。今の内容を基準に評価します`,
      });
    }
    else if (carry.previousSkipped) logRun(this.ws, run, { kind: "info", text: `前回の結果は引き継ぎません（${carry.previousSkipped}）` });
    if (carry.notes.length) logRun(this.ws, run, { kind: "info", text: `メモ ${carry.notes.length} 件を渡します: ${carry.notes.map((n) => n.id).join(", ")}` });
    if (carry.staleAnswers.size) logRun(this.ws, run, { kind: "info", text: `以前の本文への回答 ${carry.staleAnswers.size} 件は渡しません: ${[...carry.staleAnswers.keys()].join(", ")}` });
    if (carry.staleNotes.length) logRun(this.ws, run, { kind: "info", text: `以前の本文へのメモ ${carry.staleNotes.length} 件は渡しません: ${carry.staleNotes.map((n) => n.id).join(", ")}` });
    if (run.attachments) logRun(this.ws, run, { kind: "info", text: `添付 ${run.attachments.length} 件を固定して渡します: ${run.attachments.map((a) => `${a.id}（${a.name}）`).join(", ")}` });
    for (const n of carry.invalidNotes) logRun(this.ws, run, { kind: "error", text: `読めないメモを除きました: ${n.file}（${n.error}）` });
    for (const s of run.scope ?? []) if (s.status !== "ok") logRun(this.ws, run, { kind: "info", text: `見ていない参照先: ${s.name}（${s.reason}）` });
    if (refs.length && !refs.some((r) => r.status === "ok")) {
      logRun(this.ws, run, { kind: "info", text: "読める参照先がありません。要望と P3 のデータだけで評価します（コードは確かめられません）" });
    }
    // 要望のスナップショットと文脈をファイルとして残す（後から「何を根拠に判断したか」を辿れる）
    await writeFileAtomic(join(runDir, "request.md"), renderRequestSnapshot(request.id, input));
    // ステータスを動かすのはタスク化する前の要望だけ。進行中・完了の要望で再評価しても状態は変えない
    const before = request.status;
    await this.ws.requests.update(requestId, isEarly(before) ? { status: "preflight", lastPreflight: id } : { lastPreflight: id }, { actor });
    this.ws.emit({ type: "changed", kind: "request", request: requestId });
    const family = {
      ...(parent ? { parent: { id: parent.id, title: parent.title, body: parent.body } } : {}),
      ...(kids.length ? { children: kids.map((c) => ({ id: c.id, title: c.title, status: c.status })) } : {}),
    };
    return { run, request, runDir, carried, refs, family, before };
  }

  /** エンジンに渡す仕事（始めたときに固定したもの） */
  job(o: OpenedRun): PreflightJob {
    return {
      project: this.ws.project,
      // 始めたときに固定した要望（実行中に本文が変わっても、request.md・run.input と同じものを渡す）
      request: o.request,
      refs: o.refs,
      dataDir: this.ws.dataDir,
      runDir: o.runDir,
      carryover: o.carried,
      attachments: o.run.attachments ?? [],
      // 品質基準は始めたときの今の基準を資料として渡す（run には固定しない）
      quality: qualitySnapshot(this.ws.project.quality),
      ...o.family,
    };
  }

  /** 要望の添付を足す（CLI と API で同じ確かめ方） */
  async addAttachment(requestId: string, input: { data: Buffer; name: string; description?: string; source?: string }, actor?: string) {
    this.ws.requests.require(requestId);
    const a = await this.ws.attachments.add(requestId, input, actor);
    this.ws.emit({ type: "changed", kind: "attachment", request: requestId });
    return a;
  }

  async removeAttachment(requestId: string, id: string) {
    this.ws.requests.require(requestId);
    await this.ws.attachments.remove(requestId, id);
    this.ws.emit({ type: "changed", kind: "attachment", request: requestId });
  }

  /** run に固定した添付の原本（その run の資料。後で添付を消しても変わらない） */
  async fixedAttachment(requestId: string, runId: string, id: string): Promise<{ meta: FixedAttachment; data: Buffer }> {
    if (!/^PF-[\w-]+$/.test(runId)) throw new NotFoundError(runId);
    this.ws.requests.require(requestId);
    const run = await this.runs.get(requestId, runId);
    const meta = run?.attachments?.find((a) => a.id === id);
    if (!meta) throw new NotFoundError(`${requestId}/${runId}/${id}`);
    const file = join(this.ws.preflight.runDir(requestId, runId), meta.path);
    const st = await lstat(file).catch(() => undefined);
    const data = st?.isFile() ? await readFile(file) : undefined;
    if (!data || data.length !== meta.bytes || createHash("sha256").update(data).digest("hex") !== meta.sha256) {
      throw new NotFoundError(`${id}（run に固定した原本が無いか、変わっています）`);
    }
    return { meta, data };
  }

  /** 固定した xlsx から、セルの文字と標準の埋め込み画像を取り出して run の中に置く（読めなくても評価は続ける） */
  async extractAttachments(run: PreflightRun, runDir: string) {
    const xlsx = (run.attachments ?? []).filter((a) => a.format === "xlsx" && !a.extract);
    for (const a of xlsx) {
      try {
        const x = extractXlsx(await readFile(join(runDir, a.path)), `${a.name}（${a.id}）`);
        const text = `attachments/${a.id}.md`;
        await writeFileAtomic(join(runDir, text), x.text);
        const images = [];
        for (const [i, img] of x.images.entries()) {
          const file = `spec/${a.id}-${i + 1}.${img.format === "png" ? "png" : "jpg"}`;
          await dataFs.mkdir(join(runDir, UI_DIR, "spec"), { recursive: true });
          await dataFs.writeFile(join(runDir, UI_DIR, file), img.data);
          images.push({ id: `${a.id}-${i + 1}`, file, sheet: img.sheet, anchor: img.anchor, format: img.format, width: img.width, height: img.height, bytes: img.data.length });
        }
        a.extract = { text, sheets: x.sheets, cells: x.cells, unknownCells: x.unknownCells, images, truncated: x.truncated, unsupported: x.unsupported };
        logRun(this.ws, run, {
          kind: "info",
          text: `${a.name}: シート ${x.sheets}・セル ${x.cells}・画像 ${images.length} を取り出しました${x.truncated.length ? `（打ち切り ${x.truncated.length}）` : ""}${x.unsupported.length ? `（扱っていないもの ${x.unsupported.length}）` : ""}`,
        });
      } catch (e) {
        const error = e instanceof XlsxError ? e.message : `読めません: ${(e as Error).message}`;
        a.extract = { sheets: 0, cells: 0, unknownCells: 0, images: [], truncated: [], unsupported: [], error };
        logRun(this.ws, run, { kind: "error", text: `${a.name} の中身を取り出せません（未読として渡します）: ${error}` });
      }
    }
    if (xlsx.length) await this.ws.preflight.save(run);
  }

  /** run に固定した xlsx から取り出した内容（Markdown） */
  async fixedExtract(requestId: string, runId: string, id: string): Promise<string> {
    const { meta } = await this.fixedAttachment(requestId, runId, id);
    const rel = meta.extract?.text;
    if (!rel || rel !== `attachments/${meta.id}.md`) throw new NotFoundError(`${id} の取り出した内容`);
    const file = join(this.ws.preflight.runDir(requestId, runId), rel);
    const st = await lstat(file).catch(() => undefined);
    if (!st?.isFile()) throw new NotFoundError(`${id} の取り出した内容`);
    return readFile(file, "utf8");
  }

  /**
   * run の評価対象と今の要望が同じか。fresh: 要望をディスクから読み直してから比べる（タスク化の直前など）。
   * 既定はメモリ上の要望（serve は変更を監視して取り込む）
   */
  async inputMatch(requestId: string, run: PreflightRun, opts: { fresh?: boolean } = {}): Promise<InputMatch> {
    // 親子も比べるので、読み直すときは要望の一覧ごと
    if (opts.fresh) await this.ws.requests.load();
    const request = this.ws.requests.require(requestId);
    const stale = await staleAnswers(request, runInputLoader(this.ws.preflight, requestId));
    const base = compareInput(await runInput(run, this.ws.preflight.runDir(requestId, run.id)), request, stale);
    if (base.status === "unknown") return base;
    const parent = request.parent ? this.ws.requests.get(request.parent) : undefined;
    const family = compareFamily(run.input, run.id, request, parent, hierarchyNow(this.ws).children(requestId));
    const changed = [...(base.changed ?? []), ...family];
    return changed.length ? { status: "changed", changed } : { status: "same" };
  }

  /** run に今の要望との比較（inputMatch）と、画面イメージを描き直せるか（rerender）を添える（画面・CLI・API の表示用。run.json には書かない） */
  async withInputMatch(requestId: string, run: PreflightRun): Promise<PreflightRun & { inputMatch: InputMatch; liveness?: RunLiveness; rerender?: UiRerenderState }> {
    // 画面イメージを描き直せるか（画面資料が足りない完了した run だけ確かめる。ほかは描き直せないので添えない）
    const rerender = run.status === "completed" && run.ui?.status === "missing" ? await this.runs.rerenderState(requestId, run) : undefined;
    return { ...run, inputMatch: await this.inputMatch(requestId, run), ...(run.status === "running" ? { liveness: this.runs.liveness(run) } : {}), ...(rerender ? { rerender } : {}) };
  }
}

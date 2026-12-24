import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewRecord, ReviewResult, ReviewRun } from "../shared/milestoneReview.ts";
import { writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";
import { LOCAL_INSTRUCTIONS_FILE, LocalResultError, LocalWaits, type LocalWaiting, linkProblems, localInstructionsDoc, localNext, localWriteScope, waitingMessage, type LocalPrepared } from "../../../core/localRun.ts";
import { currentOwner, type OwnerProbe, type OwnerState } from "../../../core/preflight/owner.ts";
import { classifyAiFailure, pickReviewer, ReviewCancelRefused, ReviewRunner, startedNow } from "../../../core/reviewRuns.ts";
import type { Summarizer } from "../../../core/preflight/engine.ts";
import type { Workspace } from "../../../core/store/workspace.ts";
import { milestoneName } from "../../../core/milestones.ts";
import { extractReviewInput } from "./material.ts";
import { InvalidReview, parseReview, REVIEW_INPUT_LIMIT, reviewPrompt, type ReviewLocals } from "./review.ts";
import { checkReviewMilestoneId } from "./store.ts";

export { ReviewCancelRefused };

/**
 * マイルストーンレビューを任意のときに実行して記録する（CLI・API はここを呼ぶ）。材料の規則は material.ts、依頼文と結果の
 * 確かめ方は review.ts、保存は store.ts。
 *
 *   - 頼む先は Preflight と同じ Codex の接続（CodexWorkspaceEngine の ask。認証・診断・使用量の上限・取消を共有する）。
 *     参照先（このマシンのパス）を Preflight と同じく読むだけでマウントし、コードと git の履歴を読ませる。
 *     Mock は明示したときだけ（失敗しても Mock に切り替えない）
 *   - 同じデータ・同じマイルストーンで実行中の run は1つだけ（始める直前に確かめる）。別のマイルストーンは独立
 *   - 実行しているプロセスが死んだと確かめられた run（owner.ts の ownerState が dead）だけ、失敗（crashed）として終わりにする。
 *     分からない・ほかの環境の run は自動で終わりにしない。人が明示して中断できる（abandon。ほかの環境のプロセスを止めたとは限らない）
 *   - 取消は、このプロセスの run なら止め、ほかのプロセスの run なら要求を run.json に書く（所有者が見つけて止める）
 *   - 終わりの状態は、まだ実行中かを確かめてから書く（中断した後に届いた結果は取り込まない）
 *   - レビューの結果は要望の状態・リリースノート・リリース済みを変えず、完了やリリースの条件にもしない
 */

/** 1回の時間の上限（既定） */
export const REVIEW_TIMEOUT_MS = 20 * 60_000;

export type ReviewEngine = "codex" | "mock";

/** 手元のエージェントが結果を書くファイル（run のフォルダの中。確定した結果の review.json とは別） */
export const LOCAL_REVIEW_RESULT = "result.json";

/** 始められない（Codex は呼んでいない） */
export class ReviewRejected extends Error {
  constructor(
    /** unknown_milestone: 無い / no_goals: 目的も予定機能も無い / too_large: 入力が上限を超える / running: 実行中 / unavailable: 頼む先が無い */
    readonly code: "unknown_milestone" | "no_goals" | "too_large" | "running" | "unavailable" | "material_changed",
    message: string,
    readonly running?: string,
  ) {
    super(message);
  }
}

/** 取得の結果。running の run には所有者の状態（local: このプロセス）を添える */
export interface ReviewDetail extends ReviewRecord {
  owner?: { state: "local" } | OwnerState;
}

export class MilestoneReviewService {
  /** 人向けの文に出すマイルストーンの名前（版） */
  private readonly name = (mid: string) => milestoneName(this.ws, mid);
  /** 実行の骨組み（二重の開始・時間切れ・取消・回復・遅れた結果の拒否）は reviewRuns.ts の ReviewRunner（タスクの AI レビューと共通） */
  private runner: ReviewRunner<ReviewRun, ReviewResult, ReviewRecord>;

  constructor(
    private ws: Workspace,
    private reviewers: Partial<Record<ReviewEngine, Summarizer>>,
    private opts: { timeoutMs?: number; engine?: () => Promise<ReviewEngine>; probe?: OwnerProbe; pollMs?: number } = {},
    /** 同じマイルストーンで手元のエージェントを待っている run（リリースノートの要約と共有する） */
    private waits?: LocalWaits,
  ) {
    this.runner = new ReviewRunner(ws.milestoneReviews, { timeoutMs: opts.timeoutMs ?? REVIEW_TIMEOUT_MS, probe: opts.probe, pollMs: opts.pollMs, emit: (r) => this.emit(r) });
    waits?.add((mid) => this.waitingLocal(mid));
  }

  private get store() {
    return this.ws.milestoneReviews;
  }

  /** 材料を固定し、始められるかを確かめる（Codex・Mock と手元のエージェントで同じ規則。上限は Codex に渡す依頼文の大きさで数える） */
  private async fixInput(mid: string, expectedHash?: string) {
    checkReviewMilestoneId(mid);
    const refs = this.ws.refs();
    const input = await extractReviewInput(this.ws.dataDir, mid, refs);
    // 画面で確かめた材料（品質基準を含む）から変わっていれば始めない
    if (expectedHash !== undefined && expectedHash !== input.hash) {
      throw new ReviewRejected("material_changed", "確かめた後で材料（目的・要望・タスク・コード・品質基準）が変わりました。もう一度確かめてから始めてください");
    }
    if (!input.milestone.known) throw new ReviewRejected("unknown_milestone", `マイルストーンがありません: ${this.name(mid)}`);
    if (!input.units.length) {
      throw new ReviewRejected(
        "no_goals",
        `マイルストーン ${this.name(mid)} に目的も予定機能もありません。先に書いてください（画面のリリースノートの「マイルストーン」タブ、または p3 milestone purpose ${this.name(mid)} --file 目的.md / p3 milestone goal add ${this.name(mid)} "文"）`,
      );
    }
    const { instructions, prompt, size } = reviewPrompt(input);
    if (size > REVIEW_INPUT_LIMIT) {
      throw new ReviewRejected("too_large", `材料が上限を超えています（${size} 文字 / 上限 ${REVIEW_INPUT_LIMIT} 文字）。切り詰めずに断ります。マイルストーンを分けるか、要望の本文を整理してください`);
    }
    // ほかの機能（リリースノートの要約）が同じマイルストーンで手元のエージェントを待っていれば始めない
    const waiting = await this.waits?.find(mid);
    if (waiting) throw new ReviewRejected("running", waiting.message, waiting.run);
    const code = (input.code ?? []).filter((c) => c.status === "ok");
    // マウント・指示に出すのは、材料を取り出したときに読めた参照先だけ
    const readable = refs.filter((r) => r.status === "ok" && r.local && code.some((c) => c.name === r.name));
    const locals: ReviewLocals = Object.fromEntries(readable.map((x) => [x.name, x.local!]));
    return { refs, input, code, readable, locals, instructions, prompt };
  }

  /** 実行中・待っている run があるときの断り */
  private busy(mid: string) {
    return ({ run: r, owner: o }: { run: ReviewRun; owner: { state: "local" } | OwnerState }) => {
      if (r.engine === "local") return new ReviewRejected("running", waitingMessage(`${this.name(mid)} のレビュー`, `p3 milestone review ${this.name(mid)}`, r.id), r.id);
      if (o.state === "dead") return new ReviewRejected("running", `${this.name(mid)} のレビュー（${r.id}）は実行を終えましたが、${o.reason}。原因を除いてから、もう一度実行してください`, r.id);
      const hint =
        o.state === "unknown"
          ? `。実行しているプロセスを確かめられません（${o.reason}）。止まっていると確かめたら p3 milestone review-cancel ${this.name(mid)} ${r.id} --acknowledge-stopped で中断できます`
          : "。終わるのを待つか取り消してください";
      return new ReviewRejected("running", `${this.name(mid)} のレビューは実行中です（${r.id}）${hint}`, r.id);
    };
  }

  /** 同じマイルストーンの開始（start・prepare）を1つだけ進める */
  private reserving<T>(mid: string, work: () => Promise<T>): Promise<T> {
    return this.runner.reserving(mid, work, () => new ReviewRejected("running", `${this.name(mid)} のレビューを始めているところです`));
  }

  /** 終わったときに材料を取り出し直し、変わっていれば inputChanged（結果は始めたときの材料に対するもの） */
  private async changed(mid: string, refs: ReturnType<Workspace["refs"]>, hash: string): Promise<boolean> {
    const now = await extractReviewInput(this.ws.dataDir, mid, refs).catch(() => undefined);
    return !!now && now.hash !== hash;
  }

  /** 始める（終わるのは wait で待つ）。材料はここで固定する */
  async start(mid: string, actor?: string, engine?: ReviewEngine, opts: { expectedHash?: string } = {}): Promise<ReviewRun> {
    return this.reserving(mid, () => this.startReserved(mid, actor, engine, opts));
  }

  private async startReserved(mid: string, actor: string | undefined, engine: ReviewEngine | undefined, opts: { expectedHash?: string }): Promise<ReviewRun> {
    const { refs, input, code, readable, locals, instructions, prompt } = await this.fixInput(mid, opts.expectedHash);
    const { name, reviewer } = await pickReviewer(this.reviewers, engine, this.opts.engine);
    if (!reviewer) throw new ReviewRejected("unavailable", `レビューを頼む先（${name}）がありません`);
    const draft: Omit<ReviewRun, "id"> = {
      milestone: mid,
      status: "running",
      engine: name,
      startedAt: startedNow(),
      ...(actor ? { startedBy: actor } : {}),
      ...(currentOwner() ? { owner: currentOwner() } : {}),
      inputHash: input.hash,
      log: [],
    };
    let run!: ReviewRun;
    await this.runner.begin(
      mid,
      async () => {
        run = await this.store.createNew(input, (id) => ({ id, ...draft }));
      },
      this.busy(mid),
    );
    this.runner.launch(
      mid,
      run,
      async (push, signal) => {
        push({
          kind: "info",
          text: `材料: 比較単位 ${input.units.length} 件・要望 ${input.requests.length} 件・タスク ${input.requests.reduce((n, r) => n + r.tasks.length, 0)} 件・参照先 ${
            code.length ? code.map((c) => `${c.name}${c.head ? `@${c.head.slice(0, 7)}` : ""}`).join(", ") : "なし（記録だけの点検）"
          }`,
        });
        const r = await reviewer.ask({ instructions, prompt, refs: readable, label: "マイルストーンのレビュー" }, push, signal);
        if (signal.aborted) throw signal.reason;
        return { result: parseReview(r.message, input, r.model, locals) };
      },
      (e) => classifyAiFailure(e, (x) => x instanceof InvalidReview),
      // 実行中に材料が変わったか（要望・タスク・コード・品質基準）。結果は始めたときの材料に対するもの
      async (end, push) => {
        if (end.status !== "completed" || !(await this.changed(mid, refs, input.hash))) return end;
        push({ kind: "info", text: "実行中に材料が変わりました（結果は始めたときの材料に対するものです）" });
        return { ...end, inputChanged: true };
      },
    );
    return run;
  }

  /**
   * 手元のエージェントに頼む準備（core/localRun.ts）。材料を Codex と同じ規則で固定し、待つ run（engine: local）と指示のファイルを作る。
   * 指示には、材料を取り出したときに読めた参照先のこのマシンのパスを書く（読むだけ）。モデルは呼ばない
   */
  async prepare(mid: string, actor?: string): Promise<LocalPrepared<ReviewRun>> {
    return this.reserving(mid, () => this.prepareReserved(mid, actor));
  }

  private async prepareReserved(mid: string, actor?: string): Promise<LocalPrepared<ReviewRun>> {
    const { input, locals } = await this.fixInput(mid);
    const draft: Omit<ReviewRun, "id"> = { milestone: mid, status: "running", engine: "local", startedAt: startedNow(), ...(actor ? { startedBy: actor } : {}), inputHash: input.hash, log: [] };
    let prepared!: { run: ReviewRun; runDir: string; resultFile: string; instructions: string; next: ReturnType<typeof localNext> };
    await this.runner.begin(
      mid,
      async () => {
        // 指示に書くパスと取り込みのコマンドは、番号が決まってから組み立てる
        const run = await this.store.createNew(input, (id) => {
          const next = localNext(`p3 milestone review ${this.name(mid)}`, id);
          return { id, ...draft, log: [{ at: new Date().toISOString(), kind: "info", text: `手元のエージェントの結果を待っています（指示: ${LOCAL_INSTRUCTIONS_FILE}。取り込みは ${next.complete}）` }] };
        });
        const runDir = this.store.runDir(mid, run.id);
        const resultFile = join(runDir, LOCAL_REVIEW_RESULT);
        const instructions = join(runDir, LOCAL_INSTRUCTIONS_FILE);
        const p = reviewPrompt(input, { refPath: (c) => locals[c.name] ?? c.name, resultFile });
        await writeFileAtomic(instructions, localInstructionsDoc(`P3 のマイルストーンのレビューの指示（${this.name(mid)}）`, `${p.instructions}\n${localWriteScope(runDir, [LOCAL_REVIEW_RESULT], "run.json・input.json")}`, p.prompt));
        prepared = { run, runDir, resultFile, instructions, next: localNext(`p3 milestone review ${this.name(mid)}`, run.id) };
      },
      this.busy(mid),
    );
    const { run, runDir, resultFile, instructions, next } = prepared;
    this.emit(run);
    return { run, runDir, instructions, outputs: [resultFile], next };
  }

  /**
   * 手元のエージェントの結果（result.json）を、Codex のときと同じ確かめ（parseReview。根拠が参照先に実在するかも）で取り込み、review.json に
   * 記録する。問題があれば何も確定せず LocalResultError（同じ run でやり直せる）。準備の後で材料が変わっていれば inputChanged
   */
  async complete(mid: string, runId: string): Promise<{ run: ReviewRun; already: boolean }> {
    checkReviewMilestoneId(mid);
    return this.runner.completeLocal(mid, runId, async () => {
      const runDir = this.store.runDir(mid, runId);
      const links = await linkProblems(runDir, [LOCAL_REVIEW_RESULT]);
      if (links.length) throw new LocalResultError(links);
      const text = await readFile(join(runDir, LOCAL_REVIEW_RESULT), "utf8").catch(() => undefined);
      if (text === undefined) throw new LocalResultError([`${LOCAL_REVIEW_RESULT} がありません（${runDir}/ に書いてください）`]);
      const input = await this.store.readInput(mid, runId);
      const refs = this.ws.refs();
      const locals: ReviewLocals = Object.fromEntries(refs.filter((r) => r.status === "ok" && r.local && (input.code ?? []).some((c) => c.status === "ok" && c.name === r.name)).map((r) => [r.name, r.local!]));
      let result: ReviewResult;
      try {
        result = parseReview(text, input, undefined, locals);
      } catch (e) {
        if (e instanceof InvalidReview) throw new LocalResultError([e.message]);
        throw e;
      }
      return { result, ...((await this.changed(mid, refs, input.hash)) ? { end: { inputChanged: true } } : {}) };
    });
  }

  /** 手元のエージェントの結果を待っている run（同じマイルストーンのほかの機能が始めないように。LocalWaits に足す） */
  private async waitingLocal(mid: string): Promise<LocalWaiting | undefined> {
    if (!(await this.store.hasHistory(mid).catch(() => false))) return undefined;
    for (const id of await this.store.runIds(mid)) {
      const r = await this.store.readRun(mid, id).catch(() => undefined);
      if (r?.status === "running" && r.engine === "local") return { run: r.id, message: waitingMessage(`${this.name(mid)} のレビュー`, `p3 milestone review ${this.name(mid)}`, r.id) };
    }
    return undefined;
  }

  private emit(r: Pick<ReviewRun, "id" | "milestone" | "status">) {
    this.ws.emit({ type: "milestone-review", id: r.id, milestone: r.milestone, status: r.status });
  }

  /** 死んだ所有者の run を回復する（一覧・取得の前に） */
  async recover(mid: string): Promise<void> {
    checkReviewMilestoneId(mid);
    await this.runner.recover(mid);
  }

  async list(mid: string) {
    await this.recover(mid);
    return this.store.list(mid);
  }

  async get(mid: string, run: string): Promise<ReviewDetail> {
    checkReviewMilestoneId(mid);
    return this.runner.get(mid, run);
  }

  /**
   * 取り消す。このプロセスの run は止め、ほかのプロセスの run は要求を書く（所有者が見つけて止める）。
   * acknowledgeStopped: 人が「実行しているプロセスは止まっている」と確かめた。所有者が分からない run を、記録の上で中断にする
   * （動いていると確かめられる所有者がいれば断る。ほかの環境のプロセスを止めたとは限らない）
   */
  async cancel(mid: string, run: string, by?: string, opts: { acknowledgeStopped?: boolean } = {}): Promise<{ run: ReviewRun; requested: boolean }> {
    checkReviewMilestoneId(mid);
    return this.runner.cancel(mid, run, by, opts);
  }

  /** 終わるまで待つ（このプロセスの run だけ） */
  async wait(mid: string, run: string): Promise<ReviewDetail> {
    await this.runner.waitLocal(run);
    return this.get(mid, run);
  }

  /** このプロセスで実行中の数 */
  running(): number {
    return this.runner.running();
  }

  /** このプロセスの実行が全部終わるまで待つ（cancel: 先に全部を取り消す） */
  async settle(opts: { cancel?: boolean } = {}): Promise<void> {
    await this.runner.settle(opts);
  }
}

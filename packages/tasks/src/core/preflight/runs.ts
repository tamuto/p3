import { DataFormatNewerError, readDataFormat } from "@infodb/p3-shared/node/dataFormat.ts";
import { existsSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { PreflightRun, Request, PreflightPulse, RunLiveness } from "../../shared/types.ts";
import { REQUEST_ID } from "../../shared/refs.ts";
import { nowIso } from "@infodb/p3-shared/node/fsutil.ts";
import { InputError } from "../inputError.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { redact } from "../redact.ts";
import type { PreflightEngine } from "./engine.ts";
import { waitingMessage } from "../localRun.ts";
import type { ResolvedRef } from "../repoRefs.ts";
import { hideConfigPath } from "../userConfig.ts";
import { PREFLIGHT_CANCELLED } from "../../shared/directTask.ts";
import { ownerState, systemProbe, type OwnerProbe } from "./owner.ts";
import { UnrecordedError, PreflightBusyError, PulseInputError, CancelRefusedError } from "./errors.ts";
import { logRun } from "./runLog.ts";
import { type PreflightInputs, type OpenedRun, isEarly } from "./inputs.ts";
import { ingest, withCurrent } from "./ingest.ts";

/** 始められない理由をそのまま失敗にするエンジン（run の記録とログに残すため） */
const failing = (name: PreflightEngine["name"], message: string): PreflightEngine => ({
  name,
  status: async () => ({ name, ok: false, detail: message }),
  run: async () => Promise.reject(new Error(message)),
});

/** 中断の依頼を見る間隔（実行しているプロセス）と、頼んだ側が止まるのを待つ時間 */
const CANCEL_POLL_MS = 1_000;
const CANCEL_WAIT_MS = 5_000;

/** Preflight を終えたときの要望のステータス（評価中にしたものだけ。成功なら評価済み、失敗なら元） */
function statusAfter(before: Request["status"], ok: boolean): Request["status"] {
  return isEarly(before) ? (ok ? "reviewed" : before === "reviewed" ? "reviewed" : "draft") : before;
}

/** 既定のエンジン: 決まった名前か、読むたびに今の既定を返す関数 */
export type DefaultEngine = PreflightEngine["name"] | { load: () => Promise<PreflightEngine["name"]>; initial: PreflightEngine["name"] };

/**
 * 実行の管理: エンジンを選んで始める・終える・中断する・残った run を回復する。
 * 実行中の一覧（active）と要望ごとの予約（reserved）はここだけが持ち、ほかは reserving・isRunning などを通す
 */
export class PreflightRuns {
  readonly active = new Map<string, { run: PreflightRun; abort: AbortController; done: Promise<void> }>();

  /** 開始（run を登録するまで）・準備・取り込み・子の採用・タスク化の途中の要望。最初の待ちより前に取り、終わるか失敗したら外す（reserving） */
  private reserved = new Set<string>();

  /**
   * 実行は終わったが、終わりを記録できなかった run（ID → 要望と理由。error は、始める前に失敗していたときの run の理由）。このプロセスは生きているので、プロセスの判定では回復できない。
   * 次の開始・中断・回復のときに記録し直し、できたら外す（recoverRequest）
   */
  private unrecorded = new Map<string, { requestId: string; reason: string; error?: string }>();

  /** 最後に分かった既定のエンジン */
  private lastDefault: PreflightEngine["name"];

  constructor(
    private ws: Workspace,
    private engines: Partial<Record<PreflightEngine["name"], PreflightEngine>>,
    defaultEngine: DefaultEngine,
    private ownerOpts: { probe?: OwnerProbe },
    private inputs: PreflightInputs,
    /** 手元のエージェントの run をやめる（localRuns.ts） */
    private cancelLocal: (requestId: string, runId: string) => Promise<{ run: PreflightRun; already: boolean }>,
  ) {
    if (typeof defaultEngine === "string") {
      this.lastDefault = defaultEngine;
      this.loadDefault = async () => defaultEngine;
    } else {
      this.lastDefault = defaultEngine.initial;
      this.loadDefault = defaultEngine.load;
    }
  }

  private loadDefault: () => Promise<PreflightEngine["name"]>;

  /** 既定のエンジン（最後に読めた値。画面の表示用） */
  get defaultEngine(): PreflightEngine["name"] {
    return this.lastDefault;
  }

  /** 今の既定のエンジン。読めなければ SettingsError など */
  private async currentDefault(): Promise<PreflightEngine["name"]> {
    this.lastDefault = await this.loadDefault();
    return this.lastDefault;
  }

  /** 既定のエンジンが使えるか（個人設定を読み直す。読めなければ直す場所を出す） */
  async engineStatus() {
    let name: PreflightEngine["name"];
    try {
      name = await this.currentDefault();
    } catch (e) {
      return { name: this.lastDefault, ok: false, detail: `個人設定を読めないので Preflight を始められません: ${(e as Error).message}` };
    }
    const e = this.engines[name];
    return e ? e.status() : { name, ok: false, detail: "エンジンがありません" };
  }

  availableEngines() {
    return Object.keys(this.engines) as PreflightEngine["name"][];
  }

  async get(requestId: string, runId: string) {
    return this.active.get(runId)?.run ?? (await this.ws.preflight.get(requestId, runId));
  }

  async start(requestId: string, opts: { engine?: PreflightEngine["name"]; actor?: string } = {}): Promise<PreflightRun> {
    this.requireId(requestId);
    return this.reserving(requestId, () => this.startReserved(requestId, opts));
  }

  /** 要望ごとに1つだけ進める（二重に始めない・取り込まない・作らない）。ほかの操作の途中なら、待たずに PreflightBusyError */
  async reserving<T>(requestId: string, work: () => Promise<T>): Promise<T> {
    if (this.reserved.has(requestId)) {
      throw new PreflightBusyError(`${requestId} の preflight のほかの操作（開始・取り込み・採用・タスク化）の途中です。終わってからもう一度実行してください`);
    }
    this.reserved.add(requestId);
    try {
      return await work();
    } finally {
      this.reserved.delete(requestId);
    }
  }

  private async startReserved(requestId: string, opts: { engine?: PreflightEngine["name"]; actor?: string }): Promise<PreflightRun> {
    const fixed = await this.inputs.fix(requestId);
    // 既定のエンジンは始めるたびに個人設定から決める。読めなければ、この run を設定のエラーとして失敗にする
    // （古い設定や Mock に落とさない。serve とほかの操作は続ける）
    let engine: PreflightEngine | undefined;
    if (opts.engine) engine = this.engines[opts.engine];
    else {
      try {
        engine = this.engines[await this.currentDefault()];
      } catch (e) {
        const message = `個人設定を読めないので Preflight を始めません（Docker は起動していません）: ${hideConfigPath(e)}`;
        engine = failing(this.lastDefault, message);
      }
    }
    if (!engine) throw new InputError(`engine ${opts.engine} は利用できません`);
    // 始めるときの設定に決める（この run の間は個人設定が変わっても使い続ける）
    if (engine.snapshot) {
      const from = engine;
      engine = await from.snapshot!().catch((e: Error) => failing(from.name, e.message));
    }
    const opened = await this.inputs.open(fixed, engine.name, opts.actor);
    const abort = new AbortController();
    // 別のプロセス（CLI・別の serve）からの中断の依頼（cancel-request.json）を見て止める
    const watch = setInterval(() => {
      void this.ws.preflight.cancelRequest(requestId, opened.run.id).then((r) => {
        if (r && !abort.signal.aborted) {
          logRun(this.ws, opened.run, { kind: "info", text: `中断を頼まれたので止めます${r.by ? `（${r.by}）` : ""}` });
          abort.abort();
        }
      });
    }, CANCEL_POLL_MS);
    watch.unref();
    const done = this.execute(engine, opened, abort.signal).finally(() => clearInterval(watch));
    this.active.set(opened.run.id, { run: opened.run, abort, done });
    return opened.run;
  }

  /**
   * run を中断する（p3 preflight --cancel --run・画面の「中止」）。最新でなくてもよい。成果物・ログ・履歴は消さない。
   *   - local: 評価を待つのをやめる（cancelLocal）
   *   - このプロセスで実行中: 止めて、終わるまで少し待つ
   *   - 終わりを記録できなかった run: 記録し直す。まだ記録できなければ、理由を付けて断る
   *   - 実行していたプロセスが終わっていると確かめられる: その場で中断にする（T001 の回復と同じ）
   *   - ほかのプロセスで動いている: 中断を頼む（cancel-request.json。そのプロセスが見て止める）。止まるまで少し待ち、
   *     止まらなければ requested（中断を頼んだ。まだ running）。acknowledgeStopped は断る（動いているので）
   *   - 動いているか確かめられない（以前の run・別の環境）: 中断を頼んだうえで、acknowledgeStopped（人が止まっていることを確かめた）が
   *     あるときだけ中断にする。無ければ requested と、確かめて中断にする方法を返す（確かめずに中断したことにしない）
   * 完了した run は断る（CancelRefusedError）。中断・失敗済みなら already。待つ間に終わったときも、記録された終わり方で同じに決める
   * （中断より先に完了・失敗したものを、中断したことにしない）。プロセスやコンテナを kill しない
   */
  async cancelRun(
    requestId: string,
    runId: string,
    opts: { acknowledgeStopped?: boolean; actor?: string; waitMs?: number } = {},
  ): Promise<{ state: "cancelled" | "requested" | "already"; run: PreflightRun; message: string; acknowledgeable?: boolean }> {
    if (!/^PF-[\w-]+$/.test(runId)) throw new NotFoundError(`run の ID の形ではありません: ${runId}`);
    this.ws.requests.require(requestId);
    const recorded = await this.recordAgain(requestId, runId);
    if (recorded) return recorded;
    const found = await this.ws.preflight.get(requestId, runId);
    if (!found) throw new NotFoundError(`${requestId} に ${runId} はありません`);
    if (found.engine === "local") {
      if (opts.acknowledgeStopped) throw new CancelRefusedError("not_needed", `${runId} は手元のエージェントの run です（--acknowledge-stopped は要りません）`);
      const r = await this.cancelLocal(requestId, runId);
      return { state: r.already ? "already" : "cancelled", run: r.run, message: r.already ? `${runId} は取り消し済みです` : `${runId} を取り消しました（成果物のファイルは run のフォルダに残します）` };
    }
    /** 終わった run の応答: 完了は断り、中断なら cancelled（how は中断の言い方）、ほかの失敗は already */
    const ended = (run: PreflightRun, how: string) => {
      if (run.status === "completed") throw new CancelRefusedError("completed", `${runId} は完了しています（中断にはしません）`);
      if (run.error === PREFLIGHT_CANCELLED || run.interrupted) return { state: "cancelled" as const, run, message: `${runId} を${how}` };
      return { state: "already" as const, run, message: `${runId} は既に終わっています（${run.error ?? run.status}）` };
    };
    if (found.status !== "running") return { ...ended(found, "中止しました"), state: "already", message: `${runId} は既に終わっています（${found.error ?? found.status}）` };
    // 待つのは全部で waitMs まで（終わりの通知と、記録の確かめで期限を分け合う）
    const until = Date.now() + (opts.waitMs ?? CANCEL_WAIT_MS);
    const left = () => Math.max(0, until - Date.now());
    /** 期限まで、記録が終わるのを待つ。最後に読んだ記録を返す */
    const settled = async () => {
      for (;;) {
        const last = left() === 0;
        const now = (await this.ws.preflight.get(requestId, runId)) ?? found;
        if (now.status !== "running" || last) return now;
        await new Promise((r) => setTimeout(r, Math.min(200, left())));
      }
    };
    // このプロセスで実行中
    const mine = this.active.get(runId);
    if (mine) {
      if (opts.acknowledgeStopped) throw new CancelRefusedError("alive", `${runId} はこの serve で実行中です（--acknowledge-stopped は使えません。そのまま中止できます）`);
      mine.abort.abort();
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([mine.done, new Promise((r) => (timer = setTimeout(r, left())))]);
      clearTimeout(timer);
      const again = await this.recordAgain(requestId, runId);
      if (again) return again;
      const now = await settled();
      return now.status === "running" ? { state: "requested", run: now, message: `${runId} を止めています（まだ終わっていません）` } : ended(now, "中止しました");
    }
    const owner = ownerState(found.owner, this.probe);
    if (owner.state === "dead") {
      await this.ws.requests.reload(requestId);
      await this.recoverRequest(requestId);
      const now = (await this.ws.preflight.get(requestId, runId)) ?? found;
      return now.status === "running" ? { state: "requested", run: now, message: `${runId} をまだ中断にできていません（${owner.reason}）` } : ended(now, `中断にしました（${owner.reason}）`);
    }
    if (owner.state === "alive" && opts.acknowledgeStopped) {
      throw new CancelRefusedError("alive", `${runId} は別のプロセスで動いています（--acknowledge-stopped は使えません。--cancel だけで中断を頼めます）`);
    }
    if (owner.state === "unknown" && opts.acknowledgeStopped) {
      const run = await this.ws.preflight.get(requestId, runId);
      if (!run) return { state: "already", run: found, message: `${runId} は既に終わっています` };
      if (run.status !== "running") return { ...ended(run, "中止しました"), state: "already" };
      await this.ws.requests.reload(requestId);
      run.status = "failed";
      run.error = `中断しました: 止まっていることを人が確かめました（${owner.reason}）`;
      run.interrupted = { reason: owner.reason, at: nowIso(), acknowledgedBy: opts.actor ?? "unknown" };
      run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      logRun(this.ws, run, { kind: "error", text: `${run.error}${opts.actor ? `（${opts.actor}）` : ""}` });
      await this.finalize(run, run.before);
      const now = (await this.ws.preflight.get(requestId, runId)) ?? found;
      return ended(now, "中断にしました（止まっていることを確かめた記録を残しました。プロセスやコンテナは止めていません）");
    }
    // 動いている・確かめられない: 中断を頼む（そのプロセスが見て止める）
    await this.ws.preflight.requestCancel(requestId, runId, opts.actor);
    this.ws.emit({ type: "changed", kind: "preflight", request: requestId });
    const current = await settled();
    if (current.status !== "running") return ended(current, "中止しました");
    return {
      state: "requested",
      run: current,
      ...(owner.state === "unknown" ? { acknowledgeable: true } : {}),
      message:
        owner.state === "alive"
          ? `${runId} の中断を頼みました。実行しているプロセスが止めるまで running のままです`
          : `${runId} の中断を頼みました。動いているか確かめられません（${owner.reason}）。止まっていることを確かめたら、p3 preflight ${requestId} --cancel --run ${runId} --acknowledge-stopped で中断にできます（プロセスやコンテナは止めません）`,
    };
  }

  /**
   * 中断を頼まれた run が、終わりを記録できなかった run なら記録し直す。running だったものを失敗にしたら、その結果を返す。
   * 対象でない・要望の状態だけを直した（run は前から終わっている）なら undefined（呼び出し元が今の記録から決める）
   */
  private async recordAgain(requestId: string, runId: string) {
    if (this.unrecorded.get(runId)?.requestId !== requestId) return undefined;
    let done: string[];
    try {
      await this.ws.requests.reload(requestId);
      done = await this.recoverRequest(requestId);
    } catch (e) {
      throw new CancelRefusedError("unrecorded", (e as Error).message);
    }
    const run = done.includes(runId) ? await this.ws.preflight.get(requestId, runId) : undefined;
    return run && { state: "cancelled" as const, run, message: `${runId} を失敗として記録しました（${run.error}）` };
  }

  /** Preflight の記録を変える前に: 要望 ID の形（run のフォルダのパスに使う）と、データの形の版（新しければ何もせずに断る）を確かめる */
  requireId(requestId: string) {
    if (!REQUEST_ID.test(requestId)) throw new NotFoundError(requestId);
    const st = readDataFormat(this.ws.dataDir);
    if (!st.writable) throw new DataFormatNewerError(st.effective);
  }

  get probe(): OwnerProbe {
    return this.ownerOpts.probe ?? systemProbe;
  }

  /**
   * 同じ要望の Preflight が動いているか。先に、実行していたプロセスが終わっていると確かめられる run を中断にする
   * （recoverRequest）。このプロセスで実行中、手元のエージェントの評価を待っている、ほかのプロセス（serve・CLI）で実行中、
   * 動いているか確かめられない（以前の run・別の環境）なら、その理由。時間がたっただけでは始めない（生きている別のプロセスと重ねない）
   */
  async busy(requestId: string): Promise<string | undefined> {
    if (this.isRunning(requestId)) return `${requestId} の preflight は実行中です`;
    try {
      await this.recoverRequest(requestId);
    } catch (e) {
      if (e instanceof UnrecordedError) return e.message;
      throw e;
    }
    const last = this.ws.requests.get(requestId)?.lastPreflight;
    if (!last) return undefined;
    const run = await this.ws.preflight.get(requestId, last);
    if (run?.status !== "running") return undefined;
    if (run.engine === "local") {
      return waitingMessage(`${requestId} の preflight`, `p3 preflight ${requestId}`, last);
    }
    const owner = ownerState(run.owner, this.probe);
    if (owner.state === "alive") return `${requestId} の preflight ${last} が別のプロセスで実行中です（やめるなら p3 preflight ${requestId} --cancel --run ${last}）`;
    return (
      `${requestId} の preflight ${last} が実行中のまま残っています。動いていないと確かめられないので始めません（${owner.reason}）。` +
      `止まっていることを確かめたら p3 preflight ${requestId} --cancel --run ${last} --acknowledge-stopped で中断にでき、始め直せます`
    );
  }

  /**
   * 実行していたプロセスが終わっていると確かめられる、running のまま残った run（codex / mock。最新でなくても）を中断（failed）にする。
   * 手元のエージェントの run（local）・このプロセスで実行中の run・確かめられない run は変えない。中断にした run の ID。
   * 先に、このプロセスで終わりを記録できなかった run を記録し直す（まだできなければ UnrecordedError）
   */
  private async recoverRequest(requestId: string): Promise<string[]> {
    const done = await this.recordUnrecorded(requestId);
    for (const run of await this.ws.preflight.list(requestId)) {
      if (run.status !== "running" || run.engine === "local" || this.active.has(run.id)) continue;
      const owner = ownerState(run.owner, this.probe);
      if (owner.state !== "dead") continue;
      run.status = "failed";
      run.error = `中断しました: ${owner.reason}（serve や CLI が途中で止まった可能性があります）`;
      run.interrupted = { reason: owner.reason, at: nowIso() };
      run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      logRun(this.ws, run, { kind: "error", text: run.error });
      await this.finalize(run, run.before);
      done.push(run.id);
    }
    return done;
  }

  /**
   * 終わりを記録できなかった run（unrecorded）を記録し直す。running のままなら失敗にし、run の記録は済んでいれば、その結果に沿って
   * 要望の状態だけを直す（確定した結果は変えない）。失敗にした run の ID。まだ記録できなければ、対象を残して UnrecordedError
   */
  private async recordUnrecorded(requestId: string): Promise<string[]> {
    const done: string[] = [];
    for (const [runId, u] of this.unrecorded) {
      if (u.requestId !== requestId) continue;
      try {
        const run = await this.ws.preflight.get(requestId, runId);
        if (!run && existsSync(this.ws.preflight.runDir(requestId, runId))) throw new Error("run.json を読めません");
        if (run?.status === "running") {
          run.status = "failed";
          run.error = u.error ?? `評価の結果を記録できませんでした（${u.reason}）`;
          run.ui = withCurrent({ status: "missing", reason: "評価の結果を記録できなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
          logRun(this.ws, run, { kind: "error", text: run.error });
          await this.finalize(run, run.before);
          done.push(runId);
        } else if (run) {
          await this.settleRequest(run, run.before);
          this.ws.emit({ type: "changed", kind: "request", request: requestId });
        }
        this.unrecorded.delete(runId);
      } catch (e) {
        throw new UnrecordedError(`${requestId} の preflight ${runId} の終わりをまだ記録できません: ${redact((e as Error).message)}。原因を除いてから、もう一度実行してください`);
      }
    }
    return done;
  }

  /**
   * プロジェクトを開いたとき（serve の起動・--all-projects で開いたとき）に、全部の要望の running のまま残った run を確かめ、
   * 実行していたプロセスが終わっていると確かめられるものを中断にする。1件の失敗で止めない（理由をログに残し、ほかは続ける）
   */
  async recover(opts: { log?: (m: string) => void } = {}): Promise<{ recovered: string[]; errors: string[] }> {
    const log = opts.log ?? ((m: string) => console.error(m));
    const recovered: string[] = [];
    const errors: string[] = [];
    // 自分より新しい形のデータは書かない（残った run はそのまま見せる）
    if (!readDataFormat(this.ws.dataDir).writable) return { recovered, errors };
    for (const req of this.ws.requests.list()) {
      try {
        // 先に、候補（running の codex / mock で、終わっていると確かめられる）があるかだけを見る
        const runs = await this.ws.preflight.list(req.id);
        const candidates = runs.filter((r) => r.status === "running" && r.engine !== "local" && !this.active.has(r.id) && ownerState(r.owner, this.probe).state === "dead");
        if (!candidates.length && ![...this.unrecorded.values()].some((u) => u.requestId === req.id)) continue;
        await this.ws.requests.reload(req.id);
        recovered.push(...(await this.recoverRequest(req.id)).map((id) => `${req.id}/${id}`));
      } catch (e) {
        const m = `[preflight] ${this.ws.dataDir}: ${req.id} の残った run を確かめられません: ${(e as Error).message}`;
        errors.push(m);
        log(m);
      }
    }
    for (const r of recovered) log(`[preflight] ${this.ws.dataDir}: 終わりが記録されずに残っていた run を中断にしました: ${r}`);
    return { recovered, errors };
  }

  /** 実行中の run の完了を待つ（CLI 用）。完了後の run を返す */
  async wait(requestId: string, runId: string): Promise<PreflightRun | undefined> {
    await this.active.get(runId)?.done;
    return this.ws.preflight.get(requestId, runId);
  }

  cancel(runId: string) {
    this.active.get(runId)?.abort.abort();
  }

  /** 実行中の run の数 */
  running(): number {
    return this.active.size;
  }

  /** この要望の Preflight を、このプロセスで実行中か */
  isRunning(requestId: string): boolean {
    return [...this.active.values()].some((a) => a.run.requestId === requestId);
  }

  /** 実行中の run が全部終わるまで待つ（cancel: 先に全部を取り消す）。serve を止める・登録から外れたプロジェクトを閉じる前に */
  async settle(opts: { cancel?: boolean } = {}): Promise<void> {
    const jobs = [...this.active.values()];
    if (opts.cancel) for (const j of jobs) j.abort.abort();
    await Promise.allSettled(jobs.map((j) => j.done));
  }

  /** 共有の記録に出すパス: 参照先の中なら <参照先>:<パス>、データのフォルダの中なら data:<パス>（このマシンのパスは出さない） */
  private shownPath(p: string, refs: ResolvedRef[]): string {
    const inside = (dir: string) => {
      const rel = relative(dir, p);
      return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
    };
    for (const r of refs) {
      const rel = r.local ? inside(r.local) : undefined;
      if (rel !== undefined) return `${r.name}:${rel}`;
    }
    const data = inside(this.ws.dataDir);
    if (data !== undefined) return `data:${data}`;
    return p.startsWith("/workspace") ? p : "（参照先の外）";
  }

  private async execute(engine: PreflightEngine, opened: OpenedRun, signal: AbortSignal) {
    const { run, runDir, refs } = opened;
    try {
      await this.inputs.extractAttachments(run, runDir);
      const outcome = await engine.run(this.inputs.job(opened), (e) => logRun(this.ws, run, e), signal);
      // 書いてよい範囲の外が変更されていないか確かめる
      const stray = outcome.changed.filter((p) => !p.startsWith(`${runDir}/`));
      for (const p of stray) logRun(this.ws, run, { kind: "error", text: `想定外の変更: ${this.shownPath(p, refs)}（確認して必要なら元に戻してください）` });
      await ingest(this.ws, run, runDir, refs);
      run.status = "completed";
    } catch (e) {
      run.status = "failed";
      run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      // 取消はエンジンによらず同じ言い方で残す（失敗とは分けて扱う。shared/directTask.ts）
      run.error = signal.aborted ? PREFLIGHT_CANCELLED : redact((e as Error).message);
      logRun(this.ws, run, { kind: "error", text: run.error });
    } finally {
      await this.finish(run, opened.before);
    }
  }

  /**
   * 実行の終わり（execute）。終わった状態を上書きしない。記録できなくても例外にせず（受け取る人がいないので serve ごと落ちる）、
   * 実行中の一覧から外して、次の開始・中断・回復で記録し直せるように覚えておく
   */
  async finish(run: PreflightRun, before: Request["status"] | undefined) {
    try {
      await this.finalize(run, before);
    } catch (e) {
      if (run.engine !== "local" && !this.active.has(run.id)) return; // 終えた後に失敗した（local は実行中の一覧に載らない）
      // 別の p3 がデータの形を上げたときも同じ（書き込みは dataFs が断るので、新しい p3 が回復する）
      const reason = redact((e as Error).message);
      this.unrecorded.set(run.id, { requestId: run.requestId, reason, ...(run.engine === "local" ? { error: run.error } : {}) });
      this.active.delete(run.id);
      console.error(`[preflight] ${run.requestId}/${run.id}: 結果を記録できません: ${reason}`);
      this.ws.emit({ type: "changed", kind: "preflight", request: run.requestId });
    }
  }

  /**
   * run を終える: 記録を保存し、評価中にした要望を評価済み（失敗なら元）へ戻す。
   * ファイルの run が既に終わっていれば（別のプロセスが中断にした・取り消した）、その状態を上書きしない。
   * 要望のステータスは、その run が最新（lastPreflight）のときだけ戻す（古い run の終わりで、新しい run と要望の状態を巻き戻さない）。
   * 始める前の状態（before）が分からない run は、要望のステータスを変えない
   */
  async finalize(run: PreflightRun, before: Request["status"] | undefined) {
    const onDisk = await this.ws.preflight.get(run.requestId, run.id);
    if (onDisk && onDisk.status !== "running") {
      this.active.delete(run.id);
      this.ws.emit({ type: "preflight-status", runId: run.id, status: onDisk.status });
      return;
    }
    run.finishedAt = nowIso();
    await this.ws.preflight.save(run);
    await this.settleRequest(run, before);
    // 保存が終わってから実行中の一覧から外す（先に外すと wait() が保存前のファイルを読む）
    this.active.delete(run.id);
    this.ws.emit({ type: "preflight-status", runId: run.id, status: run.status });
    this.ws.emit({ type: "changed", kind: "request", request: run.requestId });
  }

  /** 終わった run に合わせて、評価中にした要望のステータスを動かす（最新の run で、まだ評価中のときだけ） */
  private async settleRequest(run: PreflightRun, before: Request["status"] | undefined) {
    // 評価中にした要望だけ、終わったら評価済み（失敗なら元）へ戻す。実行中に人や AI が変えたステータス
    // （進行中に戻した・完了済にしたなど）や、評価中にしていない要望（進行中・対応済など）は上書きしない
    await this.ws.requests.reload(run.requestId).catch(() => undefined);
    const req = this.ws.requests.get(run.requestId);
    const status = before ? statusAfter(before, run.status === "completed") : undefined;
    if (status && req?.lastPreflight === run.id && req.status === "preflight" && status !== "preflight") {
      await this.ws.requests.update(run.requestId, { status });
    }
  }

  /**
   * 最新の Preflight（lastPreflight）と、指定した run の今の状態。要望と run.json をディスクから読むだけで、読み込んだ内容
   * （キャッシュ）・ファイル・rev は変えない。監視が届かなくても、外（CLI など）で始めた run とその進み・終わりを画面が見つけるため。
   * ID の形が違えば使い方の誤り（パスは受け取らない）
   */
  async pulse(requestId: string, runId?: string): Promise<PreflightPulse> {
    if (!REQUEST_ID.test(requestId)) throw new PulseInputError(`要望 ID の形ではありません: ${requestId}`);
    if (runId !== undefined && !/^PF-[\w-]+$/.test(runId)) throw new PulseInputError(`run の ID の形ではありません: ${runId}`);
    const run = runId ? await this.ws.preflight.pulse(requestId, runId) : undefined;
    const read = await this.ws.requests.peek(requestId);
    if (!("item" in read)) return { requestId, state: "missing" in read ? "gone" : "broken", latest: null, ...(run ? { run } : {}) };
    const last = read.item.lastPreflight;
    const latest = last ? (last === runId ? run! : await this.ws.preflight.pulse(requestId, last)) : null;
    return { requestId, state: "ok", latest, ...(run ? { run } : {}) };
  }

  /** running の run を実行しているプロセスの今の状態（画面の「中止」の出し分け。書かない）。local は待っている（waiting） */
  liveness(run: PreflightRun): RunLiveness {
    const u = this.unrecorded.get(run.id);
    if (!u && run.engine === "local") return { state: "waiting" };
    if (this.active.has(run.id)) return { state: "alive" };
    if (u) return { state: "dead", reason: `評価は終わりましたが、結果を記録できませんでした: ${u.reason}` };
    return ownerState(run.owner, this.probe);
  }
}

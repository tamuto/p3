import { lstat, readFile } from "node:fs/promises";
import { DataFormatNewerError, readDataFormat } from "@infodb/p3-shared/node/dataFormat.ts";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  type PreflightAssessment,
  type PreflightLogEntry,
  type PreflightRun,
  type ProposedTask,
  type Relation,
  type Request,
  type MaterializeResult,
  type AdoptionResult,
  type PreflightInput,
  type ProposedChild,
  type Task,
  type Evidence,
  type FixedAttachment,
  type InputMatch,
  type PreflightPulse,
  type RunLiveness,
  type UiRerenderResult,
  type UiRerenderState,
} from "../../shared/types.ts";
import { REQUEST_ID } from "../../shared/refs.ts";
import { AcceptanceInputError, applyAcceptanceOps, criteriaForTask, readDraftCriteria, sameCriteria, tidyDraftCriteria, type AcceptanceCriterion } from "../../features/requirements/shared/acceptance.ts";
import { currentAnswers, readClarifications, RequirementInputError, requirementInputOf } from "../../features/requirements/shared/clarify.ts";
import { qualityCriteria, QualityInputError, qualitySnapshot, type QualityConfig } from "../../features/quality/shared/quality.ts";
import { dataFs, newRequestId, nowIso, writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";
import { InputError } from "../inputError.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { hierarchyNow, reopenAncestors } from "../requestStatus.ts";
import { archivedRequestIds, inheritFrom } from "../hierarchy.ts";
import { childBody, childrenVersion, draftProblems, parseSplit, splitMarker } from "./split.ts";
import { redact } from "../redact.ts";
import { renderCarryover, selectCarryover } from "./carryover.ts";
import type { PreflightEngine, PreflightJob } from "./engine.ts";
import { LOCAL_OUTPUTS, localInstructions } from "./instructions.ts";
import { claimRunId } from "../runIds.ts";
import { LOCAL_INSTRUCTIONS_FILE, LocalResultError, LocalRunError, linkProblems, localNext, waitingMessage, type LocalPrepared } from "../localRun.ts";
import { applyStaged, renderManuscripts, stagedProblem, stageUi, unrenderedManuscripts, unstageUi, type Renderer } from "./uiRender.ts";
import { acquireRerenderLock, RerenderBusyError } from "./rerenderLock.ts";
import { observeMaterialize } from "../systemObservations.ts";
import { repoTargetProblem } from "../../shared/workTarget.ts";
import { refScope, type ResolvedRef } from "../repoRefs.ts";
import { checkRepoTarget, planWorkstreams, workstreamPatch } from "../workTargets.ts";
import { hideConfigPath } from "../userConfig.ts";
import { extractXlsx, XlsxError } from "./xlsx.ts";
import { applyUiShortage, IMAGE_TYPES, loadUiMaterials, readUiImage, UI_DIR, UiMaterialError } from "./uiMaterials.ts";
import { compareFamily, compareInput, inputHash, normalizeInput, renderRequestSnapshot, runInput, runInputLoader, staleAnswers, StaleInputError } from "./input.ts";
import { changedLabel } from "../../shared/preflightInput.ts";
import { PREFLIGHT_CANCELLED } from "../../shared/directTask.ts";
import { NEW_REQUEST_HINT, preflightClosedReason } from "../../shared/preflightClosed.ts";
import { currentOwner, ownerState, systemProbe, type OwnerProbe } from "./owner.ts";

/** 始められない理由をそのまま失敗にするエンジン（run の記録とログに残すため） */
const failing = (name: PreflightEngine["name"], message: string): PreflightEngine => ({
  name,
  status: async () => ({ name, ok: false, detail: message }),
  run: async () => Promise.reject(new Error(message)),
});

/** 前の run の終わりを、まだ記録できない（recordUnrecorded） */
class UnrecordedError extends Error {}

/** 同じ要望の Preflight が実行中か、ほかの操作（取り込み・採用・タスク化）の途中（エンジンを使えないのとは別） */
export class PreflightBusyError extends Error {}

/** タスク化した後の要望なので始めない（409 code: preflight_closed。shared/preflightClosed.ts） */
export class PreflightClosedError extends Error {
  readonly code = "preflight_closed";
  constructor(reason: string) {
    super(`${reason}。${NEW_REQUEST_HINT}（p3 request new "…"。続きの要望なら --parent で子にできます）`);
  }
}

/** タスク案の題か受け入れ基準が、編集を始めたあとに外で変わった（409 code: rev_conflict。current に今の案） */
export class DraftConflictError extends Error {
  constructor(
    readonly current: ProposedTask,
    what: "title" | "criteria" = "title",
  ) {
    super(
      what === "title"
        ? `${current.key} の題が他で変わりました（今の題: ${current.title}）`
        : `${current.key} の受け入れ基準が他で変わりました（読み直してから直してください）`,
    );
  }
}

/** 子の案の題が他で変わった（画面の編集。409 rev_conflict） */
export class ChildConflictError extends Error {
  constructor(readonly current: ProposedChild) {
    super(`${current.key} の題が他で変わりました（今の題: ${current.title}）`);
  }
}

/** 確認したときから子の案が変わった（採用は何も書いていない。409 drafts_changed） */
export class ChildDraftsChangedError extends Error {
  readonly code = "drafts_changed";
  constructor(runId: string) {
    super(`${runId} の子の案が確認したあとで変わりました。何も作っていません。読み直して確かめてから、もう一度採用してください`);
  }
}

/** pulse の問い合わせの ID の形が違う（400） */
export class PulseInputError extends Error {}

/** 画面イメージを描き直せない（理由）。描き直しの実行中は RerenderBusyError */
export class RerenderRefusedError extends Error {}
export { RerenderBusyError };

export class PreflightService {
  private active = new Map<string, { run: PreflightRun; abort: AbortController; done: Promise<void> }>();

  /** 開始（run を登録するまで）・準備・取り込み・子の採用・タスク化の途中の要望。最初の待ちより前に取り、終わるか失敗したら外す（reserving） */
  private reserved = new Set<string>();

  /**
   * 実行は終わったが、終わりを記録できなかった run（ID → 要望と理由。error は、始める前に失敗していたときの run の理由）。このプロセスは生きているので、プロセスの判定では回復できない。
   * 次の開始・中断・回復のときに記録し直し、できたら外す（recoverRequest）
   */
  private unrecorded = new Map<string, { requestId: string; reason: string; error?: string }>();

  /** 最後に分かった既定のエンジン */
  private lastDefault: PreflightEngine["name"];

  /**
   * defaultEngine: 決まった名前か、読むたびに今の既定を返す関数（serve: 個人設定の preflight.engine を Preflight を始めるたびに読む）
   */
  constructor(
    private ws: Workspace,
    private engines: Partial<Record<PreflightEngine["name"], PreflightEngine>>,
    defaultEngine: PreflightEngine["name"] | { load: () => Promise<PreflightEngine["name"]>; initial: PreflightEngine["name"] },
    /** 手元のエージェントの取り込みで画面イメージを描くとき: パスの対応（codex.pathMap）と、テスト用の描画の差し替え */
    private renderOpts: { pathMap: () => Promise<[string, string][]>; render?: Renderer } = { pathMap: async () => [] },
    /** 実行しているプロセスの判定（テストが差し替える。owner.ts） */
    private ownerOpts: { probe?: OwnerProbe } = {},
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

  async list(requestId: string) {
    return this.ws.preflight.list(requestId);
  }

  async get(requestId: string, runId: string) {
    return this.active.get(runId)?.run ?? (await this.ws.preflight.get(requestId, runId));
  }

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

  async start(requestId: string, opts: { engine?: PreflightEngine["name"]; actor?: string } = {}): Promise<PreflightRun> {
    this.requireId(requestId);
    return this.reserving(requestId, () => this.startReserved(requestId, opts));
  }

  /** 要望ごとに1つだけ進める（二重に始めない・取り込まない・作らない）。ほかの操作の途中なら、待たずに PreflightBusyError */
  private async reserving<T>(requestId: string, work: () => Promise<T>): Promise<T> {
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
    const fixed = await this.fix(requestId);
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
    const opened = await this.open(fixed, engine.name, opts.actor);
    const abort = new AbortController();
    // 別のプロセス（CLI・別の serve）からの中断の依頼（cancel-request.json）を見て止める
    const watch = setInterval(() => {
      void this.ws.preflight.cancelRequest(requestId, opened.run.id).then((r) => {
        if (r && !abort.signal.aborted) {
          this.log(opened.run, { kind: "info", text: `中断を頼まれたので止めます${r.by ? `（${r.by}）` : ""}` });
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
   * 手元の対話エージェント（Claude Code など）に評価を頼む準備: 評価対象・参照先・親子・添付・メモ・前回の結果を通常の Preflight と
   * 同じ方法で固定し、指示のファイル（instructions.md）を run のフォルダに書いて、評価を待つ run（engine: local・running）を残して返す。
   * モデル・Codex・Docker は使わない。取り込みは complete、やめるのは cancelLocal（別のプロセスからでもよい）
   */
  async prepare(requestId: string, opts: { actor?: string } = {}): Promise<LocalPrepared<PreflightRun>> {
    this.requireId(requestId);
    return this.reserving(requestId, () => this.prepareReserved(requestId, opts));
  }

  private async prepareReserved(requestId: string, opts: { actor?: string }): Promise<LocalPrepared<PreflightRun>> {
    const opened = await this.open(await this.fix(requestId), "local", opts.actor);
    const { run, runDir } = opened;
    const instructions = join(runDir, LOCAL_INSTRUCTIONS_FILE);
    const next = localNext(`p3 preflight ${requestId}`, run.id);
    try {
      await this.extractAttachments(run, runDir);
      await writeFileAtomic(instructions, localInstructions(this.job(opened)));
      this.log(run, { kind: "info", text: `手元のエージェントの評価を待っています（指示: ${LOCAL_INSTRUCTIONS_FILE}。取り込みは ${next.complete}）` });
      await this.ws.preflight.save(run);
    } catch (e) {
      // 渡す指示がそろわない run を待たせない（失敗にして要望を戻し、準備し直せるようにする）
      run.status = "failed";
      run.error = `手元の評価を準備できませんでした: ${redact((e as Error).message)}`;
      run.ui = withCurrent({ status: "missing", reason: "評価を始められなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      this.log(run, { kind: "error", text: run.error });
      await this.finish(run, opened.before);
      throw e;
    }
    this.ws.emit({ type: "changed", kind: "preflight", request: requestId });
    return { run, runDir, instructions, outputs: LOCAL_OUTPUTS.map((o) => join(runDir, o)), next };
  }

  /**
   * 手元のエージェントが書いた結果を取り込む。指定した run（engine: local で評価を待っているもの）の成果物だけを確かめ、通常の Preflight と
   * 同じ取り込み（評価・案・分割・根拠・画面資料）で完了にする。成果物に問題があれば何も確定せず LocalResultError（直して同じ run で
   * やり直せる）。取り込み済みなら何もせずに返す（already）
   */
  async complete(requestId: string, runId: string): Promise<{ run: PreflightRun; already: boolean }> {
    this.requireId(requestId);
    return this.reserving(requestId, () => this.completeReserved(requestId, runId));
  }

  private async completeReserved(requestId: string, runId: string): Promise<{ run: PreflightRun; already: boolean }> {
    const run = await this.localRun(requestId, runId);
    if (run.status === "completed") return { run, already: true };
    if (run.status !== "running") {
      throw new LocalRunError(`${runId} は${run.error === PREFLIGHT_CANCELLED ? "取り消し済み" : "失敗した run"}です。評価し直すなら p3 preflight ${requestId} --prepare から`);
    }
    const runDir = this.ws.preflight.runDir(requestId, runId);
    const refs = this.ws.refs();
    const problems = await localProblems(this.ws, run, runDir);
    if (problems.length) {
      run.local = { ...run.local!, rejected: (run.local?.rejected ?? 0) + 1 };
      for (const p of problems) this.log(run, { kind: "error", text: `取り込めません: ${p}` });
      await this.ws.preflight.save(run);
      throw new LocalResultError(problems);
    }
    // 画面イメージ: 原稿があるときだけ描画のコンテナを使う。描けなくても評価は残す（取り込みで不足として扱う）
    let pathMap: [string, string][] | undefined;
    let settingsError: string | undefined;
    try {
      pathMap = await this.renderOpts.pathMap();
    } catch (e) {
      settingsError = hideConfigPath(e);
    }
    await renderManuscripts(runDir, { pathMap, settingsError, log: (e) => this.log(run, e), render: this.renderOpts.render });
    await this.ingest(run, runDir, refs);
    run.status = "completed";
    await this.finalize(run, run.local!.before);
    return { run, already: false };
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
      this.log(run, { kind: "error", text: `${run.error}${opts.actor ? `（${opts.actor}）` : ""}` });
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

  /** 手元のエージェントの評価を待つ run をやめる（取り込まない。成果物のファイルは残す）。取り消し済みなら何もしない */
  async cancelLocal(requestId: string, runId: string): Promise<{ run: PreflightRun; already: boolean }> {
    this.requireId(requestId);
    const run = await this.localRun(requestId, runId);
    if (run.status === "completed") throw new LocalRunError(`${runId} は取り込み済みです（取り消せません）`);
    if (run.status === "failed") return { run, already: true };
    run.status = "failed";
    run.error = PREFLIGHT_CANCELLED;
    run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
    this.log(run, { kind: "error", text: run.error });
    await this.finalize(run, run.local!.before);
    return { run, already: false };
  }

  private async localRun(requestId: string, runId: string): Promise<PreflightRun> {
    if (!/^PF-[\w-]+$/.test(runId)) throw new NotFoundError(runId);
    this.ws.requests.require(requestId);
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run) throw new NotFoundError(`${requestId}/${runId}`);
    if (run.engine !== "local" || !run.local) throw new LocalRunError(`${runId} は手元のエージェントの run ではありません（engine: ${run.engine}）`);
    return run;
  }

  /** Preflight の記録を変える前に: 要望 ID の形（run のフォルダのパスに使う）と、データの形の版（新しければ何もせずに断る）を確かめる */
  private requireId(requestId: string) {
    if (!REQUEST_ID.test(requestId)) throw new NotFoundError(requestId);
    const st = readDataFormat(this.ws.dataDir);
    if (!st.writable) throw new DataFormatNewerError(st.effective);
  }

  private get probe(): OwnerProbe {
    return this.ownerOpts.probe ?? systemProbe;
  }

  /**
   * 同じ要望の Preflight が動いているか。先に、実行していたプロセスが終わっていると確かめられる run を中断にする
   * （recoverRequest）。このプロセスで実行中、手元のエージェントの評価を待っている、ほかのプロセス（serve・CLI）で実行中、
   * 動いているか確かめられない（以前の run・別の環境）なら、その理由。時間がたっただけでは始めない（生きている別のプロセスと重ねない）
   */
  private async busy(requestId: string): Promise<string | undefined> {
    if ([...this.active.values()].some((a) => a.run.requestId === requestId)) return `${requestId} の preflight は実行中です`;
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
      this.log(run, { kind: "error", text: run.error });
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
          this.log(run, { kind: "error", text: run.error });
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

  /** タスク化した後の要望なら PreflightClosedError（始める前に呼ぶ。メモを足す前に確かめる入口からも使う） */
  async assertOpen(requestId: string): Promise<void> {
    const reason = preflightClosedReason(this.ws.requests.require(requestId).status, await this.ws.preflight.list(requestId));
    if (reason) throw new PreflightClosedError(reason);
  }

  /** 評価対象を固定する（ディスクから読み直す）。同じ要望の Preflight が動いていれば PreflightBusyError */
  private async fix(requestId: string) {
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
    const busy = await this.busy(requestId);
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
  private async open(fixed: Awaited<ReturnType<PreflightService["fix"]>>, engine: PreflightRun["engine"], actor?: string) {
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
    if (carry.previous) this.log(run, { kind: "info", text: `前回 ${carry.previous.id} の結果を引き継ぎます` });
    if (carry.previous && carry.requestChange) {
      const m = carry.requestChange.match;
      this.log(run, {
        kind: "info",
        text: m.status === "changed"
          ? `前回の評価のあとで要望の${changedLabel(m.changed)}が変わりました。今の内容を基準に評価し、変わったことを資料として渡します`
          : `前回が何を評価したか確かめられません（${m.reason ?? "不明"}）。今の内容を基準に評価します`,
      });
    }
    else if (carry.previousSkipped) this.log(run, { kind: "info", text: `前回の結果は引き継ぎません（${carry.previousSkipped}）` });
    if (carry.notes.length) this.log(run, { kind: "info", text: `メモ ${carry.notes.length} 件を渡します: ${carry.notes.map((n) => n.id).join(", ")}` });
    if (carry.staleAnswers.size) this.log(run, { kind: "info", text: `以前の本文への回答 ${carry.staleAnswers.size} 件は渡しません: ${[...carry.staleAnswers.keys()].join(", ")}` });
    if (carry.staleNotes.length) this.log(run, { kind: "info", text: `以前の本文へのメモ ${carry.staleNotes.length} 件は渡しません: ${carry.staleNotes.map((n) => n.id).join(", ")}` });
    if (run.attachments) this.log(run, { kind: "info", text: `添付 ${run.attachments.length} 件を固定して渡します: ${run.attachments.map((a) => `${a.id}（${a.name}）`).join(", ")}` });
    for (const n of carry.invalidNotes) this.log(run, { kind: "error", text: `読めないメモを除きました: ${n.file}（${n.error}）` });
    for (const s of run.scope ?? []) if (s.status !== "ok") this.log(run, { kind: "info", text: `見ていない参照先: ${s.name}（${s.reason}）` });
    if (refs.length && !refs.some((r) => r.status === "ok")) {
      this.log(run, { kind: "info", text: "読める参照先がありません。要望と P3 のデータだけで評価します（コードは確かめられません）" });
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
  private job(o: Awaited<ReturnType<PreflightService["open"]>>): PreflightJob {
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

  /** 実行中の run が全部終わるまで待つ（cancel: 先に全部を取り消す）。serve を止める・登録から外れたプロジェクトを閉じる前に */
  async settle(opts: { cancel?: boolean } = {}): Promise<void> {
    const jobs = [...this.active.values()];
    if (opts.cancel) for (const j of jobs) j.abort.abort();
    await Promise.allSettled(jobs.map((j) => j.done));
  }

  private log(run: PreflightRun, e: Omit<PreflightLogEntry, "at">) {
    // トークンらしいもの（Codex のエラーが一部を見せるキーなど）は残さない
    const entry = { ...e, text: redact(e.text), at: nowIso() };
    run.log.push(entry);
    this.ws.emit({ type: "preflight-log", runId: run.id, entry });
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

  private async execute(engine: PreflightEngine, opened: Awaited<ReturnType<PreflightService["open"]>>, signal: AbortSignal) {
    const { run, runDir, refs } = opened;
    try {
      await this.extractAttachments(run, runDir);
      const outcome = await engine.run(this.job(opened), (e) => this.log(run, e), signal);
      // 書いてよい範囲の外が変更されていないか確かめる
      const stray = outcome.changed.filter((p) => !p.startsWith(`${runDir}/`));
      for (const p of stray) this.log(run, { kind: "error", text: `想定外の変更: ${this.shownPath(p, refs)}（確認して必要なら元に戻してください）` });
      await this.ingest(run, runDir, refs);
      run.status = "completed";
    } catch (e) {
      run.status = "failed";
      run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      // 取消はエンジンによらず同じ言い方で残す（失敗とは分けて扱う。shared/directTask.ts）
      run.error = signal.aborted ? PREFLIGHT_CANCELLED : redact((e as Error).message);
      this.log(run, { kind: "error", text: run.error });
    } finally {
      await this.finish(run, opened.before);
    }
  }

  /**
   * 実行の終わり（execute）。終わった状態を上書きしない。記録できなくても例外にせず（受け取る人がいないので serve ごと落ちる）、
   * 実行中の一覧から外して、次の開始・中断・回復で記録し直せるように覚えておく
   */
  private async finish(run: PreflightRun, before: Request["status"] | undefined) {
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

  /** run のフォルダの成果物（評価・案・子の案・画面資料）を取り込む。評価が読めなければ例外 */
  private async ingest(run: PreflightRun, runDir: string, refs: ResolvedRef[]) {
    run.assessment = parseAssessment(await readFile(join(runDir, "assessment.json"), "utf8"), refs);
    // 読めない確認事項は評価に残し（clarificationProblems）、人が読めるよう知らせる
    for (const p of run.assessment.clarificationProblems ?? []) this.log(run, { kind: "error", text: `確認事項（clarifications）を読めません: ${p}` });
    run.drafts = await this.ws.preflight.loadDrafts(run.requestId, run.id);
    // 読めない受け入れ基準は案に残し（その案はタスク化できない）、人が直せるよう知らせる
    for (const d of run.drafts) for (const p of d.acceptanceProblems ?? []) this.log(run, { kind: "error", text: `${d.key} の受け入れ基準を読めません（案の詳細で直してください）: ${p}` });
    // 子の案（分割の run）: 確かめて、問題があれば残す（採用しない）
    const children = await this.ws.preflight.loadChildren(run.requestId, run.id);
    if (children) {
      run.children = children;
      const problems = draftProblems(run, this.ws.tasksOf(run.requestId).list().map((t) => t.id));
      if (problems.length) run.draftProblems = problems;
      for (const p of problems) this.log(run, { kind: "error", text: `子の案の問題: ${p}` });
    }
    // 画面資料: 確かめて取り込む。不正なものは除いて理由を残す（評価は消さない）。必要な画面イメージが足りなければ go を clarify に
    run.ui = applyUiShortage(run.assessment, await loadUiMaterials(runDir, run.id, [...run.drafts, ...(run.children ?? [])].map((d) => d.key)));
    for (const p of run.ui.problems) this.log(run, { kind: "error", text: `画面資料を取り込めません: ${p}` });
    if (run.ui.status === "missing") this.log(run, { kind: "info", text: `画面資料が足りません: ${run.ui.reason}` });
    run.ui = withCurrent(run.ui, run);
    if (run.ui.verdictAdjusted) this.log(run, { kind: "info", text: "必要な画面イメージが足りないので、判定を go から clarify にしました" });
  }

  /**
   * run を終える: 記録を保存し、評価中にした要望を評価済み（失敗なら元）へ戻す。
   * ファイルの run が既に終わっていれば（別のプロセスが中断にした・取り消した）、その状態を上書きしない。
   * 要望のステータスは、その run が最新（lastPreflight）のときだけ戻す（古い run の終わりで、新しい run と要望の状態を巻き戻さない）。
   * 始める前の状態（before）が分からない run は、要望のステータスを変えない
   */
  private async finalize(run: PreflightRun, before: Request["status"] | undefined) {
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

  /**
   * 画面イメージを描き直せるか（rerenderUi と同じ規則。画面・CLI・API の出し分け。ファイルは変えない）。
   * 描き直せるのは、完了していて、まだタスク化・分割の採用をしていない、その要望の最新の run で、画像が無く原稿のある画面イメージが
   * あるもの（エンジンによらない）。その要望の Preflight が実行中のときは断る
   */
  async rerenderState(requestId: string, run: PreflightRun): Promise<UiRerenderState> {
    const reason = await this.rerenderProblem(requestId, run);
    if (reason) return { ok: false, reason };
    if (run.ui?.status !== "missing") return { ok: false, reason: run.ui?.status === "not_needed" ? "画面イメージが要らない run です" : run.ui ? "画面イメージは足りています" : "画面資料の記録が無い run です" };
    const targets = await unrenderedManuscripts(this.ws.preflight.runDir(requestId, run.id));
    if (!targets.length) return { ok: false, reason: "描き直せる原稿がありません（画像の無い画面イメージに原稿がありません）" };
    return { ok: true, targets };
  }

  private async rerenderProblem(requestId: string, run: PreflightRun): Promise<string | undefined> {
    if (run.status !== "completed") return run.status === "running" ? "評価が終わっていない run です" : "完了していない run です（失敗・中断した run は描き直せません）";
    if (run.materialized?.length || run.materialization || run.adoption) return `${run.id} は${run.adoption ? "分割の採用" : "タスク化"}をした run です`;
    const req = this.ws.requests.get(requestId);
    const closed = req ? preflightClosedReason(req.status, await this.ws.preflight.list(requestId)) : undefined;
    if (closed) return closed;
    if (req?.lastPreflight !== run.id) return `最新の run ではありません（最新は ${req?.lastPreflight ?? "なし"}）`;
    if ([...this.active.values()].some((a) => a.run.requestId === requestId)) return `${requestId} の preflight は実行中です`;
    return undefined;
  }

  /**
   * 画面イメージの描き直し（評価はやり直さない）。run に残った原稿から、画像の無いものだけを描き、画面資料を読み直して、
   * 判定と確認事項を評価のファイル（assessment.json）の元の値から決め直す（描画の失敗で go から clarify にしたものは、足りれば go に戻る）。
   * 要望のステータス・評価のファイル・案・添付は変えない。描けなくても例外にせず、結果（描けた・描けなかった理由・判定）を返す。
   * 描き直せない run は RerenderRefusedError、同じ run の描き直しが別に動いていれば RerenderBusyError（何も変えない）。
   * 一時の出力に描き、保存の前に run を読み直して、その間にタスク化された・最新でなくなった run なら画像も一覧も変えない
   */
  async rerenderUi(requestId: string, runId: string | undefined, opts: { actor?: string; signal?: AbortSignal } = {}): Promise<UiRerenderResult> {
    this.requireId(requestId);
    await this.ws.requests.reload(requestId);
    const id = runId ?? this.ws.requests.require(requestId).lastPreflight;
    if (!id) throw new RerenderRefusedError(`${requestId} には Preflight の run がありません`);
    if (!/^PF-[\w-]+$/.test(id)) throw new NotFoundError(id);
    const first = await this.ws.preflight.get(requestId, id);
    if (!first) throw new NotFoundError(id);
    const state = await this.rerenderState(requestId, first);
    if (!state.ok) throw new RerenderRefusedError(state.reason);
    const runDir = this.ws.preflight.runDir(requestId, id);
    // 評価のファイルを先に読む（読めなければ何も変えずに断る）
    let original: PreflightAssessment;
    try {
      original = parseAssessment(await readFile(join(runDir, "assessment.json"), "utf8"));
    } catch (e) {
      throw new RerenderRefusedError(`評価のファイル（assessment.json）が読めないので描き直しません: ${(e as Error).message}`);
    }
    const release = await acquireRerenderLock(runDir, this.probe);
    try {
      // 記録を作った後にもう一度確かめる（待っている間に別のプロセスが描き直した・タスク化した）
      await this.ws.requests.reload(requestId);
      const run = await this.ws.preflight.get(requestId, id);
      if (!run) throw new NotFoundError(id);
      const again = await this.rerenderState(requestId, run);
      if (!again.ok) throw new RerenderRefusedError(again.reason);
      const logs: Omit<PreflightLogEntry, "at">[] = [];
      const log = (e: Omit<PreflightLogEntry, "at">) => logs.push(e);
      log({ kind: "info", text: `画面イメージの描き直しを始めます${opts.actor ? `（${opts.actor}）` : ""}: ${again.targets.join(", ")}` });
      let pathMap: [string, string][] | undefined;
      let settingsError: string | undefined;
      try {
        pathMap = await this.renderOpts.pathMap();
      } catch (e) {
        settingsError = hideConfigPath(e);
      }
      // 描くのも、読み直して確かめるのも一時の出力で行い、反映は最後の確かめの後にする
      const stage = await stageUi(runDir);
      const summary = await renderManuscripts(stage, { pathMap, settingsError, log, render: this.renderOpts.render, signal: opts.signal, retry: true });
      // 判定と確認事項は評価のファイルの元の値から決め直す（ほかの項目は取り込んだときのまま）
      const before = run.assessment?.verdict;
      const assessment: PreflightAssessment = { ...(run.assessment ?? original), verdict: original.verdict, questions: [...original.questions] };
      const loaded = await loadUiMaterials(stage, run.id, [...run.drafts, ...(run.children ?? [])].map((d) => d.key));
      const ui = withCurrent(applyUiShortage(assessment, loaded), run);
      const restored = !!run.ui?.verdictAdjusted && !ui.verdictAdjusted && assessment.verdict === "go";
      log({
        kind: summary.failed.length ? "error" : "info",
        text: `描き直しの結果: 描けた ${summary.rendered.length} 枚${summary.rendered.length ? `（${summary.rendered.join(", ")}）` : ""}${summary.failed.length ? ` / 描けなかった ${summary.failed.length} 枚（${summary.failed.map((f) => `${f.id}: ${f.error}`).join(" / ")}）` : ""}`,
      });
      for (const p of ui.problems) log({ kind: "error", text: `画面資料を取り込めません: ${p}` });
      if (ui.status === "missing") log({ kind: "info", text: `画面資料が足りません: ${ui.reason}` });
      if (restored) log({ kind: "info", text: "画面イメージが足りたので、判定を clarify から go に戻しました" });
      else if (ui.verdictAdjusted) log({ kind: "info", text: "必要な画面イメージがまだ足りないので、判定は clarify のままです" });
      else if (before !== assessment.verdict) log({ kind: "info", text: `判定: ${before ?? "なし"} → ${assessment.verdict}` });
      // 保存の直前に読み直し、タスク化された・最新でなくなった run には書かない（ほかの更新を上書きしない）
      await this.ws.requests.reload(requestId);
      const current = await this.ws.preflight.get(requestId, id);
      if (!current) throw new NotFoundError(id);
      const late = (await this.rerenderProblem(requestId, current)) ?? (await stagedProblem(runDir, summary.rendered));
      if (late) throw new RerenderRefusedError(`描き直している間に run が変わったので、結果を記録しません: ${late}`);
      current.assessment = assessment;
      current.ui = ui;
      for (const e of logs) this.log(current, e);
      await applyStaged(runDir, summary.rendered, () => this.ws.preflight.save(current));
      this.ws.emit({ type: "changed", kind: "preflight", request: requestId });
      this.ws.emit({ type: "changed", kind: "request", request: requestId });
      return { run: current, rendered: summary.rendered, failed: summary.failed, verdict: assessment.verdict, restored };
    } finally {
      // 消せずに残っても、次の描き直しが作り直す（終わった描き直しの結果は変えない）
      await unstageUi(runDir).catch(() => undefined);
      await release();
    }
  }

  /**
   * 画面資料の画像（要望 / run / 資料 ID で決める。パスは受け取らない）。取り込んだときと同じ確かめ方をもう一度してから返す。
   * 原稿（HTML）は返さない
   */
  async uiImage(requestId: string, runId: string, materialId: string): Promise<{ data: Buffer; type: string; item: NonNullable<PreflightRun["ui"]>["items"][number] }> {
    if (!/^PF-[\w-]+$/.test(runId)) throw new NotFoundError(runId);
    this.ws.requests.require(requestId);
    const run = await this.get(requestId, runId);
    const item = run?.ui?.items.find((x) => x.id === materialId);
    if (!run || !item) throw new NotFoundError(`${requestId}/${runId}/${materialId}`);
    try {
      const { data, info } = await readUiImage(join(this.ws.preflight.runDir(requestId, runId), UI_DIR), item.file);
      return { data, type: IMAGE_TYPES[info.format], item };
    } catch (e) {
      if (e instanceof UiMaterialError) throw new NotFoundError(`${materialId}（${e.message}）`);
      throw e;
    }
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
    const run = await this.get(requestId, runId);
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
  private async extractAttachments(run: PreflightRun, runDir: string) {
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
        this.log(run, {
          kind: "info",
          text: `${a.name}: シート ${x.sheets}・セル ${x.cells}・画像 ${images.length} を取り出しました${x.truncated.length ? `（打ち切り ${x.truncated.length}）` : ""}${x.unsupported.length ? `（扱っていないもの ${x.unsupported.length}）` : ""}`,
        });
      } catch (e) {
        const error = e instanceof XlsxError ? e.message : `読めません: ${(e as Error).message}`;
        a.extract = { sheets: 0, cells: 0, unknownCells: 0, images: [], truncated: [], unsupported: [], error };
        this.log(run, { kind: "error", text: `${a.name} の中身を取り出せません（未読として渡します）: ${error}` });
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
    const rerender = run.status === "completed" && run.ui?.status === "missing" ? await this.rerenderState(requestId, run) : undefined;
    return { ...run, inputMatch: await this.inputMatch(requestId, run), ...(run.status === "running" ? { liveness: this.liveness(run) } : {}), ...(rerender ? { rerender } : {}) };
  }

  /** running の run を実行しているプロセスの今の状態（画面の「中止」の出し分け。書かない）。local は待っている（waiting） */
  liveness(run: PreflightRun): RunLiveness {
    const u = this.unrecorded.get(run.id);
    if (!u && run.engine === "local") return { state: "waiting" };
    if (this.active.has(run.id)) return { state: "alive" };
    if (u) return { state: "dead", reason: `評価は終わりましたが、結果を記録できませんでした: ${u.reason}` };
    return ownerState(run.owner, this.probe);
  }

  /** タスク化の前に見せるもの: 採用する案と、評価対象が今の要望と同じか（ファイルは変えない） */
  async previewMaterialize(requestId: string, runId: string) {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run) throw new NotFoundError(runId);
    const inputMatch = await this.inputMatch(requestId, run, { fresh: true });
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
    this.requireId(requestId);
    return this.reserving(requestId, () => this.adoptReserved(requestId, runId, actor, opts));
  }

  private async adoptReserved(requestId: string, runId: string, actor: string, opts: { version?: string }): Promise<AdoptionResult> {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run || run.status !== "completed") throw new InputError("完了した preflight のみ採用できます");
    if (!run.children) throw new InputError(`${runId} は子の案の run ではありません（タスク案は p3 accept でタスク化します）`);
    if (run.adoption?.done) throw new InputError(`既に採用済みです: ${Object.values(run.adoption.reserved).join(", ")}`);
    const problems = draftProblems(run, this.ws.tasksOf(requestId).list().map((t) => t.id));
    if (problems.length) throw new InputError(`子の案に問題があるので採用しません（直すか再評価してください）: ${problems.join(" / ")}`);
    const match = await this.inputMatch(requestId, run, { fresh: true });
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
    this.requireId(requestId);
    return this.reserving(requestId, () => this.materializeReserved(requestId, runId, actor));
  }

  private async materializeReserved(requestId: string, runId: string, actor: string): Promise<MaterializeResult> {
    const run = await this.ws.preflight.get(requestId, runId);
    if (!run || run.status !== "completed") throw new InputError("完了した preflight のみタスク化できます");
    if (run.children) throw new InputError(`${runId} は子の要望の案の run です（タスクではなく子を作ります。p3 accept で採用します）`);
    const resuming = run.materialization && !run.materialization.done;
    if (!resuming && run.materialized?.length) throw new InputError(`既にタスク化済みです: ${run.materialized.join(", ")}`);
    const match = await this.inputMatch(requestId, run, { fresh: true });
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

/** 中断の依頼を見る間隔（実行しているプロセス）と、頼んだ側が止まるのを待つ時間 */
const CANCEL_POLL_MS = 1_000;
const CANCEL_WAIT_MS = 5_000;

/** 中断できない（完了した run・動いている run への確認の操作など）。何も変えていない */
export class CancelRefusedError extends Error {
  constructor(
    readonly code: "completed" | "alive" | "not_needed" | "unrecorded",
    message: string,
  ) {
    super(message);
  }
}

/** ステータスを動かすのはタスク化する前の要望だけ */
const isEarly = (s: Request["status"]) => s === "draft" || s === "preflight" || s === "reviewed";

/** Preflight を終えたときの要望のステータス（評価中にしたものだけ。成功なら評価済み、失敗なら元） */
function statusAfter(before: Request["status"], ok: boolean): Request["status"] {
  return isEarly(before) ? (ok ? "reviewed" : before === "reviewed" ? "reviewed" : "draft") : before;
}

export { LocalResultError, LocalRunError };

/**
 * 手元のエージェントの成果物を取り込む前に確かめる（問題の一覧。無ければ空）: 成果物がシンボリックリンクでない（run の外を読ませない）、
 * 評価が JSON として読める、タスク案と子の案の形（キー・題・依存・作業先・混在）
 */
async function localProblems(ws: Workspace, run: PreflightRun, runDir: string): Promise<string[]> {
  const problems = await linkProblems(runDir, [...LOCAL_OUTPUTS.filter((o) => o !== "ui/src/"), `${UI_DIR}/`, `${UI_DIR}/src`]);
  if (problems.length) return problems;
  const text = await readFile(join(runDir, "assessment.json"), "utf8").catch(() => undefined);
  if (text === undefined) problems.push("assessment.json がありません");
  else {
    try {
      const a = parseAssessment(text);
      for (const p of a.clarificationProblems ?? []) problems.push(`assessment.json の clarifications: ${p}`);
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  const drafts = await ws.preflight.loadDrafts(run.requestId, run.id);
  const children = await ws.preflight.loadChildren(run.requestId, run.id);
  if (children) problems.push(...draftProblems({ drafts, children }, ws.tasksOf(run.requestId).list().map((t) => t.id)));
  const keys = drafts.map((d) => d.key);
  for (const k of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) problems.push(`タスク案のキーが重なっています: ${k}`);
  for (const d of drafts) {
    if (!/^D\d+$/.test(d.key)) problems.push(`タスク案のキーの形が違います: ${d.key}（D1, D2, ...）`);
    if (!d.title.trim()) problems.push(`${d.key}: 題がありません`);
    for (const dep of d.dependsOn) {
      if (dep === d.key) problems.push(`${d.key}: 自分に依存しています`);
      else if (!keys.includes(dep)) problems.push(`${d.key}: 依存先の ${dep} というタスク案はありません`);
    }
    const repo = repoTargetProblem(d.repo, ws.project);
    if (repo) problems.push(`${d.key}: ${repo}`);
    for (const p of d.acceptanceProblems ?? []) problems.push(`${d.key}: ${p}`);
  }
  return problems;
}

/** 案の基準に、作業先に当てはまる品質基準を足す（同じ品質 ID は二重に足さない。上限を超えれば断る） */
function withQuality(state: ReturnType<typeof criteriaForTask>, config: QualityConfig | undefined, repo: string | null) {
  if (!config) return state;
  const add = qualityCriteria(config, repo).filter((c) => !(state.acceptanceCriteria ?? []).some((x) => x.quality?.id === c.quality.id));
  if (!add.length) return state;
  return applyAcceptanceOps(state, add.map((c) => ({ op: "add" as const, text: c.text, quality: c.quality })), { now: new Date().toISOString() });
}

/** 固定した添付の画像を、現状（添付）の画面資料として足す（対象のタスク案は無し） */
function withCurrent(ui: NonNullable<PreflightRun["ui"]>, run: PreflightRun): NonNullable<PreflightRun["ui"]> {
  const current = (run.attachments ?? [])
    .filter((a) => a.format !== "xlsx" && a.path.startsWith(`${UI_DIR}/`))
    .map((a) => ({
      id: a.id,
      kind: "current" as const,
      file: a.path.slice(UI_DIR.length + 1),
      format: a.format as "png" | "jpeg",
      width: a.width ?? 0,
      height: a.height ?? 0,
      bytes: a.bytes,
      title: a.description ?? a.name,
      source: `添付 ${a.name}${a.source ? `（${a.source}）` : ""}`,
      drafts: [],
      assumptions: [],
      run: run.id,
    }));
  const spec = (run.attachments ?? []).flatMap((a) =>
    (a.extract?.images ?? []).map((img) => ({
      id: img.id,
      kind: "spec" as const,
      file: img.file,
      format: img.format,
      width: img.width,
      height: img.height,
      bytes: img.bytes,
      title: `${a.name} のシート「${img.sheet}」${img.anchor} の画像`,
      source: `添付 ${a.name} / シート「${img.sheet}」${img.anchor}`,
      drafts: [],
      assumptions: [],
      run: run.id,
    })),
  );
  const added = [...current, ...spec];
  return added.length ? { ...ui, items: [...ui.items.filter((m) => m.kind === "proposal"), ...added] } : ui;
}

function clampScore(v: unknown) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}

const strs = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/** LLM の出力は形が揺れるので、厳密に弾かず正規化する */
/**
 * evidence を取り込む。verified は、読めた参照先・その中の相対パス・あるファイルを指すときだけ認める
 * （refs を渡したとき。ほかは assumed に直して理由を note に書く）。項目は消さない
 */
export function parseEvidence(v: unknown, refs?: readonly ResolvedRef[]): Evidence[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const text = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : undefined);
  return v
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e) => {
      const ev: Evidence = { claim: text(e.claim) ?? "（判断の説明がありません）", kind: e.kind === "verified" ? "verified" : "assumed" };
      for (const k of ["repo", "file", "location", "commit"] as const) if (text(e[k])) ev[k] = text(e[k]);
      if (ev.kind !== "verified" || !refs) return ev;
      const problem = verifiedProblem(ev, refs);
      return problem ? { ...ev, kind: "assumed" as const, note: problem } : ev;
    });
}

function verifiedProblem(ev: Evidence, refs: readonly ResolvedRef[]): string | undefined {
  if (!ev.repo || !ev.file) return "参照先とファイルが書かれていないので、確かめた根拠として扱いません";
  const ref = refs.find((r) => r.name === ev.repo);
  if (!ref) return `参照先「${ev.repo}」は登録されていません`;
  if (ref.status !== "ok" || !ref.local) return `参照先 ${ev.repo} はこの評価で見ていません`;
  const file = ev.file.replace(/^(\.\/)+/, "");
  if (file.startsWith("/") || file.split("/").includes("..")) return "参照先の中の相対パスではありません";
  if (!existsSync(join(ref.local, file))) return `${ev.repo}:${file} がありません`;
  return undefined;
}

/**
 * 構造化した確認事項を読む（壊れた項目は黙って捨てず clarificationProblems に理由を残す）。この読み取りは Codex・手元のエージェントで
 * 共通だが、確定の規則はエンジンで違う: Codex の取り込み（ingest）は理由をログにも残して取り込み、手元のエージェント（localProblems）は
 * 直すまで確定を断る
 */
function clarificationsOf(v: unknown): Pick<PreflightAssessment, "clarifications" | "clarificationProblems"> {
  const { clarifications, problems } = readClarifications(v);
  return { ...(clarifications ? { clarifications } : {}), ...(problems ? { clarificationProblems: problems } : {}) };
}

export function parseAssessment(text: string, refs?: readonly ResolvedRef[]): PreflightAssessment {
  let a: Record<string, any>;
  try {
    a = JSON.parse(text);
  } catch (e) {
    throw new Error(`assessment.json が JSON として読めません: ${(e as Error).message}`);
  }
  const verdict = ["go", "clarify", "no_go"].includes(a.verdict) ? a.verdict : "clarify";
  return {
    summary: String(a.summary ?? ""),
    verdict,
    validity: { score: clampScore(a.validity?.score), reasons: strs(a.validity?.reasons) },
    feasibility: { score: clampScore(a.feasibility?.score), reasons: strs(a.feasibility?.reasons) },
    risks: strs(a.risks),
    questions: strs(a.questions),
    ...clarificationsOf(a.clarifications),
    areas: strs(a.areas),
    ...(Array.isArray(a.evidence) ? { evidence: parseEvidence(a.evidence, refs) } : {}),
    ...(parseSplit(a.split) ? { split: parseSplit(a.split) } : {}),
  };
}

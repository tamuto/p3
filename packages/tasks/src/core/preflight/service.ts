import type { AcceptanceCriterion } from "../../features/requirements/shared/acceptance.ts";
import type { PreflightRun, ProposedChild, ProposedTask } from "../../shared/types.ts";
import type { Workspace } from "../store/workspace.ts";
import { DraftOps } from "./draftOps.ts";
import type { PreflightEngine } from "./engine.ts";
import { PreflightInputs } from "./inputs.ts";
import { LocalRuns } from "./localRuns.ts";
import type { OwnerProbe } from "./owner.ts";
import { PreflightRerender, type RenderOptions } from "./rerender.ts";
import { PreflightRuns, type DefaultEngine } from "./runs.ts";

export {
  CancelRefusedError,
  ChildConflictError,
  ChildDraftsChangedError,
  DraftConflictError,
  LocalResultError,
  LocalRunError,
  PreflightBusyError,
  PreflightClosedError,
  PulseInputError,
  RerenderBusyError,
  RerenderRefusedError,
} from "./errors.ts";
export { parseAssessment, parseEvidence } from "./ingest.ts";

/**
 * Preflight の入口。処理は持たず、次へ渡すだけ（動きの説明は渡し先にある）:
 *   runs.ts      実行の開始・終わり・中断・回復（実行中の一覧と要望ごとの予約を持つのはここだけ）
 *   localRuns.ts 手元のエージェントの評価
 *   inputs.ts    入力の固定（評価対象・引き継ぎ・メモ・添付）
 *   ingest.ts    成果物の取り込み
 *   rerender.ts  画面イメージの描き直し
 *   draftOps.ts  案の編集・タスク化・子の採用
 *   errors.ts    エラーの型
 */
export class PreflightService {
  private runs: PreflightRuns;
  private local: LocalRuns;
  private inputs: PreflightInputs;
  private rerender: PreflightRerender;
  private drafts: DraftOps;

  constructor(
    private ws: Workspace,
    engines: Partial<Record<PreflightEngine["name"], PreflightEngine>>,
    defaultEngine: DefaultEngine,
    /** 手元のエージェントの取り込みで画面イメージを描くとき: パスの対応（codex.pathMap）と、テスト用の描画の差し替え */
    renderOpts: RenderOptions = { pathMap: async () => [] },
    /** 実行しているプロセスの判定（テストが差し替える。owner.ts） */
    ownerOpts: { probe?: OwnerProbe } = {},
  ) {
    this.inputs = new PreflightInputs(ws, {
      busy: (requestId) => this.runs.busy(requestId),
      get: (requestId, runId) => this.runs.get(requestId, runId),
      liveness: (run) => this.runs.liveness(run),
      rerenderState: (requestId, run) => this.rerender.rerenderState(requestId, run),
    });
    this.runs = new PreflightRuns(ws, engines, defaultEngine, ownerOpts, this.inputs, (requestId, runId) => this.local.cancelLocal(requestId, runId));
    this.local = new LocalRuns(ws, this.runs, this.inputs, renderOpts);
    this.rerender = new PreflightRerender(ws, this.runs, renderOpts);
    this.drafts = new DraftOps(ws, this.runs, this.inputs);
  }

  /** 実行中の一覧（中断のテストが見る。持つのは runs.ts） */
  protected get active() {
    return this.runs.active;
  }

  // --- エンジン・実行 ---
  /** 既定のエンジン（最後に読めた値。画面の表示用） */
  get defaultEngine(): PreflightEngine["name"] {
    return this.runs.defaultEngine;
  }
  async engineStatus() {
    return this.runs.engineStatus();
  }
  availableEngines() {
    return this.runs.availableEngines();
  }
  async list(requestId: string) {
    return this.ws.preflight.list(requestId);
  }
  async get(requestId: string, runId: string) {
    return this.runs.get(requestId, runId);
  }
  async start(requestId: string, opts: { engine?: PreflightEngine["name"]; actor?: string } = {}) {
    return this.runs.start(requestId, opts);
  }
  async cancelRun(requestId: string, runId: string, opts: { acknowledgeStopped?: boolean; actor?: string; waitMs?: number } = {}) {
    return this.runs.cancelRun(requestId, runId, opts);
  }
  async recover(opts: { log?: (m: string) => void } = {}) {
    return this.runs.recover(opts);
  }
  /** 実行中の run の完了を待つ（CLI 用）。完了後の run を返す */
  async wait(requestId: string, runId: string) {
    return this.runs.wait(requestId, runId);
  }
  cancel(runId: string) {
    this.runs.cancel(runId);
  }
  /** 実行中の run の数 */
  running(): number {
    return this.runs.running();
  }
  async settle(opts: { cancel?: boolean } = {}) {
    return this.runs.settle(opts);
  }
  async pulse(requestId: string, runId?: string) {
    return this.runs.pulse(requestId, runId);
  }
  liveness(run: PreflightRun) {
    return this.runs.liveness(run);
  }

  // --- 手元の評価 ---
  async prepare(requestId: string, opts: { actor?: string } = {}) {
    return this.local.prepare(requestId, opts);
  }
  async complete(requestId: string, runId: string) {
    return this.local.complete(requestId, runId);
  }
  async cancelLocal(requestId: string, runId: string) {
    return this.local.cancelLocal(requestId, runId);
  }

  // --- 入力 ---
  /** 次の Preflight に引き継ぐもの（画面・CLI で実行前に見せる） */
  carryover(requestId: string) {
    return this.inputs.carryover(requestId);
  }
  /** 以前の本文への回答（表示に使う） */
  staleAnswers(requestId: string) {
    return this.inputs.staleAnswers(requestId);
  }
  async addNote(requestId: string, body: string, actor?: string) {
    return this.inputs.addNote(requestId, body, actor);
  }
  /** タスク化した後の要望なら PreflightClosedError */
  async assertOpen(requestId: string) {
    return this.inputs.assertOpen(requestId);
  }
  async addAttachment(requestId: string, input: { data: Buffer; name: string; description?: string; source?: string }, actor?: string) {
    return this.inputs.addAttachment(requestId, input, actor);
  }
  async removeAttachment(requestId: string, id: string) {
    return this.inputs.removeAttachment(requestId, id);
  }
  async fixedAttachment(requestId: string, runId: string, id: string) {
    return this.inputs.fixedAttachment(requestId, runId, id);
  }
  async fixedExtract(requestId: string, runId: string, id: string) {
    return this.inputs.fixedExtract(requestId, runId, id);
  }
  async inputMatch(requestId: string, run: PreflightRun, opts: { fresh?: boolean } = {}) {
    return this.inputs.inputMatch(requestId, run, opts);
  }
  async withInputMatch(requestId: string, run: PreflightRun) {
    return this.inputs.withInputMatch(requestId, run);
  }

  // --- 画面イメージ ---
  async rerenderState(requestId: string, run: PreflightRun) {
    return this.rerender.rerenderState(requestId, run);
  }
  async rerenderUi(requestId: string, runId: string | undefined, opts: { actor?: string; signal?: AbortSignal } = {}) {
    return this.rerender.rerenderUi(requestId, runId, opts);
  }
  async uiImage(requestId: string, runId: string, materialId: string) {
    return this.rerender.uiImage(requestId, runId, materialId);
  }

  // --- 案 ---
  async updateDraft(
    requestId: string,
    runId: string,
    key: string,
    patch: Partial<Omit<ProposedTask, "acceptanceCriteria">> & { acceptanceCriteria?: { id?: string | null; text: string }[] },
    opts: { expectedTitle?: string; expectedCriteria?: AcceptanceCriterion[]; actor?: string } = {},
  ) {
    return this.drafts.updateDraft(requestId, runId, key, patch, opts);
  }
  async previewMaterialize(requestId: string, runId: string) {
    return this.drafts.previewMaterialize(requestId, runId);
  }
  async updateChild(requestId: string, runId: string, key: string, patch: Partial<Pick<ProposedChild, "title" | "description" | "include">>, opts: { expectedTitle?: string } = {}) {
    return this.drafts.updateChild(requestId, runId, key, patch, opts);
  }
  async adopt(requestId: string, runId: string, actor = "preflight", opts: { version?: string } = {}) {
    return this.drafts.adopt(requestId, runId, actor, opts);
  }
  async materialize(requestId: string, runId: string, actor = "preflight") {
    return this.drafts.materialize(requestId, runId, actor);
  }
}

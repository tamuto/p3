import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PreflightAssessment, PreflightLogEntry, PreflightRun, UiRerenderResult, UiRerenderState } from "../../shared/types.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { applyStaged, renderManuscripts, stagedProblem, stageUi, unrenderedManuscripts, unstageUi, type Renderer } from "./uiRender.ts";
import { acquireRerenderLock } from "./rerenderLock.ts";
import { hideConfigPath } from "../userConfig.ts";
import { applyUiShortage, IMAGE_TYPES, loadUiMaterials, readUiImage, UI_DIR, UiMaterialError } from "./uiMaterials.ts";
import { preflightClosedReason } from "../../shared/preflightClosed.ts";
import { RerenderRefusedError } from "./errors.ts";
import { logRun } from "./runLog.ts";
import { withCurrent, parseAssessment } from "./ingest.ts";
import type { PreflightRuns } from "./runs.ts";

/** 画面イメージの描画: パスの対応（codex.pathMap）と、テスト用の描画の差し替え */
export interface RenderOptions {
  pathMap: () => Promise<[string, string][]>;
  render?: Renderer;
}

/** 画面イメージの描き直し（描き直せるかの判定・一時の出力・確かめてからの反映）と、画像の読み出し */
export class PreflightRerender {
  constructor(
    private ws: Workspace,
    private runs: PreflightRuns,
    private renderOpts: RenderOptions,
  ) {}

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
    if (this.runs.isRunning(requestId)) return `${requestId} の preflight は実行中です`;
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
    this.runs.requireId(requestId);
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
    const release = await acquireRerenderLock(runDir, this.runs.probe);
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
      for (const e of logs) logRun(this.ws, current, e);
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
    const run = await this.runs.get(requestId, runId);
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
}

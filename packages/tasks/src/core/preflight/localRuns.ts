import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PreflightRun } from "../../shared/types.ts";
import { writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";
import { NotFoundError } from "../store/collection.ts";
import type { Workspace } from "../store/workspace.ts";
import { draftProblems } from "./split.ts";
import { redact } from "../redact.ts";
import { LOCAL_OUTPUTS, localInstructions } from "./instructions.ts";
import { LOCAL_INSTRUCTIONS_FILE, LocalResultError, LocalRunError, linkProblems, localNext, type LocalPrepared } from "../localRun.ts";
import { renderManuscripts } from "./uiRender.ts";
import { repoTargetProblem } from "../../shared/workTarget.ts";
import { hideConfigPath } from "../userConfig.ts";
import { UI_DIR } from "./uiMaterials.ts";
import { PREFLIGHT_CANCELLED } from "../../shared/directTask.ts";
import { logRun } from "./runLog.ts";
import type { PreflightInputs } from "./inputs.ts";
import { ingest, withCurrent, parseAssessment } from "./ingest.ts";
import type { PreflightRuns } from "./runs.ts";
import type { RenderOptions } from "./rerender.ts";

/** 手元の対話エージェントの評価: 準備・取り込み・取り消し（始めと終わりの記録は runs.ts） */
export class LocalRuns {
  constructor(
    private ws: Workspace,
    private runs: PreflightRuns,
    private inputs: PreflightInputs,
    private renderOpts: RenderOptions,
  ) {}

  /**
   * 手元の対話エージェント（Claude Code など）に評価を頼む準備: 評価対象・参照先・親子・添付・メモ・前回の結果を通常の Preflight と
   * 同じ方法で固定し、指示のファイル（instructions.md）を run のフォルダに書いて、評価を待つ run（engine: local・running）を残して返す。
   * モデル・Codex・Docker は使わない。取り込みは complete、やめるのは cancelLocal（別のプロセスからでもよい）
   */
  async prepare(requestId: string, opts: { actor?: string } = {}): Promise<LocalPrepared<PreflightRun>> {
    this.runs.requireId(requestId);
    return this.runs.reserving(requestId, () => this.prepareReserved(requestId, opts));
  }

  private async prepareReserved(requestId: string, opts: { actor?: string }): Promise<LocalPrepared<PreflightRun>> {
    const opened = await this.inputs.open(await this.inputs.fix(requestId), "local", opts.actor);
    const { run, runDir } = opened;
    const instructions = join(runDir, LOCAL_INSTRUCTIONS_FILE);
    const next = localNext(`p3 preflight ${requestId}`, run.id);
    try {
      await this.inputs.extractAttachments(run, runDir);
      await writeFileAtomic(instructions, localInstructions(this.inputs.job(opened)));
      logRun(this.ws, run, { kind: "info", text: `手元のエージェントの評価を待っています（指示: ${LOCAL_INSTRUCTIONS_FILE}。取り込みは ${next.complete}）` });
      await this.ws.preflight.save(run);
    } catch (e) {
      // 渡す指示がそろわない run を待たせない（失敗にして要望を戻し、準備し直せるようにする）
      run.status = "failed";
      run.error = `手元の評価を準備できませんでした: ${redact((e as Error).message)}`;
      run.ui = withCurrent({ status: "missing", reason: "評価を始められなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
      logRun(this.ws, run, { kind: "error", text: run.error });
      await this.runs.finish(run, opened.before);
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
    this.runs.requireId(requestId);
    return this.runs.reserving(requestId, () => this.completeReserved(requestId, runId));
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
      for (const p of problems) logRun(this.ws, run, { kind: "error", text: `取り込めません: ${p}` });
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
    await renderManuscripts(runDir, { pathMap, settingsError, log: (e) => logRun(this.ws, run, e), render: this.renderOpts.render });
    await ingest(this.ws, run, runDir, refs);
    run.status = "completed";
    await this.runs.finalize(run, run.local!.before);
    return { run, already: false };
  }

  /** 手元のエージェントの評価を待つ run をやめる（取り込まない。成果物のファイルは残す）。取り消し済みなら何もしない */
  async cancelLocal(requestId: string, runId: string): Promise<{ run: PreflightRun; already: boolean }> {
    this.runs.requireId(requestId);
    const run = await this.localRun(requestId, runId);
    if (run.status === "completed") throw new LocalRunError(`${runId} は取り込み済みです（取り消せません）`);
    if (run.status === "failed") return { run, already: true };
    run.status = "failed";
    run.error = PREFLIGHT_CANCELLED;
    run.ui = withCurrent({ status: "missing", reason: "評価が終わらなかったので、画面資料を取り込んでいません", targets: [], items: [], problems: [] }, run);
    logRun(this.ws, run, { kind: "error", text: run.error });
    await this.runs.finalize(run, run.local!.before);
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
}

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

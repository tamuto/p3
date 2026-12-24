import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PreflightAssessment, PreflightRun, Evidence } from "../../shared/types.ts";
import { readClarifications } from "../../features/requirements/shared/clarify.ts";
import type { Workspace } from "../store/workspace.ts";
import { draftProblems, parseSplit } from "./split.ts";
import type { ResolvedRef } from "../repoRefs.ts";
import { applyUiShortage, loadUiMaterials, UI_DIR } from "./uiMaterials.ts";
import { logRun } from "./runLog.ts";

/** run のフォルダの成果物（評価・案・子の案・画面資料）を取り込む。評価が読めなければ例外 */
export async function ingest(ws: Workspace, run: PreflightRun, runDir: string, refs: ResolvedRef[]) {
  run.assessment = parseAssessment(await readFile(join(runDir, "assessment.json"), "utf8"), refs);
  // 読めない確認事項は評価に残し（clarificationProblems）、人が読めるよう知らせる
  for (const p of run.assessment.clarificationProblems ?? []) logRun(ws, run, { kind: "error", text: `確認事項（clarifications）を読めません: ${p}` });
  run.drafts = await ws.preflight.loadDrafts(run.requestId, run.id);
  // 読めない受け入れ基準は案に残し（その案はタスク化できない）、人が直せるよう知らせる
  for (const d of run.drafts) for (const p of d.acceptanceProblems ?? []) logRun(ws, run, { kind: "error", text: `${d.key} の受け入れ基準を読めません（案の詳細で直してください）: ${p}` });
  // 子の案（分割の run）: 確かめて、問題があれば残す（採用しない）
  const children = await ws.preflight.loadChildren(run.requestId, run.id);
  if (children) {
    run.children = children;
    const problems = draftProblems(run, ws.tasksOf(run.requestId).list().map((t) => t.id));
    if (problems.length) run.draftProblems = problems;
    for (const p of problems) logRun(ws, run, { kind: "error", text: `子の案の問題: ${p}` });
  }
  // 画面資料: 確かめて取り込む。不正なものは除いて理由を残す（評価は消さない）。必要な画面イメージが足りなければ go を clarify に
  run.ui = applyUiShortage(run.assessment, await loadUiMaterials(runDir, run.id, [...run.drafts, ...(run.children ?? [])].map((d) => d.key)));
  for (const p of run.ui.problems) logRun(ws, run, { kind: "error", text: `画面資料を取り込めません: ${p}` });
  if (run.ui.status === "missing") logRun(ws, run, { kind: "info", text: `画面資料が足りません: ${run.ui.reason}` });
  run.ui = withCurrent(run.ui, run);
  if (run.ui.verdictAdjusted) logRun(ws, run, { kind: "info", text: "必要な画面イメージが足りないので、判定を go から clarify にしました" });
}

/** 固定した添付の画像を、現状（添付）の画面資料として足す（対象のタスク案は無し） */
export function withCurrent(ui: NonNullable<PreflightRun["ui"]>, run: PreflightRun): NonNullable<PreflightRun["ui"]> {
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

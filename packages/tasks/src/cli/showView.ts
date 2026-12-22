import { ANSWER_STATE_LABEL, requestRequirementView, type RequestRequirementView, type StaleAnswers } from "../features/requirements/shared/clarify.ts";
import { absRef, parseRef } from "../shared/refs.ts";
import type { Request, Task } from "../shared/types.ts";
import { acceptanceStatus, basisDetail, basisLabel, MET_BASIS_KINDS, EVIDENCE_BASIS_LABEL, evidenceBasisOf, type AcceptanceEvidence, type CriterionState } from "../features/requirements/shared/acceptance.ts";
import { blockWarnings } from "../shared/taskBlock.ts";
import { REWORK_CAUSE_LABEL, reworkLine } from "../features/records/shared/reworkHistory.ts";
import type { P3Context } from "../core/context.ts";
import { table } from "./format.ts";
import { formatIntegration, integrationOf, taskWork } from "../core/workTargets.ts";
import { requestWorkstreams } from "../shared/workTarget.ts";
import type { hierarchyView } from "../core/hierarchy.ts";

/**
 * show の短い出力（--brief）と、通常の出力と共通の項目。
 *
 * 短い出力は、AI がタスクを進めるのに要るものだけにする（本文は切り詰めない）:
 *   タスク: id・ref・request・title・status・body・rev・outputs・repoOutputs・依存（relations の depends_on）・受け入れ基準と証拠
 *          + work（作業先とそのブランチ）・dependencies（依存の相手と状態）・acceptance（基準があるときだけ）
 *   要望:   id・title・status・body・rev・workstreams + branches（作業先ごとのブランチ）+ integration（基準・マイルストーン・集約ブランチ。通常の --json と同じ）+
 *          タスクの一覧（id・ref・title・status・repo）・issue + 親子（parent・ancestors・children・hierarchyIssues）
 * 省くもの: 日時・areas・labels・変更者・ファイルのパス・依存以外の関係・関係しそう（暗黙の近さ）・影響範囲。
 * JSON の項目名と階層は通常の --json と同じで、項目を省くだけ（短い出力だけの別名は作らない）。
 */

/** 依存の相手とその状態。相手が見つからない（アーカイブした・参照の誤り）ときは title・status が null（完了とは扱わない） */
export interface DependencyState {
  ref: string;
  title: string | null;
  status: string | null;
}

export function dependencyStates(ctx: P3Context, task: Task): DependencyState[] {
  return task.relations
    .filter((r) => r.type === "depends_on")
    .map((r) => {
      const ref = absRef(r.target, task.request) ?? r.target;
      const p = parseRef(ref);
      const target = p?.task ? ctx.ws.task(ref) : ctx.ws.requests.get(ref);
      return { ref, title: target?.title ?? null, status: target?.status ?? null };
    });
}

/** タスクの詳細で共通に出す項目（通常・短い出力の両方） */
export function taskExtras(ctx: P3Context, task: Task) {
  return { dependencies: dependencyStates(ctx, task) };
}

const BRIEF_TASK_KEYS = ["id", "ref", "request", "title", "status", "body", "rev", "outputs", "relations"] as const;

const STATE_MARK: Record<CriterionState, string> = { met: "✓ 満たした", unmet: "✗ 満たせなかった", unverified: "? 未検証", missing: "・ 証拠なし", stale: "! 再確認が必要（基準を変えた後）" };

/** 停止の行（show・brief・アーカイブで共通。履歴は通常の show だけ）。停止も履歴も問題も無ければ空 */
export function formatBlock(task: Pick<Task, "status" | "block" | "blockHistory" | "blockProblems">, { history = false } = {}): string[] {
  const lines: string[] = [];
  const b = task.block;
  if (b) {
    lines.push(`⏸ 止まっています（${b.since} から${b.updatedBy ? `・${b.updatedBy}` : ""}）`, ...b.reason.split("\n").map((l) => `  ${l}`));
    if (b.decision) lines.push("  決めてほしいこと:", ...b.decision.split("\n").map((l) => `    ${l}`));
  }
  for (const w of blockWarnings(task)) lines.push(`※ ${w}`);
  if (history && task.blockHistory?.length) {
    lines.push("停止の履歴:");
    const label = { set: "付けた", update: "直した", clear: "解除した" } as const;
    for (const h of task.blockHistory) {
      lines.push(`  ${h.at}  ${label[h.action]}${h.by ? `  ${h.by}` : ""}`);
      const shown = h.after ?? h.before;
      if (shown) lines.push(`    理由: ${shown.reason.split("\n")[0]}`);
      if (h.resolution) lines.push(`    回答・解決: ${h.resolution.split("\n").join(" / ")}`);
    }
  }
  return lines;
}

/**
 * 受け入れ基準と証拠・不足の行（show・criteria で共通）。基準が無いタスクは「受け入れ基準なし」の1行（emptyLine: false なら出さない）。
 * 証拠は作業した側の申告で、人が要望を完了済にする前に読むもの
 */
export function formatAcceptance(task: Task, { emptyLine = true } = {}): string[] {
  const acc = acceptanceStatus(task);
  if (!acc) return emptyLine ? ["受け入れ基準なし"] : [];
  const kinds = MET_BASIS_KINDS.filter((k) => acc.metByBasis[k] > 0).map((k) => `${EVIDENCE_BASIS_LABEL[k]} ${acc.metByBasis[k]}`);
  const lines = [`受け入れ基準（満たした ${acc.met}/${acc.total}${kinds.length ? `。根拠: ${kinds.join("・")}` : ""}）:`];
  // 根拠の行: 結果と別に、種類（記録の無い証拠は「根拠の記録なし」）と、読んだもの・検査のコマンド・結果・対象
  const basisLines = (e: AcceptanceEvidence) => [`      根拠: ${basisLabel(e)}`, ...basisDetail(evidenceBasisOf(e).basis).map((d) => `        ${d.label}: ${d.value.split("\n").join("\n          ")}`)];
  for (const i of acc.items) {
    lines.push(`  ${i.id}  ${i.text}`, `      ${STATE_MARK[i.state]}`);
    if (i.evidence) lines.push(...basisLines(i.evidence));
    if (i.evidence?.evidence) lines.push(...i.evidence.evidence.split("\n").map((l) => `      ${l}`));
    if (i.state === "stale" && i.evidence) lines.push(`      （記録したときの基準: ${i.evidence.criterionText}）`);
  }
  for (const e of acc.orphans)
    lines.push(`  ${e.criterionId}  （基準は消されています: ${e.criterionText}）`, `      ${STATE_MARK[e.result]}`, ...basisLines(e), ...(e.evidence ? e.evidence.split("\n").map((l) => `      ${l}`) : []));
  if (acc.shortfalls.length) lines.push("不足:", ...acc.shortfalls.map((s) => `  - ${s}`));
  return lines;
}

export function briefTask(ctx: P3Context, task: Task) {
  const item = Object.fromEntries(BRIEF_TASK_KEYS.map((k) => [k, task[k]])) as unknown as Pick<Task, (typeof BRIEF_TASK_KEYS)[number]> & Pick<Task, "repoOutputs" | "record" | "acceptanceCriteria" | "acceptanceEvidence" | "acceptanceProblems" | "block" | "blockProblems">;
  item.relations = task.relations.filter((r) => r.type === "depends_on");
  if (task.repoOutputs?.length) item.repoOutputs = task.repoOutputs;
  // 変更の記録（完了したタスク）。経緯を知るために読む
  if (task.record) item.record = task.record;
  // 受け入れ基準と証拠（着手時に読み、完了時に項目ごとの証拠を残す）
  if (task.acceptanceCriteria?.length) item.acceptanceCriteria = task.acceptanceCriteria;
  if (task.acceptanceEvidence?.length) item.acceptanceEvidence = task.acceptanceEvidence;
  if (task.acceptanceProblems?.length) item.acceptanceProblems = task.acceptanceProblems;
  // 停止の今の値と読み取りの問題（履歴は省く）
  if (task.block) item.block = task.block;
  if (task.blockProblems?.length) item.blockProblems = task.blockProblems;
  // 着手先: 作業先のリポジトリとそのブランチ（作業先なしは repo: null）
  // 基準・証拠の状態（基準なしのタスクでは省く）
  const acceptance = acceptanceStatus(task);
  return { item, work: taskWork(ctx.ws, task), ...taskExtras(ctx, task), ...(acceptance ? { acceptance } : {}) };
}

/** 手戻りの履歴（完了からの再開）の行 */
export function formatRework(t: Pick<Task, "reworkHistory" | "reworkProblems">): string[] {
  return [
    "手戻りの履歴（完了からの再開）:",
    ...(t.reworkHistory ?? []).map((e) => `  ${reworkLine(e)}  ${REWORK_CAUSE_LABEL[e.cause]}  ${e.at}  ${e.by ?? "（主体なし）"}  rev ${e.rev}`),
    ...(t.reworkProblems ?? []).map((p) => `  ※読めない: ${p}（ファイルの reworkHistory を直すまで新しい履歴は足しません）`),
  ];
}

export function formatBriefTask(view: ReturnType<typeof briefTask>): string {
  const { item, work, dependencies } = view;
  const short = (ref: string) => (ref.startsWith(`${item.request}/`) ? ref.slice(item.request.length + 1) : ref);
  const lines = [`${item.ref}  ${item.title}`, `  status  ${item.status}  rev ${item.rev}`];
  lines.push(...formatBlock(item));
  lines.push(
    `  作業先  ${work.repo ? `${work.repo}${work.branch ? `  branch ${work.branch}` : "（ブランチなし）"}${work.registered ? "" : `  ※このマシンのパスが未登録（p3 repo path ${work.repo} <パス>）`}` : "なし"}`,
  );
  if (dependencies.length) {
    lines.push(`  依存    ${dependencies.map((d) => `${short(d.ref)} ${d.status ?? "（状態不明）"}`).join(" / ")}`);
  }
  for (const o of item.outputs) lines.push(`  成果物  ${o}`);
  for (const o of item.repoOutputs ?? []) lines.push(`  成果物  ${o.repo}: ${o.output}`);
  if (item.body.trim()) lines.push("", item.body.trim());
  if (item.record) lines.push("", "## 変更の記録", item.record);
  lines.push("", ...formatAcceptance(item as Task));
  return lines.join("\n");
}

/** stale: 以前の本文への回答（PreflightService.staleAnswers） */
export function briefRequest(ctx: P3Context, r: Request, issue: string | undefined, stale?: StaleAnswers) {
  const item: Pick<Request, "id" | "title" | "status" | "parent" | "body" | "rev" | "workstreams"> = {
    id: r.id,
    title: r.title,
    status: r.status,
    ...(r.parent ? { parent: r.parent } : {}),
    body: r.body,
    rev: r.rev,
    ...(r.workstreams ? { workstreams: r.workstreams } : {}),
  };
  const branches = requestWorkstreams(r);
  const tasks = ctx.ws
    .tasksOf(r.id)
    .list()
    .map((t) => ({ id: t.id, ref: t.ref, title: t.title, status: t.status, repo: t.repo, ...(t.block ? { blocked: true } : {}) }));
  // 確認事項への回答（回答・読めない値があるときだけ）
  const req = requestRequirementView(r, stale);
  const requirement = req.answers.length || req.problems.length ? req : undefined;
  return { item, branches, integration: integrationOf(ctx.ws, r), tasks, ...(issue ? { issue } : {}), ...(requirement ? { requirement } : {}) };
}

/** 要望の確認事項への回答（p3 clarify・p3 show で使う） */
export function formatRequirement(v: RequestRequirementView): string[] {
  const lines = ["確認事項への回答:"];
  for (const a of v.answers) {
    lines.push(`  ${a.run}/${a.question}  [${ANSWER_STATE_LABEL[a.state]}]  ${a.copy.question}`, `    回答${a.by || a.on ? `（${[a.by, a.on].filter(Boolean).join("・")}）` : ""}: ${a.answer.split("\n").join("\n          ")}`);
    if (a.staleReason) lines.push(`    ※ ${a.staleReason}`);
  }
  for (const p of v.problems) lines.push(`  ※読めない: ${p}（request.md を直してください）`);
  return lines;
}

/** 親子の行（祖先と直下の子。無ければ何も出さない） */
export function formatFamily(f: Awaited<ReturnType<typeof hierarchyView>>): string[] {
  return [
    ...(f.ancestors.length ? [`  親      ${f.ancestors.map((a) => `${a.id} ${a.title}`).join(" > ")}`] : []),
    ...(f.children.length
      ? ["", `子の要望 (${f.children.length}、表示順。実行の順ではない):`, table(f.children.map((c) => [`  ${c.id}`, c.status, `${c.tasks.done}/${c.tasks.total}`, c.title]))]
      : []),
  ];
}

export function formatBriefRequest(view: ReturnType<typeof briefRequest> & Partial<Awaited<ReturnType<typeof hierarchyView>>>): string {
  const { item, branches, tasks, issue } = view;
  const family = view.ancestors && view.children && view.hierarchyIssues ? (view as Awaited<ReturnType<typeof hierarchyView>>) : undefined;
  const names = Object.keys(branches);
  // ブランチは作業先ごと
  const branchLine = "";
  return [
    issue ? `※ ${issue}` : "",
    ...(family?.hierarchyIssues.map((i) => `※ ${i.message}`) ?? []),
    `${item.id}  ${item.title}`,
    `  status  ${item.status}  rev ${item.rev}${branchLine}`,
    ...(branchLine ? [] : names.map((n) => `  branch  ${n}: ${branches[n].branch}`)),
    ...formatIntegration(view.integration),
    ...(family ? formatFamily(family) : []),
    item.body.trim() ? `\n${item.body.trim()}` : "",
    ...(view.requirement ? ["", ...formatRequirement(view.requirement)] : []),
    "",
    `タスク (${tasks.length}):`,
    table(tasks.map((t) => [`  ${t.id}`, t.status, t.repo ?? "（作業先なし）", `${t.title}${t.blocked ? "  ⏸停止" : ""}`])) || "  （なし）",
  ]
    .filter((l, i) => l !== "" || i > 1)
    .join("\n");
}

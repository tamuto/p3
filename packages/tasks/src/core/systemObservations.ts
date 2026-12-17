import { MetricStore } from "@infodb/p3-observer/core/metricStore.ts";
import { CRITERIA_STATES, type SystemKey } from "@infodb/p3-observer/shared/metric.ts";
import { acceptanceChanged, acceptanceStatus } from "../features/requirements/shared/acceptance.ts";
import type { PreflightRun, Request, Task } from "../shared/types.ts";
import type { P3Context } from "./context.ts";

/** 記録に要るのはデータのフォルダ（Workspace）だけ（Preflight のサービスからも呼ぶ） */
type Ctx = Pick<P3Context, "ws">;

/**
 * 観測のシステムの項目（docs/architecture.md「p3-observer」）。要望・タスクの状態が変わったその場で、tasks が観測に値を書く
 * （CLI は serve を通さずファイルに直接書くので、取りこぼさずに記録できるのは操作のその場だけ）。比べるのは書く直前に読み直した値と書いた後の値。
 *   要望が初めて対応済・完了済になった → 作成からの時間（それぞれの項目に、要望ごとに1回だけ）
 *   直下のタスクが初めて作業中になった → 着手待ち（作成から。要望ごとに1回だけ。observeWorkStart）
 *   要望が対応済になった → AI 作業（初回は最初の着手から、手戻りは進行中に戻ってから。期間ごとに1件。起点が無ければ記録しない）
 *   タスクが完了になった（完了で作った・未完了から完了にした）→ 受け入れ基準の不足の状態（未達・未検証・証拠なし・古い証拠）ごとの数と、
 *     満たした割合（%。満たした ÷ 基準の数）（それぞれの項目に。基準の無いタスクは記録しない）
 *   完了のまま基準・証拠を直して、その数か割合が変わった → 同じ 5 項目を追記する（集計はタスクごとの最新。metric.ts の latestPerTarget）
 *   タスクを完了から戻した → 手戻り 1
 *   タスク案からタスク化した（タスク化が終わった）→ その評価の妥当性のスコアと、タスク案の採用率（作った案 ÷ 案の数。%）
 *     （それぞれ要望ごとに1回。observeMaterialize。分割の採用では呼ばない。評価・案が無ければ記録しない）
 *   要望が対応済になった → 案に無かったタスクの数（今のタスクのうち、タスク化で案から作ったもの以外。対応済になるたびに追記し、
 *     集計は要望ごとに最新。タスク案からタスク化していない要望・作った対応表の無い以前の記録では記録しない。unplannedTasks）
 * 記録に失敗しても操作は止めず、記録できなかったこと（項目・対象・理由）を返す（CLI は標準エラーと --json の結果、API は結果の observationSkipped）
 */
type Pending = { key: SystemKey; target: string; milestone?: string; once?: boolean; at?: string; value: () => number | undefined | Promise<number | undefined> };

export async function observeTask(ctx: Ctx, before: Task | undefined, after: Task, actor?: string): Promise<string[]> {
  const was = before?.status === "done";
  const now = after.status === "done";
  if (was === now && !(now && before && acceptanceChanged(before, after))) return [];
  const milestone = ctx.ws.requests.get(after.request)?.milestone;
  if (!now) return record(ctx, [{ key: "p3.task.rework", target: after.ref, milestone, value: () => 1 }], actor);
  const counts = criteriaCounts(after);
  // 完了のままの直し: 数と割合がどれも同じなら足さない（直す前の値が読めなければ足す）
  if (was && before && !after.acceptanceProblems?.length && sameCounts(before, counts())) return [];
  const pending: Pending[] = CRITERIA_STATES.map((state) => ({ key: `p3.task.criteria.${state}` as const, target: after.ref, milestone, value: () => counts()?.[state] }));
  return record(ctx, [...pending, { key: "p3.task.criteria.met_rate", target: after.ref, milestone, value: () => counts()?.rate }], actor);
}

export async function observeRequest(ctx: Ctx, before: Request, after: Request, actor?: string): Promise<string[]> {
  if (before.status === after.status) return [];
  const lead = (key: SystemKey): Pending => ({ key, target: after.id, milestone: after.milestone, once: true, value: () => hours(after.createdAt) });
  // AI 作業の起点: 進行中に戻った最後の日時（手戻り）か、最初の着手。完了済は人の確認なので数えない
  const start = after.reworkStartedAt ?? after.workStartedAt;
  const work: Pending[] = after.status === "resolved" && start ? [{ key: "p3.request.ai_work", target: after.id, milestone: after.milestone, at: after.updatedAt, value: () => hours(start, after.updatedAt) }] : [];
  const unplanned: Pending[] = after.status === "resolved" ? [{ key: "p3.request.unplanned_tasks", target: after.id, milestone: after.milestone, at: after.updatedAt, value: () => unplannedTasks(ctx, after.id) }] : [];
  return record(ctx, [...(after.status === "resolved" ? [lead("p3.request.lead_time_resolved"), ...work, ...unplanned] : []), ...(after.status === "done" ? [lead("p3.request.lead_time_done")] : [])], actor);
}

/** 要望に最初の着手の日時が付いたとき、作成からの着手待ちを記録する（要望ごとに1回） */
export async function observeWorkStart(ctx: Ctx, r: Request, actor?: string): Promise<string[]> {
  const at = r.workStartedAt;
  return at ? record(ctx, [{ key: "p3.request.wait_to_start", target: r.id, milestone: r.milestone, once: true, at, value: () => hours(r.createdAt, at) }], actor) : [];
}

/**
 * タスク案からのタスク化が終わったとき（materialize で done を保存した後）、その評価の妥当性のスコアと採用率を記録する（要望ごとに1回）。
 * 採用率は作った案（materialization.created）÷ run の案の数を % で小数 2 桁。評価が無ければ点を、案が無ければ割合を記録しない
 */
export async function observeMaterialize(ctx: Ctx, run: PreflightRun, actor?: string): Promise<string[]> {
  if (!run.materialization?.done) return [];
  const target = run.requestId;
  const milestone = ctx.ws.requests.get(target)?.milestone;
  const created = Object.keys(run.materialization.created).length;
  return record(
    ctx,
    [
      { key: "p3.request.validity_score", target, milestone, once: true, value: () => run.assessment?.validity.score },
      { key: "p3.request.draft_adoption_rate", target, milestone, once: true, value: () => adoptionRate(created, run.drafts.length) },
    ],
    actor,
  );
}

/**
 * 案に無かったタスクの数: 要望の今のタスク（アーカイブしたものは含まない）のうち、タスク化で案から作ったもの（終わったタスク化の
 * materialization.created の値）以外。タスク案からのタスク化が終わった run が無い（Preflight を通さずに作った・分割の採用だけ・
 * タスク化の途中・作った対応表の無い以前の記録）なら undefined（記録しない）
 */
export async function unplannedTasks(ctx: Ctx, requestId: string): Promise<number | undefined> {
  const runs = await ctx.ws.preflight.list(requestId);
  const done = runs.filter((r) => !r.children && r.materialization?.done === true && r.materialization.created);
  if (!done.length) return undefined;
  const planned = new Set(done.flatMap((r) => Object.values(r.materialization!.created)));
  return ctx.ws.tasksOf(requestId).list().filter((t) => !planned.has(t.id)).length;
}

/** 採用率（%。小数 2 桁）。案が無ければ undefined（記録しない） */
export function adoptionRate(created: number, total: number): number | undefined {
  return total > 0 ? Math.round((created / total) * 10000) / 100 : undefined;
}

/** 基準の不足の状態ごとの数と満たした割合（% を小数 2 桁で）を返す関数。基準が無ければ undefined（記録しない）。読めなければ各項目が失敗する */
function criteriaCounts(t: Task): () => Record<(typeof CRITERIA_STATES)[number] | "rate", number> | undefined {
  return () => {
    if (t.acceptanceProblems?.length) throw new Error(`受け入れ基準・証拠が読めません（${t.acceptanceProblems.join(" / ")}）`);
    const s = acceptanceStatus(t);
    if (!s?.total) return undefined;
    const counts = Object.fromEntries(CRITERIA_STATES.map((state) => [state, s.items.filter((i) => i.state === state).length])) as Record<(typeof CRITERIA_STATES)[number], number>;
    return { ...counts, rate: Math.round((s.met / s.total) * 10000) / 100 };
  };
}

/** 直す前の数・割合が今と全部同じか（直す前が読めない・基準が無ければ違うとする。今の基準が無ければ同じとして記録しない） */
function sameCounts(before: Task, now: ReturnType<ReturnType<typeof criteriaCounts>>): boolean {
  if (!now) return true;
  if (before.acceptanceProblems?.length) return false;
  const prev = criteriaCounts(before)();
  return !!prev && (Object.keys(now) as (keyof typeof now)[]).every((k) => prev[k] === now[k]);
}

/** from から to（省くと今）までの時間（小数 2 桁） */
function hours(from: string, to?: string): number {
  const [a, b] = [Date.parse(from), to ? Date.parse(to) : Date.now()];
  if (Number.isNaN(a) || Number.isNaN(b)) throw new Error(`日時が読めません（${Number.isNaN(a) ? from : to}）`);
  return Math.round(((b - a) / 3_600_000) * 100) / 100;
}

async function record(ctx: Ctx, list: Pending[], actor?: string): Promise<string[]> {
  if (!list.length) return [];
  const store = new MetricStore(ctx.ws.dataDir);
  const skipped: string[] = [];
  for (const p of list) {
    try {
      const value = await p.value();
      if (value === undefined) continue;
      await store.recordSystem(p.key, { value, target: p.target, ...(p.milestone ? { milestone: p.milestone } : {}), ...(actor ? { by: actor } : {}), ...(p.at ? { at: p.at } : {}) }, { once: p.once });
    } catch (e) {
      skipped.push(`観測の ${p.key}（${p.target}）に記録できませんでした（操作はしました）: ${(e as Error).message}`);
    }
  }
  return skipped;
}

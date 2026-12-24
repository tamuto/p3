import { afterEach, describe, expect, it, vi } from "vitest";
import { MilestoneReviewService, ReviewRejected } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import { GenerationRejected, type Summarizer } from "../packages/tasks/src/features/releaseNotes/core/generate.ts";
import { prepareGeneration, startGeneration } from "../packages/tasks/src/features/releaseNotes/core/service.ts";
import { makeRepo, newRequest, newTask, openTestProject } from "./helpers.ts";

/** 同じマイルストーンのレビュー・要約の生成を、プロセスの中で同時に始めない（reviewRuns.ts の reserving） */

const live: { settle(opts: { cancel: boolean }): Promise<void> }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of live.splice(0)) await s.settle({ cancel: true });
});

type Op = "start" | "prepare";
const PAIRS: [Op, Op][] = [["start", "start"], ["prepare", "prepare"], ["start", "prepare"], ["prepare", "start"]];

/** 取り消されるまで終わらない頼む先 */
const endless: Summarizer = {
  ask: (_input, _log, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error))),
};

async function setup() {
  const { dataDir } = await makeRepo({ milestones: ["v1", "v2"].map((id) => ({ id, version: id, title: id, purpose: "速くする" })) });
  const ctx = await openTestProject(dataDir, undefined, { summarizer: endless });
  ctx.milestoneReview = new MilestoneReviewService(ctx.ws, { codex: endless }, { pollMs: 20 });
  live.push(ctx.milestoneReview, ctx.releaseGenerator);
  for (const milestone of ["v1", "v2"]) {
    const r = await newRequest(ctx, { title: "検索", status: "done", milestone });
    await newTask(ctx, r.id, { title: "索引", status: "done", record: "検索の索引を足した" });
  }
  const review = async (op: Op, mid = "v1") => (op === "start" ? (await ctx.milestoneReview.start(mid)).id : (await ctx.milestoneReview.prepare(mid)).run.id);
  const summary = async (op: Op, mid = "v1") => (op === "start" ? (await startGeneration(ctx, mid)).id : (await prepareGeneration(ctx, mid)).run.id);
  /** 待っている・実行中の数 */
  const reviews = async (mid = "v1") => (await ctx.ws.milestoneReviews.runIds(mid)).length;
  const summaries = async (mid = "v1") => ctx.releaseGenerator.list(mid).length + (await ctx.ws.releaseGenerations.runIds(mid)).length;
  return { ctx, review, summary, reviews, summaries };
}

/** obj の次の method を、release まで止める。reached は、そこに着いたら終わる（着く前に次を始めると、次の方が止まる） */
function hold<T extends object>(obj: T, method: keyof T & string) {
  let release!: () => void;
  let arrive!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reached = new Promise<void>((r) => (arrive = r));
  const original = (obj[method] as (...a: unknown[]) => Promise<unknown>).bind(obj);
  vi.spyOn(obj as Record<string, (...a: unknown[]) => Promise<unknown>>, method).mockImplementationOnce(async (...a) => {
    arrive();
    await gate;
    return original(...a);
  });
  return { release, reached };
}

/** 先の開始を登録の前で止め、後の開始が決着してから進める */
async function race(first: () => Promise<string>, second: () => Promise<string>, at: ReturnType<typeof hold>) {
  const a = first();
  await at.reached;
  const b = await second().then(
    (id) => ({ id }),
    (error: unknown) => ({ error }),
  );
  at.release();
  return { first: await a.catch((e: unknown) => e), second: b };
}

describe("同じマイルストーンの同時の開始", () => {
  it("レビュー: 開始・準備のどの組でも1件だけ登録し、後の方は running で断る（まだ無い run の ID は返さない）", async () => {
    for (const [x, y] of PAIRS) {
      const s = await setup();
      const r = await race(() => s.review(x), () => s.review(y), hold(s.ctx.ws.milestoneReviews, "createNew"));
      expect(r.second, `${x} → ${y}`).toMatchObject({ error: { code: "running", running: undefined, message: expect.stringContaining("v1 のレビューを始めているところです") } });
      expect((r.second as { error: unknown }).error).toBeInstanceOf(ReviewRejected);
      expect(r.first, `${x} → ${y}`).toMatch(/^MR-/);
      expect(await s.reviews()).toBe(1);
    }
  });

  it("要約の生成: 通常の生成と手元の run を合わせて1件だけ登録し、後の方は running で断る", async () => {
    for (const [x, y] of PAIRS) {
      const s = await setup();
      const at = x === "start" ? hold(s.ctx.ws.milestoneReviews, "hasHistory") : hold(s.ctx.ws.releaseGenerations, "createNew");
      const r = await race(() => s.summary(x), () => s.summary(y), at);
      expect(r.second, `${x} → ${y}`).toMatchObject({ error: { code: "running", message: expect.stringContaining("v1 の要約を始めているところです") } });
      expect((r.second as { error: unknown }).error).toBeInstanceOf(GenerationRejected);
      expect(typeof r.first, `${x} → ${y}`).toBe("string");
      expect(await s.summaries()).toBe(1);
    }
  });

  it("登録の前に失敗すれば、同じ対象を始め直せる。待っている手元の run は、これまでどおり見つけて断る", async () => {
    const s = await setup();
    const full = () => Promise.reject(new Error("ENOSPC"));
    for (const op of ["start", "prepare"] as const) {
      vi.spyOn(s.ctx.ws.milestoneReviews, "createNew").mockImplementationOnce(full);
      await expect(s.review(op)).rejects.toThrow("ENOSPC");
      vi.restoreAllMocks();
      if (op === "start") vi.spyOn(s.ctx.ws, "refs").mockImplementationOnce(() => { throw new Error("ENOSPC"); });
      else vi.spyOn(s.ctx.ws.releaseGenerations, "createNew").mockImplementationOnce(full);
      await expect(op === "start" ? s.review(op) : s.summary(op)).rejects.toThrow("ENOSPC");
      vi.restoreAllMocks();
    }
    await s.summary("start");
    await s.ctx.releaseGenerator.settle({ cancel: true });
    const run = await s.review("prepare");
    await expect(s.review("start")).rejects.toMatchObject({ code: "running", running: run });
    const other = await setup();
    await other.summary("prepare");
    await expect(other.summary("start")).rejects.toMatchObject({ code: "running", message: expect.stringContaining("手元のエージェント") });
  });

  it("別のマイルストーンと、同じマイルストーンのもう一方の機能は、登録を待たずに始められる", async () => {
    const s = await setup();
    const a = hold(s.ctx.ws.milestoneReviews, "createNew");
    const held = s.review("start");
    await a.reached;
    expect(await s.review("start", "v2")).toMatch(/^MR-/);
    await s.summary("start");
    a.release();
    await held;

    const t = await setup();
    const b = hold(t.ctx.ws.releaseGenerations, "createNew");
    const waiting = t.summary("prepare");
    await b.reached;
    await t.summary("prepare", "v2");
    expect(await t.review("start")).toMatch(/^MR-/);
    b.release();
    await waiting;
  });
});

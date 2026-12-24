import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorOutcome } from "../packages/tasks/src/core/errorOutcome.ts";
import { prepareGeneration, startGeneration } from "../packages/tasks/src/features/releaseNotes/core/service.ts";
import { ReviewRejected } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { makeRepo, newRequest, newTask, openTestProject, tempDir } from "./helpers.ts";

/** 手元のエージェントの結果を待っている run があるとき、レビューの断りに、その run の ID を添える（画面・エージェントが取り込む・やめる先を決められるように） */
const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));
afterEach(() => vi.restoreAllMocks());

async function setup() {
  const repo = await makeRepo({ milestones: ["v1", "v2"].map((id) => ({ id, version: id, title: id, purpose: "速くする" })) });
  const ctx = await openTestProject(repo.dataDir);
  for (const milestone of ["v1", "v2"]) {
    const r = await newRequest(ctx, { title: "検索", status: "done", milestone });
    await newTask(ctx, r.id, { title: "索引", status: "done", record: "検索の索引を足した" });
  }
  const post = async (path: string) => {
    const res = await apiRoutes(ctx).request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ engine: "mock" }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const counts = async () => [(await ctx.ws.milestoneReviews.runIds("v1")).length, (await ctx.ws.releaseGenerations.runIds("v1")).length, ctx.releaseGenerator.list("v1").length];
  const cli = (...args: string[]) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: tempDir("p3-config-") };
    const r = spawnSync(process.execPath, [BIN, "milestone", "review", "v1", ...args], { cwd: repo.root, encoding: "utf8", env });
    return { code: r.status, err: r.stderr };
  };
  return { ctx, post, counts, cli };
}

describe.each([
  ["レビュー", "p3 milestone review v1", async (s: Awaited<ReturnType<typeof setup>>) => (await s.ctx.milestoneReview.prepare("v1")).run.id],
  ["要約", "p3 release-notes generate v1", async (s: Awaited<ReturnType<typeof setup>>) => (await prepareGeneration(s.ctx, "v1")).run.id],
] as const)("手元の%sを待っている", (_name, cmd, prepare) => {
  it("レビューの開始・準備は 409 と待っている run の ID・案内を返し、run を増やさない。別のマイルストーンは始められる", async () => {
    const s = await setup();
    const run = await prepare(s);
    const before = await s.counts();
    const guide = [`${cmd} --complete --run ${run}`, `${cmd} --cancel --run ${run}`];
    const rejected = { status: 409, body: { code: "running", run } };

    const started = await s.post("/milestones/v1/reviews");
    expect(started).toMatchObject(rejected);
    for (const g of guide) expect(started.body.error).toContain(g);

    const e = await s.ctx.milestoneReview.prepare("v1").then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ReviewRejected);
    expect(errorOutcome(e)).toMatchObject({ exit: 3, ...rejected });
    for (const g of guide) expect((e as Error).message).toContain(g);

    for (const args of [["--engine", "mock"], ["--prepare"]]) {
      const r = s.cli(...args);
      expect([r.code, r.err], args.join(" ")).toEqual([3, expect.stringContaining(guide[0])]);
    }
    expect(await s.counts()).toEqual(before);
    expect((await s.post("/milestones/v2/reviews")).status).toBe(202);
    await s.ctx.milestoneReview.settle();
  });

  it("要約の生成・準備は、今までどおり案内だけを返す（応答に run は足さない）", async () => {
    const s = await setup();
    const run = await prepare(s);
    for (const start of [() => startGeneration(s.ctx, "v1"), () => prepareGeneration(s.ctx, "v1")]) {
      await expect(start()).rejects.toMatchObject({ code: "running", message: expect.stringContaining(`${cmd} --complete --run ${run}`) });
    }
    const r = await s.post("/release-notes/v1/generate");
    expect(r.status).toBe(409);
    expect(r.body.error).toContain(run);
    expect(r.body).not.toHaveProperty("run");
  });
});

it("ID がまだ無い開始の途中なら、409 の本文に run を入れない", async () => {
  const { ctx, post } = await setup();
  const store = ctx.ws.milestoneReviews;
  const original = store.createNew.bind(store);
  let [arrive, release] = [() => {}, () => {}];
  const reached = new Promise<void>((r) => (arrive = r));
  const gate = new Promise<void>((r) => (release = r));
  vi.spyOn(store, "createNew").mockImplementationOnce(async (...a) => {
    arrive();
    await gate;
    return original(...a);
  });
  const first = post("/milestones/v1/reviews");
  await reached;
  const second = await post("/milestones/v1/reviews");
  release();
  expect(second).toMatchObject({ status: 409, body: { code: "running", error: expect.stringContaining("始めているところです") } });
  expect(second.body).not.toHaveProperty("run");
  expect((await first).status).toBe(202);
  await ctx.milestoneReview.settle();
});

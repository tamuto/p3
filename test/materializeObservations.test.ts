import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MetricStore } from "../packages/observer/src/core/metricStore.ts";
import type { SystemKey } from "../packages/observer/src/shared/metric.ts";
import type { PreflightEngine } from "../packages/tasks/src/core/preflight/engine.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { PreflightService } from "../packages/tasks/src/core/preflight/service.ts";
import { adoptionRate, observeMaterialize, unplannedTasks } from "../packages/tasks/src/core/systemObservations.ts";
import { archiveTask, createTask, updateRequest, updateTask } from "../packages/tasks/src/core/requestOps.ts";
import { stringifyFrontmatter } from "../packages/tasks/src/core/store/frontmatter.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { initialized, p3 } from "./cliHelpers.ts";
import { makeProject, newRequest } from "./helpers.ts";

/**
 * タスク化（タスク案から）のときの観測: 採用した評価の妥当性のスコアと、タスク案の採用率を要望ごとに1回（要望 261218-dhef1）。
 * 分割の採用・案の無い run では記録しない。記録できなくてもタスク化はして、結果で知らせる
 */

/** mock の評価の妥当性のスコアを差し替えるエンジン（score() をその回の値にする） */
function scoredEngine(score: () => number): PreflightEngine {
  const mock = new MockEngine({ delay: 0 });
  return {
    name: "mock",
    status: () => mock.status(),
    async run(job, log, signal) {
      const out = await mock.run(job, log, signal);
      const file = join(job.runDir, "assessment.json");
      const a = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...a, verdict: "go", validity: { ...a.validity, score: score() } }));
      return out;
    },
  };
}

async function setup(body = "- 送信基盤\n- 設定画面\n- 再送") {
  const p = await makeProject({ milestones: [{ id: "v1", version: "v1", title: "v1" }] });
  let score = 50;
  const service = new PreflightService(p.ctx.ws, { mock: scoredEngine(() => score) }, "mock");
  const r = await newRequest(p.ctx, { title: "通知", milestone: "v1", status: "draft", body });
  const run = async (s: number) => {
    score = s;
    return (await service.wait(r.id, (await service.start(r.id)).id))!;
  };
  const values = async (key: SystemKey) => (await new MetricStore(p.dataDir).get(key)).values.map((v) => ({ value: v.value, target: v.target, milestone: v.milestone, by: v.by }));
  return { ...p, service, rid: r.id, run, values };
}

const breakValues = (dataDir: string, key: SystemKey) => {
  mkdirSync(join(dataDir, "observer", "metrics", "values"), { recursive: true });
  writeFileSync(join(dataDir, "observer", "metrics", "values", `${key}.json`), "壊れた");
};

describe("タスク化のときの観測（妥当性・採用率）", () => {
  it("採用した評価の点（先の評価の点ではない）と、作った案 ÷ 案の数を、要望 ID とマイルストーン付きで1件ずつ", async () => {
    const { ctx, service, rid, run, values } = await setup();
    await run(50);
    const adopted = await run(82);
    expect(adopted.drafts).toHaveLength(3);
    await service.updateDraft(rid, adopted.id, "D3", { include: false });
    const r = await service.materialize(rid, adopted.id, "human:a");
    expect(r.tasks).toHaveLength(2);
    expect(r.observationSkipped).toBeUndefined();
    expect(await values("p3.request.validity_score")).toEqual([{ value: 82, target: rid, milestone: "v1", by: "human:a" }]);
    expect(await values("p3.request.draft_adoption_rate")).toEqual([{ value: 66.67, target: rid, milestone: "v1", by: "human:a" }]);
    // 同じ run のタスク化はもうできず、記録し直しても要望ごとに1件を超えない
    await expect(service.materialize(rid, adopted.id)).rejects.toThrow("既にタスク化済み");
    expect(await observeMaterialize(ctx, (await service.get(rid, adopted.id))!)).toEqual([]);
    expect(await values("p3.request.validity_score")).toHaveLength(1);
    expect(await values("p3.request.draft_adoption_rate")).toHaveLength(1);
  });

  it("タスク化の途中（終わっていない）では記録せず、やり直して終わったときに1件ずつ", async () => {
    const { ctx, service, rid, run, values } = await setup();
    const r = await run(70);
    // 途中経過だけが残った run（作った案は D1 だけ）
    const pending = { ...r, materialization: { created: {}, done: false } };
    expect(await observeMaterialize(ctx, pending)).toEqual([]);
    expect(await values("p3.request.validity_score")).toEqual([]);
    await service.materialize(rid, r.id);
    expect((await values("p3.request.validity_score")).map((v) => v.value)).toEqual([70]);
    expect((await values("p3.request.draft_adoption_rate")).map((v) => v.value)).toEqual([100]);
  });

  it("分割の採用では記録しない。案が 0 件なら採用率を記録しない（計算でも 0 で割らない）", async () => {
    expect(adoptionRate(0, 0)).toBeUndefined();
    expect(adoptionRate(1, 3)).toBe(33.33);
    const { service, rid, run, values } = await setup(Array.from({ length: 6 }, (_, i) => `- 作業${i + 1}`).join("\n"));
    const r = await run(90);
    expect(r.children?.length).toBeGreaterThan(0);
    await service.adopt(rid, r.id, "human:a");
    expect(await values("p3.request.validity_score")).toEqual([]);
    expect(await values("p3.request.draft_adoption_rate")).toEqual([]);
    // 案の無い run（記録の関数だけで確かめる。タスク化は採用した案が無いと断る）
    const none = { ...r, children: undefined, drafts: [], materialization: { created: {}, done: true } };
    const { ctx } = await setup();
    expect(await observeMaterialize(ctx, none)).toEqual([]);
    expect(await new MetricStore(ctx.ws.dataDir).get("p3.request.draft_adoption_rate").then((x) => x.values.filter((v) => v.target === rid))).toEqual([]);
  });

  it("片方の記録に失敗してもタスク化ともう片方の記録はして、API の結果に observationSkipped を返す", async () => {
    const { ctx, dataDir, service, rid, run, values } = await setup();
    const r = await run(60);
    breakValues(dataDir, "p3.request.draft_adoption_rate");
    const app = apiRoutes({ ...ctx, preflight: service });
    const res = await app.request(`/requests/${rid}/preflight/${r.id}/materialize`, { method: "POST", headers: { "x-p3-actor": "human:web" } });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { tasks: unknown[]; observationSkipped?: string[] };
    expect(body.tasks).toHaveLength(3);
    expect(body.observationSkipped).toEqual([expect.stringContaining(`観測の p3.request.draft_adoption_rate（${rid}）に記録できませんでした`)]);
    expect((await values("p3.request.validity_score")).map((v) => v.value)).toEqual([60]);
  });

  it("CLI: 手元の評価（prepare → complete）からのタスク化でも記録し、0 点も記録する。記録できなければ標準エラーと --json で知らせる", async () => {
    const { root, rid } = await initialized();
    const p = p3(root, ["preflight", rid, "--prepare", "--json"]).json() as { run: string; runDir: string };
    writeFileSync(
      join(p.runDir, "assessment.json"),
      JSON.stringify({ summary: "s", verdict: "go", validity: { score: 0, reasons: ["r"] }, feasibility: { score: 70, reasons: ["f"] }, risks: [], questions: [], areas: ["src"] }),
    );
    mkdirSync(join(p.runDir, "drafts"), { recursive: true });
    for (const k of ["D1", "D2"]) writeFileSync(join(p.runDir, "drafts", `${k}.md`), stringifyFrontmatter({ include: true, key: k, title: `作業 ${k}`, repo: null, areas: ["src"], dependsOn: [] }, "作業内容"));
    mkdirSync(join(p.runDir, "ui"), { recursive: true });
    writeFileSync(join(p.runDir, "ui", "index.json"), JSON.stringify({ needed: false, reason: "CLI だけ" }));
    expect(p3(root, ["preflight", rid, "--complete", "--run", p.run, "--json"]).code).toBe(0);
    breakValues(join(root, ".p3"), "p3.request.draft_adoption_rate");
    const acc = p3(root, ["accept", rid, "--skip", "D2", "--json"]);
    expect(acc.code, acc.err).toBe(0);
    expect(acc.err).toContain("観測の p3.request.draft_adoption_rate");
    expect(acc.json()).toMatchObject({ tasks: [{ id: "T001" }], observationSkipped: [expect.stringContaining("p3.request.draft_adoption_rate")] });
    const shown = p3(root, ["observer", "show", "p3.request.validity_score", "--json"]).json();
    expect(shown.values).toEqual([expect.objectContaining({ value: 0, target: rid })]);
  });
});

describe("対応済になったときの観測（案に無かったタスク）", () => {
  /** 3 件の案のうち 2 件をタスク化（T001・T002）し、全部完了にする */
  async function tasked() {
    const p = await setup();
    const r = await p.run(80);
    await p.service.updateDraft(p.rid, r.id, "D3", { include: false });
    await p.service.materialize(p.rid, r.id);
    for (const t of ["T001", "T002"]) await updateTask(p.ctx, p.rid, t, { status: "done" });
    return { ...p, runId: r.id };
  }

  it("案から作ったタスクを除いた今のタスク（アーカイブしたものは数えない）を、要望 ID とマイルストーン付きで記録する", async () => {
    const { ctx, rid, values } = await tasked();
    await createTask(ctx, rid, { title: "見つけた作業", status: "done" });
    await createTask(ctx, rid, { title: "やめた作業", status: "done" });
    await archiveTask(ctx, rid, "T004");
    const r = await updateRequest(ctx, rid, { status: "resolved" }, { actor: "ai:x" });
    expect(r.observationSkipped).toBeUndefined();
    expect(await values("p3.request.unplanned_tasks")).toEqual([{ value: 1, target: rid, milestone: "v1", by: "ai:x" }]);
  });

  it("案から作ったタスクだけなら 0。対応済のままの編集・完了済では足さず、手戻りの後にまた対応済になれば同じ数でも追記する", async () => {
    const { ctx, rid, values } = await tasked();
    await updateRequest(ctx, rid, { status: "resolved" });
    expect((await values("p3.request.unplanned_tasks")).map((v) => v.value)).toEqual([0]);
    await updateRequest(ctx, rid, { title: "通知（直した）" });
    expect(await values("p3.request.unplanned_tasks")).toHaveLength(1);
    await updateRequest(ctx, rid, { status: "active" });
    await updateRequest(ctx, rid, { status: "resolved" });
    expect((await values("p3.request.unplanned_tasks")).map((v) => v.value)).toEqual([0, 0]);
    await updateRequest(ctx, rid, { status: "done" });
    expect(await values("p3.request.unplanned_tasks")).toHaveLength(2);
    // 手戻りでタスクを足してから対応済にすると、その時点の数（カードは要望ごとに最新）
    await updateRequest(ctx, rid, { status: "active" });
    await createTask(ctx, rid, { title: "手戻りの作業", status: "done" });
    await updateRequest(ctx, rid, { status: "resolved" });
    expect((await values("p3.request.unplanned_tasks")).map((v) => v.value)).toEqual([1, 0, 0]);
    const listed = (await new MetricStore(ctx.ws.dataDir).list()).keys.find((k) => k.key === "p3.request.unplanned_tasks")!;
    expect(listed).toMatchObject({ count: 3, card: 1 });
  });

  it("タスク案からタスク化していない要望（手で作っただけ・分割の採用だけ・タスク化の途中・以前の記録）は記録しない", async () => {
    const { ctx, values } = await setup();
    const manual = await newRequest(ctx, { title: "手で作る", milestone: "v1" });
    await createTask(ctx, manual.id, { title: "作業", status: "done" });
    await updateRequest(ctx, manual.id, { status: "resolved" });
    expect(await values("p3.request.unplanned_tasks")).toEqual([]);

    const split = await setup(Array.from({ length: 6 }, (_, i) => `- 作業${i + 1}`).join("\n"));
    const r = await split.run(90);
    await split.service.adopt(split.rid, r.id, "human:a");
    expect(await unplannedTasks(split.ctx, split.rid)).toBeUndefined();

    const mid = await setup();
    const m = await mid.run(70);
    await mid.ctx.ws.preflight.save({ ...m, materialized: ["T001"], materialization: { created: { D1: "T001" }, done: false } });
    expect(await unplannedTasks(mid.ctx, mid.rid)).toBeUndefined();
    // 作った対応表の無い以前の記録（materialized だけ）からは推し量らない
    await mid.ctx.ws.preflight.save({ ...m, materialized: ["T001"], materialization: undefined });
    expect(await unplannedTasks(mid.ctx, mid.rid)).toBeUndefined();
  });

  it("記録に失敗しても対応済にし、ほかの観測は記録して、observationSkipped に理由を返す", async () => {
    const { ctx, dataDir, rid, values } = await tasked();
    breakValues(dataDir, "p3.request.unplanned_tasks");
    const r = await updateRequest(ctx, rid, { status: "resolved" });
    expect(r.status).toBe("resolved");
    expect(r.observationSkipped).toEqual([expect.stringContaining(`観測の p3.request.unplanned_tasks（${rid}）に記録できませんでした`)]);
    expect(await values("p3.request.lead_time_resolved")).toHaveLength(1);
  });

  it("CLI: 手元の評価からタスク化し、手で足したタスクごと対応済にすると記録する", async () => {
    const { root, rid } = await initialized();
    const p = p3(root, ["preflight", rid, "--prepare", "--json"]).json() as { run: string; runDir: string };
    writeFileSync(
      join(p.runDir, "assessment.json"),
      JSON.stringify({ summary: "s", verdict: "go", validity: { score: 75, reasons: ["r"] }, feasibility: { score: 70, reasons: ["f"] }, risks: [], questions: [], areas: ["src"] }),
    );
    mkdirSync(join(p.runDir, "drafts"), { recursive: true });
    writeFileSync(join(p.runDir, "drafts", "D1.md"), stringifyFrontmatter({ include: true, key: "D1", title: "作業", repo: null, areas: ["src"], dependsOn: [] }, "作業内容"));
    mkdirSync(join(p.runDir, "ui"), { recursive: true });
    writeFileSync(join(p.runDir, "ui", "index.json"), JSON.stringify({ needed: false, reason: "CLI だけ" }));
    expect(p3(root, ["preflight", rid, "--complete", "--run", p.run, "--json"]).code).toBe(0);
    expect(p3(root, ["accept", rid, "--json"]).code).toBe(0);
    expect(p3(root, ["new", "見つけた作業", "--req", rid, "--json"]).code).toBe(0);
    for (const t of ["T001", "T002"]) expect(p3(root, ["move", t, "done", "--req", rid, "--record", "変えた", "--json"]).code).toBe(0);
    expect(p3(root, ["request", "set", rid, "status=resolved", "--json"]).code).toBe(0);
    const shown = p3(root, ["observer", "show", "p3.request.unplanned_tasks", "--json"]).json();
    expect(shown.values).toEqual([expect.objectContaining({ value: 1, target: rid })]);
  });
});


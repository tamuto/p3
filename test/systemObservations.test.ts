import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MetricStore } from "../packages/observer/src/core/metricStore.ts";
import { CRITERIA_STATES, type SystemKey } from "../packages/observer/src/shared/metric.ts";
import { createTask, updateRequest, updateTask } from "../packages/tasks/src/core/requestOps.ts";
import { completeMilestoneRequests, completionPlan } from "../packages/tasks/src/features/releaseNotes/core/completeRequests.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { makeProject, newRequest } from "./helpers.ts";
import { stampRequest } from "../packages/tasks/src/core/store/workspace.ts";
import type { Request } from "../packages/tasks/src/shared/types.ts";
import { initialized, p3 } from "./cliHelpers.ts";

/**
 * 観測のシステムの項目（docs/architecture.md「p3-observer」）: 要望・タスクの状態が変わったその場で tasks が値を書く。
 * 到達時間は要望ごとに1回、完了時の満たしていない基準は完了になるたび（基準なしは記録しない）、手戻りは完了から戻すたび。
 * 同じ状態の再送・成果物の追記では記録しない。記録に失敗しても操作は止めず、CLI・API の結果で知らせる
 */
async function setup() {
  const p = await makeProject({ milestones: [{ id: "v1", version: "v1", title: "v1" }] });
  const r = await newRequest(p.ctx, { title: "請求", milestone: "v1" });
  const values = async (key: SystemKey) => (await new MetricStore(p.dataDir).get(key)).values.map((v) => ({ value: v.value, target: v.target, milestone: v.milestone, by: v.by }));
  return { ...p, rid: r.id, values };
}

describe("タスク", () => {
  it("完了になるたびに基準の不足の状態ごとの数（未達・未検証・証拠なし・古い証拠。根拠の無い met は未検証に数える）と満たした割合、完了から戻すたびに手戻り 1", async () => {
    const { ctx, rid, values } = await setup();
    const { task } = await createTask(ctx, rid, { title: "実装", criteria: ["a", "b", "c", "d", "e"] });
    const evidence = [
      { op: "record" as const, id: "A1", result: "met" as const, evidence: "読んだ", basis: { kind: "read" as const, reference: "src/a.ts" } },
      { op: "record" as const, id: "A5", result: "met" as const, evidence: "根拠なし" },
      { op: "record" as const, id: "A2", result: "unmet" as const, evidence: "未達" },
      { op: "record" as const, id: "A3", result: "unverified" as const, evidence: "まだ" },
    ];
    await updateTask(ctx, rid, task.id, { status: "done", acceptance: evidence }, { actor: "ai:x" });
    // 同じ状態の再送・成果物の追記では記録しない
    await updateTask(ctx, rid, task.id, { status: "done" });
    await updateTask(ctx, rid, task.id, { outputs: ["https://example.test/pr/1"] });
    const counts = async () => Object.fromEntries(await Promise.all(CRITERIA_STATES.map(async (st) => [st, (await values(`p3.task.criteria.${st}`)).map((v) => v.value)])));
    expect(await counts()).toEqual({ unmet: [1], unverified: [2], missing: [1], stale: [0] });
    expect(await values("p3.task.criteria.met_rate")).toEqual([{ value: 20, target: `${rid}/${task.id}`, milestone: "v1", by: "ai:x" }]);
    expect(await values("p3.task.criteria.unmet")).toEqual([{ value: 1, target: `${rid}/${task.id}`, milestone: "v1", by: "ai:x" }]);
    await updateTask(ctx, rid, task.id, { status: "doing" }, { actor: "human:a" });
    // 基準の文を変えると、その証拠は古い証拠になる
    await updateTask(ctx, rid, task.id, { status: "done", acceptance: [{ op: "edit", id: "A1", text: "a2" }] });
    expect(await counts()).toEqual({ unmet: [1, 1], unverified: [2, 2], missing: [1, 1], stale: [1, 0] });
    // 再完了はその時点の別の記録（新しい順）
    expect((await values("p3.task.criteria.met_rate")).map((v) => v.value)).toEqual([0, 20]);
    expect(await values("p3.task.rework")).toEqual([{ value: 1, target: `${rid}/${task.id}`, milestone: "v1", by: "human:a" }]);
  });

  it("以前の満たした件数の項目は記録せず一覧から外し、値のファイルは消さずに割合と混ぜない。割合のカードは記録ごとに同じ重みの平均", async () => {
    const { ctx, rid, dataDir } = await setup();
    const old = join(dataDir, "observer", "metrics", "values", "p3.task.criteria.met.json");
    mkdirSync(join(old, ".."), { recursive: true });
    const raw = JSON.stringify({ format: 1, key: "p3.task.criteria.met", seq: 1, values: [{ id: "V1", at: "2026-11-01T00:00:00.000Z", value: 7, by: "p3", recordedAt: "2026-11-01T00:00:00.000Z" }] });
    writeFileSync(old, raw);
    const read = { kind: "read" as const, reference: "r" };
    await createTask(ctx, rid, { title: "一", status: "done", criteria: ["a"] });
    const { task } = await createTask(ctx, rid, { title: "三", criteria: ["a", "b", "c"] });
    await updateTask(ctx, rid, task.id, { status: "done", acceptance: [{ op: "record", id: "A1", result: "met", evidence: "e", basis: read }] });
    const list = await new MetricStore(dataDir).list();
    expect(list.keys.some((k) => k.key === "p3.task.criteria.met")).toBe(false);
    // 0% と 33.33% の平均（基準の数で重み付けしない）。推移は個々の割合
    expect(list.keys.find((k) => k.key === "p3.task.criteria.met_rate")).toMatchObject({ unit: "%", direction: "higher", card: 16.67, series: [{ value: 0 }, { value: 33.33 }] });
    expect(readFileSync(old, "utf8")).toBe(raw);
    await expect(new MetricStore(dataDir).get("p3.task.criteria.met")).rejects.toMatchObject({ code: "not_found" });
  });

  it("完了のまま証拠を直して数か割合が変わったら 5 項目に追記し（API でも）、同じ数・再送・添付だけ・基準が無くなったときは足さない。カードと推移はタスクごとに最新", async () => {
    const { ctx, rid, dataDir, values } = await setup();
    const read = { kind: "read" as const, reference: "a.md の差分" };
    const { task } = await createTask(ctx, rid, { title: "資料", criteria: ["a", "b"] });
    const met = (id: string, basis?: typeof read) => ({ op: "record" as const, id, result: "met" as const, evidence: "差分で確かめた", ...(basis ? { basis } : {}) });
    await updateTask(ctx, rid, task.id, { status: "done", acceptance: [met("A1"), met("A2")] }, { actor: "ai:x" });
    // 根拠を足す → 5 項目に1件ずつ（数の変わらない未達なども）
    await updateTask(ctx, rid, task.id, { acceptance: [met("A1", read)] }, { actor: "ai:y" });
    const rates = async () => (await values("p3.task.criteria.met_rate")).map((v) => v.value);
    expect(await rates()).toEqual([50, 0]);
    expect((await values("p3.task.criteria.unverified")).map((v) => [v.value, v.by])).toEqual([[1, "ai:y"], [2, "ai:x"]]);
    for (const st of CRITERIA_STATES) expect(await values(`p3.task.criteria.${st}`)).toHaveLength(2);
    // 同じ操作の再送・本文だけ直して数が同じ・添付だけでは足さない
    await updateTask(ctx, rid, task.id, { acceptance: [met("A1", read)] });
    await updateTask(ctx, rid, task.id, { acceptance: [{ ...met("A1", read), evidence: "書き直した" }] });
    await updateTask(ctx, rid, task.id, { files: { add: [{ data: Buffer.from("ok"), name: "test.log" }] } });
    expect(await rates()).toEqual([50, 0]);
    // API の更新でも追記する
    const app = apiRoutes(ctx);
    const res = await app.request(`/requests/${rid}/tasks/${task.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ acceptance: [met("A2", read)] }) });
    expect(res.status).toBe(200);
    expect(await rates()).toEqual([100, 50, 0]);
    // 別のタスクと、同じ対象に何件も入る手戻り
    const { task: t2 } = await createTask(ctx, rid, { title: "別", criteria: ["a"] });
    await updateTask(ctx, rid, t2.id, { status: "done" });
    await updateTask(ctx, rid, t2.id, { status: "doing" });
    await updateTask(ctx, rid, t2.id, { status: "done" });
    await updateTask(ctx, rid, t2.id, { status: "doing" });
    const list = (await new MetricStore(dataDir).list()).keys;
    const card = (key: string) => list.find((k) => k.key === key);
    // 最新は 100（資料）と 0（別）。値の数は全件で、完了したときの値も残る
    expect(card("p3.task.criteria.met_rate")).toMatchObject({ card: 50, count: 5, series: [{ value: 100 }, { value: 0 }] });
    expect(card("p3.task.criteria.missing")).toMatchObject({ card: 1, count: 5 });
    expect(card("p3.task.rework")).toMatchObject({ card: 2 });
    // マイルストーンで絞ると絞った値の中の最新
    expect((await new MetricStore(dataDir).list("v1")).keys.find((k) => k.key === "p3.task.criteria.met_rate")).toMatchObject({ card: 50 });
    // 基準が無くなったら足さない（前の値は残す）
    await updateTask(ctx, rid, t2.id, { status: "done" });
    const before = await rates();
    await updateTask(ctx, rid, t2.id, { acceptance: [{ op: "remove", id: "A1" }] });
    expect(await rates()).toEqual(before);
  });

  it("完了の状態で作ったタスクも記録し、基準の無いタスクは記録しない", async () => {
    const { ctx, rid, values } = await setup();
    await createTask(ctx, rid, { title: "済んだ作業", status: "done", criteria: ["a"] });
    await createTask(ctx, rid, { title: "基準なし", status: "done" });
    const { task } = await createTask(ctx, rid, { title: "基準なし2" });
    await updateTask(ctx, rid, task.id, { status: "done" });
    expect(await values("p3.task.criteria.missing")).toEqual([expect.objectContaining({ value: 1, target: `${rid}/T001` })]);
    expect(await values("p3.task.criteria.met_rate")).toEqual([expect.objectContaining({ value: 0, target: `${rid}/T001` })]);
  });
});

describe("要望", () => {
  it("初めて対応済・完了済になったとき、作成からの時間をそれぞれ1回だけ。戻して対応済にし直しても増えない", async () => {
    const { ctx, rid, values } = await setup();
    const { task } = await createTask(ctx, rid, { title: "作業" });
    await updateTask(ctx, rid, task.id, { status: "done" });
    await updateRequest(ctx, rid, { status: "resolved" });
    await updateRequest(ctx, rid, { status: "active" });
    await updateRequest(ctx, rid, { status: "resolved" });
    await updateRequest(ctx, rid, { status: "done" }, { actor: "human:a" });
    const resolved = await values("p3.request.lead_time_resolved");
    expect(resolved).toEqual([{ value: expect.any(Number), target: rid, milestone: "v1", by: "p3" }]);
    expect(resolved[0].value).toBeGreaterThanOrEqual(0);
    expect(await values("p3.request.lead_time_done")).toEqual([expect.objectContaining({ target: rid, by: "human:a" })]);
  });

  it("着手待ちは直下のタスクが初めて作業中になったとき1回。AI 作業は対応済になるたびに期間ごと（手戻りは進行中に戻ってから）で、完了済では足さない", async () => {
    const { ctx, rid, dataDir } = await setup();
    const got = async (key: SystemKey) => (await new MetricStore(dataDir).get(key)).values.slice().reverse().map((v) => ({ at: v.at, value: v.value }));
    const req = () => ctx.ws.requests.require(rid);
    const h = (from: string, to: string) => Math.round(((Date.parse(to) - Date.parse(from)) / 3_600_000) * 100) / 100;
    // 完了に直接したタスクは着手にしない
    await createTask(ctx, rid, { title: "済んでいた", status: "done" });
    expect(req().workStartedAt).toBeUndefined();
    const { task } = await createTask(ctx, rid, { title: "作業" });
    const doing = (await updateTask(ctx, rid, task.id, { status: "doing" })).task;
    const started = req().workStartedAt!;
    expect(started).toBe(doing.updatedAt);
    // 未着手に戻して作業中にし直しても、起点と着手待ちは1回のまま
    await updateTask(ctx, rid, task.id, { status: "todo" });
    await updateTask(ctx, rid, task.id, { status: "doing" });
    expect(req().workStartedAt).toBe(started);
    expect(await got("p3.request.wait_to_start")).toEqual([{ at: started, value: h(req().createdAt, started) }]);

    await updateTask(ctx, rid, task.id, { status: "done" });
    const first = (await updateRequest(ctx, rid, { status: "resolved" })).updatedAt;
    // 手戻り1: 未完了のタスクを足すと進行中に戻り、その時点が次の期間の起点
    const { task: more } = await createTask(ctx, rid, { title: "指摘の対応" });
    const reopen1 = req().reworkStartedAt!;
    expect(req().status).toBe("active");
    await updateTask(ctx, rid, more.id, { status: "done" });
    const second = (await updateRequest(ctx, rid, { status: "resolved" })).updatedAt;
    // 手戻り2: 完了を取り消す
    await updateTask(ctx, rid, task.id, { status: "doing" });
    const reopen2 = req().reworkStartedAt!;
    expect(reopen2 > reopen1).toBe(true);
    await updateTask(ctx, rid, task.id, { status: "done" });
    const third = (await updateRequest(ctx, rid, { status: "resolved" })).updatedAt;
    await updateRequest(ctx, rid, { status: "done" });
    expect(await got("p3.request.ai_work")).toEqual([
      { at: first, value: h(started, first) },
      { at: second, value: h(reopen1, second) },
      { at: third, value: h(reopen2, third) },
    ]);
    expect(await got("p3.request.wait_to_start")).toHaveLength(1);
    // 再読み込みしても起点は残る
    await ctx.ws.reloadAll();
    expect([req().workStartedAt, req().reworkStartedAt]).toEqual([started, reopen2]);
  });

  it("進行中に戻った日時は要望のどの書き込みでも付く（明示の操作・タスクの追加・完了の取り消し・タスク化・祖先の自動再開が通るストアの処理）", () => {
    const r = { id: "x", status: "resolved", updatedAt: "2026-12-02T01:00:00.000Z" } as Request;
    const at = "2026-12-02T02:00:00.000Z";
    expect(stampRequest(r, { ...r, status: "active", updatedAt: at }).reworkStartedAt).toBe(at);
    expect(stampRequest({ ...r, status: "done" }, { ...r, status: "active", updatedAt: at }).reworkStartedAt).toBe(at);
    for (const prev of ["draft", "reviewed", "active"] as const) expect(stampRequest({ ...r, status: prev }, { ...r, status: "active", updatedAt: at }).reworkStartedAt).toBeUndefined();
    expect(stampRequest(undefined, { ...r, status: "active" }).reworkStartedAt).toBeUndefined();
  });

  it("起点の分からない要望（作業中を経ずに対応済にした）は AI 作業を推し量って記録しない", async () => {
    const { ctx, rid, values } = await setup();
    const { task } = await createTask(ctx, rid, { title: "作業" });
    await updateTask(ctx, rid, task.id, { status: "done" });
    await updateRequest(ctx, rid, { status: "resolved" });
    expect(await values("p3.request.ai_work")).toEqual([]);
    expect(await values("p3.request.wait_to_start")).toEqual([]);
    expect(await values("p3.request.lead_time_resolved")).toHaveLength(1);
  });

  it("対応済を経ずに完了済にしたら完了済の項目だけ。マイルストーンの一括完了でも記録する", async () => {
    const { ctx, rid, values } = await setup();
    const other = await newRequest(ctx, { title: "別", milestone: "v1" });
    for (const id of [rid, other.id]) {
      const { task } = await createTask(ctx, id, { title: "作業" });
      await updateTask(ctx, id, task.id, { status: "done" });
    }
    await updateRequest(ctx, rid, { status: "done" });
    expect(await values("p3.request.lead_time_resolved")).toEqual([]);
    await updateRequest(ctx, other.id, { status: "resolved" });
    const res = await completeMilestoneRequests(ctx, "v1", (await completionPlan(ctx, "v1")).basedOn, "human:a");
    expect(res.completed.map((x) => x.id)).toEqual([other.id]);
    expect((await values("p3.request.lead_time_done")).map((v) => v.target)).toEqual(expect.arrayContaining([rid, other.id]));
  });
});

describe("記録の失敗", () => {
  const breakValues = (dataDir: string, key: SystemKey) => {
    mkdirSync(join(dataDir, "observer", "metrics", "values"), { recursive: true });
    writeFileSync(join(dataDir, "observer", "metrics", "values", `${key}.json`), "壊れた");
  };

  it("操作はして、作成・単件の更新・一括完了の結果に項目・対象・理由を返す。API の結果にも入る", async () => {
    const { ctx, rid, dataDir } = await setup();
    breakValues(dataDir, "p3.task.criteria.unmet");
    breakValues(dataDir, "p3.request.lead_time_done");
    const created = await createTask(ctx, rid, { title: "済んだ作業", status: "done", criteria: ["a"] });
    expect(created.task.status).toBe("done");
    expect(created.observationSkipped).toEqual([expect.stringContaining(`p3.task.criteria.unmet（${rid}/T001）`)]);
    const app = apiRoutes(ctx);
    const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    await send("PATCH", `/requests/${rid}/tasks/T001`, { status: "doing" });
    const patched = (await (await send("PATCH", `/requests/${rid}/tasks/T001`, { status: "done" })).json()) as { status: string; observationSkipped?: string[] };
    expect(patched).toMatchObject({ status: "done", observationSkipped: [expect.stringContaining("読めません")] });
    await updateRequest(ctx, rid, { status: "resolved" });
    const res = await completeMilestoneRequests(ctx, "v1", (await completionPlan(ctx, "v1")).basedOn);
    expect(res.completed.map((x) => x.id)).toEqual([rid]);
    expect(res.observationSkipped).toEqual([expect.stringContaining(`p3.request.lead_time_done（${rid}）`)]);
  });

  it("完了のまま証拠を直す CLI（evidence）も、記録できなければ標準エラーと --json の結果で知らせ、証拠は保存する", async () => {
    const { root, rid } = await initialized();
    expect(p3(root, ["new", "作業", "--req", rid, "--criterion", "a", "--json"]).code).toBe(0);
    const done = p3(root, ["move", "T001", "done", "--req", rid, "--record", "変えた", "--evidence", "A1=met:差分を読んだ", "--json"]);
    expect(done.code, done.err).toBe(0);
    breakValues(join(root, ".p3"), "p3.task.criteria.unverified");
    const body = join(root, "e.md");
    writeFileSync(body, "差分を読んだ");
    const r = p3(root, ["evidence", `${rid}/T001`, "A1", "met", "--file", body, "--basis", "read", "--reference", "a.md の差分", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("観測の p3.task.criteria.unverified");
    expect(r.json()).toMatchObject({ status: "done", acceptance: { met: 1 }, observationSkipped: [expect.stringContaining("p3.task.criteria.unverified")] });
  });

  it("CLI は標準エラーと --json の結果で知らせ、終了コードは 0", async () => {
    const { root, rid } = await initialized();
    const add = p3(root, ["new", "作業", "--req", rid, "--criterion", "a", "--json"]);
    expect(add.code, add.err).toBe(0);
    breakValues(join(root, ".p3"), "p3.task.criteria.unmet");
    const r = p3(root, ["move", "T001", "done", "--req", rid, "--record", "変えた", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("観測の p3.task.criteria.unmet");
    expect(r.json()).toMatchObject({ status: "done", observationSkipped: [expect.stringContaining("p3.task.criteria.unmet")] });
  });
});

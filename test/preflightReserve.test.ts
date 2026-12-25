import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { PreflightBusyError, PreflightService } from "../packages/tasks/src/core/preflight/service.ts";
import { stringifyFrontmatter } from "../packages/tasks/src/core/store/frontmatter.ts";
import { makeProject, newRequest } from "./helpers.ts";

/** 同じ要望の、開始・準備・取り込み・子の採用・タスク化を、プロセスの中で同時に進めない（service.ts の reserving） */

afterEach(() => void vi.restoreAllMocks());

const bullets = (n: number) => Array.from({ length: n }, (_, i) => `- 項目${i + 1}`).join("\n");
type P = Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { ctx } = await makeProject();
  const service = new PreflightService(ctx.ws, { mock: new MockEngine({ delay: 0 }) }, "mock");
  const add = async (body: string) => (await newRequest(ctx, { title: "通知", status: "draft", body })).id;
  const evaluated = async (body: string) => {
    const rid = await add(body);
    const run = await service.start(rid);
    await service.wait(rid, run.id);
    return { rid, run: run.id };
  };
  /** 評価を書き終えて取り込みを待つ、手元の run */
  const waiting = async () => {
    const rid = await add("通知を送る");
    const p = await service.prepare(rid);
    writeFileSync(join(p.runDir, "assessment.json"), JSON.stringify({ summary: "s", verdict: "go", validity: { score: 80, reasons: [] }, feasibility: { score: 70, reasons: [] }, risks: [], questions: [], areas: [] }));
    mkdirSync(join(p.runDir, "drafts"), { recursive: true });
    writeFileSync(join(p.runDir, "drafts", "D1.md"), stringifyFrontmatter({ key: "D1", title: "送る", repo: "main", areas: [], dependsOn: [], include: true }, "作業"));
    mkdirSync(join(p.runDir, "ui"), { recursive: true });
    writeFileSync(join(p.runDir, "ui", "index.json"), JSON.stringify({ needed: false, reason: "CLI だけ" }));
    return { rid, run: p.run.id };
  };
  const tasks = (rid: string) => ctx.ws.tasksOf(rid).list();
  const children = (rid: string) => ctx.ws.requests.list().filter((r) => r.parent === rid);
  return { ctx, service, add, evaluated, waiting, tasks, children };
}

/** 次の run の読み込み（どの操作も最初に待つところ）を、release まで止める */
function hold(p: P) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const get = p.ctx.ws.preflight.get.bind(p.ctx.ws.preflight);
  vi.spyOn(p.ctx.ws.preflight, "get").mockImplementationOnce(async (rid, run) => {
    const v = await get(rid, run);
    await gate;
    return v;
  });
  return release;
}

describe("同じ要望の操作の重なり", () => {
  it("取り込みは1回だけ進み、重なった方は断る。終わってからの取り込みは already", async () => {
    const p = await setup();
    const { rid, run } = await p.waiting();
    const save = vi.spyOn(p.ctx.ws.preflight, "save");
    const release = hold(p);
    const first = p.service.complete(rid, run);
    const second = p.service.complete(rid, run);
    await expect(second).rejects.toBeInstanceOf(PreflightBusyError);
    expect(save).not.toHaveBeenCalled();
    release();
    expect(await first).toMatchObject({ already: false, run: { status: "completed" } });
    expect(save).toHaveBeenCalledTimes(1);
    expect(await p.service.complete(rid, run)).toMatchObject({ already: true });
  });

  it("タスク化・子の採用が重なっても、案ごとに1つだけ作る", async () => {
    const p = await setup();
    const t = await p.evaluated(bullets(2));
    const tasks = await Promise.allSettled([p.service.materialize(t.rid, t.run), p.service.materialize(t.rid, t.run)]);
    expect(tasks.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((tasks[1] as PromiseRejectedResult).reason).toBeInstanceOf(PreflightBusyError);
    expect(p.tasks(t.rid).map((x) => x.title)).toEqual(["項目1", "項目2"]);

    const c = await p.evaluated(bullets(6));
    const kids = await Promise.allSettled([p.service.adopt(c.rid, c.run), p.service.adopt(c.rid, c.run)]);
    expect(kids.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((kids[1] as PromiseRejectedResult).reason).toBeInstanceOf(PreflightBusyError);
    expect(p.children(c.rid)).toHaveLength(2);
  });

  it("違う操作どうし（開始・準備も）でも、後の方は何も変えずに断る。別の要望の操作は進む", async () => {
    const p = await setup();
    for (const first of ["complete", "materialize", "adopt"] as const) {
      const { rid, run } = first === "complete" ? await p.waiting() : await p.evaluated(bullets(first === "adopt" ? 6 : 2));
      const other = await p.evaluated(bullets(1));
      const release = hold(p);
      const going = p.service[first](rid, run);
      const runs = async () => (await p.ctx.ws.preflight.list(rid)).map((r) => [r.id, r.status, r.finishedAt]);
      const before = await runs();
      for (const op of ["start", "prepare"] as const) await expect(p.service[op](rid), `${first} → ${op}`).rejects.toThrow(/ほかの操作/);
      for (const op of ["complete", "materialize", "adopt"] as const) await expect(p.service[op](rid, run), `${first} → ${op}`).rejects.toBeInstanceOf(PreflightBusyError);
      expect(await runs()).toEqual(before);
      expect([p.tasks(rid).length, p.children(rid).length]).toEqual([0, 0]);
      expect((await p.service.materialize(other.rid, other.run)).tasks).toHaveLength(1);
      release();
      await going;
    }
  });

  it("開始の途中なら、取り込み・採用・タスク化を断る", async () => {
    const p = await setup();
    const { rid, run } = await p.evaluated(bullets(2));
    const starting = p.service.start(rid);
    for (const op of ["complete", "materialize", "adopt"] as const) await expect(p.service[op](rid, run), op).rejects.toBeInstanceOf(PreflightBusyError);
    await starting;
    await p.service.settle();
  });

  it("途中で失敗した後は、作った分を使ってやり直せる", async () => {
    const p = await setup();
    const t = await p.evaluated(bullets(2));
    const store = p.ctx.ws.tasksOf(t.rid);
    const create = store.create.bind(store);
    vi.spyOn(p.ctx.ws, "tasksOf").mockReturnValue(store);
    vi.spyOn(store, "create").mockImplementationOnce(create).mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(p.service.materialize(t.rid, t.run)).rejects.toThrow(/ENOSPC/);
    expect(p.tasks(t.rid).map((x) => x.id)).toEqual(["T001"]);
    expect((await p.service.materialize(t.rid, t.run)).tasks.map((x) => [x.id, x.title])).toEqual([["T001", "項目1"], ["T002", "項目2"]]);
    vi.restoreAllMocks();

    const c = await p.evaluated(bullets(6));
    const createAt = p.ctx.ws.requests.createAt.bind(p.ctx.ws.requests);
    vi.spyOn(p.ctx.ws.requests, "createAt").mockImplementationOnce(createAt).mockRejectedValueOnce(new Error("ENOSPC"));
    const part = await p.service.adopt(c.rid, c.run);
    expect([part.created.length, part.failed.length]).toEqual([1, 1]);
    const done = await p.service.adopt(c.rid, c.run);
    expect(done.created[0]).toEqual(part.created[0]);
    expect(p.children(c.rid)).toHaveLength(2);
  });
});

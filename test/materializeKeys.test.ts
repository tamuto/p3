import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringifyFrontmatter } from "../packages/tasks/src/core/store/frontmatter.ts";
import { makeProject, newRequest, newTask } from "./helpers.ts";

/** タスク化の案のキーの重なりと、自分自身への依存（service.ts の materialize） */

afterEach(() => void vi.restoreAllMocks());

async function setup(drafts: Record<string, { key?: string; dependsOn?: string[]; include?: boolean }>) {
  const { ctx } = await makeProject();
  const service = ctx.preflight;
  const rid = (await newRequest(ctx, { title: "通知", status: "draft", body: "- 送る" })).id;
  const { id: run } = await service.start(rid, { engine: "mock" });
  await service.wait(rid, run);
  const dir = join(ctx.ws.preflight.runDir(rid, run), "drafts");
  /** 案のファイルを書く（人や AI が直接直した形） */
  const put = (file: string, d: { key?: string; dependsOn?: string[]; include?: boolean }) =>
    writeFileSync(join(dir, `${file}.md`), stringifyFrontmatter({ key: d.key ?? file, title: `${file} の作業`, repo: "main", areas: [], dependsOn: d.dependsOn ?? [], include: d.include ?? true }, "作業"));
  const drop = (file: string) => rmSync(join(dir, `${file}.md`));
  for (const [f, d] of Object.entries(drafts)) put(f, d);
  const store = ctx.ws.tasksOf(rid);
  const tasks = () => store.list().map((t) => [t.id, t.title]);
  const deps = (id: string) => store.require(id).relations.map((r) => [r.type, r.target]);
  const record = () => JSON.parse(readFileSync(join(dir, "..", "run.json"), "utf8")) as { materialization?: { created: Record<string, string>; done: boolean } };
  /** n 件目までのタスクを作ったところで失敗させる */
  const failAfter = (n: number) => {
    const create = store.create.bind(store);
    vi.spyOn(ctx.ws, "tasksOf").mockReturnValue(store);
    const spy = vi.spyOn(store, "create");
    for (let i = 0; i < n; i++) spy.mockImplementationOnce(create);
    spy.mockRejectedValueOnce(new Error("ENOSPC"));
  };
  return { ctx, service, rid, run, put, drop, store, tasks, deps, record, failAfter, accept: () => service.materialize(rid, run) };
}

describe("タスク化: 案のキーの重なり", () => {
  it("初めから重なっていれば、そのキーを示して断り、記録もタスクも残さない", async () => {
    const s = await setup({ D1: {}, D2: {}, "D2-写し": { key: "D2" }, D3: { include: false }, "D3-写し": { key: "D3" } });
    const err = await s.accept().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/キーが重なっています: D2（/);
    // 採用しない案との重なりは、タスクを作らないので問わない
    expect((err as Error).message).not.toContain("D3");
    expect(s.tasks()).toEqual([]);
    expect(s.record().materialization).toBeUndefined();
    s.drop("D2-写し");
    expect((await s.accept()).tasks).toHaveLength(3);
  });

  it("途中まで作った後の重なりも、足す前に断って前の記録を保ち、直せば作った分を使って残りを1つずつ作る", async () => {
    const s = await setup({ D1: {}, D2: { dependsOn: ["D1"] }, D3: { dependsOn: ["D1", "D2"] } });
    s.failAfter(1);
    await expect(s.accept()).rejects.toThrow(/ENOSPC/);
    const before = s.record().materialization;
    expect(before).toMatchObject({ created: { D1: "T001" }, done: false });
    s.put("D1-写し", { key: "D1" }); // 作成済みの案との重なり
    await expect(s.accept()).rejects.toThrow(/キーが重なっています: D1（/);
    expect(s.tasks()).toEqual([["T001", "D1 の作業"]]);
    expect(s.record().materialization).toEqual(before);
    s.drop("D1-写し");
    await s.accept();
    expect(s.tasks()).toEqual([["T001", "D1 の作業"], ["T002", "D2 の作業"], ["T003", "D3 の作業"]]);
    expect(s.deps("T003")).toEqual([["depends_on", "T001"], ["depends_on", "T002"]]);
  });
});

describe("タスク化: 依存", () => {
  it("自分自身への依存と重なりは張らず、ほかの依存は張る", async () => {
    const s = await setup({ D1: { dependsOn: ["D1"] }, D2: { dependsOn: ["D2", "D1", "D1"] } });
    await s.accept();
    expect(s.deps("T001")).toEqual([]);
    expect(s.deps("T002")).toEqual([["depends_on", "T001"]]);
  });

  it("やり直しでも自分自身への依存を張らず、前からある関係を重ねずに残す", async () => {
    const s = await setup({ D1: {}, D2: { dependsOn: ["D2", "D1"] } });
    s.failAfter(1);
    await expect(s.accept()).rejects.toThrow(/ENOSPC/);
    s.put("D1", { dependsOn: ["D1"] });
    // やり直す前に人が足したタスク（T002）と関係
    await newTask(s.ctx, s.rid, { title: "人の作業" });
    await s.store.update("T001", { relations: [{ type: "depends_on", target: "T002" }] }, { actor: "human:a" });
    await s.accept();
    expect(s.deps("T001")).toEqual([["depends_on", "T002"]]);
    expect(s.deps("T003")).toEqual([["depends_on", "T001"]]);
  });

  it("やり直しで D1 を足しても、D10 のタスクを D1 のものと取り違えない", async () => {
    const s = await setup({ D1: { include: false }, D10: {}, D11: { dependsOn: ["D1", "D10"] } });
    s.failAfter(1);
    await expect(s.accept()).rejects.toThrow(/ENOSPC/);
    expect(s.tasks()).toEqual([["T001", "D10 の作業"]]);
    s.put("D1", {});
    await s.accept();
    expect(s.tasks().map(([, t]) => t).sort()).toEqual(["D1 の作業", "D10 の作業", "D11 の作業"]);
  });
});

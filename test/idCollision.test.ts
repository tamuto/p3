import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceFileContent } from "../packages/tasks/src/core/ops.ts";
import { createTask, updateTask } from "../packages/tasks/src/core/requestOps.ts";
import { MilestoneReviewStore } from "../packages/tasks/src/features/milestoneReview/core/store.ts";
import { prepareGeneration, startGeneration } from "../packages/tasks/src/features/releaseNotes/core/service.ts";
import { makeProject, makeRepo, newRequest, newTask, openTestProject } from "./helpers.ts";
import { png } from "./imageFixture.ts";

/** 番号（秒 + 乱数4桁）が重なるとき。時刻を止め、乱数の候補をテストが決める */
const candidates = vi.hoisted(() => [] as string[]);
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomBytes: (n: number) => (n === 2 && candidates.length ? Buffer.from(candidates.shift()!, "hex") : real.randomBytes(n)) };
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-02T03:04:05.000Z"));
});
afterEach(() => {
  candidates.length = 0;
  vi.useRealTimers();
});

const actor = "ai:test";
const STAMP = "20300102-030405";

async function setup() {
  const p = await makeProject();
  const req = await newRequest(p.ctx, { title: "要望", status: "active" });
  const { task } = await createTask(p.ctx, req.id, { title: "作業" }, actor);
  const dir = p.ctx.ws.evidenceFiles.dir(req.id, task.id);
  return { ...p, rid: req.id, tid: task.id, dir };
}
const text = (s: string) => ({ data: Buffer.from(s), name: `${s}.txt` });

describe("証拠のファイルの番号が重なる", () => {
  it("同じ追加の中でも先に置いたものとでも重なったら作り直し、全部を読み出せる。書きかけのフォルダには触れない", async () => {
    const { ctx, rid, tid, dir } = await setup();
    candidates.push("aaaa");
    await updateTask(ctx, rid, tid, { files: { add: [text("first")] } }, { actor });
    await mkdir(join(dir, `.tmp-E-${STAMP}-bbbb`), { recursive: true });
    await writeFile(join(dir, `.tmp-E-${STAMP}-bbbb`, "keep"), "keep");
    // 3件の最初の候補はどれも aaaa。作り直しの候補も使われている
    candidates.push("aaaa", "aaaa", "aaaa", "aaaa", "bbbb", "cccc", "cccc", "dddd");
    const { task } = await updateTask(ctx, rid, tid, { files: { add: [text("a"), text("b")] } }, { actor });
    const ids = task.evidenceFiles!.map((f) => f.id);
    expect(new Set(ids).size).toBe(3);
    for (const f of task.evidenceFiles!) {
      expect(f.id).toMatch(new RegExp(`^E-${STAMP}-[0-9a-f]{4}$`));
      expect((await evidenceFileContent(ctx, rid, tid, f.id)).data.toString()).toBe(f.name.slice(0, -4));
    }
    expect(await readFile(join(dir, `.tmp-E-${STAMP}-bbbb`, "keep"), "utf8")).toBe("keep");
  });

  it("作り直した後でタスクの保存に失敗しても、先の原本と一覧は変わらず、今回の原本は残らない", async () => {
    const { ctx, rid, tid, dir } = await setup();
    candidates.push("aaaa");
    const [first] = (await updateTask(ctx, rid, tid, { files: { add: [text("first")] } }, { actor })).task.evidenceFiles!;
    candidates.push("aaaa", "aaaa", "bbbb");
    await expect(updateTask(ctx, rid, tid, { files: { add: [text("second")] } }, { actor, expectedRev: 99 })).rejects.toThrow("rev conflict");
    expect(await readdir(dir)).toEqual([first.id]);
    expect((await evidenceFileContent(ctx, rid, tid, first.id)).data.toString()).toBe("first");
  });
});

describe("添付の番号が重なる", () => {
  it("先の添付の内容と情報は変わらず、新しい添付は別の番号になる", async () => {
    const { ctx, rid } = await setup();
    candidates.push("aaaa");
    const a = await ctx.ws.attachments.add(rid, { data: png(10, 10), name: "a.png" }, actor);
    candidates.push("aaaa", "aaaa", "bbbb");
    const b = await ctx.ws.attachments.add(rid, { data: png(20, 20), name: "b.png" }, actor);
    expect([a.id, b.id]).toEqual([`A-${STAMP}-aaaa`, `A-${STAMP}-bbbb`]);
    const read = async (id: string) => (await ctx.ws.attachments.content(rid, id)) as { meta: { name: string }; data: Buffer };
    expect([(await read(a.id)).meta.name, (await read(a.id)).data]).toEqual(["a.png", png(10, 10)]);
    expect([(await read(b.id)).meta.name, (await read(b.id)).data]).toEqual(["b.png", png(20, 20)]);
    expect((await readdir(ctx.ws.attachments.dir(rid))).sort()).toEqual([a.id, b.id]);
  });
});

describe("実行の番号が重なる", () => {
  it("Preflight: 既にある run には触れず、別の番号で始める。添付を固定できなくても既にある run は残る", async () => {
    const { ctx } = await setup();
    const rid = (await newRequest(ctx, { title: "評価する要望", status: "draft" })).id;
    candidates.push("1111");
    const { run: first } = await ctx.preflight.prepare(rid, { actor });
    const firstDir = ctx.ws.preflight.runDir(rid, first.id);
    const before = await readFile(join(firstDir, "run.json"), "utf8");
    await ctx.preflight.cancelLocal(rid, first.id);
    const cancelled = await readFile(join(firstDir, "run.json"), "utf8");
    expect(cancelled).not.toBe(before);

    candidates.push("1111", "2222");
    const { run: second } = await ctx.preflight.prepare(rid, { actor });
    expect(second.id).toBe(`PF-${STAMP}-2222`);
    expect(await readFile(join(firstDir, "run.json"), "utf8")).toBe(cancelled);
    await ctx.preflight.cancelLocal(rid, second.id);

    // このプロセスが出していない番号（ほかのプロセスが作ったフォルダ）と重ねて、添付の固定を失敗させる
    const other = ctx.ws.preflight.runDir(rid, `PF-${STAMP}-3333`);
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "keep"), "keep");
    candidates.push("aaaa");
    const a = await ctx.ws.attachments.add(rid, { data: png(), name: "a.png" }, actor);
    await writeFile(join(ctx.ws.attachments.dir(rid), a.id, "file.png"), "changed");
    candidates.push("3333", "4444");
    await expect(ctx.preflight.prepare(rid, { actor })).rejects.toThrow("添付を固定できません");
    expect(await readFile(join(other, "keep"), "utf8")).toBe("keep");
    expect(await readdir(join(firstDir, ".."))).not.toContain(`PF-${STAMP}-4444`);
  });

  it("レビューと要約の run: 既にある番号と重ねたら作り直し、以前の記録は変わらない。重複以外の失敗はそのまま伝える", async () => {
    const { ctx } = await setup();
    const store = new MilestoneReviewStore(ctx.ws.dataDir);
    const make = (mid: string) => (id: string) => ({ id, milestone: mid, status: "running", engine: "local", startedAt: new Date().toISOString(), log: [] }) as never;
    candidates.push("5555");
    const a = await store.createNew({ n: 1 } as never, make("v1"));
    const read = () => readFile(join(store.runDir("v1", a.id), "input.json"), "utf8");
    const before = await read();
    // 同じマイルストーンの保存先の重複と、別のマイルストーンでの重複（実行の管理は番号がキー）
    candidates.push("5555", "6666");
    expect((await store.createNew({ n: 2 } as never, make("v1"))).id).toBe(`MR-${STAMP}-6666`);
    candidates.push("5555", "7777");
    expect((await store.createNew({ n: 3 } as never, make("v2"))).id).toBe(`MR-${STAMP}-7777`);
    expect(await read()).toBe(before);
    // ほかのプロセスが作ったフォルダ
    await mkdir(store.runDir("v1", `MR-${STAMP}-8888`), { recursive: true });
    candidates.push("8888", "9999");
    expect((await store.createNew({ n: 4 } as never, make("v1"))).id).toBe(`MR-${STAMP}-9999`);
    // 重複以外（書けない）は作り直さない
    await writeFile(store.milestoneDir("v3"), "file");
    await expect(store.createNew({ n: 5 } as never, make("v3"))).rejects.toThrow(/EEXIST|ENOTDIR/);
  });
});

describe("要約の生成の番号が重なる", () => {
  async function milestones() {
    const repo = await makeRepo({ milestones: [{ id: "v1", version: "v1", title: "一" }, { id: "v2", version: "v2", title: "二" }, { id: "v3", version: "v3", title: "三" }] });
    const ctx = await openTestProject(repo.dataDir);
    for (const milestone of ["v1", "v2", "v3"]) {
      const r = await newRequest(ctx, { title: milestone, status: "done", milestone });
      await newTask(ctx, r.id, { title: "作業", status: "done", record: `${milestone} を直した` });
    }
    return ctx;
  }

  it("手元の準備: 重なったら作り直し、指示・結果のパス・取り込みのコマンドが確定した番号と一致し、前の記録は変わらない", async () => {
    const ctx = await milestones();
    candidates.push("1212");
    const a = await prepareGeneration(ctx, "v1", actor);
    const before = await readFile(join(a.runDir, "run.json"), "utf8");
    candidates.push("1212", "3434");
    const b = await prepareGeneration(ctx, "v2", actor);
    expect(b.run.id).toBe(`RG-${STAMP}-3434`);
    expect(b.runDir.endsWith(b.run.id)).toBe(true);
    expect(b.outputs[0].startsWith(b.runDir)).toBe(true);
    expect(b.next.complete).toContain(b.run.id);
    const instructions = await readFile(b.instructions, "utf8");
    expect(instructions).toContain(b.outputs[0]);
    expect(instructions).not.toContain(a.run.id);
    expect(await readFile(join(a.runDir, "run.json"), "utf8")).toBe(before);
  });

  it("通常の生成: 持っているジョブと重なったら作り直し、両方の結果を別々に取れる", async () => {
    const ctx = await milestones();
    candidates.push("5656", "5656", "7878");
    const a = await startGeneration(ctx, "v1", actor, "mock");
    const b = await startGeneration(ctx, "v2", actor, "mock");
    expect([a.id, b.id]).toEqual([`RG-${STAMP}-5656`, `RG-${STAMP}-7878`]);
    const [ra, rb] = [await ctx.releaseGenerator.wait(a.id), await ctx.releaseGenerator.wait(b.id)];
    expect([ra?.milestone, rb?.milestone]).toEqual(["v1", "v2"]);
    expect(ra?.markdown).toContain("v1");
    expect(rb?.markdown).toContain("v2");
  });
});

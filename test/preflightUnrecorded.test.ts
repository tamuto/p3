import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineOutcome, PreflightEngine } from "../packages/tasks/src/core/preflight/engine.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { currentOwner } from "../packages/tasks/src/core/preflight/owner.ts";
import { PreflightBusyError, PreflightService } from "../packages/tasks/src/core/preflight/service.ts";
import { Workspace } from "../packages/tasks/src/core/store/workspace.ts";
import { DATA_FORMAT, DataFormatNewerError } from "../packages/shared/src/node/dataFormat.ts";
import type { PreflightRun } from "../packages/tasks/src/shared/types.ts";
import { makeRepo, tempDir } from "./helpers.ts";

/**
 * 終わりを記録できなかった run の回復と、同じ要望の同時の開始（service.ts の finish / recordUnrecorded / reserving）。
 * 実行しているプロセス（このテスト）は生きたままなので、プロセスの判定では回復できない
 */

beforeAll(() => {
  process.env.XDG_STATE_HOME = tempDir("p3-state-");
});
const logs: string[] = [];
const rejections: unknown[] = [];
const onRejection = (e: unknown) => void rejections.push(e);
beforeEach(() => {
  logs.length = 0;
  rejections.length = 0;
  process.on("unhandledRejection", onRejection);
  vi.spyOn(console, "error").mockImplementation((m: string) => void logs.push(m));
});
afterEach(() => {
  process.off("unhandledRejection", onRejection);
  vi.restoreAllMocks();
});

/** release するまで評価を終えないエンジン */
class Gate implements PreflightEngine {
  readonly name = "mock" as const;
  private open: (() => void)[] = [];
  async status() {
    return { name: "mock" as const, ok: true, detail: "" };
  }
  async run(job: Parameters<PreflightEngine["run"]>[0], log: Parameters<PreflightEngine["run"]>[1], signal: AbortSignal): Promise<EngineOutcome> {
    await new Promise<void>((r) => this.open.push(r));
    return new MockEngine({ delay: 0 }).run(job, log, signal);
  }
  release() {
    for (const r of this.open.splice(0)) r();
  }
}

async function project(engine: PreflightEngine = new MockEngine({ delay: 0 })) {
  const { dataDir } = await makeRepo();
  const ws = new Workspace(dataDir);
  await ws.load();
  const service = new PreflightService(ws, { mock: engine }, "mock");
  const add = async (title = "評価") => (await ws.requests.create({ title, status: "draft", body: "- a\n" }, "test")).id;
  const request = async (id: string) => {
    await ws.requests.reload(id);
    return ws.requests.get(id)!;
  };
  return { dataDir, ws, service, rid: await add(), add, request };
}
type P = Awaited<ReturnType<typeof project>>;

const diskFull = () => Promise.reject(new Error("ENOSPC: 空きがありません"));

/** 終わりの保存だけを失敗させて1回評価する。直すまで失敗は続く（fix で直す） */
async function failToSave({ ws, service, rid }: P, gate: Gate) {
  const run = await service.start(rid);
  const save = vi.spyOn(ws.preflight, "save").mockImplementation(diskFull);
  gate.release();
  await service.wait(rid, run.id);
  return { id: run.id, fix: () => save.mockRestore() };
}
/** run の記録は済み、要望の更新だけが失敗した状態を作る */
async function failToSettle({ ws, service, rid }: P, gate: Gate) {
  const run = await service.start(rid);
  const update = vi.spyOn(ws.requests, "update").mockImplementation(diskFull);
  gate.release();
  await service.wait(rid, run.id);
  return { id: run.id, fix: () => update.mockRestore() };
}

describe("終わりを記録できなかった run", () => {
  it("例外を漏らさず、run の ID と原因をログに残し、実行中の一覧から外す", async () => {
    const gate = new Gate();
    const p = await project(gate);
    const { id } = await failToSave(p, gate);
    await new Promise((r) => setTimeout(r, 20));
    expect(rejections).toEqual([]);
    expect(p.service.running()).toBe(0);
    expect(logs.join("\n")).toContain(`${p.rid}/${id}`);
    expect(logs.join("\n")).toContain("ENOSPC");
    const run = (await p.ws.preflight.get(p.rid, id))!;
    expect(run.status).toBe("running");
    expect(p.service.liveness(run)).toMatchObject({ state: "dead", reason: expect.stringContaining("ENOSPC") });
  });

  it("保存できない間は開始・中断・回復が理由を返し、直ると同じサービスで始め直せる", async () => {
    const gate = new Gate();
    const p = await project(gate);
    const { id, fix } = await failToSave(p, gate);
    for (let i = 0; i < 2; i++) {
      const e = await p.service.start(p.rid).catch((x: Error) => x);
      expect(e).toBeInstanceOf(PreflightBusyError);
      expect((e as Error).message).toMatch(new RegExp(`${id} の終わりをまだ記録できません: ENOSPC`));
      await expect(p.service.cancelRun(p.rid, id)).rejects.toMatchObject({ code: "unrecorded", message: expect.stringContaining("ENOSPC") });
      const r = await p.service.recover({ log: () => {} });
      expect(r).toMatchObject({ recovered: [], errors: [expect.stringContaining("ENOSPC")] });
    }
    expect((await p.request(p.rid)).status).toBe("preflight");
    fix();
    const next = await p.service.start(p.rid);
    expect(await p.ws.preflight.get(p.rid, id)).toMatchObject({ status: "failed", error: expect.stringMatching(/評価の結果を記録できませんでした.*ENOSPC/), finishedAt: expect.any(String) });
    gate.release();
    await p.service.wait(p.rid, next.id);
    expect((await p.ws.preflight.get(p.rid, next.id))?.status).toBe("completed");
    expect(await p.request(p.rid)).toMatchObject({ status: "reviewed", lastPreflight: next.id });
  });

  it.each([
    ["中断", async (p: P, id: string) => expect(await p.service.cancelRun(p.rid, id)).toMatchObject({ state: "cancelled", run: { id, status: "failed" } })],
    ["回復", async (p: P, id: string) => expect((await p.service.recover({ log: () => {} })).recovered).toEqual([`${p.rid}/${id}`])],
    ["手元のエージェントの準備", async (p: P, id: string) => {
      const next = await p.service.prepare(p.rid);
      expect(next.run.previous).not.toBe(id);
      await p.service.cancelLocal(p.rid, next.run.id);
    }],
  ])("%s でも、残った running を失敗にし、評価中の要望を始める前の状態に戻す", async (_, act) => {
    const gate = new Gate();
    const p = await project(gate);
    const { id, fix } = await failToSave(p, gate);
    fix();
    await act(p, id);
    expect(await p.ws.preflight.get(p.rid, id)).toMatchObject({ status: "failed", error: expect.stringContaining("結果を記録できませんでした") });
    expect((await p.request(p.rid)).status).toBe("draft");
    // 二度目は何もしない
    expect(await p.service.recover({ log: () => {} })).toEqual({ recovered: [], errors: [] });
    expect((await p.service.cancelRun(p.rid, id)).state).toBe("already");
  });

  it("実行中の run を中断した後に記録できなければ、待ち続けずに理由を返す", async () => {
    const engine: PreflightEngine = {
      name: "mock",
      status: async () => ({ name: "mock", ok: true, detail: "" }),
      run: (_job, _log, signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })),
    };
    const p = await project(engine);
    const run = await p.service.start(p.rid);
    vi.spyOn(p.ws.preflight, "save").mockImplementation(diskFull);
    await expect(p.service.cancelRun(p.rid, run.id)).rejects.toMatchObject({ code: "unrecorded" });
    expect(p.service.running()).toBe(0);
  });

  it("run の記録が済んでいれば、結果は変えずに要望の状態だけを合わせる", async () => {
    for (const act of ["recover", "cancel"] as const) {
      const gate = new Gate();
      const p = await project(gate);
      const { id, fix } = await failToSettle(p, gate);
      const file = join(p.dataDir, "requests", p.rid, "preflight", id, "run.json");
      const before = readFileSync(file, "utf8");
      expect(JSON.parse(before).status).toBe("completed");
      expect((await p.request(p.rid)).status).toBe("preflight");
      expect((await p.service.recover({ log: () => {} })).errors).toEqual([expect.stringContaining("ENOSPC")]);
      fix();
      if (act === "recover") expect(await p.service.recover({ log: () => {} })).toEqual({ recovered: [], errors: [] });
      else await expect(p.service.cancelRun(p.rid, id)).rejects.toMatchObject({ code: "completed" });
      expect((await p.request(p.rid)).status).toBe("reviewed");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
  });

  it("その後に人が変えた要望の状態と、新しい run は巻き戻さない", async () => {
    const gate = new Gate();
    const p = await project(gate);
    const a = await failToSave(p, gate);
    a.fix();
    await p.ws.requests.update(p.rid, { status: "rejected" });
    await p.service.recover({ log: () => {} });
    expect((await p.request(p.rid)).status).toBe("rejected");

    const q = await project(gate);
    const b = await failToSettle(q, gate);
    b.fix();
    await q.ws.requests.update(q.rid, { lastPreflight: "PF-20990101-000000-ffff" });
    await q.service.recover({ log: () => {} });
    expect(await q.request(q.rid)).toMatchObject({ status: "preflight", lastPreflight: "PF-20990101-000000-ffff" });
  });

  it("このプロセスが覚えていない、生きているプロセスの run と、評価を待つ local の run は変えない", async () => {
    const p = await project();
    const run = await p.service.start(p.rid);
    await p.service.wait(p.rid, run.id);
    const file = join(p.dataDir, "requests", p.rid, "preflight", run.id, "run.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), status: "running", owner: currentOwner() } satisfies Partial<PreflightRun>));
    const other = await p.add("手元");
    const local = await p.service.prepare(other);
    expect(await p.service.recover({ log: () => {} })).toEqual({ recovered: [], errors: [] });
    if (process.platform === "linux") await expect(p.service.start(p.rid)).rejects.toThrow(/別のプロセスで実行中/);
    expect((await p.ws.preflight.get(p.rid, run.id))?.status).toBe("running");
    expect((await p.ws.preflight.get(other, local.run.id))?.status).toBe("running");
  });

  it("データの形が新しくなっていたら、記録し直さない", async () => {
    const gate = new Gate();
    const p = await project(gate);
    const { id, fix } = await failToSave(p, gate);
    fix();
    const file = join(p.dataDir, "requests", p.rid, "preflight", id, "run.json");
    const before = readFileSync(file, "utf8");
    writeFileSync(join(p.dataDir, "project.yaml"), readFileSync(join(p.dataDir, "project.yaml"), "utf8").replace(/^dataFormat:.*\n/m, "") + `\ndataFormat: ${DATA_FORMAT + 1}\n`);
    await expect(p.service.start(p.rid)).rejects.toBeInstanceOf(DataFormatNewerError);
    await expect(p.service.cancelRun(p.rid, id)).rejects.toMatchObject({ code: "unrecorded" });
    expect(await p.service.recover({ log: () => {} })).toEqual({ recovered: [], errors: [] });
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("同じ要望の同時の開始", () => {
  type Begin = (p: P, rid?: string) => Promise<unknown>;
  const start: Begin = (p, rid = p.rid) => p.service.start(rid);
  const prepare: Begin = (p, rid = p.rid) => p.service.prepare(rid);

  it.each([
    ["start → start", start, start],
    ["prepare → prepare", prepare, prepare],
    ["start → prepare", start, prepare],
    ["prepare → start", prepare, start],
  ])("%s: 先の開始が登録を終える前でも後の方を断り、run は1件だけ", async (_, first, second) => {
    const p = await project();
    // 先の開始を、最初の確認（要望の読み直し）で止める
    const reload = p.ws.requests.reload.bind(p.ws.requests);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    vi.spyOn(p.ws.requests, "reload").mockImplementationOnce(async (id) => {
      await gate;
      return reload(id);
    });
    const a = first(p);
    await expect(second(p)).rejects.toBeInstanceOf(PreflightBusyError);
    open();
    await a;
    await p.service.settle();
    expect(readdirSync(join(p.dataDir, "requests", p.rid, "preflight")).filter((n) => n.startsWith("PF-"))).toHaveLength(1);
  });

  it("別の要望は並行して始められ、始める途中で失敗した要望は、原因を除けば始め直せる", async () => {
    const p = await project();
    const other = await p.add("別");
    await Promise.all([start(p), prepare(p, other)]);
    await p.service.settle();

    for (const begin of [start, prepare]) {
      const rid = await p.add("失敗");
      const save = vi.spyOn(p.ws.preflight, "save").mockImplementationOnce(diskFull);
      await expect(begin(p, rid)).rejects.toThrow(/ENOSPC/);
      save.mockRestore();
      const update = vi.spyOn(p.ws.requests, "update").mockImplementationOnce(diskFull);
      await expect(begin(p, rid)).rejects.toThrow(/ENOSPC/);
      update.mockRestore();
      await begin(p, rid);
      await p.service.settle();
    }
  });
});

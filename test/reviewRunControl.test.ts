import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerProbe } from "../packages/tasks/src/core/preflight/owner.ts";
import { finishRunFile, ReviewStoreError, RunControl, updateRunFile, type RunLike, type RunStore } from "../packages/tasks/src/core/reviewRuns.ts";
import type { PreflightLogEntry } from "../packages/tasks/src/shared/types.ts";

/** 実行中の run の監視（ログの書き足し・取消の要求）と、死んだ run の回復（reviewRuns.ts の RunControl） */

interface Run extends RunLike {
  result?: string;
}
const me = { instance: "i", pid: 1, start: "1" };
/** 700 は動いている、それ以外は終わっているプロセス */
const probe: OwnerProbe = { self: () => me, startOf: (pid) => (pid === 700 ? "1" : null) };
const run = (id: string, patch: Partial<Run> = {}): Run => ({ id, engine: "codex", status: "running", owner: { ...me, pid: 700 }, log: [], ...patch });
const line = (text: string): PreflightLogEntry => ({ at: "t", kind: "info", text });

/** メモリの上の保存先。slow は読み・書きの前の待ち */
class Memory implements RunStore<Run, string> {
  readonly runs = new Map<string, Run>();
  slow: { read?: () => Promise<void>; write?: () => Promise<void> } = {};
  writes: string[][] = [];
  runIds = async () => [...this.runs.keys()];
  readRun = async (_key: string, id: string) => {
    const r = structuredClone(this.runs.get(id)!);
    await this.slow.read?.();
    return r;
  };
  private write = async (r: Run) => {
    await this.slow.write?.();
    this.writes.push(r.log.map((l) => l.text));
    this.runs.set(r.id, structuredClone(r));
  };
  finish: RunStore<Run, string>["finish"] = async (_key, id, patch, result) => finishRunFile(id, structuredClone(this.runs.get(id)!), patch, result, { writeRun: this.write, writeResult: async () => undefined });
  updateRunning: RunStore<Run, string>["updateRunning"] = async (key, id, fn) => updateRunFile(id, await this.readRun(key, id), fn, this.write);
}

const gate = () => {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
};

describe("実行中の run の監視", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function watching(store = new Memory()) {
    store.runs.set("a", run("a"));
    const control = new RunControl<Run, string>(store, { has: () => true }, probe);
    const log: PreflightLogEntry[] = [];
    const abort = new AbortController();
    const stop = control.watch("k", "a", log, abort, 100);
    const saved = () => store.runs.get("a")!.log.map((l) => l.text);
    return { store, control, log, abort, stop, saved, tick: (n = 1) => vi.advanceTimersByTimeAsync(100 * n) };
  }

  it("読み込み・保存が間隔より遅くても、同時に1つだけ動く。保存中に足した分は次に書く", async () => {
    const w = watching();
    let now = 0;
    let most = 0;
    const slowly = async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 350));
      now--;
    };
    w.store.slow = { read: slowly, write: slowly };
    w.log.push(line("1"));
    await w.tick(9); // 読み → 読み直し → 保存の途中
    w.log.push(line("2"));
    await w.tick(30);
    expect(most).toBe(1);
    expect(w.store.writes).toEqual([["1"], ["1", "2"]]);
    const stopping = w.stop();
    await w.tick(20);
    await stopping;
  });

  it("保存に失敗したら、足した分が無くても次にもう一度書く", async () => {
    const w = watching();
    let fails = 2;
    w.store.slow = { write: async () => (fails-- > 0 ? Promise.reject(new Error("ENOSPC")) : undefined) };
    w.log.push(line("1"));
    await w.tick(2);
    expect(w.saved()).toEqual([]);
    await w.tick(3);
    expect(w.saved()).toEqual(["1"]);
    expect(w.store.writes).toHaveLength(1); // 書けた後は書き直さない
    await w.stop();
  });

  it("取消の要求を見つける。止めた後は、遅れた書き足しが終わりの記録を running に戻さない", async () => {
    const w = watching();
    // 1回目の書き足しだけが遅い（間隔を何度も過ぎる）
    const first = gate();
    let n = 0;
    w.store.slow = { write: () => (n++ === 0 ? first.wait : Promise.resolve()) };
    w.log.push(line("1"));
    await w.tick(3);
    w.store.runs.get("a")!.cancelRequested = { at: "t" };
    let stopped = false;
    const ending = w.stop().then(async () => {
      stopped = true;
      await w.control.end("k", run("a"), { status: "cancelled", log: w.log });
    });
    await w.tick(3);
    expect(stopped).toBe(false); // 進んでいる書き足しを待つ
    first.open();
    await ending;
    await w.tick(3);
    expect(w.store.runs.get("a")!.status).toBe("cancelled");

    const c = watching();
    c.store.runs.get("a")!.cancelRequested = { at: "t" };
    await c.tick();
    expect(c.abort.signal.reason).toEqual(new Error("cancelled"));
    await c.stop();
  });
});

describe("死んだ run の回復", () => {
  it("ほかの回復が先に終わりを書いていれば、その記録を保って残りの回復を続ける", async () => {
    const store = new Memory();
    for (const id of ["a", "b", "c"]) store.runs.set(id, run(id, { owner: { ...me, pid: 800 } }));
    const finish = store.finish;
    store.finish = async (key, id, patch, result) => {
      if (id === "a") store.runs.set("a", run("a", { status: "cancelled", error: "人が中断しました" })); // 確かめた後に先を越された
      return finish(key, id, patch, result);
    };
    const control = new RunControl<Run, string>(store, { has: () => false }, probe);
    await control.recoverDead("k");
    expect([...store.runs.values()].map((r) => [r.id, r.status, r.failure])).toEqual([["a", "cancelled", undefined], ["b", "failed", "crashed"], ["c", "failed", "crashed"]]);

    // 2つの回復が並んで動いても、どちらも例外にならない
    for (const id of ["a", "b", "c"]) store.runs.set(id, run(id, { owner: { ...me, pid: 800 } }));
    store.finish = finish;
    await Promise.all([control.recoverDead("k"), control.recoverDead("k")]);
    expect([...store.runs.values()].map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
  });

  it("終わりを保存できない・ほかの理由で断られたら、呼び出し元に返す", async () => {
    const store = new Memory();
    store.runs.set("a", run("a", { owner: { ...me, pid: 800 } }));
    const control = new RunControl<Run, string>(store, { has: () => false }, probe);
    for (const e of [new Error("ENOSPC"), new ReviewStoreError("broken", "読めません")]) {
      store.finish = () => Promise.reject(e);
      await expect(control.recoverDead("k")).rejects.toBe(e);
    }
  });
});

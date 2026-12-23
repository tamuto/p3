import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

/** テストの時計（test/steadyClock.mjs。要望 261223-5gxt7） */
describe("巻き戻らないテストの時計", () => {
  it("続けて読んだ時刻は必ず進み、時刻を指定する Date と偽の時計はそのまま使える", () => {
    const times = Array.from({ length: 100 }, () => new Date().toISOString());
    expect(times).toEqual([...new Set(times)].toSorted());
    expect(new Date()).toBeInstanceOf(Date);
    expect(new Date(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    expect(Date.now()).toBe(0);
    vi.useRealTimers();
  });

  it("テストが起こす子のプロセスも同じ時計で、親より後の時刻になる", () => {
    const before = Date.now();
    const child = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(Date.now()))"], { encoding: "utf8" }));
    expect(child).toBeGreaterThan(before);
    expect(Date.now()).toBeGreaterThanOrEqual(child);
  });
});

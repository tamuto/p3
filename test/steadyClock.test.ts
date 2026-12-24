import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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

  const at = (path: string) => new URL(path, import.meta.url).href;
  /** 時計の様子を JSON で出す式（テストの時計が入っているか・時刻・NODE_OPTIONS） */
  const PROBE = `({ steady: Boolean(globalThis[Symbol.for("p3.test.steadyClock")]), now: Date.now(), made: new Date().getTime(), options: process.env.NODE_OPTIONS })`;
  type Seen = { steady: boolean; now: number; made: number; options?: string };

  /** p3 の CLI を動かし、終わるときの CLI 自身の時計と、そこから起こした関係の無い子の時計を見る */
  function cli(env: NodeJS.ProcessEnv): { self: Seen; child: Seen } {
    const probe = `import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url"; import { writeSync } from "node:fs";
      process.on("exit", () => writeSync(2, JSON.stringify({ self: ${PROBE}, child: JSON.parse(execFileSync(process.execPath, ["-p", ${JSON.stringify(`JSON.stringify(${PROBE})`)}], { encoding: "utf8" })) })));`;
    const r = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(probe)}`, fileURLToPath(at("./p3.mjs")), "help"], { encoding: "utf8", env });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stderr);
  }

  it("テストが起こす p3 の CLI は同じ始点の時計で動き、親より後の時刻になる。CLI が起こす子には効かない", () => {
    const before = Date.now();
    const { self, child } = cli(process.env);
    expect(self.steady).toBe(true);
    expect(self.now).toBeGreaterThan(before);
    expect(Date.now()).toBeGreaterThanOrEqual(self.made);
    expect(child.steady).toBe(false);
    expect([self.options, child.options]).toEqual([process.env.NODE_OPTIONS, process.env.NODE_OPTIONS]);
  });

  it("関係の無い子には、テストの時計を読み込ませない（環境変数にも足さない）", () => {
    expect(process.env.NODE_OPTIONS ?? "").not.toContain("steadyClock");
    const seen = JSON.parse(execFileSync(process.execPath, ["-p", `JSON.stringify(${PROBE})`], { encoding: "utf8" })) as Seen;
    expect(seen.steady).toBe(false);
  });

  it("実時計が巻き戻る条件（reverseClock）でも、CLI の時刻は進む。呼び出し元の Node のオプションは残る", () => {
    const options = `--import ${at("./reverseClock.mjs")} --no-deprecation`;
    const before = Date.now();
    const { self, child } = cli({ ...process.env, NODE_OPTIONS: options });
    expect(self.now).toBeGreaterThan(before);
    expect(self.made).toBeGreaterThanOrEqual(self.now);
    expect([self.options, child.options]).toEqual([options, options]);
    expect(child.steady).toBe(false);
  });
});

import type * as Fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withFileLock } from "../packages/shared/src/node/fileLock.ts";
import { tempDir } from "./helpers.ts";

/** ロックのファイル（fileLock.ts）: 自分のロックだけを外し、残ったロックを消せないときも期限まで待って諦める */

const hooks = vi.hoisted(() => ({ unlink: undefined as (() => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return { ...fs, unlink: vi.fn(async (...a: Parameters<typeof fs.unlink>) => (hooks.unlink ? hooks.unlink() : fs.unlink(...a))) };
});
afterEach(() => {
  hooks.unlink = undefined;
  vi.mocked(unlink).mockClear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const busy = () => new Error("使用中");
const lockFile = () => join(tempDir(), "run.lock");
const lock = (patch: Record<string, unknown> = {}) => `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), ...patch })}\n`;
/** 待つ代わりに時計を進める。待った長さの並びを返す */
function fastClock(): number[] {
  const waits: number[] = [];
  const real = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(globalThis, "setTimeout").mockImplementation((fn: () => void, ms = 0) => {
    waits.push(ms);
    vi.setSystemTime(Date.now() + ms);
    return real(fn, 0);
  });
  return waits;
}
const STALE = "2020-01-01T00:00:00.000Z";

describe("ロックを外す", () => {
  it("取るたびに別の印を付け、終われば外して、戻り値か元の例外を返す", async () => {
    const path = lockFile();
    const held: Record<string, unknown>[] = [];
    const read = async () => void held.push(JSON.parse(await readFile(path, "utf8")));
    expect(await withFileLock(path, async () => (await read(), "結果"), busy)).toBe("結果");
    expect(existsSync(path)).toBe(false);
    const error = new Error("処理の失敗");
    await expect(withFileLock(path, async () => (await read(), Promise.reject(error)), busy)).rejects.toBe(error);
    expect(existsSync(path)).toBe(false);
    for (const l of held) expect(l).toEqual({ pid: process.pid, host: hostname(), at: expect.any(String), token: expect.stringMatching(/^.{16,}$/) });
    expect(held[0].token).not.toBe(held[1].token);
  });

  it("処理の間にほかの持ち主のものになった・印が無い・読めないロックは消さず、処理の結果は変えない", async () => {
    for (const text of [lock({ token: "ほかの持ち主" }), lock(), "{", "null", undefined]) {
      const path = lockFile();
      const value = await withFileLock(
        path,
        async () => {
          await rm(path);
          // undefined: 読み取りに失敗する（ファイルの代わりにフォルダがある）
          await (text === undefined ? mkdir(path) : writeFile(path, text));
          return "結果";
        },
        busy,
      );
      expect(value).toBe("結果");
      expect(unlink, String(text)).not.toHaveBeenCalled();
      if (text === undefined) expect(await readdir(path)).toEqual([]);
      else expect(await readFile(path, "utf8")).toBe(text);
    }
  });
});

describe("残ったロック", () => {
  it("印の無い以前の形でも、古ければ外して処理する。新しければ、印が無くても外さない", async () => {
    const path = lockFile();
    await writeFile(path, lock({ at: STALE }));
    expect(await withFileLock(path, async () => "結果", busy)).toBe("結果");
    expect(existsSync(path)).toBe(false);

    const live = lock();
    await writeFile(path, live);
    fastClock();
    await expect(withFileLock(path, async () => "結果", busy)).rejects.toThrow("使用中");
    expect(await readFile(path, "utf8")).toBe(live);
  });

  it("消せない間は毎回 20〜49 ミリ秒待ち、10秒を超えたら処理せずに断る", async () => {
    const path = lockFile();
    await writeFile(path, lock({ at: STALE }));
    const waits = fastClock();
    const start = Date.now();
    let tries = 0;
    hooks.unlink = async () => {
      // 待たずに繰り返しても、テストは終わるように
      if (++tries > 600) return void (hooks.unlink = undefined);
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    const fn = vi.fn(async () => "結果");
    await expect(withFileLock(path, fn, busy)).rejects.toThrow("使用中");
    expect(fn).not.toHaveBeenCalled();
    expect(waits.every((ms) => ms >= 20 && ms <= 49)).toBe(true);
    // 期限の中では、消すのを試すたびに1回待つ（最後の1回だけ、待たずに断る）
    expect(waits).toHaveLength(tries - 1);
    expect(Date.now() - start).toBeGreaterThan(10_000);
    expect(Date.now() - start).toBeLessThan(10_050);
  });
});

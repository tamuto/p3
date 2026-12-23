import { randomInt } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { createExclusive, dataFs, nowIso } from "./fsutil.ts";

/** ロックを待つ長さと、ほかのプロセスのロックを残ったものとみなすまでの長さ */
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

/**
 * データのフォルダの読み書きを、ロックのファイル path で1つずつにする（同じプロセスの呼び出し同士も待つ）。作れなければ待ち、
 * 持ち主のプロセスが無い・古すぎるロックは残ったものとして外す。待ちきれなければ busy が返すエラーを投げる
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, busy: () => Error): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!(await createExclusive(path, JSON.stringify({ pid: process.pid, host: hostname(), at: nowIso() }) + "\n"))) {
    if (await staleLock(path)) {
      await dataFs.unlink(path).catch(() => {});
      continue;
    }
    if (Date.now() > deadline) throw busy();
    await new Promise((r) => setTimeout(r, 20 + randomInt(30)));
  }
  try {
    return await fn();
  } finally {
    await dataFs.unlink(path).catch(() => {});
  }
}

/** ロックが残ったものか（中身が読めない・古すぎる・同じホストで持ち主のプロセスが無い） */
async function staleLock(path: string): Promise<boolean> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return false; // 外れた。もう一度作る
  try {
    const l = JSON.parse(text) as { pid?: number; host?: string; at?: string };
    const at = Date.parse(l.at ?? "");
    if (Number.isNaN(at) || Date.now() - at > LOCK_STALE_MS) return true;
    if (l.host === hostname() && typeof l.pid === "number" && l.pid !== process.pid) {
      try {
        process.kill(l.pid, 0);
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
    return false;
  } catch {
    // 書きかけ（作った直後）は少し待つ。古くなれば上の時刻で外す
    const st = await stat(path).catch(() => undefined);
    return !!st && Date.now() - st.mtimeMs > LOCK_STALE_MS;
  }
}

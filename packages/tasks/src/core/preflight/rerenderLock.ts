import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dataFs, publishExclusive } from "@infodb/p3-shared/node/fsutil.ts";
import { join } from "node:path";
import type { RunOwner } from "../../shared/types.ts";
import { currentOwner, ownerState, type OwnerProbe } from "./owner.ts";

/**
 * 画面イメージの描き直しの実行中の記録（run のフォルダの rerender.lock）。同じ run の描き直しを、別のプロセス（serve・CLI）と重ねない。
 * 置くのは排他（publishExclusive。読み手は書きかけを見ない）で、先に置いたほうだけが描き直す。終わったら自分の記録だけを消す。
 * 残った記録（落ちたプロセスのもの）は、実行していたプロセスが終わっていると確かめられるか、確かめられないまま LOCK_STALE_MS を
 * 過ぎていれば取り除いて作り直す（描画のイメージを作る時間と描画の上限を合わせても届かない長さ）。動いているプロセスのものは取らない
 */
export const RERENDER_LOCK_FILE = "rerender.lock";
export const LOCK_STALE_MS = 30 * 60_000;

export class RerenderBusyError extends Error {}

interface LockRecord {
  token: string;
  at: string;
  owner?: RunOwner;
}

export async function acquireRerenderLock(runDir: string, probe: OwnerProbe, now = Date.now()): Promise<() => Promise<void>> {
  const file = join(runDir, RERENDER_LOCK_FILE);
  const record: LockRecord = { token: randomBytes(8).toString("hex"), at: new Date(now).toISOString(), ...(currentOwner() ? { owner: currentOwner() } : {}) };
  const busy = () => new RerenderBusyError("この run の画面イメージを描き直しています。終わってからやり直してください");
  if (!(await publishExclusive(file, JSON.stringify(record)))) {
    if (!(await staleReason(file, probe, now))) throw busy();
    await dataFs.rm(file, { force: true });
    if (!(await publishExclusive(file, JSON.stringify(record)))) throw busy();
  }
  return async () => {
    const held = await readLock(file);
    if (held?.token === record.token) await dataFs.rm(file, { force: true });
  };
}

/** 残った記録を取り除いてよいか（よければ理由）。動いている・確かめられず新しい記録は取り除かない */
async function staleReason(file: string, probe: OwnerProbe, now: number): Promise<string | undefined> {
  const held = await readLock(file);
  const owner = ownerState(held?.owner, probe);
  if (owner.state === "alive") return undefined;
  if (owner.state === "dead") return owner.reason;
  const at = held ? Date.parse(held.at) : (await stat(file).catch(() => undefined))?.mtimeMs;
  return at !== undefined && !Number.isNaN(at) && now - at > LOCK_STALE_MS ? "古い記録" : undefined;
}

async function readLock(file: string): Promise<LockRecord | undefined> {
  try {
    const v = JSON.parse(await readFile(file, "utf8"));
    return v && typeof v.token === "string" && typeof v.at === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

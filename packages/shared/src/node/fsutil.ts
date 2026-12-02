import { copyFile, mkdir, readFile, rename, rm, writeFile, open, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { checkDataWrite, PROJECT_FILE, PROJECT_LOCK, stampedProjectText } from "./dataFormat.ts";

/**
 * データのフォルダへの書き込みの前に呼ぶ（下の書き込み・ロックと dataFs が呼ぶ。dataFormat.ts の checkDataWrite）。新しい形なら断り、
 * 形の版の記録が要れば project.yaml のロックの中で先に書く（project.yaml が無ければ作らない）
 */
async function guardDataWrite(path: string): Promise<void> {
  const c = checkDataWrite(path);
  if (!c?.stamp) return;
  await withFileLock(join(c.dataDir, PROJECT_LOCK), async () => {
    const file = join(c.dataDir, PROJECT_FILE);
    const text = await readFile(file, "utf8").catch(() => undefined);
    const next = text === undefined ? undefined : stampedProjectText(text);
    if (next !== undefined) await writeFileAtomic(file, next);
  });
}

/**
 * データのフォルダに書くときの fs の操作。どれも先に guardDataWrite（データの形の版）を通す。ストアは node:fs の書き込みを直接使わず、
 * これか下の writeFileAtomic・withFileLock・createExclusive を使う（test/dataFormat.test.ts が確かめる）
 */
export const dataFs = {
  mkdir: async (path: string, opts?: Parameters<typeof mkdir>[1]) => (await guardDataWrite(path), mkdir(path, opts)),
  writeFile: async (path: string, data: Parameters<typeof writeFile>[1], opts?: Parameters<typeof writeFile>[2]) => (await guardDataWrite(path), writeFile(path, data, opts)),
  rename: async (from: string, to: string) => (await guardDataWrite(from), await guardDataWrite(to), rename(from, to)),
  rm: async (path: string, opts?: Parameters<typeof rm>[1]) => (await guardDataWrite(path), rm(path, opts)),
  unlink: async (path: string) => (await guardDataWrite(path), unlink(path)),
  copyFile: async (from: string, to: string) => (await guardDataWrite(to), copyFile(from, to)),
};

/** tmp に書いてから rename する。外部エディタ/AI が途中状態を読まないように。 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await guardDataWrite(path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

/**
 * ロックのファイル（O_EXCL で作る）で、同じマシンの別のプロセス（CLI・serve）と処理を1つずつにする。
 * 取れなければ少し待つ。古いロック（staleMs より前）は落ちたプロセスのものとして取り直す。
 */
export async function withFileLock<T>(
  lock: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; staleMs?: number; busyMessage?: string; mode?: number } = {},
): Promise<T> {
  const { timeoutMs = 30_000, staleMs = 60_000, busyMessage = `${lock} を待ちきれませんでした（別のプロセスが使っています）` } = opts;
  await guardDataWrite(lock);
  await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fh = await open(lock, "wx", opts.mode ?? 0o600);
      await fh.writeFile(String(process.pid));
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = await stat(lock).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        await unlink(lock).catch(() => {});
        continue;
      }
      if (Date.now() > until) throw new Error(busyMessage);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 80));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lock).catch(() => {});
  }
}

/** 既に存在する場合は false を返す（ID 採番の競合検出用） */
export async function createExclusive(path: string, content: string): Promise<boolean> {
  await guardDataWrite(path);
  await mkdir(dirname(path), { recursive: true });
  try {
    const fh = await open(path, "wx");
    await fh.writeFile(content, "utf8");
    await fh.close();
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export const nowIso = () => new Date().toISOString();

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize("NFKC")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
  );
}

const BASE32 = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford（i l o u を除く）

/**
 * 要望の ID（= フォルダ名）。作成日 + 乱数5文字（例: 261009-k7m3x）。
 * 時刻順に並び、人が読み書きでき、複数人が同時に作っても実用上衝突しない（1日あたり約3,300万通り）。
 * タイトルは後から変わるので含めない。
 */
export function newRequestId(now = new Date()): string {
  // 作った人の日付（ローカル時刻）で付ける
  const p2 = (n: number) => String(n).padStart(2, "0");
  const d = `${p2(now.getFullYear() % 100)}${p2(now.getMonth() + 1)}${p2(now.getDate())}`;
  let rand = "";
  for (let i = 0; i < 5; i++) rand += BASE32[randomInt(32)];
  return `${d}-${rand}`;
}

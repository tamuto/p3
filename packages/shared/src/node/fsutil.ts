import { copyFile, cp, link, mkdir, open, readFile, rename, rm, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { checkDataWrite, PROJECT_FILE, stampedProjectText } from "./dataFormat.ts";

/**
 * データのフォルダへの書き込みの前に呼ぶ（下の書き込みと dataFs が呼ぶ。dataFormat.ts の checkDataWrite）。新しい形なら断り、
 * 形の版の記録が要れば project.yaml に先に書く（project.yaml が無ければ作らない）
 */
async function guardDataWrite(path: string): Promise<void> {
  const c = checkDataWrite(path);
  if (!c?.stamp) return;
  const file = join(c.dataDir, PROJECT_FILE);
  const text = await readFile(file, "utf8").catch(() => undefined);
  const next = text === undefined ? undefined : stampedProjectText(text);
  if (next !== undefined) await writeFileAtomic(file, next);
}

/**
 * データのフォルダに書くときの fs の操作。どれも先に guardDataWrite（データの形の版）を通す。ストアは node:fs の書き込みを直接使わず、
 * これか下の writeFileAtomic・createExclusive を使う（test/dataFormat.test.ts が確かめる）
 */
export const dataFs = {
  mkdir: async (path: string, opts?: Parameters<typeof mkdir>[1]) => (await guardDataWrite(path), mkdir(path, opts)),
  writeFile: async (path: string, data: Parameters<typeof writeFile>[1], opts?: Parameters<typeof writeFile>[2]) => (await guardDataWrite(path), writeFile(path, data, opts)),
  rename: async (from: string, to: string) => (await guardDataWrite(from), await guardDataWrite(to), rename(from, to)),
  rm: async (path: string, opts?: Parameters<typeof rm>[1]) => (await guardDataWrite(path), rm(path, opts)),
  unlink: async (path: string) => (await guardDataWrite(path), unlink(path)),
  copyFile: async (from: string, to: string) => (await guardDataWrite(to), copyFile(from, to)),
  /** フォルダごと写す（リンクは、たどらずにリンクのまま） */
  copyDir: async (from: string, to: string) => (await guardDataWrite(to), cp(from, to, { recursive: true, verbatimSymlinks: true })),
};

/** 自分が新しく作ったファイル path（fh）に書いて閉じる。失敗したら、閉じて path を消し、はじめの例外を投げる */
async function fillNew(fh: FileHandle, path: string, content: string): Promise<void> {
  try {
    await fh.writeFile(content, "utf8").catch(async (e: unknown) => {
      await fh.close().catch(() => {});
      throw e;
    });
    await fh.close();
  } catch (e) {
    await unlink(path).catch(() => {});
    throw e;
  }
}

/** tmp に書いてから rename する。外部エディタ/AI が途中状態を読まないように。失敗したら元のファイルを変えず、tmp も残さない */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await guardDataWrite(path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await fillNew(await open(tmp, "wx"), tmp, content);
  await rename(tmp, path).catch(async (e: unknown) => {
    await unlink(tmp).catch(() => {});
    throw e;
  });
}

/** 既に存在する場合は false を返す（ID 採番の競合検出用）。書き終えられなければ、作ったファイルを消して投げる */
export async function createExclusive(path: string, content: string): Promise<boolean> {
  await guardDataWrite(path);
  await mkdir(dirname(path), { recursive: true });
  const fh = await open(path, "wx").catch((e: NodeJS.ErrnoException) => {
    if (e.code === "EEXIST") return undefined;
    throw e;
  });
  if (!fh) return false;
  await fillNew(fh, path, content);
  return true;
}

/**
 * 書き終えた中身だけを、既に無いときだけ置く（読み手は書きかけを見ない）。tmp に書いてから、同じ名前が無いときだけ成功する
 * hard link で置く。既にあれば何も変えずに false
 */
export async function publishExclusive(path: string, content: string): Promise<boolean> {
  await guardDataWrite(path);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    await unlink(tmp).catch(() => {});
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

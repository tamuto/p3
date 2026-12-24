import type * as Fs from "node:fs/promises";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DATA_FORMAT, DataFormatNewerError } from "../packages/shared/src/node/dataFormat.ts";
import { createExclusive, writeFileAtomic } from "../packages/shared/src/node/fsutil.ts";
import { makeProject, tempDir } from "./helpers.ts";

/** 途中で失敗した書き込みの後始末（部分的なファイル・一時ファイル・開いたままのハンドルを残さず、はじめの例外を伝える） */

const hooks = vi.hoisted(() => ({ write: undefined as Error | undefined, close: undefined as Error | undefined, rename: undefined as Error | undefined, unlink: undefined as Error | undefined, beforeOpen: undefined as ((p: string) => Promise<void>) | undefined, open: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    open: (async (...a: Parameters<typeof fs.open>) => {
      await hooks.beforeOpen?.(String(a[0]));
      const fh = await fs.open(...a);
      hooks.open++;
      const [write, close] = [fh.writeFile.bind(fh), fh.close.bind(fh)];
      fh.writeFile = (async (text: string, enc: BufferEncoding) => {
        if (!hooks.write) return write(text, enc);
        await write(text.slice(0, 3), enc);
        throw hooks.write;
      }) as typeof fh.writeFile;
      fh.close = async () => {
        await close();
        hooks.open--;
        if (hooks.close) throw hooks.close;
      };
      return fh;
    }) as typeof fs.open,
    rename: async (...a: Parameters<typeof fs.rename>) => (hooks.rename ? Promise.reject(hooks.rename) : fs.rename(...a)),
    unlink: async (...a: Parameters<typeof fs.unlink>) => (hooks.unlink ? Promise.reject(hooks.unlink) : fs.unlink(...a)),
  };
});
const clear = () => Object.assign(hooks, { write: undefined, close: undefined, rename: undefined, unlink: undefined, beforeOpen: undefined });
afterEach(() => {
  clear();
  hooks.open = 0;
});
const err = (text: string) => Object.assign(new Error(text), { code: "ENOSPC" });

describe("createExclusive", () => {
  it("新しければ書いて true、既にあれば中身を変えずに false。開くときのほかの失敗・書くときの EEXIST は投げる", async () => {
    const path = join(tempDir(), "a", "x");
    expect(await createExclusive(path, "一")).toBe(true);
    expect(await createExclusive(path, "二")).toBe(false);
    expect(await readFile(path, "utf8")).toBe("一");
    hooks.beforeOpen = () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }));
    await expect(createExclusive(`${path}2`, "x")).rejects.toThrow("denied");
    clear();
    hooks.write = Object.assign(new Error("write"), { code: "EEXIST" });
    await expect(createExclusive(`${path}3`, "x")).rejects.toBe(hooks.write);
  });

  it("書いている途中・閉じるときに失敗したら、ハンドルを閉じ、部分的なファイルを消して、はじめの例外を伝える", async () => {
    const path = join(tempDir(), "x");
    for (const h of [{ write: err("write") }, { close: err("close") }, { write: err("write"), close: err("close") }]) {
      Object.assign(hooks, h);
      await expect(createExclusive(path, "abcdef")).rejects.toBe(h.write ?? h.close);
      expect(hooks.open).toBe(0);
      expect(await readdir(dirname(path))).toEqual([]);
      clear();
    }
    // 続けて作れる
    expect(await createExclusive(path, "abcdef")).toBe(true);
  });
});

describe("writeFileAtomic", () => {
  it("置き換える。一時ファイルへの書き込み・置き換えに失敗したら、元の中身を保ち、一時ファイルを残さない", async () => {
    const path = join(tempDir(), "x");
    await writeFileAtomic(path, "前");
    for (const h of [{ write: err("write") }, { close: err("close") }, { rename: err("rename") }]) {
      Object.assign(hooks, h);
      await expect(writeFileAtomic(path, "後の中身")).rejects.toBe(Object.values(h)[0]);
      expect(hooks.open).toBe(0);
      expect(await readFile(path, "utf8")).toBe("前");
      expect(await readdir(dirname(path))).toEqual(["x"]);
      clear();
    }
    await writeFileAtomic(path, "後");
    expect(await readFile(path, "utf8")).toBe("後");
  });

  it("一時ファイルの名前がほかのファイルと重なっても、そのファイルを変えず、消さない", async () => {
    const path = join(tempDir(), "x");
    let taken = "";
    hooks.beforeOpen = async (p) => {
      if (!taken) await writeFile((taken = p), "ほかの人のもの");
    };
    await expect(writeFileAtomic(path, "後")).rejects.toMatchObject({ code: "EEXIST" });
    expect(basename(taken)).toMatch(/^x\..+\.tmp$/);
    expect(await readFile(taken, "utf8")).toBe("ほかの人のもの");
    expect(await readdir(dirname(path))).toEqual([basename(taken)]);
  });
});

describe("どちらも", () => {
  it("後始末にも失敗したら、はじめの例外を伝える", async () => {
    for (const [write, first] of [[createExclusive, { write: err("write") }], [writeFileAtomic, { write: err("write") }], [writeFileAtomic, { rename: err("rename") }]] as const) {
      Object.assign(hooks, { ...first, unlink: err("unlink") }, "write" in first ? { close: err("close") } : {});
      await expect(write(join(tempDir(), "x"), "abcdef")).rejects.toBe(Object.values(first)[0]);
      clear();
    }
  });

  it("自分より新しい形のデータには、作成も置き換えも始めない", async () => {
    const { dataDir } = await makeProject();
    await writeFile(join(dataDir, "project.yaml"), `name: test\ndataFormat: ${DATA_FORMAT + 1}\n`);
    const dir = join(dataDir, "requests", "x");
    await mkdir(dir, { recursive: true });
    for (const write of [createExclusive, writeFileAtomic]) await expect(write(join(dir, "a"), "x")).rejects.toBeInstanceOf(DataFormatNewerError);
    expect(await readdir(dir)).toEqual([]);
  });
});

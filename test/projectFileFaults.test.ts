import type * as Fs from "node:fs/promises";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeProjectFile, writeQualityFile, writeRepoEntry } from "../packages/tasks/src/core/store/projectFile.ts";
import { Workspace } from "../packages/tasks/src/core/store/workspace.ts";
import { makeProject } from "./helpers.ts";

/** project.yaml が「無い」と「読めない」の区別（読めなかったときに、空とみなして上書きしない） */

const fault = vi.hoisted(() => ({ error: undefined as Error | undefined, after: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  const failing = (path: unknown) => !!fault.error && String(path).endsWith("project.yaml") && fault.after-- <= 0;
  return { ...fs, readFile: (async (...a: Parameters<typeof fs.readFile>) => (failing(a[0]) ? Promise.reject(fault.error!) : fs.readFile(...a))) as typeof fs.readFile };
});
/** 読み取りを n 回だけ通してから、ずっと失敗させる */
const failReads = (code: string, after = 0) => Object.assign(fault, { error: Object.assign(new Error(`${code}: read`), { code }), after }).error;
const heal = () => Object.assign(fault, { error: undefined, after: 0 });
afterEach(() => void heal());

const REPO = { name: "docs", role: "文書", readFirst: false, writable: false, map: [] } as unknown as Parameters<typeof writeRepoEntry>[2];

async function setup() {
  const { ctx, dataDir } = await makeProject();
  const path = join(dataDir, "project.yaml");
  await writeFile(path, `# 人が書いたコメント\n${await readFile(path, "utf8")}futureKey: 残す\n`);
  await ctx.ws.saveProject({ description: "今の説明" });
  return { ws: ctx.ws, dataDir, path };
}

describe("project.yaml を読めないとき", () => {
  it("無ければ既定の設定で読み込み、3つの書き手が新しく書ける", async () => {
    const { dataDir, path } = await setup();
    await rm(path);
    const ws = new Workspace(dataDir);
    await ws.load();
    expect(ws.project.milestones).toEqual([]);
    for (const [write, want] of [
      [() => writeProjectFile(path, { ...ws.project, name: "新しい" }), "name: 新しい"],
      [() => writeQualityFile(path, { standards: [] }), "quality:"],
      [() => writeRepoEntry(path, "docs", REPO), "docs:"],
    ] as const) {
      await rm(path, { force: true });
      await write();
      expect(await readFile(path, "utf8")).toContain(want);
    }
  });

  it("権限・入出力のエラーは、読み込みでも3つの書き手でもそのまま伝え、ファイルを1バイトも変えない", async () => {
    const { ws, dataDir, path } = await setup();
    const before = await readFile(path);
    for (const code of ["EACCES", "EIO"]) {
      for (const op of [
        () => new Workspace(dataDir).load(),
        () => writeProjectFile(path, ws.project),
        () => writeQualityFile(path, { standards: [] }),
        () => writeRepoEntry(path, "docs", REPO),
      ]) {
        const error = failReads(code);
        await expect(op()).rejects.toBe(error);
        heal();
        expect(await readFile(path)).toEqual(before);
      }
    }
    expect(before.toString()).toContain("# 人が書いたコメント");
    expect(before.toString()).toContain("futureKey: 残す");
  });

  it("保存の直前の読み取りだけが失敗しても書かず、読み直しに失敗しても今の設定を既定値にしない", async () => {
    const { ws, path } = await setup();
    const before = await readFile(path);
    // 1回目（最新の設定の読み直し）は通り、書く直前の2回目が失敗する
    for (const op of [() => ws.saveProject({ description: "変える" }), () => ws.writeQuality(() => ({ standards: [] }))]) {
      const error = failReads("EIO", 1);
      await expect(op()).rejects.toBe(error);
      heal();
      expect(await readFile(path)).toEqual(before);
    }
    const error = failReads("EIO");
    await expect((ws as unknown as { onFileChanged(rel: string): Promise<void> }).onFileChanged("project.yaml")).rejects.toBe(error);
    expect(ws.project).toMatchObject({ name: "test", description: "今の説明" });
  });
});

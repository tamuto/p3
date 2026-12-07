import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findDataDir, resolveProject } from "../packages/tasks/src/core/store/locate.ts";
import { loadUserConfig, normalizeUserConfig, saveUserConfig, type UserConfig } from "../packages/tasks/src/core/userConfig.ts";
import { git, makeRepo, tempDir } from "./helpers.ts";

const user = (projects: Record<string, { dir: string; repos?: Record<string, string> }> = {}): UserConfig => normalizeUserConfig({ projects });

describe("resolveProject（操作するプロジェクトを決める）", () => {
  it("--dir はデータのフォルダを直接指す。登録済みなら名前とリポジトリも付く", () => {
    expect(resolveProject({ cwd: "/somewhere", dir: "../data", user: user() })).toEqual({ dataDir: "/data", repos: {}, via: "dir" });
    const u = user({ p: { dir: "/data", repos: { main: "/repo" } } });
    expect(resolveProject({ cwd: "/", dir: "/data", user: u })).toMatchObject({ name: "p", repos: { main: "/repo" } });
  });

  it("--project は登録した名前。無ければ登録済みの一覧を添えて断る", () => {
    const u = user({ p3: { dir: "/mnt/assets/p3" }, other: { dir: "/somefolder/other" } });
    expect(resolveProject({ cwd: "/", project: "other", user: u })).toMatchObject({ name: "other", dataDir: "/somefolder/other", via: "project" });
    expect(() => resolveProject({ cwd: "/", project: "x", user: u })).toThrow(/p3 +\/mnt\/assets\/p3/);
  });

  it("今いるリポジトリの .p3/（サブフォルダ・作業ツリー）で決まり、同じデータのフォルダの登録があれば名前と参照先のパスを使う", async () => {
    const { root, dataDir } = await makeRepo();
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const wt = join(tempDir(), "wt");
    git(root, "worktree", "add", "-q", wt, "-b", "req/x");
    await mkdir(join(root, "src", "deep"), { recursive: true });
    const u = user({ a: { dir: dataDir, repos: { main: root, docs: "/w/docs" } }, b: { dir: tempDir() } });
    for (const cwd of [root, join(root, "src", "deep"), wt]) expect(resolveProject({ cwd, user: u }), cwd).toEqual({ name: "a", dataDir, repos: { main: root, docs: "/w/docs" }, via: "cwd" });
    // 登録していなくても決まる（名前は無い）
    expect(resolveProject({ cwd: root, user: user() })).toEqual({ dataDir, repos: {}, via: "cwd" });
  });

  it("今いるリポジトリに .p3/ が無ければ止める: 参照先のリポジトリ・外に置いたデータのフォルダ・関係の無いフォルダ・登録が1つだけ・参照先の重なり", async () => {
    const repo = tempDir();
    const data = tempDir();
    await writeFile(join(data, "project.yaml"), "name: x\n");
    const one = user({ only: { dir: data, repos: { main: repo } } });
    const two = user({ a: { dir: data, repos: { main: repo } }, b: { dir: "/b", repos: { main: repo } } });
    for (const [cwd, u] of [[repo, one], [data, one], [tempDir(), one], [repo, two]] as const) {
      expect(() => resolveProject({ cwd, user: u }), cwd).toThrow(/\.p3\/project\.yaml がありません。--project[\s\S]*登録済みのプロジェクト/);
    }
    expect(() => resolveProject({ cwd: tempDir(), user: user() })).toThrow(/p3 init --project/);
  });
});

describe("findDataDir（今いるリポジトリの .p3/）", () => {
  it("要望ごとの作業ツリーの中でも、メインの作業ツリーの .p3/ を使う（状態をブランチごとに分岐させない）", async () => {
    const { root, dataDir } = await makeRepo();
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const wt = join(root, ".worktrees", "REQ-0001");
    git(root, "worktree", "add", "-q", wt, "-b", "req/REQ-0001");
    expect(findDataDir(wt)).toBe(dataDir);
    expect(resolveProject({ cwd: wt, user: user() })).toEqual({ dataDir, repos: {}, via: "cwd" });
  });

  it("git 管理外なら上へ辿って探し、無ければ undefined", async () => {
    const dir = tempDir();
    await mkdir(join(dir, ".p3"), { recursive: true });
    await writeFile(join(dir, ".p3", "project.yaml"), "name: x\n");
    await mkdir(join(dir, "a", "b"), { recursive: true });
    expect(findDataDir(join(dir, "a", "b"))).toBe(join(dir, ".p3"));
    expect(findDataDir(tempDir())).toBeUndefined();
  });
});

describe("個人設定", () => {
  it("名前 → フォルダ（文字列だけでも可）を読み、壊れた項目は捨てる", () => {
    const u = normalizeUserConfig({ projects: { p3: "/mnt/assets/p3", other: { dir: "/somefolder/other", repos: { main: "/w/o" } }, "bad name": { dir: "/x" }, nodir: {} }, ui: { theme: "dark" } });
    expect(u.projects).toEqual({ p3: { dir: "/mnt/assets/p3", repos: {} }, other: { dir: "/somefolder/other", repos: { main: "/w/o" } } });
    expect(u.ui.theme).toBe("dark");
  });

  it("書き戻しても人が書いたコメントは残る", async () => {
    const path = join(tempDir(), "config.yaml");
    await writeFile(path, "# 自分用のメモ\nprojects:\n  p3: /mnt/assets/p3 # タスク管理\n");
    const u = await loadUserConfig(path);
    u.projects.other = { dir: "/somefolder/other", repos: {} };
    await saveUserConfig(u, path);
    const text = await readFile(path, "utf8");
    expect(text).toContain("# 自分用のメモ");
    expect((await loadUserConfig(path)).projects).toMatchObject({ p3: { dir: "/mnt/assets/p3" }, other: { dir: "/somefolder/other" } });
  });
});

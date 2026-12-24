import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.mjs";
import { collect, globToRegExp, isExcluded, typeOf, UsageError } from "../src/stats.mjs";

/** @type {string[]} */
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** 一時の git リポジトリ（p3 の無い場所） */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "gitstats-"));
  dirs.push(dir);
  const g = (/** @type {string[]} */ ...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" } }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  g("config", "commit.gpgsign", "false");
  /** @param {Record<string, string | Buffer>} files */
  const write = (files) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
  };
  /** @param {string} msg @param {Record<string, string | Buffer>} [files] */
  const commit = (msg, files = {}) => {
    write(files);
    g("add", "-A");
    g("commit", "-q", "--allow-empty", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  return { dir, g, write, commit };
}

describe("種別と除外", () => {
  it("種別は拡張子を英小文字にしたもの。拡張子が無い・項目キーに使えないものは other", () => {
    expect(typeOf("src/a.ts")).toBe("ts");
    expect(typeOf("A.MD")).toBe("md");
    expect(typeOf("x.unknownext")).toBe("unknownext");
    expect(typeOf("Dockerfile")).toBe("other");
    expect(typeOf(".gitignore")).toBe("other");
    expect(typeOf("a.")).toBe("other");
    expect(typeOf("a.c++")).toBe("other");
    expect(typeOf("a.テスト")).toBe("other");
    expect(typeOf(`a.${"x".repeat(100)}`)).toBe("other");
  });

  it("既定の除外（lockfile・dist/build/node_modules の下・*.gen.*）と --exclude の glob", () => {
    for (const p of ["pnpm-lock.yaml", "a/package-lock.json", "dist/x.js", "a/build/y.js", "node_modules/z/i.js", "src/routeTree.gen.ts"]) expect(isExcluded(p), p).toBe(true);
    for (const p of ["src/a.ts", "distx/a.js", "builder.ts"]) expect(isExcluded(p), p).toBe(false);
    expect(isExcluded("docs/a/b.md", [globToRegExp("docs/**")])).toBe(true);
    expect(isExcluded("a/b/c.svg", [globToRegExp("**/*.svg")])).toBe(true);
    expect(isExcluded("c.svg", [globToRegExp("**/*.svg")])).toBe(true);
    expect(isExcluded("a/c.svg", [globToRegExp("*.svg")])).toBe(false);
  });
});

describe("行数（HEAD のコミットの中身）", () => {
  it("未追跡・ステージ済み・未ステージの変更は数えず、git の状態も変えない", () => {
    const r = repo();
    r.commit("init", { "a.ts": "1\n2\n3\n" });
    r.write({ "a.ts": "1\n2\n3\n4\n5\n", "new.ts": "x\n" });
    r.write({ "staged.ts": "s\n" });
    r.g("add", "staged.ts");
    const before = r.g("status", "--porcelain");
    const s = collect({ cwd: r.dir });
    expect(s.loc).toEqual({ ts: 3 });
    expect(r.g("status", "--porcelain")).toBe(before);
  });

  it("行は git が数える行（空のファイルは 0、最後の行に改行が無くても1行）。空白を含むパス・バイナリ・除外", () => {
    const r = repo();
    r.commit("init", {
      "empty.ts": "",
      "no-newline.ts": "a\nb",
      "with space/x y.MD": "1\n2\n",
      "img.png": Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]),
      "pnpm-lock.yaml": "a\nb\nc\n",
      "dist/out.js": "x\n",
      "docs/skip.md": "1\n",
      "Makefile": "all:\n",
    });
    expect(collect({ cwd: r.dir, exclude: ["docs/**"] }).loc).toEqual({ ts: 2, md: 2, other: 1 });
  });

  it("バイナリかは HEAD に入っている .gitattributes で決め、作業ツリーの .gitattributes は見ない", () => {
    const r = repo();
    r.commit("init", { ".gitattributes": "*.dat binary\n", "a.dat": "1\n2\n", "b.txt": "1\n" });
    r.write({ ".gitattributes": "" }); // 作業ツリーだけ変える
    expect(collect({ cwd: r.dir }).loc).toEqual({ other: 1, txt: 1 });
  });
});

describe("変化（第一親の履歴の1つ1つのコミット）", () => {
  it("最初のコミットは空と比べ、直接のコミットはその親と比べる", () => {
    const r = repo();
    const c1 = r.commit("first", { "a.ts": "1\n2\n" });
    const c2 = r.commit("second", { "a.ts": "1\n3\n", "b.md": "x\n" });
    const s = collect({ cwd: r.dir });
    expect(s.changes.map((c) => [c.sha, c.subject, c.lines])).toEqual([
      [c2, "second", { added: { ts: 1, md: 1 }, deleted: { ts: 1 } }],
      [c1, "first", { added: { ts: 2 }, deleted: {} }],
    ]);
    expect(s.changes[0].date).toBe("2026-12-01T00:00:00Z");
  });

  it("マージは第一親との差だけを数え、取り込んだ途中のコミットや途中で消した行は別に数えない", () => {
    const r = repo();
    r.commit("init", { "a.ts": "1\n" });
    r.g("switch", "-q", "-c", "req/261206-abcde-x");
    r.commit("work 1", { "a.ts": "1\ntemp\nkeep\n" });
    r.commit("work 2", { "a.ts": "1\nkeep\n" }); // temp は途中で消した
    r.g("switch", "-q", "main");
    r.commit("hotfix", { "h.ts": "fix\n" });
    r.g("merge", "-q", "--no-ff", "-m", "Merge branch 'req/261206-abcde-x'", "req/261206-abcde-x");
    const s = collect({ cwd: r.dir });
    expect(s.changes.map((c) => c.subject)).toEqual(["Merge branch 'req/261206-abcde-x'", "hotfix", "init"]);
    expect(s.changes[0].lines).toEqual({ added: { ts: 1 }, deleted: {} });
    expect(s.changes[0].message).toContain("261206-abcde");
  });

  it("名前を変えたものは新しいパスの種別で、変えた行だけを数える", () => {
    const r = repo();
    r.commit("init", { "a.js": "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n" });
    r.g("mv", "a.js", "a.ts");
    r.commit("rename", { "a.ts": "1\n2\n3\n4\n5\n6\n7\n8\n9\nten\n" });
    expect(collect({ cwd: r.dir }).changes[0].lines).toEqual({ added: { ts: 1 }, deleted: { ts: 1 } });
  });

  it("--since は第一親の履歴の上のコミットかタグを受け、それより後だけを数える。HEAD なら空。第一親の外は断る", () => {
    const r = repo();
    const c1 = r.commit("c1", { "a.ts": "1\n" });
    r.g("tag", "v1");
    r.g("switch", "-q", "-c", "side");
    const side = r.commit("side", { "s.ts": "s\n" });
    r.g("switch", "-q", "main");
    const c2 = r.commit("c2", { "b.ts": "b\n" });
    r.g("merge", "-q", "--no-ff", "-m", "merge side", "side");
    const m = r.g("rev-parse", "HEAD");
    expect(collect({ cwd: r.dir }).changes.map((c) => c.sha)).toEqual([m, c2, c1]);
    expect(collect({ cwd: r.dir, since: "v1" }).changes.map((c) => c.sha)).toEqual([m, c2]);
    expect(collect({ cwd: r.dir, since: c2 }).changes.map((c) => c.sha)).toEqual([m]);
    expect(collect({ cwd: r.dir, since: "HEAD" }).changes).toEqual([]);
    expect(() => collect({ cwd: r.dir, since: side })).toThrow(/第一親の履歴の上にありません/);
    expect(() => collect({ cwd: r.dir, since: "nope" })).toThrow(UsageError);
  });

  it("浅い履歴で親の無いコミットは数えず、そのことを返す", () => {
    const r = repo();
    r.commit("c1", { "a.ts": "1\n" });
    r.commit("c2", { "a.ts": "1\n2\n" });
    r.commit("c3", { "a.ts": "1\n2\n3\n" });
    const shallow = mkdtempSync(join(tmpdir(), "gitstats-shallow-"));
    dirs.push(shallow);
    execFileSync("git", ["clone", "-q", "--depth", "2", `file://${r.dir}`, shallow]);
    const s = collect({ cwd: shallow });
    expect(s.changes.map((c) => [c.subject, c.lines === null])).toEqual([
      ["c3", false],
      ["c2", true],
    ]);
    expect(s.changes[1].problem).toMatch(/浅い履歴/);
    expect(s.loc).toEqual({ ts: 3 });
  });
});

describe("HEAD の解決", () => {
  it("最初のコミットの前だけ「コミットがありません」と出し、終了コード 1。コミットした後は数える", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = repo();
    expect(await main([], { cwd: r.dir })).toBe(1);
    expect(err.mock.calls).toEqual([["HEAD にコミットがありません"]]);
    r.commit("first", { "a.ts": "1\n2\n" });
    const s = collect({ cwd: r.dir });
    expect(s.loc).toEqual({ ts: 2 });
    expect(s.changes[0].lines).toEqual({ added: { ts: 2 }, deleted: {} });
  });

  it("git の管理外・壊れた参照・無いコミットを指す HEAD は、履歴が無いとは言わず、失敗した処理と理由を出す", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fails = async (/** @type {string} */ cwd) => {
      err.mockClear();
      expect(await main([], { cwd })).toBe(1);
      const out = err.mock.calls.join("\n");
      expect(out).not.toContain("コミットがありません");
      return out;
    };
    const none = mkdtempSync(join(tmpdir(), "gitstats-none-"));
    dirs.push(none);
    expect(await fails(none)).toMatch(/rev-parse --git-dir が失敗しました: .*not a git repository/);
    const broken = repo();
    writeFileSync(join(broken.dir, ".git/refs/heads/main"), "garbage\n");
    expect(await fails(broken.dir)).toMatch(/rev-parse --verify HEAD.* が失敗しました: .+[\s\S]*読めません（git fsck/);
    const detached = repo();
    writeFileSync(join(detached.dir, ".git/HEAD"), `${"1".repeat(40)}\n`);
    expect(await fails(detached.dir)).toMatch(/が失敗しました: .+[\s\S]*読めません（git fsck/);
  });
});

describe("コマンド", () => {
  it("表で出す（短い SHA・日時・件名・種別ごとの追加と削除）。git でない場所や知らない引数は終了コード 1", async () => {
    const r = repo();
    const c = r.commit("first change", { "a.ts": "1\n2\n" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main([], { cwd: r.dir })).toBe(0);
    const text = log.mock.calls.map((a) => a.join(" ")).join("\n");
    expect(text).toContain(`${c.slice(0, 7)}  2026-12-01T00:00:00Z  first change`);
    expect(text).toContain("+2 (ts 2)  -0 (-)");
    const notGit = mkdtempSync(join(tmpdir(), "gitstats-nogit-"));
    dirs.push(notGit);
    expect(await main([], { cwd: notGit })).toBe(1);
    expect(await main(["--nope"], { cwd: r.dir })).toBe(1);
    expect(await main(["--p3", "x"], { cwd: r.dir })).toBe(1);
    expect(err).toHaveBeenCalled();
  });
});

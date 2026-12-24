import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.mjs";
import { entriesOf, p3Runner, record, RecordError, requestIdOf, shaOfNote, splitCommand } from "../src/record.mjs";

/** このリポジトリの開発中の p3（記録のテストで、一時のデータのフォルダに書く） */
const P3_BIN = fileURLToPath(new URL("../../../packages/p3/bin/p3.mjs", import.meta.url));

/** @type {string[]} */
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const tmp = (/** @type {string} */ prefix) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

/** 3つのコミット（直接のコミット・要望のマージ）を持つ一時のリポジトリ */
function repo() {
  const dir = tmp("gitstats-rec-");
  const g = (/** @type {string[]} */ ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z" } }).trim();
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t");
  g("config", "user.email", "t@example.com");
  g("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "a.ts"), "1\n2\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  g("switch", "-q", "-c", "req/261206-abcde-x");
  writeFileSync(join(dir, "a.ts"), "1\n3\n");
  writeFileSync(join(dir, "b.md"), "x\n");
  g("add", "-A");
  g("commit", "-q", "-m", "work（261206-abcde/T001）");
  g("switch", "-q", "main");
  g("merge", "-q", "--no-ff", "-m", "Merge branch 'req/261206-abcde-x'", "req/261206-abcde-x");
  return { dir, head: g("rev-parse", "HEAD"), init: g("rev-parse", "HEAD^1") };
}

/** p3 の呼び出しを記録する偽物（list・show は渡した状態を返す） */
function fakeP3(/** @type {{ keys?: object[], values?: Record<string, object[]> }} */ state = {}) {
  /** @type {string[][]} */
  const calls = [];
  const fn = (/** @type {string[]} */ args) => {
    calls.push(args);
    if (args[1] === "list") return { keys: state.keys ?? [], unreadable: [] };
    if (args[1] === "show") return { key: {}, values: state.values?.[args[2]] ?? [] };
    return {};
  };
  return { fn, calls };
}

describe("記録する値", () => {
  it("要望 ID は、違う ID がちょうど1つのときだけ（同じ ID が何度あっても1つ）", () => {
    expect(requestIdOf("Merge pull request #1 from o/req/261206-y9q1t-x\n\n説明（261206-y9q1t/T003）")).toBe("261206-y9q1t");
    expect(requestIdOf("no id")).toBeUndefined();
    expect(requestIdOf("261206-aaaaa と 261206-bbbbb")).toBeUndefined();
    expect(requestIdOf("x1261206-aaaaa")).toBeUndefined();
  });

  it("行数は HEAD の日時で対象なし、変化はコミットの日時と種別の合計。メモは全部 commit <完全な SHA>", async () => {
    const r = repo();
    const { collect } = await import("../src/stats.mjs");
    const { keys, entries } = entriesOf(collect({ cwd: r.dir }));
    expect(keys.map((k) => [k.key, k.aggregate])).toEqual([
      ["code.loc.md", "last"],
      ["code.loc.ts", "last"],
      ["change.lines.added", "avg"],
      ["change.lines.deleted", "avg"],
    ]);
    expect(entries).toEqual([
      { key: "code.loc.md", value: 1, at: "2026-12-01T00:00:00Z", sha: r.head },
      { key: "code.loc.ts", value: 2, at: "2026-12-01T00:00:00Z", sha: r.head },
      { key: "change.lines.added", value: 2, at: "2026-12-01T00:00:00Z", sha: r.init },
      { key: "change.lines.deleted", value: 0, at: "2026-12-01T00:00:00Z", sha: r.init },
      { key: "change.lines.added", value: 2, at: "2026-12-01T00:00:00Z", sha: r.head, target: "261206-abcde" },
      { key: "change.lines.deleted", value: 1, at: "2026-12-01T00:00:00Z", sha: r.head, target: "261206-abcde" },
    ]);
  });
});

describe("記録の流れ（偽の p3）", () => {
  it("既定の表示では p3 を呼ばない", async () => {
    const r = repo();
    const p3 = fakeP3();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main([], { cwd: r.dir, p3: p3.fn })).toBe(0);
    expect(p3.calls).toEqual([]);
  });

  it("無い項目キーを登録する（数値・単位 行・行数は最後の値・変化は平均・向きなし）。値は --at・--target・--note で渡す", async () => {
    const r = repo();
    const p3 = fakeP3();
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main(["--record"], { cwd: r.dir, p3: p3.fn })).toBe(0);
    expect(p3.calls.filter((c) => c[1] === "key")).toEqual([
      ["observer", "key", "add", "code.loc.md", "--name", "行数（md）", "--type", "number", "--unit", "行", "--aggregate", "last", "--direction", "none"],
      ["observer", "key", "add", "code.loc.ts", "--name", "行数（ts）", "--type", "number", "--unit", "行", "--aggregate", "last", "--direction", "none"],
      ["observer", "key", "add", "change.lines.added", "--name", "コミットごとの追加の行数", "--type", "number", "--unit", "行", "--aggregate", "avg", "--direction", "none"],
      ["observer", "key", "add", "change.lines.deleted", "--name", "コミットごとの削除の行数", "--type", "number", "--unit", "行", "--aggregate", "avg", "--direction", "none"],
    ]);
    expect(p3.calls.filter((c) => c[1] === "value").at(-1)).toEqual(["observer", "value", "add", "change.lines.deleted", "1", "--at", "2026-12-01T00:00:00Z", "--target", "261206-abcde", "--note", `commit ${r.head}`]);
  });

  it("数値でない既にあるキーは理由を出して飛ばし、ほかのキーには書く。設定の違うキーはそのまま使ってそう伝える", () => {
    const s = { head: "h".repeat(40), headDate: "2026-12-01T00:00:00Z", loc: { ts: 5 }, changes: [] };
    const p3 = fakeP3({ keys: [{ key: "code.loc.ts", type: "string" }, { key: "change.lines.added", type: "number", aggregate: "sum", direction: "lower" }] });
    const res = record(s, p3.fn, () => {});
    expect(res.notes).toEqual([
      "code.loc.ts: 値の形が数値でない（string）ので書きません",
      "change.lines.added: 既にある設定（カード sum・向き lower）のまま使います（この道具の既定はカード avg・向き none）",
    ]);
    expect(p3.calls.some((c) => c[1] === "value" && c[3] === "code.loc.ts")).toBe(false);
    expect(p3.calls.filter((c) => c[1] === "key").map((c) => c[3])).toEqual(["change.lines.deleted"]);
  });

  it("読めない項目キーのファイルや形の違う結果では止める", () => {
    const s = { head: "h".repeat(40), headDate: "2026-12-01T00:00:00Z", loc: { ts: 5 }, changes: [] };
    expect(() => record(s, () => ({ keys: [], unreadable: [{ file: "keys/code.loc.ts.json", reason: "壊れている" }] }), () => {})).toThrow(/code.loc.ts のファイルが読めません/);
    expect(() => record(s, () => ({ nope: 1 }), () => {})).toThrow(RecordError);
  });
});

describe("--repo（リポジトリの区別）", () => {
  const quiet = () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };
  const adds = (/** @type {string[][]} */ calls) => calls.filter((c) => c[1] === "value").map((c) => [c[3], c.at(-1)]);

  it("行数の項目だけに参照先が入り、変化は共通の項目のままメモに入る。付けなければ今までの形", async () => {
    const r = repo();
    quiet();
    const p3 = fakeP3();
    expect(await main(["--record", "--repo", "app"], { cwd: r.dir, p3: p3.fn })).toBe(0);
    expect(p3.calls.filter((c) => c[1] === "key").map((c) => c[3])).toEqual(["code.loc.app.md", "code.loc.app.ts", "change.lines.added", "change.lines.deleted"]);
    expect(adds(p3.calls)).toEqual([
      ["code.loc.app.md", `commit ${r.head}`],
      ["code.loc.app.ts", `commit ${r.head}`],
      ["change.lines.added", `commit ${r.init} repo app`],
      ["change.lines.deleted", `commit ${r.init} repo app`],
      ["change.lines.added", `commit ${r.head} repo app`],
      ["change.lines.deleted", `commit ${r.head} repo app`],
    ]);
    const plain = fakeP3();
    expect(await main(["--record"], { cwd: r.dir, p3: plain.fn })).toBe(0);
    expect(new Set(adds(plain.calls).map(([, note]) => note))).toEqual(new Set([`commit ${r.head}`, `commit ${r.init}`]));
    expect(adds(plain.calls).map(([key]) => key)).toContain("code.loc.ts");
  });

  it("どちらの形を先に記録しても、同じ項目の同じコミットは重ねない。別の行数の項目には入る", async () => {
    const r = repo();
    quiet();
    const keys = ["change.lines.added", "change.lines.deleted", "code.loc.ts"].map((key) => ({ key, type: "number" }));
    for (const [args, suffix, loc] of /** @type {[string[], string, string][]} */ ([[["--repo", "app"], "", "code.loc.app.ts"], [[], " repo app", "code.loc.ts"]])) {
      const values = { "change.lines.added": [{ note: `commit ${r.head}${suffix}` }], "change.lines.deleted": [{ note: `commit ${r.head}${suffix}` }] };
      const p3 = fakeP3({ keys, values });
      expect(await main(["--record", "--since", r.init, ...args], { cwd: r.dir, p3: p3.fn })).toBe(0);
      expect(adds(p3.calls).map(([key]) => key)).toEqual([loc.replace(/ts$/, "md"), loc]);
    }
    expect(shaOfNote(`前に commit ${r.head}`)).toBeUndefined();
    expect(shaOfNote(`commit ${r.head.slice(0, 7)}`)).toBeUndefined();
  });

  it("使えない名前・長すぎる名前・--record なしは、p3 を呼ぶ前に理由を出して終了コード 1", async () => {
    const r = repo();
    const err = quiet();
    const p3 = fakeP3();
    for (const name of ["", "App", "本体", "a/b", "a b", "a".repeat(100)]) expect(await main(["--record", "--repo", name], { cwd: r.dir, p3: p3.fn }), name).toBe(1);
    expect(await main(["--repo", "app"], { cwd: r.dir, p3: p3.fn })).toBe(1);
    expect(p3.calls).toEqual([]);
    expect(err.mock.calls.join("\n")).toMatch(/「App」は項目キーに使えません[\s\S]*長すぎます[\s\S]*--record と一緒に/);
  });
});

describe("項目キーの長さの上限（100 文字）", () => {
  /** 拡張子だけ違うファイルを1つずつ持つリポジトリ */
  const withExts = (/** @type {string[]} */ ...exts) => {
    const r = repo();
    for (const e of exts) writeFileSync(join(r.dir, `x.${e}`), "1\n");
    execFileSync("git", ["add", "-A"], { cwd: r.dir });
    execFileSync("git", ["commit", "-q", "-m", "exts"], { cwd: r.dir });
    return r;
  };

  it("--repo ありは、100 文字なら記録し、101 文字が混ざれば1つも書かずに終了コード 1", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const type = "z".repeat(100 - "code.loc.app.".length);
    const ok = fakeP3();
    expect(await main(["--record", "--repo", "app"], { cwd: withExts(type).dir, p3: ok.fn })).toBe(0);
    expect(ok.calls.some((c) => c[2] === "add" && c[3] === `code.loc.app.${type}` && c[3].length === 100)).toBe(true);
    const ng = fakeP3();
    expect(await main(["--record", "--repo", "app"], { cwd: withExts(`${type}z`).dir, p3: ng.fn })).toBe(1);
    expect(ng.calls).toEqual([]);
    expect(err.mock.calls.join("\n")).toMatch(/長すぎます（100 文字まで）/);
  });

  it("--repo なしは、100 文字までの拡張子をそのまま使い、超えるものは other に数える", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const p3 = fakeP3();
    expect(await main(["--record"], { cwd: withExts("y".repeat(91), "z".repeat(92)).dir, p3: p3.fn })).toBe(0);
    const keys = p3.calls.filter((c) => c[1] === "key").map((c) => c[3]);
    expect(keys).toContain(`code.loc.${"y".repeat(91)}`);
    expect(keys).toContain("code.loc.other");
    expect(Math.max(...keys.map((k) => k.length))).toBe(100);
  });
});

describe("無くなった種別の 0", () => {
  const head = "a".repeat(40);
  const old = "b".repeat(40);
  const s = { head, headDate: "2026-12-02T00:00:00Z", loc: { md: 3 }, changes: [] };
  const num = (/** @type {string} */ key) => ({ key, type: "number" });
  const zeros = (/** @type {string[][]} */ calls) => calls.filter((c) => c[1] === "value" && c[4] === "0");

  it("同じ範囲の項目にだけ、HEAD の日時とコミットで 0 を足す（. を含む参照先を取り違えない）", () => {
    const keys = ["code.loc.ts", "code.loc.app.ts", "code.loc.app.web.ts"].map(num);
    const values = Object.fromEntries(keys.map((k) => [k.key, [{ value: 2, note: `commit ${old}` }]]));
    for (const [repo, key] of /** @type {[string | undefined, string][]} */ ([[undefined, "code.loc.ts"], ["app", "code.loc.app.ts"], ["app.web", "code.loc.app.web.ts"]])) {
      const p3 = fakeP3({ keys, values });
      record(s, p3.fn, () => {}, repo);
      expect(zeros(p3.calls)).toEqual([["observer", "value", "add", key, "0", "--at", s.headDate, "--note", `commit ${head}`]]);
    }
  });

  it("最新が 0・数値でない・この道具の行数の値が無い・同じコミットを記録済みなら足さない。最新が 0 でなければ、前に 0 があっても足す", () => {
    const run = (/** @type {object[]} */ values, type = "number") => {
      const p3 = fakeP3({ keys: [{ key: "code.loc.ts", type }], values: { "code.loc.ts": values } });
      record(s, p3.fn, () => {});
      return zeros(p3.calls).length;
    };
    const was = { value: 2, note: `commit ${old}` };
    expect(run([{ value: 0, note: `commit ${"c".repeat(40)}` }, was])).toBe(0);
    expect(run([was], "string")).toBe(0);
    expect(run([])).toBe(0);
    expect(run([{ value: 2, note: "手で入れた" }, { value: 2, note: `commit ${old} repo app` }])).toBe(0);
    expect(run([{ value: 2, note: `commit ${head}` }])).toBe(0);
    expect(run([was, { value: 0, note: `commit ${"c".repeat(40)}` }])).toBe(1);
    expect(run([{ value: 9, note: "手で入れた" }, was])).toBe(1);
  });
});

describe("オプションの値の抜け", () => {
  it("値を取るオプションの次が末尾か、この道具のどのオプションでも、p3 を呼ばずに終了コード 1", async () => {
    const r = repo();
    const p3 = fakeP3();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const opt of ["--since", "--exclude", "--repo", "--p3"]) {
      for (const next of [undefined, "-h", "--help", "--since", "--exclude", "--record", "--repo", "--p3", "--json"]) {
        err.mockClear();
        expect(await main(["--record", opt, ...(next ? [next] : [])], { cwd: r.dir, p3: p3.fn }), `${opt} ${next}`).toBe(1);
        expect(err.mock.calls.join()).toContain(`${opt} には値が要ります`);
      }
    }
    expect(await main(["--record", "--repo=app"], { cwd: r.dir, p3: p3.fn })).toBe(1);
    expect(p3.calls).toEqual([]);
  });
});

describe("p3 の呼び出し", () => {
  it("コマンドは空白で区切り、シェルを通さずに起動する（pnpx @infodb/p3 も pnpm -s p3 も同じ形）。値はそのまま引数で渡す", () => {
    const d = tmp("gitstats-echo-");
    const echo = join(d, "echo.mjs");
    writeFileSync(echo, "console.log(JSON.stringify(process.argv.slice(2)))");
    const run = p3Runner(`node ${echo} -s p3`, d);
    expect(run(["observer", "value", "add", "k", "1", "--note", "a b; $(x)"])).toEqual(["-s", "p3", "observer", "value", "add", "k", "1", "--note", "a b; $(x)", "--json"]);
  });

  it("引用符で囲んだ中の空白は残し、シェルの特殊文字は展開しない。閉じていなければ理由を出して断る", () => {
    expect(splitCommand(`  "/a b/node"  '/c d/p3.mjs' --project "x y"z '' `)).toEqual(["/a b/node", "/c d/p3.mjs", "--project", "x yz", ""]);
    expect(splitCommand(`p3 "it's" '$HOME;$(id)' $HOME a\\b *`)).toEqual(["p3", "it's", "$HOME;$(id)", "$HOME", "a\\b", "*"]);
    expect(() => splitCommand(`node "/a b`)).toThrow(/引用符 " が閉じていません/);
  });

  it("空白を含むパスの p3 を、--p3 の引用符で呼べる。閉じていない引用符は p3 を起動せずに終了コード 1", async () => {
    const r = repo();
    const d = tmp("gitstats p3 ");
    const bin = join(d, "my p3.mjs");
    const seen = join(d, "seen");
    writeFileSync(bin, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nconsole.log(JSON.stringify({ keys: [], unreadable: [], values: [] }));\n`);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main(["--record", "--p3", `node "${bin}`], { cwd: r.dir })).toBe(1);
    expect(err.mock.calls.join("\n")).toContain("閉じていません");
    expect(existsSync(seen)).toBe(false);
    expect(await main(["--record", "--p3", `node "${bin}" --project '$HOME x'`], { cwd: r.dir })).toBe(0);
    const calls = readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls[0]).toEqual(["--project", "$HOME x", "observer", "list", "--json"]);
    expect(calls.every((c) => c[1] === "$HOME x" && c.at(-1) === "--json")).toBe(true);
  });

  it("失敗したら、コマンドと元の標準出力・標準エラーを出して止める（終了コード 2）", async () => {
    const d = tmp("gitstats-fail-");
    const fail = join(d, "fail.mjs");
    writeFileSync(fail, 'console.log("out-text"); console.error("err-text"); process.exit(3)');
    expect(() => p3Runner(`node ${fail}`, d)(["observer", "list"])).toThrow(/終了コード 3[\s\S]*observer list --json[\s\S]*out-text[\s\S]*err-text/);
    const r = repo();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main(["--record", "--p3", `node ${fail}`], { cwd: r.dir })).toBe(2);
    expect(err.mock.calls.join("\n")).toContain("err-text");
  });
});

describe("本物の p3 に記録する（一時のデータのフォルダ）", () => {
  it("続けて2回動かしても値は増えず、途中で失敗したら動かし直すとまだ入っていない値だけが入る", async () => {
    const r = repo();
    const data = join(tmp("gitstats-p3-"), ".p3");
    const real = p3Runner(`node ${P3_BIN} --dir ${data}`, r.dir);
    const count = () => {
      const l = /** @type {{ keys: { key: string, count: number, system?: boolean }[] }} */ (real(["observer", "list"]));
      return Object.fromEntries(l.keys.filter((k) => !k.system).map((k) => [k.key, k.count]));
    };
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    // 3つ目の値を足すところで失敗させる
    let adds = 0;
    const flaky = (/** @type {string[]} */ args) => {
      if (args[1] === "value" && ++adds === 3) throw new RecordError("わざと失敗");
      return real(args);
    };
    expect(await main(["--record"], { cwd: r.dir, p3: flaky })).toBe(2);
    expect(count()).toEqual({ "code.loc.md": 1, "code.loc.ts": 1, "change.lines.added": 0, "change.lines.deleted": 0 });

    expect(await main(["--record"], { cwd: r.dir, p3: real })).toBe(0);
    const full = { "code.loc.md": 1, "code.loc.ts": 1, "change.lines.added": 2, "change.lines.deleted": 2 };
    expect(count()).toEqual(full);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main(["--record"], { cwd: r.dir, p3: real })).toBe(0);
    expect(count()).toEqual(full);
    expect(log.mock.calls.join("\n")).toContain("足した 0 件・同じコミットの値があって飛ばした 6 件");

    const shown = /** @type {{ values: { target?: string, note?: string, at: string, value: number }[] }} */ (real(["observer", "show", "change.lines.added"]));
    // 2つのコミットは同じ日時なので、並びは記録した時刻（値の ID）で決まり、時計の補正（WSL2 など）で前後しうる。中身だけを比べる
    expect(shown.values.map((v) => [v.value, v.target, v.note])).toEqual(
      expect.arrayContaining([
        [2, "261206-abcde", `commit ${r.head}`],
        [2, undefined, `commit ${r.init}`],
      ]),
    );
    expect(shown.values).toHaveLength(2);
  }, 60_000);

  it("--repo を付けても、途中で失敗した続きだけが入り、付けずに記録した変化とは重ならない", async () => {
    const r = repo();
    const data = join(tmp("gitstats-p3-"), ".p3");
    const real = p3Runner(`node ${P3_BIN} --dir ${data}`, r.dir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    let adds = 0;
    const flaky = (/** @type {string[]} */ args) => {
      if (args[1] === "value" && ++adds === 4) throw new RecordError("わざと失敗");
      return real(args);
    };
    expect(await main(["--record", "--repo", "app", "--since", r.init], { cwd: r.dir, p3: flaky })).toBe(2);
    expect(await main(["--record", "--repo", "app", "--since", r.init], { cwd: r.dir, p3: real })).toBe(0);
    expect(await main(["--record", "--since", r.init], { cwd: r.dir, p3: real })).toBe(0);
    const l = /** @type {{ keys: { key: string, count: number, system?: boolean }[] }} */ (real(["observer", "list"]));
    expect(Object.fromEntries(l.keys.filter((k) => !k.system).map((k) => [k.key, k.count]))).toEqual({
      "code.loc.app.md": 1, "code.loc.app.ts": 1, "code.loc.md": 1, "code.loc.ts": 1, "change.lines.added": 1, "change.lines.deleted": 1,
    });
  }, 60_000);

  it("種別の最後のファイルを消してから記録すると、その項目の最新の値が 0 になり、もう一度動かしても増えない", async () => {
    const r = repo();
    const real = p3Runner(`node ${P3_BIN} --dir ${join(tmp("gitstats-p3-"), ".p3")}`, r.dir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const go = () => main(["--record", "--repo", "app", "--since", "HEAD"], { cwd: r.dir, p3: real });
    expect(await go()).toBe(0);
    execFileSync("git", ["rm", "-q", "b.md"], { cwd: r.dir });
    execFileSync("git", ["commit", "-q", "-m", "消す"], { cwd: r.dir, env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-02T00:00:00Z" } });
    expect(await go()).toBe(0);
    expect(await go()).toBe(0);
    const shown = /** @type {{ values: { value: number }[] }} */ (real(["observer", "show", "code.loc.app.md"]));
    expect(shown.values.map((v) => v.value)).toEqual([0, 1]);
  }, 60_000);
});

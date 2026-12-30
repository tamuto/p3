// SKILL.md に書いた git のコマンドを取り出し、一時の bare リポジトリと2つの作業コピーで実際に動かす。
// 要望 ID の読み方を p3-gitstats と比べるので、道具の外（ここ）に置く（道具どうしは参照しない。test/toolsBoundary.test.ts）。
// 手順をここに写さない（例の名前だけを置き換える）ので、手順を変えるとそのままここで確かめられる
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- 道具は JavaScript のまま配り、型の宣言を持たない
import { requestIdOf } from "../tools/gitstats/src/record.mjs";
// @ts-expect-error -- 同上
import { collect } from "../tools/gitstats/src/stats.mjs";

const ID = "261222-j03n6";
const OTHER = "261222-zzzzz";
const REQ = `req/${ID}-x`;
const STAGE = "stage/1.5.0";

/** SKILL.md の bash のブロック（字下げを外す）のうち、part を含むただ1つのもの */
const skill = readFileSync(new URL("../tools/flow/skills/p3-flow/SKILL.md", import.meta.url), "utf8");
const block = (part: string) => {
  const all = [...skill.matchAll(/^( *)```bash\n([\s\S]*?)^ *```$/gm)].map((m) => m[2].replaceAll(new RegExp(`^${m[1]}`, "gm"), "")).filter((b) => b.includes(part));
  if (all.length !== 1) throw new Error(`「${part}」を含むブロックが ${all.length} 個あります`);
  return all[0];
};
const MERGE = block("git merge --no-ff").replace(/^git push .*\n/m, "");
const PUSH = /^git push .*$/m.exec(block("git merge --no-ff"))?.[0] ?? "";
const TREES = (MERGE.match(/^git rev-parse .*\^\{tree\}.*$/gm) ?? []).join("\n");
const PUSH_REQ = block("git push -u origin");
const CHECK = block("p3-flow check");
const noPush = (text: string) => text.replace(/^git push .*\n/m, "");
const REVERT = noPush(block("git revert --no-commit -m 1"));
const REAPPLY = noPush(block("git revert --no-commit <打ち消しのコミット>"));
const PICKS = block("git log --no-merges --reverse");
const CARRY = noPush(block("git cherry-pick -x"));
/** 公開するコマンドの代わりに、ソースの p3-flow を動かす */
const BIN = fileURLToPath(new URL("../tools/flow/bin/p3-flow.mjs", import.meta.url));
const RETRY = block("git log --first-parent --format") + block("git reset --keep");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

/** 作業コピー */
class Copy {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  git(...args: string[]) {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  sh(script: string) {
    const r = spawnSync("bash", ["-e"], { cwd: this.dir, input: script, encoding: "utf8", env });
    return { code: r.status, text: r.stdout + r.stderr };
  }
  read(path: string) {
    return readFileSync(join(this.dir, path), "utf8");
  }
  write(path: string, text: string) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
  }
  commit(message: string, path: string, text = `${message}\n`) {
    this.write(path, text);
    this.git("add", "--", path);
    this.git("commit", "-q", "-m", message, "--", path);
  }
  /** 公開するコミットの確認。手順の呼び方を、引数を差し替えてソースの p3-flow で動かす */
  check({ branch = STAGE, id = ID, data = ".p3" } = {}) {
    const line = `pnpx @infodb/p3-flow check ${STAGE} main ${ID} .p3`;
    if (CHECK.trim() !== line) throw new Error("確かめるコマンドが SKILL.md の例と違います");
    return this.sh(`"${process.execPath}" "${BIN}" check ${branch} main ${id} ${data}\n`);
  }
}

/** main と stage/1.5.0 のあるリモートと、2つの作業コピー */
function setup({ stage = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "p3-flow-git-"));
  dirs.push(root);
  const remote = join(root, "o.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { env });
  const clone = (name: string) => {
    execFileSync("git", ["clone", "-q", remote, join(root, name)], { env, stdio: "ignore" });
    return new Copy(join(root, name));
  };
  const a = clone("a");
  a.git("switch", "-q", "-C", "main");
  a.write(".p3/t", "todo\n");
  a.write("f", "x\n");
  a.git("add", ".");
  a.git("commit", "-q", "-m", "init");
  a.git("push", "-q", "origin", "main");
  if (stage) a.git("push", "-q", "origin", `main:${STAGE}`);
  a.git("fetch", "-q");
  return { root, a, clone, tip: (b: string) => execFileSync("git", ["rev-parse", b], { cwd: remote, encoding: "utf8", env }).trim() };
}

/** 要望ブランチを作り、タスク1つをコミットする */
const work = (c: Copy, from = `origin/${STAGE}`) => {
  c.git("switch", "-q", "-c", REQ, from, "--no-track");
  c.commit(`${ID}/T001`, "b");
};

describe("手順の git を実際に動かす", () => {
  it("競合する push の後: 未コミットの変更と未追跡のファイルを残してやり直し、両方の成果を公開する", () => {
    const { a, clone, tip } = setup();
    work(a);
    a.write(".p3/t", "doing\n");
    appendFileSync(join(a.dir, "f"), "local\n");
    a.write("note", "mine\n");
    expect(a.sh(MERGE)).toMatchObject({ code: 0 });
    const b = clone("b");
    b.git("switch", "-q", STAGE);
    b.commit(`${OTHER}/T001`, "other");
    b.git("push", "-q");
    expect(a.sh(PUSH).code).not.toBe(0);

    const retry = a.sh(RETRY);
    expect(retry.code, retry.text).toBe(0);
    expect(retry.text).toContain(`Merge ${ID}: ${REQ}`);
    expect(a.git("rev-parse", "HEAD")).toBe(tip(STAGE));
    const theirs = tip(STAGE);
    expect(a.sh(MERGE).code).toBe(0);
    expect(a.check()).toMatchObject({ code: 0, text: expect.stringContaining("コミット 2 件、対象外 0 件") });
    expect(a.sh(PUSH).code).toBe(0);
    expect([a.read(".p3/t"), a.read("f"), a.read("note")]).toEqual(["doing\n", "x\nlocal\n", "mine\n"]);
    expect(tip(STAGE)).toBe(a.git("rev-parse", "HEAD"));
    expect(a.git("log", "-1", "--format=%P")).toBe(`${theirs} ${a.git("rev-parse", REQ)}`);
    expect(a.git("diff", "--name-only", "HEAD^1", "HEAD")).toBe("b");
  }, 60_000);

  it("相手の変更と同じファイルに未コミットの変更があれば、HEAD・索引・作業内容を変えずに失敗する", () => {
    const { a, clone } = setup();
    work(a);
    a.write(".p3/t", "doing\n");
    a.write("note", "mine\n");
    expect(a.sh(MERGE).code).toBe(0);
    const b = clone("b");
    b.git("switch", "-q", STAGE);
    b.commit("記録", ".p3/t", "done\n");
    b.git("push", "-q");
    const state = () => [a.git("rev-parse", "HEAD"), a.git("ls-files", "-s"), a.git("status", "--porcelain"), a.read(".p3/t"), a.read("note")];
    const before = state();
    expect(a.sh(RETRY).code).not.toBe(0);
    expect(state()).toEqual(before);
  }, 60_000);

  /** 手順のマージの後に、手順の2つの git rev-parse を動かす。返すのは要望ブランチと HEAD のツリー ID */
  const mergedTrees = (c: Copy) => {
    const merged = c.sh(MERGE);
    expect(merged.code, merged.text).toBe(0);
    const r = c.sh(TREES);
    expect(r.code, r.text).toBe(0);
    const ids = r.text.trim().split("\n");
    expect(ids).toEqual([expect.stringMatching(/^[0-9a-f]{40}$/), expect.stringMatching(/^[0-9a-f]{40}$/)]);
    return ids;
  };

  it("ほかの要望の割り込みが無いマージは、要望ブランチの先端と HEAD のツリーが一致する", () => {
    const { a } = setup();
    work(a);
    const [req, head] = mergedTrees(a);
    expect(head).toBe(req);
    expect(a.git("log", "-1", "--format=%P").split(" ")).toHaveLength(2);
  }, 60_000);

  it("分岐した後にほかの要望が別のファイルを変えて先に入っていれば、要望ブランチの先端と HEAD のツリーは一致しない", () => {
    const { a, clone } = setup();
    work(a);
    const b = clone("b");
    b.git("switch", "-q", STAGE);
    b.commit(`${OTHER}/T001`, "other");
    b.git("push", "-q");
    const [req, head] = mergedTrees(a);
    expect(head).not.toBe(req);
  }, 60_000);

  it("マイルストーンの付け替え・手元の集約ブランチだけのコミットは対象外として一覧に出て、何も変えずに止まる", () => {
    const { a, clone, tip } = setup();
    // 付け替え: 前のマイルストーンのブランチ（別の要望が入っている）から分岐していた
    a.git("switch", "-q", "-c", "stage/1.4.0", "origin/main", "--no-track");
    a.commit(`${OTHER}/T001 別の要望`, "z");
    a.git("push", "-q", "origin", "stage/1.4.0");
    work(a, "stage/1.4.0");
    expect(a.sh(MERGE).code).toBe(0);
    // 手元だけのコミット: 別の作業コピーで、集約ブランチに直接積んである
    const b = clone("b");
    b.git("switch", "-q", STAGE);
    b.commit("手元だけの作業", "y");
    work(b);
    expect(b.sh(MERGE).code).toBe(0);
    const remote = tip(STAGE);
    for (const [c, found] of [[a, `${OTHER}/T001 別の要望`], [b, "手元だけの作業"]] as [Copy, string][]) {
      const head = c.git("rev-parse", "HEAD");
      const r = c.check();
      expect(r.code).toBe(1);
      expect(r.text.match(/^対象外: .*$/gm)).toEqual([expect.stringContaining(found)]);
      expect(c.git("rev-parse", "HEAD")).toBe(head);
    }
    expect(tip(STAGE)).toBe(remote);
  }, 60_000);

  it("マイルストーンなし: 要望ブランチがリモートに無ければ基準ブランチと、あればそれと比べて push する", () => {
    const { a, tip } = setup({ stage: false });
    work(a, "origin/main");
    expect(a.check({ branch: REQ })).toMatchObject({ code: 0, text: expect.stringContaining("origin/main..HEAD のコミット 1 件") });
    expect(a.sh(PUSH_REQ).code).toBe(0);
    a.commit("記録だけ", ".p3/t", "done\n");
    expect(a.check({ branch: REQ })).toMatchObject({ code: 0, text: expect.stringContaining(`origin/${REQ}..HEAD のコミット 1 件`) });
    expect(a.sh(PUSH_REQ).code).toBe(0);
    expect(tip(REQ)).toBe(a.git("rev-parse", "HEAD"));
    // リモートに届かなければ確かめられないので、0 にしない
    a.git("remote", "set-url", "origin", join(a.dir, "none"));
    expect(a.check({ branch: REQ }).code).not.toBe(0);
  }, 60_000);

  it("ID の無いコミットは、変えたファイルが全部 p3 のデータの中のときだけ通す（外からの移動・外の変更・空のコミット・外にあるデータは通さない）", () => {
    const { root, a } = setup();
    a.git("switch", "-q", "-c", REQ, `origin/${STAGE}`, "--no-track");
    const start = a.git("rev-parse", "HEAD");
    const code = (make: () => void, data = ".p3") => {
      a.git("reset", "-q", "--hard", start);
      make();
      return a.check({ data }).code;
    };
    const record = () => a.commit("記録", ".p3/t", "done\n");
    expect(code(record)).toBe(0);
    expect(code(record, join(a.dir, ".p3"))).toBe(0);
    expect(code(() => (a.git("rm", "-q", ".p3/t"), a.write(".p3/u", "1\n"), a.git("add", "."), a.git("commit", "-q", "-m", "記録の削除")))).toBe(0);
    expect(code(() => a.commit("外", "f", "y\n"))).toBe(1);
    expect(code(() => a.commit("似た名前", ".p3x/t"))).toBe(1);
    expect(code(() => a.commit("空白で始まる名前", " .p3/t"))).toBe(1);
    expect(code(() => (a.git("mv", "f", ".p3/f"), a.git("commit", "-q", "-m", "外から移す")))).toBe(1);
    expect(code(() => a.git("commit", "-q", "--allow-empty", "-m", "空"))).toBe(1);
    mkdirSync(join(root, "data"));
    expect(code(record, join(root, "data"))).toBe(1);
    expect(code(record, a.dir)).toBe(1);
  }, 60_000);

  it("要望 ID の読み方は GitStats と同じ（反復・英小文字や数字との隣接・違う ID の混在・件名と本文）", () => {
    const { a } = setup();
    a.git("switch", "-q", "-c", REQ, `origin/${STAGE}`, "--no-track");
    const start = a.git("rev-parse", "HEAD");
    for (const message of [`${ID} と ${ID}/T001`, `件名\n\n本文 ${ID}`, `${ID}\n\n${OTHER}`, OTHER, `work${ID}`, `${ID}x`, `1${ID}`, `W${ID}`, `Merge ${ID}: work${ID}`, `${ID} ${OTHER}`]) {
      a.git("reset", "-q", "--hard", start);
      a.commit(message, "b");
      expect(a.check().code === 0, message).toBe(requestIdOf(message) === ID);
    }
  }, 60_000);

  it("work{id} の形のブランチでも、手順のマージのメッセージなら ID が1つ読める。ID の無いメッセージのマージは通さない", () => {
    const { a } = setup();
    a.git("switch", "-q", "-c", `work${ID}`, `origin/${STAGE}`, "--no-track");
    a.commit(`${ID}/T001`, "b");
    expect(a.sh(MERGE.replaceAll(REQ, `work${ID}`)).code).toBe(0);
    expect(requestIdOf(a.git("log", "-1", "--format=%B"))).toBe(ID);
    expect(a.check().code).toBe(0);
    a.git("commit", "-q", "--amend", "-m", `Merge branch 'work${ID}'`);
    expect(a.check()).toMatchObject({ code: 1, text: expect.stringContaining(`Merge branch 'work${ID}'`) });
    expect(existsSync(join(a.dir, "b"))).toBe(true);
  }, 60_000);

  it("公開するコミットが無ければ、HEAD が公開済みの別の要望のマージでも通る", () => {
    const { a } = setup();
    a.git("switch", "-q", "-c", `req/${OTHER}-x`, `origin/${STAGE}`, "--no-track");
    a.commit(`${OTHER}/T001`, "z");
    a.git("switch", "-q", "-C", STAGE, `origin/${STAGE}`);
    a.git("merge", "-q", "--no-ff", "-m", `Merge ${OTHER}: req/${OTHER}-x`, `req/${OTHER}-x`);
    a.git("push", "-q", "origin", STAGE);
    expect(a.check()).toMatchObject({ code: 0, text: expect.stringContaining("コミット 0 件、対象外 0 件") });
  }, 60_000);

  it("途中のマージも末尾のマージも、メッセージの要望 ID で1回ずつ確かめる（両親の側のコミットも1回ずつ数える）", () => {
    const { a } = setup();
    a.git("switch", "-q", "-c", REQ, `origin/${STAGE}`, "--no-track");
    const start = a.git("rev-parse", "HEAD");
    /** 要望ブランチの途中か末尾に、このメッセージのマージを置く */
    const merged = (message: string, last: boolean) => {
      a.git("switch", "-q", "-C", "side", start);
      a.commit(`${ID}/T001`, "side");
      a.git("switch", "-q", "-C", REQ, start);
      a.commit(`${ID}/T002`, "main");
      a.git("merge", "-q", "--no-ff", "-m", message, "side");
      const sha = a.git("rev-parse", "--short", "HEAD");
      if (!last) a.commit(`${ID}/T003`, "after");
      return { r: a.check(), sha };
    };
    for (const last of [true, false]) {
      for (const message of [`Merge ${ID}: x`, `Merge ${ID}: req/${ID}-x`]) expect(merged(message, last).r, message).toMatchObject({ code: 0, text: expect.stringContaining(`コミット ${last ? 3 : 4} 件、対象外 0 件`) });
      for (const message of [`Merge ${OTHER}: x`, `Merge ${ID}: ${OTHER}`, "Merge side"]) {
        const { r, sha } = merged(message, last);
        expect(r.code, message).toBe(1);
        expect(r.text.match(/^対象外: .*$/gm), message).toEqual([expect.stringContaining(sha)]);
      }
    }
  }, 60_000);

  /** 手順の外す・入れ直すを動かし、記録する範囲と公開の確認を確かめて push する。返すのは足したコミット */
  const publish = (c: Copy, script: string, branch = STAGE) => {
    c.git("fetch", "-q");
    const before = c.git("rev-parse", `origin/${branch}`);
    const r = c.sh(script);
    expect(r.code, r.text).toBe(0);
    const checked = c.check({ branch });
    expect(checked.code, checked.text).toBe(0);
    const added = c.git("log", "--reverse", "--format=%H", `${before}..HEAD`).split("\n");
    // GitStats の記録の範囲（控えた先頭から）に、足したコミットが漏れなく入る
    expect(collect({ cwd: c.dir, since: before }).changes.map((x: { sha: string }) => x.sha).reverse()).toEqual(added);
    c.git("push", "-q", "origin", branch);
    return added;
  };

  it("要望を外すと後の独立した変更は残り、マージし直しでは戻らず、打ち消しの打ち消しで戻る", () => {
    const { a, tip } = setup();
    work(a);
    a.commit(`${ID}/T001 2つ目`, "c");
    expect(a.sh(MERGE).code).toBe(0);
    const merge = a.git("rev-parse", "HEAD");
    a.commit(`${OTHER}/T001 後の要望`, "d");
    a.git("push", "-q", "origin", STAGE);
    const full = a.git("rev-parse", "HEAD^{tree}");

    const [revert] = publish(a, REVERT.replaceAll("<取り込みのマージ>", merge));
    expect(a.git("ls-tree", "--name-only", "HEAD")).toBe(".p3\nd\nf");

    a.git("merge", "--no-ff", "-m", `Merge ${ID}: ${REQ}`, REQ);
    expect(a.git("rev-parse", "HEAD")).toBe(tip(STAGE));
    expect(existsSync(join(a.dir, "b"))).toBe(false);

    publish(a, REAPPLY.replaceAll("<打ち消しのコミット>", revert));
    expect(a.git("rev-parse", "HEAD^{tree}")).toBe(full);
  }, 60_000);

  it("別のマイルストーンへは要望のコミットだけを写し、分岐元の別の要望は混ざらず、先の変更は残る", () => {
    const { a } = setup();
    a.git("switch", "-q", "-C", STAGE, `origin/${STAGE}`);
    a.commit(`${OTHER}/T001 分岐元にある別の要望`, "z");
    a.git("push", "-q", "origin", STAGE);
    work(a);
    a.commit(`${ID}/T002`, "c");
    expect(a.sh(MERGE).code).toBe(0);
    const merge = a.git("rev-parse", "HEAD");
    a.git("push", "-q", "origin", STAGE);
    a.git("switch", "-q", "-c", "stage/1.6.0", "origin/main", "--no-track");
    a.commit("次の版の記録", ".p3/t", "next\n");
    a.commit(`${OTHER}/T002 先にある変更`, "n");
    a.git("push", "-q", "origin", "stage/1.6.0");

    const picks = a.sh(PICKS.replaceAll("<取り込みのマージ>", merge)).text.trim().split("\n");
    expect(picks).toHaveLength(2);
    expect(publish(a, CARRY.replace("<写すコミット（古い順）>", picks.join(" ")), "stage/1.6.0")).toHaveLength(2);
    expect(a.git("ls-tree", "--name-only", "HEAD")).toBe(".p3\nb\nc\nf\nn");
    expect(a.read(".p3/t")).toBe("next\n");
  }, 60_000);
});

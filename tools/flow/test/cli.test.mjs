import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, sectionText, SKILL_SOURCE, TARGETS } from "../src/cli.mjs";

/** @type {string[]} */
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});
const project = () => {
  const d = mkdtempSync(join(tmpdir(), "p3-flow-"));
  dirs.push(d);
  return d;
};
const run = (/** @type {string[]} */ argv, /** @type {string} */ cwd) => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = main(argv, { cwd });
  const text = [...out.mock.calls, ...err.mock.calls].join("\n");
  out.mockRestore();
  err.mockRestore();
  return { code, text };
};

const source = readFileSync(SKILL_SOURCE, "utf8");
const read = (/** @type {string} */ d, /** @type {string} */ path) => readFileSync(join(d, path), "utf8");
const { claude, codex } = TARGETS;

describe("p3-flow skill", () => {
  it.each(/** @type {const} */ ([["claude", ["claude"]], ["codex", ["codex"]], ["both", ["claude", "codex"]]]))(
    "%s: 選んだ先だけに原本を置き、AGENTS.md の節はその先を指す。CLAUDE.md は作らない",
    (choice, kinds) => {
      const d = project();
      expect(run(["skill", choice, "--force"], d).code).toBe(0);
      for (const k of /** @type {const} */ (["claude", "codex"])) {
        if (/** @type {readonly string[]} */ (kinds).includes(k)) expect(read(d, TARGETS[k].path)).toBe(source);
        else expect(existsSync(join(d, TARGETS[k].path))).toBe(false);
      }
      expect(read(d, "AGENTS.md")).toBe(sectionText(kinds));
      expect(existsSync(join(d, "CLAUDE.md"))).toBe(false);
    },
  );

  it("節は、指定の文面だけ", () => {
    expect(sectionText(["claude"])).toBe(
      "## 開発フロー（p3-flow）\n\n- ブランチ・コミット・マージ・push は p3-flow のスキルに従う（AI が集約ブランチへ push してよい。基準ブランチは更新しない）\n- スキル: `.claude/skills/p3-flow/SKILL.md`\n",
    );
  });

  it("ある AGENTS.md には追記し、2回目は何も書き換えない", () => {
    const d = project();
    writeFileSync(join(d, "AGENTS.md"), "# 決まり\n");
    run(["skill", "claude"], d);
    const first = read(d, "AGENTS.md");
    expect(first).toBe(`# 決まり\n\n${sectionText(["claude"])}`);
    const r = run(["skill", "claude"], d);
    expect(r.code).toBe(0);
    expect(r.text).not.toMatch(/作成|更新|保護/);
    expect(read(d, "AGENTS.md")).toBe(first);
  });

  it("違うスキルと節は守り、--force で同梱の版にする。節の外の文は残る", () => {
    const d = project();
    run(["skill", "claude"], d);
    writeFileSync(join(d, claude.path), source.replace("name: p3-flow", "name: 手で直した"));
    const edited = `# 前\n\n${sectionText(["claude"])}手で足した行\n\n## 検証\n\npnpm check\n`;
    writeFileSync(join(d, "AGENTS.md"), edited);
    const kept = run(["skill", "claude"], d);
    expect(kept.code).toBe(0);
    expect(kept.text).toContain("2 行目から違います");
    expect(kept.text).toContain("p3-flow skill claude --force");
    expect(read(d, "AGENTS.md")).toBe(edited);
    expect(read(d, claude.path)).toContain("手で直した");
    expect(run(["skill", "claude", "--force"], d).code).toBe(0);
    expect(read(d, claude.path)).toBe(source);
    expect(read(d, "AGENTS.md")).toBe(`# 前\n\n${sectionText(["claude"])}\n## 検証\n\npnpm check\n`);
  });

  it("後から別の先を足すと節は守り、--force で両方を指す。選ばなかった先は変えない", () => {
    const d = project();
    run(["skill", "claude"], d);
    writeFileSync(join(d, claude.path), "手で直した");
    expect(run(["skill", "codex"], d).text).toContain("保護  AGENTS.md");
    run(["skill", "codex", "--force"], d);
    expect(read(d, claude.path)).toBe("手で直した");
    expect(read(d, "AGENTS.md")).toBe(sectionText(["claude", "codex"]));
  });

  it.each([
    ["節が複数", `${sectionText(["claude"])}\n${sectionText(["claude"])}`],
    ["見出しでない", "開発フロー（p3-flow）はこちら\n"],
  ])("%s のときは、--force でも AGENTS.md を変えない", (_, text) => {
    const d = project();
    writeFileSync(join(d, "AGENTS.md"), text);
    const r = run(["skill", "claude", "--force"], d);
    expect(r.text).toContain("手で1つの節");
    expect(read(d, "AGENTS.md")).toBe(text);
  });

  const EXAMPLE = "## 開発フロー（p3-flow）\n\n例\n\n# 例の見出し\n";
  // 開始の囲みと、閉じない行（違う記号・短い同じ記号・後ろに文字のある同じ記号）、閉じる行（同じ長さか、より長い）
  const FENCES = /** @type {const} */ ([
    ["````md", "~~~~~\n```\n```` x", "````"],
    ["````md", "~~~~", "``````  "],
    ["~~~~", "`````\n~~~\n~~~~ x", "~~~~"],
    ["~~~~", "```", "~~~~~~"],
  ]);

  it.each(FENCES)("コードの囲み（%s）の中の見出しは節にも境界にも数えず、--force で外側の節だけを更新する", (open, not, close) => {
    const code = `${open}\n${not}\n${EXAMPLE}${close}\n`;
    const d = project();
    const before = `# 前\n\n${code}\n`;
    const after = `## 検証\n\n${code}pnpm check\n`;
    writeFileSync(join(d, "AGENTS.md"), `${before}## 開発フロー（p3-flow）\n\n古い文\n\n${code}\n${after}`);
    expect(run(["skill", "claude", "--force"], d).code).toBe(0);
    expect(read(d, "AGENTS.md")).toBe(`${before}${sectionText(["claude"])}\n${after}`);
  });

  it.each(FENCES)("対象の見出しがコードの囲み（%s）の中にしか無い・外側で重なるときは、--force でも変えない", (open, not, close) => {
    const code = `${open}\n${not}\n${EXAMPLE}${close}\n`;
    for (const text of [`# 前\n\n${code}\n後\n`, `${sectionText(["claude"])}\n${code}\n${sectionText(["claude"])}`]) {
      const d = project();
      writeFileSync(join(d, "AGENTS.md"), text);
      expect(run(["skill", "claude", "--force"], d).text).toContain("保護  AGENTS.md");
      expect(read(d, "AGENTS.md")).toBe(text);
    }
  });

  it("置けない先はエラーにして終了コード 2。ほかの先は置き、節に載せない", () => {
    const d = project();
    writeFileSync(join(d, ".claude"), "ファイルなのでフォルダを作れない");
    const r = run(["skill", "both"], d);
    expect(r.code).toBe(2);
    expect(r.text).toContain(`エラー  ${claude.path}`);
    expect(read(d, codex.path)).toBe(source);
    expect(read(d, "AGENTS.md")).toBe(sectionText(["codex"]));
  });

  it("AGENTS.md を読めなければ終了コード 2", () => {
    const d = project();
    mkdirSync(join(d, "AGENTS.md"));
    const r = run(["skill", "claude"], d);
    expect(r.code).toBe(2);
    expect(r.text).toContain("エラー  AGENTS.md");
  });

  it.each([[[]], [["skill"]], [["skill", "--force"]], [["skill", "gemini"]], [["skill", "claude", "codex"]], [["merge"]]])(
    "指定が違う %j は、何も置かずに使い方を出して終了コード 1",
    (argv) => {
      const d = project();
      const r = run(argv, d);
      expect(r.code).toBe(1);
      expect(r.text).toContain("skill claude|codex|both [--force]");
      for (const p of [".claude", ".agents", "AGENTS.md"]) expect(existsSync(join(d, p))).toBe(false);
    },
  );

  it.each([[["check"]], [["check", "a", "b", "c"]], [["check", "a", "b", "c", "d", "e"]]])("check の引数の過不足 %j は、使い方を出して終了コード 1", (argv) => {
    const r = run(argv, project());
    expect(r.code).toBe(1);
    expect(r.text).toContain("check <集約ブランチ> <基準ブランチ> <要望ID> <データフォルダ>");
  });

  it("check は git で確かめられなければ終了コード 1", () => {
    const r = run(["check", "stage/1.5.0", "main", "261222-j03n6", "."], project());
    expect(r.code).toBe(1);
    expect(r.text).toContain("確かめられません");
  });

  it("手順書に確認のプログラムの本文は無く、コマンドで呼ぶ", () => {
    expect(source).toContain("pnpx @infodb/p3-flow check stage/1.5.0 main 261222-j03n6 .p3");
    expect(source).not.toMatch(/input-type=module|execFileSync/);
  });

  it("--help は使い方を出して終了コード 0", () => {
    const r = run(["--help"], project());
    expect(r.code).toBe(0);
    expect(r.text).toContain("skill claude|codex|both [--force]");
  });
});

describe("スキルの手順", () => {
  const skill = readFileSync(SKILL_SOURCE, "utf8");
  const flat = skill.replace(/\s+/g, " ");

  it("集約ブランチは p3 の判定を読み、基準ブランチ・force・以前の流れ（main へのマージ・ブランチの削除）を含まない", () => {
    for (const s of ["`integration`", "git ls-remote --symref origin HEAD", "AI は直接コミット・マージ・push しない", "`--force`（`--force-with-lease` も）は使わない", "推測で代えず"]) expect(flat).toContain(s);
    expect(skill).not.toMatch(/git push origin (main|master)\b|git branch -d|push origin --delete|p3-flow (merge|review)|p3flowTarget/);
  });

  it("マイルストーンあり・なしの両方で、push の後に GitStats（--repo つき）を記録し、欠けたら未完了にする", () => {
    for (const s of ["git merge --no-ff -m", "git push -u origin req/", "--record --repo app --since 'HEAD^1'", "--record --repo app --since <分岐元>", "GitStats が p3 に記録されている", "1つでも欠けていれば未完了", "足りない記録だけを足す"]) expect(flat).toContain(s);
  });

  it("開発の過程（flow.request）は登録も記録もしない", () => {
    expect(skill).not.toMatch(/flow\.request|開発の過程|observer (key|value) add/);
  });

  /** 見出しで始まる節の本文（次の見出しの前まで。空白はならす） */
  const section = (/** @type {string} */ heading) => {
    const rest = skill.slice(skill.indexOf(`\n${heading}`) + 1);
    const next = rest.slice(1).search(/\n##+ /);
    return (next < 0 ? rest : rest.slice(0, next + 1)).replace(/\s+/g, "");
  };

  it.each([
    ["### 4. 検証する", ["まず原因を確かめる", "今の要望の変更が原因", "直して流し直す。全部通れば、止まらずに先へ進む", "何も直さず回し直すと通る失敗", "回し直して全部通っても先へ進まず、止まる", "集約ブランチへマージする前", "要望ブランチをpushする前"]],
    ["### 5a.", ["失敗の扱いは4と同じ", "回し直して通ってもpushせず、止まる"]],
    ["## 衝突したとき", ["解決したら検証を全部通す**（失敗の扱いは4と同じ）"]],
    ["## 止まるとき", ["最後のタスクに理由を付ける", "失敗したテスト・原因を調べた内容・回し直しの結果"]],
  ])("検証の失敗: %s に、続行と停止の条件がある", (heading, expected) => {
    for (const s of expected) expect(section(heading)).toContain(s.replace(/\s+/g, ""));
  });
});

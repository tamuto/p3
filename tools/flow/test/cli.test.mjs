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

  it("マイルストーンあり・なしの両方で、push の後に GitStats（--repo つき）と flow.request を記録し、欠けたら未完了にする", () => {
    for (const s of ["git merge --no-ff -m", "git push -u origin req/", "--record --repo app --since 'HEAD^1'", "--record --repo app --since <分岐元>", "observer value add flow.request -", "1つでも欠けていれば未完了", "足りない記録だけを足す"]) expect(flat).toContain(s);
  });

  it("flow.request の例は JSON として読め、成否の欄が無い", () => {
    const json = JSON.parse(/<<'JSON'\n([\s\S]*?)\n\s*JSON\n/.exec(skill)?.[1] ?? "");
    expect(Object.keys(json)).toEqual(["repo", "milestone", "request", "baseBranch", "integrationBranch", "requestBranch", "branchPoint", "tasks", "mergeCommit", "push"]);
    expect(Object.keys(json.push)).toEqual(["branch", "commit"]);
  });
});

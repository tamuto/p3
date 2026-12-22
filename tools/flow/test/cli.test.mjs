import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, SKILL_SOURCE, TARGETS } from "../src/cli.mjs";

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

describe("p3-flow skill", () => {
  it("p3 の無いフォルダに、Claude と Codex の2か所へ原本と同じ内容を置く", () => {
    const d = project();
    const r = run(["skill"], d);
    expect(r.code).toBe(0);
    for (const t of TARGETS) {
      expect(readFileSync(join(d, t.path), "utf8")).toBe(readFileSync(SKILL_SOURCE, "utf8"));
      expect(r.text).toContain(`作成    ${t.path}`);
    }
  });

  it("2回目と、片方を書き換えた後は上書きせず、飛ばしたパスを出す", () => {
    const d = project();
    run(["skill"], d);
    writeFileSync(join(d, TARGETS[0].path), "手で直した");
    const r = run(["skill"], d);
    expect(r.code).toBe(0);
    expect(readFileSync(join(d, TARGETS[0].path), "utf8")).toBe("手で直した");
    for (const t of TARGETS) expect(r.text).toContain(`飛ばした ${t.path}`);
  });

  it("片方だけあれば、無い方だけを置く", () => {
    const d = project();
    mkdirSync(join(d, ".agents/skills/p3-flow"), { recursive: true });
    writeFileSync(join(d, TARGETS[1].path), "既にある");
    const r = run(["skill"], d);
    expect(r.text).toContain(`作成    ${TARGETS[0].path}`);
    expect(r.text).toContain(`飛ばした ${TARGETS[1].path}`);
    expect(readFileSync(join(d, TARGETS[1].path), "utf8")).toBe("既にある");
  });

  it("置けない先はエラーとして分けて出し、終了コード 2（飛ばしたのとは区別する）", () => {
    const d = project();
    writeFileSync(join(d, ".claude"), "ファイルなのでフォルダを作れない");
    const r = run(["skill"], d);
    expect(r.code).toBe(2);
    expect(r.text).toMatch(new RegExp(`エラー  ${TARGETS[0].path.replaceAll(".", "\\.")}`));
    expect(r.text).toContain(`作成    ${TARGETS[1].path}`);
  });

  it("知らない引数と引数なしは終了コード 1、--help は 0", () => {
    const d = project();
    expect(run(["merge"], d).code).toBe(1);
    expect(run(["skill", "--force"], d).code).toBe(1);
    expect(run([], d).code).toBe(1);
    expect(run(["--help"], d).code).toBe(0);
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

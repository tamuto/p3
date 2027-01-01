import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRONT_SOURCE, main, sectionText, SKILL_SOURCE, TARGETS } from "../src/cli.mjs";

/** @type {string[]} */
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const temp = () => {
  // git の返すパスと比べるので、実体のパスにする
  const d = realpathSync(mkdtempSync(join(tmpdir(), "p3-flow-")));
  dirs.push(d);
  return d;
};
/** p3 のデータのフォルダ（project.yaml だけ） */
const data = (/** @type {string} */ dir) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "project.yaml"), "name: sample\n");
  return dir;
};
/** .p3 のあるフォルダ（git 管理外） */
const project = () => {
  const d = temp();
  data(join(d, ".p3"));
  return d;
};

/**
 * p3 の代わり（通信しない）。whoami の決め方だけをまねる: --dir → --project（名前は known だけ）→ 今いる場所の .p3
 * （git のメインの作業ツリー → 上へ辿る）。呼ばれた引数と場所を log に1行ずつ残す
 */
const fakeP3 = (/** @type {string} */ known = "") => {
  const dir = join(temp(), "with space");
  mkdirSync(dir);
  const file = join(dir, "p3 stub.mjs");
  const log = join(dir, "log");
  writeFileSync(
    file,
    `import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
const args = process.argv.slice(2);
const cwd = process.cwd();
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd }) + "\\n");
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const has = (d) => existsSync(join(d, "project.yaml"));
const fail = (m) => { console.error(m); process.exit(1); };
let dataDir;
if (value("--dir")) dataDir = resolve(cwd, value("--dir"));
else if (value("--project")) dataDir = value("--project") === "sample" ? ${JSON.stringify(known)} : fail("登録されていません: " + value("--project"));
else {
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  const main = common.endsWith("/.git") ? [dirname(common)] : [];
  const up = [];
  for (let d = cwd; ; d = dirname(d)) { up.push(d); if (dirname(d) === d) break; }
  dataDir = [...main, ...up].map((d) => join(d, ".p3")).find(has) ?? fail(".p3/project.yaml がありません");
}
if (!has(dataDir)) fail("project.yaml がありません: " + dataDir);
console.log(JSON.stringify({ project: "sample", dataDir }));
`,
  );
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => /** @type {{ args: string[], cwd: string }} */ (JSON.parse(l))) : []);
  return { command: `"${process.execPath}" '${file}'`, file, calls };
};
const exec = (/** @type {string[]} */ argv, /** @type {string} */ cwd) => {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = main(argv, { cwd });
  const text = [...out.mock.calls, ...err.mock.calls].join("\n");
  out.mockRestore();
  err.mockRestore();
  return { code, text };
};

/** skill には p3 の代わりを渡して動かす */
const run = (/** @type {string[]} */ argv, /** @type {string} */ cwd) => exec(argv[0] === "skill" ? [...argv, "--p3", fakeP3().command] : argv, cwd);

const source = readFileSync(SKILL_SOURCE, "utf8");
const frontSource = readFileSync(FRONT_SOURCE, "utf8");
const read = (/** @type {string} */ d, /** @type {string} */ path) => readFileSync(join(d, path), "utf8");
const { claude, agents } = TARGETS;
/** フォルダの中身（相対パス → 内容。フォルダも数え、.git は見ない） */
const snapshot = (/** @type {string} */ dir) =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((e) => /** @type {const} */ ([join(e.parentPath, e.name).slice(dir.length + 1), e]))
      .filter(([path]) => path.split("/")[0] !== ".git")
      .map(([path, e]) => [path, e.isFile() ? readFileSync(join(dir, path), "utf8") : ""]),
  );

describe("p3-flow skill", () => {
  it.each(/** @type {const} */ ([["claude", ["claude"]], ["agents", ["agents"]], ["both", ["claude", "agents"]]]))(
    "%s: 選んだ先だけに p3-flow の原本を置き、p3-front は置かず、AGENTS.md の節はその先を指す。CLAUDE.md は作らない",
    (choice, kinds) => {
      const d = project();
      expect(run(["skill", choice, "--force"], d).code).toBe(0);
      for (const k of /** @type {const} */ (["claude", "agents"])) {
        if (/** @type {readonly string[]} */ (kinds).includes(k)) expect(read(d, TARGETS[k].path)).toBe(source);
        else expect(existsSync(join(d, TARGETS[k].path))).toBe(false);
        expect(existsSync(join(d, TARGETS[k].front))).toBe(false);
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
    expect(run(["skill", "agents"], d).text).toContain("保護  AGENTS.md");
    run(["skill", "agents", "--force"], d);
    expect(read(d, claude.path)).toBe("手で直した");
    expect(read(d, "AGENTS.md")).toBe(sectionText(["claude", "agents"]));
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
    expect(read(d, agents.path)).toBe(source);
    expect(read(d, "AGENTS.md")).toBe(sectionText(["agents"]));
  });

  it("AGENTS.md を読めなければ終了コード 2", () => {
    const d = project();
    mkdirSync(join(d, "AGENTS.md"));
    const r = run(["skill", "claude"], d);
    expect(r.code).toBe(2);
    expect(r.text).toContain("エラー  AGENTS.md");
  });

  it.each([[[]], [["skill"]], [["skill", "--force"]], [["skill", "gemini"]], [["skill", "claude", "agents"]], [["skill", "codex"]], [["skill", "codex", "--force"]], [["skill", "claude", "--front"]], [["skill", "claude", "--front", "--force"]], [["skill", "claude", "--front="]], [["skill", "claude", "--front", " "]], [["skill", "claude", "--front", "codex", "--force"]], [["skill", "claude", "--front", "gemini"]], [["skill", "claude", "--unknown"]], [["skill", "claude", "--project="]], [["skill", "claude", "--dir", ""]], [["skill", "claude", "--project"]], [["skill", "claude", "--worker", "claude"]], [["skill", "claude", "--worker", "codex", "--force"]], [["skill", "claude", "--front", "claude", "--worker"]], [["skill", "claude", "--front", "claude", "--worker", "--force"]], [["skill", "claude", "--front", "claude", "--worker="]], [["skill", "claude", "--front", "claude", "--worker", "", "--force"]], [["skill", "claude", "--front", "claude", "--worker", " ", "--force"]], [["skill", "claude", "--front", "claude", "--worker", "gemini", "--force"]], [["skill", "claude", "--front", "claude", "--worker", "Codex"]], [["merge"]]])(
    "指定が違う %j は、何も置かずに使い方を出して終了コード 1",
    (argv) => {
      const d = project();
      const p3 = fakeP3();
      const r = exec(argv[0] === "skill" ? ["skill", "--p3", p3.command, ...argv.slice(1)] : argv, d);
      expect(r.code).toBe(1);
      expect(p3.calls()).toEqual([]); // 引数を確かめるまで p3 を呼ばない
      expect(r.text).toContain("skill claude|agents|both [--front <claude|agents|both>] [--worker <claude|codex>] [--force] [--project <名前>] [--dir <フォルダ>] [--p3 <コマンド>]");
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
    expect(r.text).toContain("skill claude|agents|both [--front <claude|agents|both>] [--worker <claude|codex>] [--force]");
  });
});

describe("p3-flow skill --front", () => {
  const KINDS = /** @type {const} */ (["claude", "agents"]);
  const OF = /** @type {const} */ ({ claude: ["claude"], agents: ["agents"], both: ["claude", "agents"] });
  const CHOICE = /** @type {const} */ (["claude", "agents", "both"]);

  it.each(CHOICE.flatMap((choice) => CHOICE.map((front) => /** @type {const} */ ([choice, front]))))(
    "%s --front %s: p3-flow は両方の指定の先に、p3-front は --front の先だけに原本を置き、各パスを1回だけ表示する",
    (choice, front) => {
      const d = project();
      const r = run(["skill", choice, "--front", front], d);
      expect(r.code).toBe(0);
      const flows = KINDS.filter((k) => [...OF[choice], ...OF[front]].includes(k));
      const fronts = KINDS.filter((k) => /** @type {readonly string[]} */ (OF[front]).includes(k));
      for (const k of KINDS) {
        const has = (/** @type {readonly string[]} */ list, /** @type {string} */ path, /** @type {string} */ text) => {
          expect(existsSync(join(d, path)), path).toBe(list.includes(k));
          if (list.includes(k)) expect(read(d, path)).toBe(text);
          expect(r.text.split("\n").filter((l) => l.includes(path)), path).toEqual(list.includes(k) ? [`作成  ${path}`] : []);
        };
        has(flows, TARGETS[k].path, source);
        has(fronts, TARGETS[k].front, frontSource);
      }
      expect(read(d, "AGENTS.md")).toBe(sectionText(flows, fronts));
    },
  );

  it("節は、p3-flow とフロント担当のパスを分けて示す", () => {
    expect(sectionText(["claude", "agents"], ["agents"])).toBe(
      "## 開発フロー（p3-flow）\n\n- ブランチ・コミット・マージ・push は p3-flow のスキルに従う（AI が集約ブランチへ push してよい。基準ブランチは更新しない）\n- スキル: `.claude/skills/p3-flow/SKILL.md`・`.agents/skills/p3-flow/SKILL.md`\n- フロント担当のスキル（人との窓口とレビュー役。ワーカーは使わない）: `.agents/skills/p3-front/SKILL.md`\n- ワーカー: `claude`（Claude Code）\n",
    );
  });

  it("p3-front も、同じなら同一、違えば保護し、再実行の案内に --front を残し、--force で同梱の版にする", () => {
    const d = project();
    const args = ["skill", "claude", "--front", "agents"];
    run(args, d);
    const same = run(args, d);
    expect(same.code).toBe(0);
    expect(same.text).toContain(`同一  ${agents.front}`);
    expect(same.text).not.toMatch(/作成|更新|保護/);
    writeFileSync(join(d, agents.front), "手で直した");
    const kept = run(args, d);
    expect(kept.code).toBe(0);
    expect(kept.text).toContain(`保護  ${agents.front}: 1 行目から違います`);
    expect(kept.text).toContain("p3-flow skill claude --front agents --force");
    expect(read(d, agents.front)).toBe("手で直した");
    // --front を付けなければ、--force でも p3-front は変えない
    run(["skill", "both", "--force"], d);
    expect(read(d, agents.front)).toBe("手で直した");
    expect(run([...args, "--force"], d).text).toContain(`更新  ${agents.front}`);
    expect(read(d, agents.front)).toBe(frontSource);
  });

  it("節は前に置いたスキルも載せる。違えば保護し、--force でも節の外とコードの例は変えない", () => {
    const d = project();
    run(["skill", "claude", "--front", "claude"], d);
    const code = "```md\n## 開発フロー（p3-flow）\n\n例\n```\n";
    const before = `# 前\n\n${code}\n`;
    const after = `## 検証\n\n${code}pnpm check\n`;
    const old = `${before}${sectionText(["claude"], ["claude"])}\n${after}`;
    writeFileSync(join(d, "AGENTS.md"), old);
    const kept = run(["skill", "agents"], d);
    expect(kept.text).toContain("保護  AGENTS.md");
    expect(read(d, "AGENTS.md")).toBe(old);
    expect(run(["skill", "agents", "--force"], d).code).toBe(0);
    expect(read(d, "AGENTS.md")).toBe(`${before}${sectionText(["claude", "agents"], ["claude"])}\n${after}`);
    // 消したスキルは載せない
    rmSync(join(d, claude.front));
    run(["skill", "agents", "--force"], d);
    expect(read(d, "AGENTS.md")).toBe(`${before}${sectionText(["claude", "agents"])}\n${after}`);
  });

  it.each([[["codex"]], [["claude", "--front", "codex"]], [["claude", "--front", ""]], [["claude", "--front"]], [["claude", "--worker", "claude"]], [["claude", "--worker", "codex"]], [["claude", "--front", "claude", "--worker"]], [["claude", "--front", "claude", "--worker", ""]], [["claude", "--front", "claude", "--worker", " "]], [["claude", "--front", "claude", "--worker", "gemini"]]])("%j は、置いたファイルがあっても --force で変えず、終了コード 1", (args) => {
    const d = project();
    run(["skill", "both", "--front", "both"], d);
    for (const path of [claude.path, agents.front, "AGENTS.md"]) writeFileSync(join(d, path), "手で直した");
    const before = snapshot(d);
    const p3 = fakeP3();
    const r = exec(["skill", "--force", "--p3", p3.command, ...args], d);
    expect(r.code).toBe(1);
    expect(r.text).toContain("使い方: p3-flow skill claude|agents|both");
    expect(p3.calls()).toEqual([]);
    expect(snapshot(d)).toEqual(before);
  });

  it("p3-front を置けなければ、対象のパスを出して終了コード 2。ほかは置き、節に載せない", () => {
    for (const block of /** @type {const} */ (["file", "directory"])) {
      const d = project();
      // 親がファイルなのでフォルダを作れない・置く先がフォルダなので読めない
      if (block === "file") {
        mkdirSync(join(d, ".agents", "skills"), { recursive: true });
        writeFileSync(join(d, ".agents", "skills", "p3-front"), "");
      } else mkdirSync(join(d, agents.front), { recursive: true });
      for (const force of [[], ["--force"]]) {
        const r = run(["skill", "claude", "--front", "both", ...force], d);
        expect(r.code, block).toBe(2);
        expect(r.text).toContain(`エラー  ${agents.front}: `);
        expect(read(d, agents.path)).toBe(source);
        expect(read(d, claude.front)).toBe(frontSource);
        expect(read(d, "AGENTS.md")).toBe(sectionText(["claude", "agents"], ["claude"]));
      }
    }
  });
});

describe("p3-flow skill --worker", () => {
  const CLAUDE = "- ワーカー: `claude`（Claude Code）";
  const CODEX = "- ワーカー: `codex`（Codex CLI）";
  const workerLines = (/** @type {string} */ text) => text.split("\n").filter((l) => l.startsWith("- ワーカー:"));

  it("節のワーカーの行は、フロント担当のスキルがあるときだけ、その次の行に出る", () => {
    const front = "- フロント担当のスキル（人との窓口とレビュー役。ワーカーは使わない）: `.claude/skills/p3-front/SKILL.md`";
    for (const [worker, line] of /** @type {const} */ ([["claude", CLAUDE], ["codex", CODEX]])) {
      expect(sectionText(["claude"], ["claude"], worker).endsWith(`\n${front}\n${line}\n`)).toBe(true);
      expect(sectionText(["claude"], [], worker)).toBe(sectionText(["claude"]));
      expect(workerLines(sectionText(["claude"], [], worker))).toEqual([]);
    }
  });

  it.each(/** @type {const} */ (["claude", "agents", "both"]))("--front %s: --worker を省くと claude で、ワーカーを変えても置く先とファイルは同じ", (front) => {
    const [omitted, claudeWorker, codexWorker] = [[], ["--worker", "claude"], ["--worker", "codex"]].map((args) => {
      const d = project();
      expect(run(["skill", "agents", "--front", front, ...args], d).code).toBe(0);
      const { "AGENTS.md": section, ...files } = snapshot(d);
      return { section, files };
    });
    expect(claudeWorker).toEqual(omitted);
    expect(codexWorker.files).toEqual(omitted.files);
    expect(workerLines(omitted.section)).toEqual([CLAUDE]);
    expect(workerLines(codexWorker.section)).toEqual([CODEX]);
    expect(codexWorker.section).toBe(omitted.section.replace(CLAUDE, CODEX));
  });

  it("p3-front が1つも置けなければ、ワーカーの行を出さない", () => {
    const d = project();
    mkdirSync(join(d, ".claude", "skills"), { recursive: true });
    writeFileSync(join(d, ".claude", "skills", "p3-front"), "");
    expect(run(["skill", "claude", "--front", "claude", "--worker", "codex"], d).code).toBe(2);
    expect(read(d, "AGENTS.md")).toBe(sectionText(["claude"]));
    expect(workerLines(read(d, "AGENTS.md"))).toEqual([]);
  });

  it("--front が無くても置いてある p3-front があれば claude の行になり、codex の節は守り、--force で節の外と p3-front を残して直す", () => {
    const d = project();
    const args = ["skill", "agents", "--front", "claude", "--worker", "codex"];
    run(args, d);
    const same = run(args, d);
    expect(same.text).not.toMatch(/作成|更新|保護/);
    writeFileSync(join(d, claude.front), "手で直した");
    const edited = `# 前\n\n${sectionText(["claude", "agents"], ["claude"], "codex")}\n## 検証\n\npnpm check\n`;
    writeFileSync(join(d, "AGENTS.md"), edited);
    const kept = run(["skill", "agents"], d);
    expect(kept.code).toBe(0);
    expect(kept.text).toContain("保護  AGENTS.md");
    expect(read(d, "AGENTS.md")).toBe(edited);
    expect(run(["skill", "agents", "--force"], d).code).toBe(0);
    expect(read(d, "AGENTS.md")).toBe(edited.replace(CODEX, CLAUDE));
    expect(read(d, claude.front)).toBe("手で直した");
  });

  it("節がまだ無く、置いてある p3-front があれば、claude の行を足す", () => {
    const d = project();
    run(["skill", "claude", "--front", "claude", "--worker", "codex"], d);
    rmSync(join(d, "AGENTS.md"));
    run(["skill", "claude"], d);
    expect(read(d, "AGENTS.md")).toBe(sectionText(["claude"], ["claude"], "claude"));
  });

  it("ワーカーの行が無い以前の節は守り、--force で行を足す", () => {
    const d = project();
    const args = ["skill", "claude", "--front", "claude", "--worker", "codex"];
    run(args, d);
    const old = sectionText(["claude"], ["claude"], "codex").replace(`${CODEX}\n`, "");
    writeFileSync(join(d, "AGENTS.md"), old);
    expect(run(args, d).text).toContain("保護  AGENTS.md");
    expect(read(d, "AGENTS.md")).toBe(old);
    run([...args, "--force"], d);
    expect(read(d, "AGENTS.md")).toBe(sectionText(["claude"], ["claude"], "codex"));
  });

  it.each(/** @type {const} */ (["ファイル", "節"]))("%s を保護したときの案内は、指定した --front と --worker を残し、省いた --worker を補わない", (target) => {
    for (const [args, hint] of /** @type {const} */ ([
      [["--front", "claude", "--worker", "codex"], "p3-flow skill claude --front claude --worker codex --force"],
      [["--front", "claude", "--worker", "claude"], "p3-flow skill claude --front claude --worker claude --force"],
      [["--front", "claude"], "p3-flow skill claude --front claude --force"],
      [[], "p3-flow skill claude --force"],
    ])) {
      const d = project();
      run(["skill", "claude", "--front", "claude"], d);
      if (target === "ファイル") writeFileSync(join(d, claude.path), "手で直した");
      // どのワーカーの節とも違う文にする
      else writeFileSync(join(d, "AGENTS.md"), `${sectionText(["claude"], ["claude"])}手で足した行\n`);
      const r = run(["skill", "claude", ...args], d);
      expect(r.code).toBe(0);
      expect(r.text).toContain(`同梱の版にするには: ${hint}（`);
    }
  });

  it("--help と README に、構文・併用例・制約・既定値・節の行・Preflight・外部データの説明がある", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    for (const text of [run(["--help"], project()).text, readme]) {
      for (const s of ["[--front <claude|agents|both>] [--worker <claude|codex>] [--force]", "skill agents --front claude --worker codex", "--front と一緒のときだけ", "省", "ワーカー: `codex`（Codex CLI）", "Preflight", "同じ系統のモデル", "--add-dir <dataDir>"]) {
        expect(text.replaceAll("`--front`", "--front").replaceAll("`--worker`", "--worker")).toContain(s);
      }
    }
  });
});

describe("p3-flow skill のプロジェクトの確認と置くルート", () => {
  /** @param {string} cwd @param {string[]} args */
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const PLACED = [".claude", ".claude/skills", ".claude/skills/p3-flow", claude.path, "AGENTS.md"];
  /** メインの作業ツリー・その下位・追加の作業ツリー・その下位 @param {boolean} inside .p3 をリポジトリの中に置くか */
  const repo = (inside) => {
    const root = inside ? project() : temp();
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "README.md"), "# app\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const wt = join(temp(), "wt");
    git(root, "worktree", "add", "-q", "-b", "feature", wt);
    for (const d of [root, wt]) mkdirSync(join(d, "src", "deep"), { recursive: true });
    return { root, wt, cwds: [root, join(root, "src", "deep"), wt, join(wt, "src", "deep")] };
  };
  /** 動かした結果: root に足されたもの・root とほかのフォルダの元のファイルが変わらないこと。確かめた後は消す
   * @param {string} root @param {string[]} others @param {string} cwd @param {string[]} args */
  const place = (root, others, cwd, args) => {
    const before = [root, ...others].map(snapshot);
    const r = exec(["skill", "claude", ...args], cwd);
    const [now, ...rest] = [root, ...others].map(snapshot);
    const added = Object.keys(now).filter((f) => !(f in before[0])).sort();
    for (const f of [".claude", "AGENTS.md"]) rmSync(join(root, f), { recursive: true, force: true });
    const same = JSON.stringify([snapshot(root), ...rest]) === JSON.stringify(before);
    return { code: r.code, added, same, shown: r.text.split("\n").slice(0, 3) };
  };
  const placedAt = (/** @type {string} */ root) => ({
    code: 0,
    added: PLACED,
    same: true,
    shown: [`置く先のルート: ${root}`, `作成  ${claude.path}`, "作成  AGENTS.md の節「開発フロー（p3-flow）」"],
  });
  /** 止まった結果（--force なし・あり） @param {string[]} watched @param {string} cwd @param {string[]} args */
  const refuse = (watched, cwd, args) => {
    const before = watched.map(snapshot);
    const runs = [[], ["--force"]].map((f) => exec(["skill", "both", ...f, ...args], cwd));
    return { codes: runs.map((r) => r.code), text: runs.map((r) => r.text).join("\n"), same: JSON.stringify(watched.map(snapshot)) === JSON.stringify(before) };
  };
  const refused = (/** @type {string} */ message) => ({ codes: [1, 1], text: expect.stringContaining(message), same: true });

  it("メインに .p3 がある git のリポジトリ: ルート・下位・追加の作業ツリーのどこからでも、メインのルートだけに置く", () => {
    const { root, wt, cwds } = repo(true);
    const p3 = fakeP3();
    for (const cwd of cwds) expect(place(root, [wt], cwd, ["--p3", p3.command]), cwd).toEqual(placedAt(root));
    expect(p3.calls().map((c) => c.cwd)).toEqual(cwds);
  });

  it("データが外にある git のリポジトリ: 指定が無ければ何も書かずに終了コード 1、--project・--dir を付ければメインのルートだけに置く", () => {
    const { root, wt, cwds } = repo(false);
    const outside = temp();
    const dir = data(join(outside, "data"));
    const p3 = fakeP3(dir);
    for (const cwd of cwds) {
      expect(refuse([root, wt, outside], cwd, ["--p3", p3.command]), cwd).toEqual(refused(".p3/project.yaml がありません"));
      for (const args of [["--project", "sample"], ["--dir", dir]]) expect(place(root, [wt, outside], cwd, [...args, "--p3", p3.command]), `${cwd} ${args[0]}`).toEqual(placedAt(root));
    }
  });

  it("git 管理外: 今いる場所か祖先の、最も近い .p3 の親だけに置く", () => {
    const top = project();
    const near = join(top, "a");
    data(join(near, ".p3"));
    const deep = join(near, "b", "c");
    mkdirSync(deep, { recursive: true });
    for (const cwd of [near, deep]) {
      expect(place(near, [], cwd, ["--p3", fakeP3().command]), cwd).toEqual(placedAt(near));
      expect(readdirSync(top).sort()).toEqual([".p3", "a"]);
    }
  });

  it("git 管理外で祖先にも .p3 が無い: 指定なしでも、有効な --project・--dir 付きでも、何も書かずに終了コード 1。プロジェクトが決まっていれば動かす場所を案内する", () => {
    const empty = temp();
    const outside = temp();
    const dir = data(join(outside, "data"));
    const p3 = fakeP3(dir);
    expect(refuse([empty, outside], empty, ["--p3", p3.command])).toEqual(refused(".p3/project.yaml がありません"));
    for (const args of [["--project", "sample"], ["--dir", dir]]) {
      expect(refuse([empty, outside], empty, [...args, "--p3", p3.command]), args[0]).toEqual(refused("スキルを置きたいリポジトリか、.p3 のあるフォルダの中に移って"));
    }
  });

  it("既定では pnpx @infodb/p3 を、今いる場所から whoami --json で呼ぶ", () => {
    const d = project();
    const deep = join(d, "src");
    mkdirSync(deep);
    const p3 = fakeP3();
    const bin = temp();
    writeFileSync(join(bin, "pnpx"), `#!/bin/sh\nexec "${process.execPath}" "${p3.file}" "$@"\n`);
    chmodSync(join(bin, "pnpx"), 0o755);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    expect(exec(["skill", "claude"], deep).code).toBe(0);
    expect(p3.calls()).toEqual([{ args: ["@infodb/p3", "whoami", "--json"], cwd: deep }]);
    expect(read(d, claude.path)).toBe(source);
  });

  it("--p3 は引用符の中の空白を残してシェルを通さずに起動し、--project・--dir の値はそのまま渡す", () => {
    const d = project();
    const p3 = fakeP3(join(d, ".p3"));
    const odd = "a b;$HOME'\"*";
    writeFileSync(join(d, "keep"), "");
    exec(["skill", "claude", "--project", odd, "--p3", `${p3.command} --tag "x  y" pre'q u'post '' $HOME`], d);
    exec(["skill", "claude", `--dir=${odd}`, "--project=sample", "--p3", p3.command], d);
    expect(p3.calls().map((c) => c.args)).toEqual([
      ["--tag", "x  y", "preq upost", "", "$HOME", "whoami", "--json", "--project", odd],
      ["whoami", "--json", "--project", "sample", "--dir", odd],
    ]);
  });

  it("p3 を呼べない・whoami が失敗した・結果が読めないときは、理由を出し、--force でも何も書かずに終了コード 1", () => {
    const d = project();
    const node = `"${process.execPath}" -e`;
    for (const [p3, message] of /** @type {const} */ ([
      ["p3-flow-no-such-command", "ENOENT"],
      ["  ", "指定が違います"],
      ["''", "--p3 のコマンドが空です"],
      ['"p3', '--p3 の引用符 " が閉じていません'],
      [`${node} "console.error('壊れた設定です'); process.exit(3)"`, "壊れた設定です"],
      [`${node} "process.exit(3)"`, "終了コード 3"],
      [`${node} "console.log('更新があります')"`, "JSON として読めません"],
      [`${node} "console.log('{}')"`, "dataDir がありません"],
    ])) {
      expect(refuse([d], d, ["--p3", p3]), p3).toEqual(refused(message));
    }
    expect(refuse([d], d, ["--project", "unknown", "--p3", fakeP3().command])).toEqual(refused("登録されていません: unknown"));
  });
});

describe("フロント担当スキルの手順", () => {
  const front = frontSource;
  const flat = front.replace(/\s+/g, " ");

  it("v0 の位置づけと、利用先の p3・p3-flow スキルとコマンドの読み替えを示し、開発元の呼び方や固定の配置先を含まない", () => {
    expect(front).toMatch(/^---\nname: p3-front\ndescription: .+\n---\n/);
    for (const s of ["**v0 です。**", "`p3` スキル", "`p3-flow` スキル", "そのプロジェクトでの呼び方", "<P3_COMMAND> guide --json", "- <P3_SKILL> and <P3_FLOW_SKILL>"]) expect(flat).toContain(s);
    expect(front).not.toMatch(/pnpm|--project p3|\.claude\/|\.agents\/|\.codex\/|tools\/(flow|gitstats)|packages\/|\/workspaces\/|\/mnt\/|\/root\/|node [\w./-]+\.mjs/);
  });

  it("ワーカーは、人の指定 → AGENTS.md のワーカー行 → 既定の claude の順で選び、指示の担当の名前を置き換える", () => {
    const order = ["1. 人が明示で指定したワーカー", "2. 指定が無ければ、プロジェクトの `AGENTS.md` の「ワーカー」の行", "3. どちらも無ければ `claude`"].map((s) => flat.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(flat).toContain("use P3_ACTOR=<WORKER_ACTOR> for every p3 command.");
    expect(front).not.toContain("use P3_ACTOR=ai:claude");
  });

  it("Codex の初回と再開の例は、担当の名前・承認・サンドボックス・追加の書き込み先・effort・標準入力・出力の指定をこの順で持つ", () => {
    const commands = front.split("\n").filter((l) => l.startsWith("P3_ACTOR=ai:codex "));
    const head = "P3_ACTOR=ai:codex codex -a never exec --sandbox workspace-write [--add-dir <dataDir>]";
    const tail = "--json -c model_reasoning_effort=<水準> -o <最終応答のファイル> -";
    expect(commands).toEqual([
      `${head} ${tail} < <指示のファイル> > <イベントJSONLのファイル>`,
      `${head} resume <thread_id> ${tail} < <修正の指示> > <イベントJSONLのファイル>`,
    ]);
    // Codex の例で、モデルは固定しない
    for (const c of commands) expect(c).not.toMatch(/ -m |--model/);
  });

  it.each([
    ["モデルと effort", ["`--model sonnet --effort medium`", "`--model sonnet --effort high`", "`--model opus --effort high`（必要なら `xhigh`）", "Claude Code の最新を指すエイリアス", "`--model opus`（`--effort high` など）に引き上げてよい", "上の目安や差し戻し時の昇格より、指定に従う"]],
    ["ワーカーの起動と結果の確認", ["claude -p --model <モデル> --effort <水準> --permission-mode auto --output-format json", "`session_id`", "`is_error`", "`permission_denials`", "`safety_stops`", "数値の `0` と空は停止なし", "項目が無い・JSON として読めないときは、「問題なし」とみなさず、要確認"]],
    ["役割・言語・レビュー・差し戻し", ["`P3_ACTOR` は担当ごとに分ける", "担当と違う `P3_ACTOR` の変更が無い", "簡潔で厳密な英語", "英語の事実だけ", "p3 の記録（`--record`・`--evidence-json`・`block` の理由） | ワーカー | 簡潔で自然な日本語", "コミットメッセージ | コミットする側 | 簡潔で自然な日本語", "相談・最終報告 | フロント | 簡潔で自然な日本語", "## 3. レビューする（公開の前に毎回）", "**自動の差し戻しは2回まで。**", "p3 unblock"]],
    ["Codex の設定", ["`--add-dir <dataDir>` を付ける", "外部で隔離済みのコンテナ", "**通常のホストでは使わない**", "`-m` は省略して", "`-c model_reasoning_effort=medium`", "`-c model_reasoning_effort=high`", "`-c model_reasoning_effort=xhigh`", "2回目の `resume` で `model_reasoning_effort` を `high` か `xhigh` に引き上げてよい", "人が `-m <モデル>` や effort を指定したら", "権限を自分で広げず"]],
    ["Codex の結果の確認", ["| 終了コード | `0` |", "`thread.started`", "`thread_id` を控える", "`turn.completed`", "`turn.failed`・`error`", "`-o` のファイルか、最後の `agent_message`", "JSONL が壊れている", "要確認", "**結果がはっきりしないうちは、公開（マージ・push）へ進まない**"]],
    ["ワーカーごとの再開", ["claude -p --resume <session_id>", "委任したのと同じワーカーで行う", "`claude` は `--resume <session_id>`、`codex` は `resume <thread_id>`。担当の名前と権限の指定も同じ", "「差し戻す」と同じコマンド（同じワーカー・担当の名前・権限の指定）で再開し", "使ったワーカー（`claude` / `codex`）と、そのモデルと effort"]],
    ["公開と報告", ["### マイルストーンあり", "### マイルストーンなし", "## 7. 人に報告する", "**人が「マージ・push もワーカーに」と明示したときだけ**", "2つのツリーのハッシュが完全に一致", "決まりの検証がすべて合格したことを、フロントがレビューで確かめてある", "不安定なテストの失敗や、解決していない警告が残っていない", "衝突を解決した", "push を断られて、マージをやり直した", "省略しても、`p3-flow check` は省かない"]],
  ])("%s の手順がある", (_, expected) => {
    for (const s of expected) expect(flat).toContain(s);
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

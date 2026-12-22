// p3-flow のコマンド（README.md）。スキルを置く skill だけで、マージや push をするコマンドは持たない
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** パッケージに入れたスキルの原本（実行ファイルからの相対位置で読む） */
export const SKILL_SOURCE = fileURLToPath(new URL("../skills/p3-flow/SKILL.md", import.meta.url));

/** 置く先（プロジェクトのルートからのパス） */
export const TARGETS = [
  { agent: "Claude Code", path: ".claude/skills/p3-flow/SKILL.md" },
  { agent: "Codex", path: ".agents/skills/p3-flow/SKILL.md" },
];

const USAGE = `p3-flow — 要望の成果をマイルストーンのブランチに集め、過程を p3 の観測に記録する開発フローのリファレンス実装（v0。p3 が要る。README.md）

使い方: p3-flow skill

  skill       AI 向けのスキルを、今いるフォルダ（プロジェクトのルート）の次の2か所に置く。既にあるファイルは上書きしない
              ${TARGETS.map((t) => `${t.path}（${t.agent}）`).join("\n              ")}
  -h, --help  この説明`;

/**
 * スキルを置く（既にあるファイルは排他的な作成で守り、上書きしない）
 * @param {string} root
 * @returns {{ path: string, agent: string, result: "created" | "skipped" | "error", reason?: string }[]}
 */
export function placeSkill(root) {
  const source = readFileSync(SKILL_SOURCE, "utf8");
  return TARGETS.map((t) => {
    const file = join(root, t.path);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, source, { flag: "wx" });
      return { ...t, result: /** @type {const} */ ("created") };
    } catch (e) {
      const err = /** @type {NodeJS.ErrnoException} */ (e);
      if (err.code === "EEXIST") return { ...t, result: /** @type {const} */ ("skipped") };
      return { ...t, result: /** @type {const} */ ("error"), reason: err.message };
    }
  });
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string }} [env] テストから場所を差し替える
 * @returns {number} 終了コード（0 成功 / 1 使い方の誤り / 2 置けなかった先がある）
 */
export function main(argv, env = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === "-h" || cmd === "--help" || (cmd === undefined && rest.length === 0)) {
    console.log(USAGE);
    return cmd === undefined ? 1 : 0;
  }
  if (cmd !== "skill" || rest.length) {
    console.error(`知らない引数です: ${argv.join(" ")}（p3-flow --help）`);
    return 1;
  }
  const results = placeSkill(env.cwd ?? process.cwd());
  for (const r of results) {
    if (r.result === "created") console.log(`作成    ${r.path}（${r.agent}）`);
    else if (r.result === "skipped") console.log(`飛ばした ${r.path}（${r.agent}）: 既にあるので上書きしません。新しい版にするなら消してからもう一度動かします`);
    else console.error(`エラー  ${r.path}（${r.agent}）: 置けませんでした（${r.reason}）`);
  }
  return results.some((r) => r.result === "error") ? 2 : 0;
}

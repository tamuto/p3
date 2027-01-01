// p3-flow のコマンド（README.md）。スキルと AGENTS.md の節を置く skill と、push の前の確認 check。マージや push をするコマンドは持たない
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkCommits } from "./check.mjs";

/** パッケージに入れたスキルの原本（実行ファイルからの相対位置で読む） */
export const SKILL_SOURCE = fileURLToPath(new URL("../skills/p3-flow/SKILL.md", import.meta.url));
/** 役割を分けるときの、フロント担当のスキルの原本 */
export const FRONT_SOURCE = fileURLToPath(new URL("../skills/p3-front/SKILL.md", import.meta.url));

/** 置く先（プロジェクトのルートからのパス。path が p3-flow、front が p3-front） */
export const TARGETS = {
  claude: { path: ".claude/skills/p3-flow/SKILL.md", front: ".claude/skills/p3-front/SKILL.md", agent: "Claude Code" },
  agents: { path: ".agents/skills/p3-flow/SKILL.md", front: ".agents/skills/p3-front/SKILL.md", agent: "Codex・Antigravity など" },
};

/** @typedef {keyof typeof TARGETS} Kind */
/** 置く先の指定（skill の位置引数と --front の値） */
export const CHOICES = /** @type {const} */ ({ claude: ["claude"], agents: ["agents"], both: ["claude", "agents"] });
/** @typedef {keyof typeof CHOICES} Choice */
/** 役割を分けるときのワーカー（--worker の値 → 節に出す名前） */
export const WORKERS = { claude: "Claude Code", codex: "Codex CLI" };
/** @typedef {keyof typeof WORKERS} Worker */

/** p3 の呼び方の既定（--p3 で変える） */
export const DEFAULT_P3 = "pnpx @infodb/p3";

/** AGENTS.md の節の見出し */
export const SECTION_TITLE = "開発フロー（p3-flow）";

/**
 * AGENTS.md の節。手順の本文はスキルにあるので、ここには足さない
 * @param {readonly Kind[]} kinds p3-flow のスキルがある先
 * @param {readonly Kind[]} [fronts] p3-front のスキルがある先
 * @param {Worker} [worker] p3-front のスキルがあるときに出すワーカー
 */
export function sectionText(kinds, fronts = [], worker = "claude") {
  const list = (/** @type {string[]} */ paths) => paths.map((p) => `\`${p}\``).join("・");
  const lines = ["- ブランチ・コミット・マージ・push は p3-flow のスキルに従う（AI が集約ブランチへ push してよい。基準ブランチは更新しない）"];
  if (kinds.length) lines.push(`- スキル: ${list(kinds.map((k) => TARGETS[k].path))}`);
  if (fronts.length) {
    lines.push(`- フロント担当のスキル（人との窓口とレビュー役。ワーカーは使わない）: ${list(fronts.map((k) => TARGETS[k].front))}`);
    lines.push(`- ワーカー: \`${worker}\`（${WORKERS[worker]}）`);
  }
  return `## ${SECTION_TITLE}\n\n${lines.join("\n")}\n`;
}

const USAGE = `p3-flow — 要望の成果をマイルストーンのブランチに集め、行数の変化を p3 の観測に記録する開発フローのリファレンス実装（v0。p3 が要る。README.md）

使い方: p3-flow skill claude|agents|both [--front <claude|agents|both>] [--worker <claude|codex>] [--force] [--project <名前>] [--dir <フォルダ>] [--p3 <コマンド>]
        p3-flow check <集約ブランチ> <基準ブランチ> <要望ID> <データフォルダ>

  skill       AI 向けのスキルと AGENTS.md の節「${SECTION_TITLE}」を、プロジェクトのルートに置く。置く先は省けない
              claude  .claude/skills/（${TARGETS.claude.agent}）
              agents  .agents/skills/（${TARGETS.agents.agent}）
              both    両方
              --front が無ければ（1つの AI がすべて行う）、置く先に p3-flow/SKILL.md だけを置く
              CLAUDE.md は作らず、変えない
              置くルートは、今いるリポジトリのメインの作業ツリー（下位・追加の作業ツリーからでも同じ）。git 管理外なら、上へ辿って
              最も近い .p3 のあるフォルダ。先に p3 whoami でプロジェクトが決まるかを確かめ、決まらない・p3 を呼べない・
              ルートが無いときは、何も書かずに終了コード 1（置けなかったファイルがあれば 2）
  --front <claude|agents|both>  役割を分けるとき（人との窓口とレビュー役のフロントと、実装するワーカー）の、フロントが読む先
              p3-front/SKILL.md をこの先に置き、p3-flow/SKILL.md は位置引数と --front の両方の先に置く
  --worker <claude|codex>  ワーカーの AI（claude = ${WORKERS.claude}、codex = ${WORKERS.codex}）。--front と一緒のときだけ指定でき、省くと claude
              例: p3-flow skill agents --front claude --worker codex
              置く先と置くファイルは変わらない。p3-front/SKILL.md があるときは、節に「ワーカー: \`codex\`（${WORKERS.codex}）」の形の行を出す
              --front を付けずに、置いてある p3-front を見つけたときも claude。codex のままにするには --front と --worker codex を付ける
              codex にすると、Preflight（Codex が評価する）と同じ系統のモデルが実装することになる
              p3 のデータがリポジトリの外にあるとき、Codex のワーカーには --add-dir <dataDir> を付ける（手順は p3-front）
  --force     違っているスキルと節を、同梱の版にする（付けなければ上書きしない。節の外の文は残す）
  --project <名前>・--dir <フォルダ>  p3 にそのまま渡す（データをリポジトリの外に置いたプロジェクト）。リポジトリの中で動かす
  --p3 <コマンド>  p3 の呼び方（既定: ${DEFAULT_P3}）。空白を含む部分は ' か " で囲む。シェルは通さない
  check       push の前に、公開するコミット（リモートの集約ブランチに無いもの。まだ無ければ基準ブランチに無いもの）が全部その要望の
              ものかを確かめる。集約ブランチに切り替えて動かす。データフォルダは p3 whoami の dataDir
              終了コード 0 のときだけ push してよい（1 は対象外のコミットがある・確かめられない・指定の誤り）
  -h, --help  この説明`;

/**
 * @typedef {{ path: string, result: "created" | "same" | "updated" | "protected" | "error", reason?: string }} Placed
 */

/**
 * スキルを1か所に置く（新しく置くときは排他的な作成。違うファイルは force のときだけ置き換える）
 * @param {string} file
 * @param {string} source
 * @param {boolean} force
 * @returns {Omit<Placed, "path">}
 */
function placeSkill(file, source, force) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(file, source, { flag: "wx" });
      return { result: "created" };
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "EEXIST") throw e;
    }
    const now = readFileSync(file, "utf8");
    if (now === source) return { result: "same" };
    if (force) {
      writeFileSync(file, source);
      return { result: "updated" };
    }
    const [a, b] = [now.split("\n"), source.split("\n")];
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return { result: "protected", reason: `${i + 1} 行目から違います` };
  } catch (e) {
    return { result: "error", reason: /** @type {Error} */ (e).message };
  }
}

/**
 * 節の範囲（見出しから、同じか上の段の次の見出しの前まで。コードの囲みの中は見出しに数えない）
 * @param {string[]} lines
 */
function findSections(lines) {
  /** @type {{ line: number, level: number, mark: boolean }[]} */
  const heads = [];
  let fence = ""; // 開いている囲みの記号の並び（閉じるのは、同じ記号で同じ長さ以上の、後ろに何も無い行だけ）
  lines.forEach((l, i) => {
    const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(l);
    if (mark && !fence) {
      // ` の囲みの始まりの行には、後ろに ` を書けない（書いてあれば、行の中のコード）
      if (mark[1][0] === "~" || !mark[2].includes("`")) fence = mark[1];
    } else if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
    const m = fence ? null : /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
    if (m) heads.push({ line: i, level: m[1].length, mark: m[2] === SECTION_TITLE });
  });
  return heads
    .filter((h) => h.mark)
    .map((h) => ({ start: h.line, level: h.level, end: heads.find((n) => n.line > h.line && n.level <= h.level)?.line ?? lines.length }));
}

/**
 * AGENTS.md の節を置く。節が複数・見出しが分からないときは force でも変えない
 * @param {string} file
 * @param {readonly Kind[]} kinds
 * @param {readonly Kind[]} fronts
 * @param {Worker} worker
 * @param {boolean} force
 * @returns {Omit<Placed, "path">}
 */
function placeSection(file, kinds, fronts, worker, force) {
  try {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== "ENOENT") throw e;
    }
    const snippet = sectionText(kinds, fronts, worker);
    const lines = text.split("\n");
    const sections = findSections(lines);
    if (!sections.length && !text.includes(SECTION_TITLE)) {
      const gap = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n";
      writeFileSync(file, `${text}${gap}${snippet}`);
      return { result: "created" };
    }
    if (sections.length !== 1) {
      const found = sections.length ? `節が ${sections.length} つあります` : "節が見出しとして見つかりません";
      return { result: "protected", reason: `${found}。手で1つの節（見出し「## ${SECTION_TITLE}」）に整理してから、もう一度動かします` };
    }
    const [{ start, end, level }] = sections;
    // 見出しの段は今のものを残す
    const body = snippet.replace(/^## /, `${"#".repeat(level)} `);
    if (lines.slice(start, end).join("\n").trim() === body.trim()) return { result: "same" };
    if (!force) return { result: "protected", reason: "同梱の版と違います" };
    const before = lines.slice(0, start).join("\n");
    const after = lines.slice(end).join("\n").replace(/^\n+/, "");
    writeFileSync(file, `${before}${before ? "\n" : ""}${body}${after ? `\n${after}` : ""}`);
    return { result: "updated" };
  } catch (e) {
    return { result: "error", reason: /** @type {Error} */ (e).message };
  }
}

/** @param {string} file */
const isFile = (file) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * 選んだ先のスキルと、AGENTS.md の節を置く。選ばなかった先は作らず・変えない。
 * p3-flow は choice と front の両方の先に、p3-front は front の先だけに置く（フロント担当も公開の作業をするので p3-flow が要る）
 * @param {string} root
 * @param {Choice} choice
 * @param {boolean} [force]
 * @param {Choice} [front]
 * @param {Worker} [worker] 節に出すワーカー（置く先とファイルは変わらない）
 * @returns {Placed[]}
 */
export function place(root, choice, force = false, front, worker = "claude") {
  const all = /** @type {Kind[]} */ (Object.keys(TARGETS));
  const fronts = /** @type {readonly Kind[]} */ (front ? CHOICES[front] : []);
  const wanted = new Set(/** @type {Kind[]} */ ([...CHOICES[choice], ...fronts]));
  /** @param {string[]} paths @param {string} source @returns {Placed[]} */
  const put = (paths, source) => {
    const text = readFileSync(source, "utf8");
    return paths.map((path) => ({ path, ...placeSkill(join(root, path), text, force) }));
  };
  const results = put(all.filter((k) => wanted.has(k)).map((k) => TARGETS[k].path), SKILL_SOURCE);
  if (fronts.length) results.push(...put(fronts.map((k) => TARGETS[k].front), FRONT_SOURCE));
  // 節が指すのは、実際にあるファイルだけ（前に置いたものも載せ、今回置けなかったものは載せない）
  const refs = all.filter((k) => isFile(join(root, TARGETS[k].path)));
  const frontRefs = all.filter((k) => isFile(join(root, TARGETS[k].front)));
  if (refs.length || frontRefs.length) results.push({ path: "AGENTS.md", ...placeSection(join(root, "AGENTS.md"), refs, frontRefs, worker, force) });
  return results;
}

/** 置く前に止める理由（終了コード 1。何も書いていない） */
class SkillError extends Error {}

/**
 * --p3 のコマンドを引数に分ける。空白で区切り、' か " で囲んだ中の空白は残す（囲みは語の途中でもよい）。
 * シェルではないので、変数・\\ などの特殊文字はそのまま文字として扱う
 * @param {string} command
 */
function splitCommand(command) {
  /** @type {string[]} */
  const out = [];
  /** @type {string | undefined} */
  let word;
  let quote = "";
  for (const c of command) {
    if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== undefined) out.push(word);
      word = undefined;
    } else word = (word ?? "") + c;
  }
  if (quote) throw new SkillError(`--p3 の引用符 ${quote} が閉じていません: ${command}`);
  if (word !== undefined) out.push(word);
  return out;
}

/**
 * 今いる場所から p3 whoami を呼び、プロジェクトが決まって読めることを確かめる（決め方は p3 に任せる）。だめなら SkillError
 * @param {string} command
 * @param {string[]} target p3 に渡す --project・--dir
 * @param {string} cwd
 */
function checkProject(command, target, cwd) {
  const [bin, ...base] = splitCommand(command);
  if (!bin) throw new SkillError("--p3 のコマンドが空です");
  const args = [...base, "whoami", "--json", ...target];
  const r = spawnSync(bin, args, { cwd, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
  const shown = [bin, ...args].map((a) => (/^[\w@./:=-]+$/.test(a) ? a : JSON.stringify(a))).join(" ");
  const fail = (/** @type {string} */ why) =>
    new SkillError([`p3 でプロジェクトを確かめられませんでした（${why}）: ${shown}`, r.stderr?.trimEnd(), r.stdout?.trimEnd()].filter(Boolean).join("\n"));
  if (r.error) throw fail(r.error.message);
  if (r.status !== 0) throw fail(r.signal ? `シグナル ${r.signal}` : `終了コード ${r.status}`);
  let who;
  try {
    who = JSON.parse(r.stdout);
  } catch {
    throw fail("出力が JSON として読めません");
  }
  if (typeof who?.dataDir !== "string") throw fail("whoami の結果に dataDir がありません");
}

/**
 * 置くルート（今いる場所だけで決める。p3 のデータの場所は使わない）: git のメインの作業ツリー → git 管理外なら最も近い .p3 の親
 * @param {string} cwd
 * @returns {string | undefined}
 */
function rootOf(cwd) {
  const git = (/** @type {string[]} */ ...args) => {
    const r = spawnSync("git", ["rev-parse", ...args], { cwd, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const common = git("--path-format=absolute", "--git-common-dir");
  if (common.endsWith("/.git")) return dirname(common);
  const top = git("--show-toplevel");
  if (top) return top;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (isFile(join(dir, ".p3", "project.yaml"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * skill の引数。違っていれば undefined
 * @param {string[]} args
 */
function parseSkill(args) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { front: { type: "string" }, worker: { type: "string" }, force: { type: "boolean" }, project: { type: "string" }, dir: { type: "string" }, p3: { type: "string" } },
    });
    const [choice, ...extra] = positionals;
    if (!choice || extra.length || !Object.hasOwn(CHOICES, choice)) return undefined;
    if (values.front !== undefined && !Object.hasOwn(CHOICES, values.front)) return undefined;
    // ワーカーは、役割を分けるときだけ指定できる
    if (values.worker !== undefined && (values.front === undefined || !Object.hasOwn(WORKERS, values.worker))) return undefined;
    // 空の値は、指定が無いものとして今いる場所で決めずに断る
    if ([values.project, values.dir, values.p3].some((v) => v !== undefined && !v.trim())) return undefined;
    const target = /** @type {const} */ (["project", "dir"]).flatMap((k) => (values[k] === undefined ? [] : [`--${k}`, values[k]]));
    const front = /** @type {Choice | undefined} */ (values.front);
    const worker = /** @type {Worker | undefined} */ (values.worker);
    return { choice: /** @type {Choice} */ (choice), front, worker, force: values.force ?? false, target, p3: values.p3 ?? DEFAULT_P3 };
  } catch {
    return undefined;
  }
}

/**
 * @param {NonNullable<ReturnType<typeof parseSkill>>} o
 * @param {string} cwd
 */
function runSkill({ choice, front, worker, force, target, p3 }, cwd) {
  let root;
  try {
    checkProject(p3, target, cwd);
    root = rootOf(cwd);
    if (root === undefined) {
      throw new SkillError(`置く先を決められません。今いる場所（${cwd}）は、git のリポジトリの中でも .p3 のあるフォルダの中でもありません。\n  → スキルを置きたいリポジトリか、.p3 のあるフォルダの中に移って、同じコマンドを動かしてください`);
    }
  } catch (e) {
    if (!(e instanceof SkillError)) throw e;
    console.error(`${e.message}\n何も書いていません`);
    return 1;
  }
  console.log(`置く先のルート: ${root}`);
  const results = place(root, choice, force, front, worker);
  for (const r of results) {
    const what = r.path === "AGENTS.md" ? `${r.path} の節「${SECTION_TITLE}」` : r.path;
    const line = `${LABELS[r.result]}  ${what}${r.reason ? `: ${r.reason}` : ""}`;
    if (r.result === "error") console.error(line);
    else console.log(line);
  }
  // 案内には、指定されたものだけを残す（省いた --worker は補わない）
  const roles = `${front ? ` --front ${front}` : ""}${worker ? ` --worker ${worker}` : ""}`;
  if (results.some((r) => r.result === "protected")) console.log(`保護したものは変えていません。同梱の版にするには: p3-flow skill ${choice}${roles} --force（ほかの指定は今回と同じ）`);
  return results.some((r) => r.result === "error") ? 2 : 0;
}

const LABELS = { created: "作成", same: "同一", updated: "更新", protected: "保護", error: "エラー" };

/**
 * @param {string[]} args
 * @param {string} cwd
 */
function runCheck(args, cwd) {
  if (args.length !== 4) {
    console.error(`check の指定が違います: ${args.join(" ")}\n\n${USAGE}`);
    return 1;
  }
  const [branch, base, id, data] = args;
  try {
    const r = checkCommits({ branch, base, id, data }, cwd);
    for (const c of r.bad) console.error(`対象外: ${c}`);
    console.log(`origin/${r.from}..HEAD のコミット ${r.count} 件、対象外 ${r.bad.length} 件`);
    return r.bad.length ? 1 : 0;
  } catch (e) {
    console.error(`確かめられません: ${/** @type {Error} */ (e).message}`);
    return 1;
  }
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string }} [env] テストから場所を差し替える
 * @returns {number} 終了コード（0 成功・保護 / 1 使い方の誤り・プロジェクトか置くルートが決まらない / 2 置けなかった先がある）
 */
export function main(argv, env = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === "-h" || cmd === "--help") {
    console.log(USAGE);
    return 0;
  }
  if (cmd === "check") return runCheck(rest, env.cwd ?? process.cwd());
  const skill = cmd === "skill" ? parseSkill(rest) : undefined;
  if (!skill) {
    console.error(`${argv.length ? `指定が違います: ${argv.join(" ")}\n\n` : ""}${USAGE}`);
    return 1;
  }
  return runSkill(skill, env.cwd ?? process.cwd());
}

// p3-gitstats のコマンド（引数の解釈と表示）。数えるのは stats.mjs
import { collect, total, UsageError } from "./stats.mjs";

const USAGE = `p3-gitstats — git の履歴から種別ごとの行数とコミットごとの変化を数える（README.md）

使い方: p3-gitstats [--since <コミットかタグ>] [--exclude <glob>]... [--json]

  数える対象は今いるリポジトリの HEAD（コミット済みのものだけ）。
  --since <rev>     そのコミットより後の変化だけを数える（HEAD の第一親の履歴の上のコミットかタグ）。省くと全部の履歴
  --exclude <glob>  数えないパスを足す（リポジトリのルートからのパスに当てる。例 "docs/**"・"**/*.svg"。繰り返し可）
  --json            結果を JSON で出す
  -h, --help        この説明`;

/**
 * @typedef {{ since?: string, exclude: string[], json: boolean, help: boolean }} Options
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const o = { exclude: [], json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} には値が要ります`);
      return v;
    };
    if (a === "-h" || a === "--help") o.help = true;
    else if (a === "--since") o.since = value();
    else if (a === "--exclude") o.exclude.push(value());
    else if (a === "--json") o.json = true;
    else throw new UsageError(`知らない引数です: ${a}（p3-gitstats --help）`);
  }
  return o;
}

/** @param {Record<string, number>} t */
const byType = (t) =>
  Object.entries(t)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} ${v}`)
    .join(", ") || "-";

/**
 * 表で出す
 * @param {import("./stats.mjs").Stats} s
 */
export function formatText(s) {
  const out = [`HEAD ${s.head.slice(0, 7)}  ${s.headDate}`, "", "種別ごとの行数:"];
  const loc = Object.entries(s.loc).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [t, n] of loc) out.push(`  ${t.padEnd(12)} ${String(n).padStart(9)}`);
  out.push(`  ${"合計".padEnd(10)} ${String(total(s.loc)).padStart(9)}`, "", `変化（第一親の履歴の ${s.changes.length} 件。新しい順）:`);
  for (const c of s.changes) {
    out.push(`  ${c.sha.slice(0, 7)}  ${c.date}  ${c.subject}`);
    if (!c.lines) out.push(`      ${c.problem}`);
    else out.push(`      +${total(c.lines.added)} (${byType(c.lines.added)})  -${total(c.lines.deleted)} (${byType(c.lines.deleted)})`);
  }
  return out.join("\n");
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string }} [env] テストから場所を差し替える
 * @returns {Promise<number>} 終了コード（0 成功 / 1 使い方の誤り・git の失敗）
 */
export async function main(argv, env = {}) {
  try {
    const o = parseArgs(argv);
    if (o.help) {
      console.log(USAGE);
      return 0;
    }
    const s = collect({ cwd: env.cwd ?? process.cwd(), since: o.since, exclude: o.exclude });
    console.log(o.json ? JSON.stringify(s, null, 2) : formatText(s));
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      return 1;
    }
    throw e;
  }
}

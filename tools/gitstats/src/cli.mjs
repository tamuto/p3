// p3-gitstats のコマンド（引数の解釈と表示）。数えるのは stats.mjs、観測への記録は record.mjs
import { DEFAULT_P3, entriesOf, p3Runner, record, RecordError, repoProblem } from "./record.mjs";
import { collect, total, UsageError } from "./stats.mjs";

/** p3 の項目キーの長さの上限 */
const MAX_KEY = 100;

/** この道具のオプション。値を取るオプションのすぐ後にあれば、値の抜けとみなす */
const OPTIONS = new Set(["-h", "--help", "--since", "--exclude", "--record", "--repo", "--p3", "--json"]);

const USAGE = `p3-gitstats — git の履歴から種別ごとの行数とコミットごとの変化を数える（README.md）

使い方: p3-gitstats [--since <コミットかタグ>] [--exclude <glob>]... [--record [--repo <参照先>] [--p3 "<コマンド>"]] [--json]

  数える対象は今いるリポジトリの HEAD（コミット済みのものだけ）。
  --since <rev>     そのコミットより後の変化だけを数える（HEAD の第一親の履歴の上のコミットかタグ）。省くと全部の履歴
  --exclude <glob>  数えないパスを足す（リポジトリのルートからのパスに当てる。例 "docs/**"・"**/*.svg"。繰り返し可）
  --record          p3 の観測に記録する（付けなければ表示だけで何も書かない）
  --repo <参照先>   記録する値にリポジトリの区別を付ける（行数の項目は code.loc.<参照先>.<種別>、変化はメモに repo <参照先>）。
                    p3 の参照先の名前。英小文字・数字・. _ - だけ
  --p3 "<コマンド>"  記録に使う p3 の呼び方（既定 "pnpx @infodb/p3"）
  --json            結果を JSON で出す
  -h, --help        この説明`;

/**
 * @typedef {{ since?: string, exclude: string[], record: boolean, repo?: string, p3?: string, json: boolean, help: boolean }} Options
 */

/**
 * @param {string[]} argv
 * @returns {Options}
 */
export function parseArgs(argv) {
  /** @type {Options} */
  const o = { exclude: [], record: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || OPTIONS.has(v)) throw new UsageError(`${a} には値が要ります`);
      return v;
    };
    if (a === "-h" || a === "--help") o.help = true;
    else if (a === "--since") o.since = value();
    else if (a === "--exclude") o.exclude.push(value());
    else if (a === "--record") o.record = true;
    else if (a === "--repo") o.repo = value();
    else if (a === "--p3") o.p3 = value();
    else if (a === "--json") o.json = true;
    else throw new UsageError(`知らない引数です: ${a}（p3-gitstats --help）`);
  }
  if (o.p3 !== undefined && !o.record) throw new UsageError("--p3 は --record と一緒に使います");
  if (o.repo !== undefined) {
    if (!o.record) throw new UsageError("--repo は --record と一緒に使います");
    const problem = repoProblem(o.repo);
    if (problem) throw new UsageError(problem);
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
 * @param {{ cwd?: string, p3?: (args: string[]) => unknown }} [env] テストから場所と p3 の呼び出しを差し替える
 * @returns {Promise<number>} 終了コード（0 成功 / 1 使い方の誤り・git の失敗 / 2 p3 への記録の失敗）
 */
export async function main(argv, env = {}) {
  try {
    const o = parseArgs(argv);
    if (o.help) {
      console.log(USAGE);
      return 0;
    }
    const cwd = env.cwd ?? process.cwd();
    const s = collect({ cwd, since: o.since, exclude: o.exclude });
    if (!o.record) {
      console.log(o.json ? JSON.stringify(s, null, 2) : formatText(s));
      return 0;
    }
    const log = o.json ? () => {} : (/** @type {string} */ line) => console.log(line);
    // 書き始める前に、作る項目キーの長さを確かめる（途中まで書いて止まらないように）
    const long = entriesOf(s, o.repo).keys.find((k) => k.key.length > MAX_KEY);
    if (long) throw new UsageError(`項目キー ${long.key} が長すぎます（${MAX_KEY} 文字まで）。--repo の名前を短くしてください`);
    const r = record(s, env.p3 ?? p3Runner(o.p3 ?? DEFAULT_P3, cwd), log, o.repo);
    if (o.json) console.log(JSON.stringify({ ...s, record: r }, null, 2));
    else {
      console.log(formatText(s), "\n");
      for (const n of r.notes) console.log(`注意: ${n}`);
      console.log(`観測に記録しました: 足した ${r.added.length} 件・同じコミットの値があって飛ばした ${r.skipped.length} 件`);
      for (const [key, shas] of Map.groupBy(r.skipped, (x) => x.split(" ")[0])) console.log(`  飛ばした ${key}: ${shas.map((x) => x.split(" ")[1]).join(", ")}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      return 1;
    }
    if (e instanceof RecordError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
}

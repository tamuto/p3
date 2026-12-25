// p3 の観測への記録（--record。README.md「p3 の観測に記録する」）。p3 のコードは読まず、外から p3 observer のコマンドを呼ぶ
import { spawnSync } from "node:child_process";
import { total, UsageError } from "./stats.mjs";

export const DEFAULT_P3 = "pnpx @infodb/p3";

/** p3 の呼び出しの失敗（終了コード 2） */
export class RecordError extends Error {}

/** @typedef {{ key: string, name: string, aggregate: "last" | "avg" }} KeyDef */
/** @typedef {{ key: string, value: number, at: string, target?: string, sha: string }} Entry */
/** @typedef {{ added: string[], skipped: string[], notes: string[] }} RecordResult */

/**
 * コミットのメッセージの要望 ID（違う ID がちょうど1つのときだけ。同じ ID が件名と本文の両方にあっても1つ）
 * @param {string} message
 */
export function requestIdOf(message) {
  const ids = new Set([...message.matchAll(/(?<![0-9a-z])\d{6}-[a-z0-9]{5}(?![0-9a-z])/g)].map((m) => m[0]));
  return ids.size === 1 ? [...ids][0] : undefined;
}

/**
 * --repo の名前を項目キーに使えない理由（使えれば undefined）
 * @param {string} repo
 */
export function repoProblem(repo) {
  if (/^[a-z0-9._-]+$/.test(repo)) return undefined;
  return `--repo の名前「${repo}」は項目キーに使えません（使えるのは英小文字・数字・. _ - だけ）`;
}

/**
 * 記録する値（行数は HEAD の日時、変化はそのコミットの日時）。repo を渡すと行数の項目キーに参照先の名前を入れる
 * @param {import("./stats.mjs").Stats} s
 * @param {string} [repo]
 * @returns {{ keys: KeyDef[], entries: Entry[] }}
 */
export function entriesOf(s, repo) {
  const loc = repo === undefined ? "code.loc" : `code.loc.${repo}`;
  /** @type {KeyDef[]} */
  const keys = [];
  /** @type {Entry[]} */
  const entries = [];
  for (const [t, n] of Object.entries(s.loc).sort((a, b) => a[0].localeCompare(b[0]))) {
    keys.push({ key: `${loc}.${t}`, name: repo === undefined ? `行数（${t}）` : `行数（${repo} の ${t}）`, aggregate: "last" });
    entries.push({ key: `${loc}.${t}`, value: n, at: s.headDate, sha: s.head });
  }
  keys.push({ key: "change.lines.added", name: "コミットごとの追加の行数", aggregate: "avg" }, { key: "change.lines.deleted", name: "コミットごとの削除の行数", aggregate: "avg" });
  // 古い順に足す（観測の値の一覧は登録した順の番号になる）
  for (const c of [...s.changes].reverse()) {
    if (!c.lines) continue;
    const target = requestIdOf(c.message);
    entries.push({ key: "change.lines.added", value: total(c.lines.added), at: c.date, sha: c.sha, ...(target ? { target } : {}) });
    entries.push({ key: "change.lines.deleted", value: total(c.lines.deleted), at: c.date, sha: c.sha, ...(target ? { target } : {}) });
  }
  return { keys, entries };
}

/**
 * --p3 のコマンドを引数に分ける。空白で区切り、' か " で囲んだ中の空白は残す（囲みは語の途中でもよい）。
 * シェルではないので、変数・\\ などの特殊文字はそのまま文字として扱う
 * @param {string} command
 */
export function splitCommand(command) {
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
  if (quote) throw new UsageError(`--p3 の引用符 ${quote} が閉じていません: ${command}`);
  if (word !== undefined) out.push(word);
  return out;
}

/**
 * p3 を呼ぶ関数を作る（コマンドは splitCommand で分け、シェルを通さずに起動する。値は引数としてそのまま渡す）
 * @param {string} command
 * @param {string} cwd
 * @returns {(args: string[]) => unknown}
 */
export function p3Runner(command, cwd) {
  const [bin, ...base] = splitCommand(command);
  if (!bin) throw new RecordError("--p3 のコマンドが空です");
  return (args) => {
    const full = [...base, ...args, "--json"];
    const r = spawnSync(bin, full, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const shown = [bin, ...full].map((a) => (/^[\w@./:=-]+$/.test(a) ? a : JSON.stringify(a))).join(" ");
    if (r.error || r.status !== 0) {
      throw new RecordError(
        [`p3 の呼び出しが失敗しました（${r.error ? r.error.message : `終了コード ${r.status}`}）: ${shown}`, r.stdout && `--- 標準出力\n${r.stdout.trimEnd()}`, r.stderr && `--- 標準エラー\n${r.stderr.trimEnd()}`].filter(Boolean).join("\n"),
      );
    }
    try {
      return JSON.parse(r.stdout);
    } catch {
      throw new RecordError(`p3 の出力が JSON として読めませんでした: ${shown}\n--- 標準出力\n${r.stdout.trimEnd()}`);
    }
  };
}

/**
 * メモから、この道具が書いた値のコミットの SHA を読む（--repo の有無の両方の形。ほかの形のメモは undefined）
 * @param {string | undefined} note
 */
export const shaOfNote = (note) => /^commit ([0-9a-f]{40,64})(?: repo [a-z0-9._-]+)?$/.exec(note ?? "")?.[1];

/**
 * 前に行数を記録したのに今の HEAD に無くなった種別へ入れる 0（足さないと、観測の最新の値が消える前の行数のまま残る）。
 * 種別に . は入らないので、範囲の接頭辞の後に . があるキー（別の参照先のもの）は対象にしない
 * @param {import("./stats.mjs").Stats} s
 * @param {{ key: string, type: string }[]} existing
 * @param {(key: string) => { value?: unknown, note?: string }[]} valuesOf 項目の値（新しい順）
 * @param {string} [repo]
 * @returns {Entry[]}
 */
function goneEntries(s, existing, valuesOf, repo) {
  const prefix = repo === undefined ? "code.loc." : `code.loc.${repo}.`;
  return existing.flatMap(({ key, type }) => {
    const kind = key.startsWith(prefix) ? key.slice(prefix.length) : "";
    if (!/^[a-z0-9_-]+$/.test(kind) || kind in s.loc || type !== "number") return [];
    const values = valuesOf(key);
    // この道具が行数を書いた項目だけ（人が作った同じ形の項目には書かない）。もう 0 なら足さない
    if (!values.some((v) => /^commit [0-9a-f]{40,64}$/.test(v.note ?? "")) || values[0].value === 0) return [];
    return [{ key, value: 0, at: s.headDate, sha: s.head }];
  });
}

/**
 * 観測に記録する（無い項目キーを登録し、同じコミットの値がある分は、メモに参照先があるかによらず飛ばす）。失敗したらそこで止める（RecordError）
 * @param {import("./stats.mjs").Stats} s
 * @param {(args: string[]) => unknown} p3
 * @param {(line: string) => void} log
 * @param {string} [repo]
 * @returns {RecordResult}
 */
export function record(s, p3, log, repo) {
  const { keys, entries } = entriesOf(s, repo);
  const list = /** @type {{ keys?: { key: string, type: string, aggregate?: string, direction?: string }[], unreadable?: { file: string, reason: string }[] }} */ (p3(["observer", "list"]));
  if (!Array.isArray(list?.keys) || !Array.isArray(list?.unreadable)) throw new RecordError("p3 observer list の結果の形が違います（keys・unreadable が無い）");
  const existing = new Map(list.keys.map((k) => [k.key, k]));
  /** @type {RecordResult} */
  const result = { added: [], skipped: [], notes: [] };
  /** @type {Set<string>} */
  const usable = new Set();
  for (const def of keys) {
    const broken = list.unreadable.find((u) => u.file.endsWith(`/${def.key}.json`));
    if (broken) throw new RecordError(`項目キー ${def.key} のファイルが読めません（${broken.file}: ${broken.reason}）。p3 の観測のファイルを確かめてから動かし直してください`);
    const cur = existing.get(def.key);
    if (!cur) {
      p3(["observer", "key", "add", def.key, "--name", def.name, "--type", "number", "--unit", "行", "--aggregate", def.aggregate, "--direction", "none"]);
      log(`項目キーを登録しました: ${def.key}`);
      usable.add(def.key);
      continue;
    }
    if (cur.type !== "number") {
      result.notes.push(`${def.key}: 値の形が数値でない（${cur.type}）ので書きません`);
      continue;
    }
    if ((cur.aggregate ?? "last") !== def.aggregate || (cur.direction ?? "none") !== "none") {
      result.notes.push(`${def.key}: 既にある設定（カード ${cur.aggregate ?? "last"}・向き ${cur.direction ?? "none"}）のまま使います（この道具の既定はカード ${def.aggregate}・向き none）`);
    }
    usable.add(def.key);
  }

  /** 項目キー → 記録済みのコミット @type {Map<string, Set<string | undefined>>} */
  const recorded = new Map();
  const valuesOf = (/** @type {string} */ key) => {
    const shown = /** @type {{ values?: { value?: unknown, note?: string }[] }} */ (p3(["observer", "show", key]));
    if (!Array.isArray(shown?.values)) throw new RecordError(`p3 observer show ${key} の結果の形が違います（values が無い）`);
    recorded.set(key, new Set(shown.values.map((v) => shaOfNote(v.note))));
    return shown.values;
  };
  for (const key of usable) valuesOf(key);
  const gone = goneEntries(s, list.keys, valuesOf, repo);
  for (const e of gone) usable.add(e.key);
  for (const e of [...gone, ...entries]) {
    if (!usable.has(e.key)) continue;
    const note = repo !== undefined && e.key.startsWith("change.") ? `commit ${e.sha} repo ${repo}` : `commit ${e.sha}`;
    const label = `${e.key} ${e.sha.slice(0, 7)}`;
    if (recorded.get(e.key)?.has(e.sha)) {
      result.skipped.push(label);
      continue;
    }
    p3(["observer", "value", "add", e.key, String(e.value), "--at", e.at, ...(e.target ? ["--target", e.target] : []), "--note", note]);
    recorded.get(e.key)?.add(e.sha);
    result.added.push(label);
  }
  return result;
}

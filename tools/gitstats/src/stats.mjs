// 数える処理（README.md「数え方」）。git の外の状態（作業ツリーの未コミットの変更・作業ツリーの .gitattributes）は見ず、コミットの中身だけを読む。
//   - 行数: HEAD の中身を空のツリーと比べた numstat（git が数える行。最後の行に改行が無くても1行。git がバイナリとみなすものは数えない）
//   - 変化: HEAD の第一親の履歴の1つ1つのコミットを、その第一親と比べた numstat（マージは取り込んだ作業の全体の最終的な差）
//   - 種別: 拡張子を英小文字にしたもの。拡張子が無い・観測の項目キーに使えない文字を含むものは other
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

/** @typedef {Record<string, number>} ByType 種別 → 行数 */
/** @typedef {{ added: ByType, deleted: ByType }} ChangeLines */
/** @typedef {{ sha: string, parent: string | null, date: string, subject: string, message: string, lines: ChangeLines | null, problem?: string }} Change */
/** @typedef {{ head: string, headDate: string, loc: ByType, changes: Change[] }} Stats */

/** 既定で数えない lockfile（ファイル名） */
export const LOCKFILES = [
  "pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb",
  "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock",
];
/** 既定で数えないフォルダ（パスのどこかの段がこの名前） */
export const EXCLUDED_DIRS = ["dist", "build", "node_modules"];

/** 使い方の誤り（終了コード 1） */
export class UsageError extends Error {}

/**
 * glob をパス全体に当てる正規表現にする（`**` は段をまたぐ、`*`・`?` は段の中）
 * @param {string} glob
 */
export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/**
 * 数えないパスか（既定の除外と --exclude の glob）
 * @param {string} path リポジトリのルートからのパス（区切りは /）
 * @param {RegExp[]} extra
 */
export function isExcluded(path, extra = []) {
  const name = basename(path);
  if (LOCKFILES.includes(name)) return true;
  if (path.split("/").slice(0, -1).some((d) => EXCLUDED_DIRS.includes(d))) return true;
  if (/\.gen\./.test(name)) return true;
  return extra.some((re) => re.test(path));
}

/**
 * 種別（拡張子を英小文字にしたもの。拡張子が無い・項目キー code.loc.<種別> に使えない文字を含むものは other）
 * @param {string} path
 */
export function typeOf(path) {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "other";
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9_-]+$/.test(ext) && `code.loc.${ext}`.length <= 100 ? ext : "other";
}

/**
 * git を動かして標準出力を返す（失敗したら git の標準エラーを添えて投げる）
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  try {
    return execFileSync("git", ["-c", "core.quotepath=off", ...args], { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = /** @type {{ stderr?: string, message: string }} */ (e);
    throw new UsageError(`git ${args.join(" ")} が失敗しました: ${(err.stderr || err.message).trim()}`);
  }
}

/**
 * numstat（-z）を種別ごとの追加・削除にまとめる
 * @param {string} out
 * @param {RegExp[]} extra
 * @returns {ChangeLines}
 */
export function parseNumstat(out, extra = []) {
  /** @type {ChangeLines} */
  const lines = { added: {}, deleted: {} };
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const head = parts[i];
    if (!head) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!m) continue;
    // 名前を変えたものは「数\t数\t」の後に 元のパス・新しいパス が続く。種別と除外は新しいパスで決める
    let path = m[3];
    if (path === "") {
      i += 2;
      path = parts[i];
    }
    if (m[1] === "-" || m[2] === "-" || isExcluded(path, extra)) continue; // バイナリと除外
    const t = typeOf(path);
    const a = Number(m[1]);
    const d = Number(m[2]);
    if (a) lines.added[t] = (lines.added[t] ?? 0) + a;
    if (d) lines.deleted[t] = (lines.deleted[t] ?? 0) + d;
  }
  return lines;
}

/**
 * 2つのツリーの差を数える（属性は to のコミットに入っている .gitattributes を使う。作業ツリーの設定・外部の差分の道具は使わない）
 * @param {string} cwd
 * @param {string} from
 * @param {string} to
 * @param {RegExp[]} extra
 */
function diffLines(cwd, from, to, extra) {
  return parseNumstat(git(cwd, [`--attr-source=${to}`, "diff", "--numstat", "-z", "-M", "--no-ext-diff", "--no-textconv", from, to, "--"]), extra);
}

/**
 * @param {ByType} t
 */
export const total = (t) => Object.values(t).reduce((a, b) => a + b, 0);

/**
 * HEAD のコミット。最初のコミットの前（HEAD の指すブランチがまだ無い）だけを「コミットがありません」とし、参照の壊れなどは git の理由を添えて投げる
 * @param {string} cwd
 */
function resolveHead(cwd) {
  try {
    return git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  } catch (e) {
    const name = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim();
    const exists = name ? spawnSync("git", ["show-ref", "--exists", name], { cwd, encoding: "utf8" }) : undefined;
    // 2 は「その参照は無い」。読めない・壊れているときは別の値になる
    if (exists?.status === 2) throw new UsageError("HEAD にコミットがありません");
    throw new UsageError([/** @type {Error} */ (e).message, exists?.stderr.trim(), "HEAD の指す参照かコミットを読めません（git fsck で確かめてください）"].filter(Boolean).join("\n"));
  }
}

/**
 * 数える
 * @param {{ cwd: string, since?: string, exclude?: string[] }} opts
 * @returns {Stats}
 */
export function collect({ cwd, since, exclude = [] }) {
  const extra = exclude.map(globToRegExp);
  git(cwd, ["rev-parse", "--git-dir"]);
  const head = resolveHead(cwd);
  const empty = git(cwd, ["hash-object", "-t", "tree", "--stdin"]).trim();
  const headDate = git(cwd, ["show", "-s", "--format=%cI", head]).trim();
  const loc = diffLines(cwd, empty, head, extra).added;

  const firstParents = git(cwd, ["rev-list", "--first-parent", head]).split("\n").filter(Boolean);
  let range = firstParents;
  if (since !== undefined) {
    let base;
    try {
      base = git(cwd, ["rev-parse", "--verify", `${since}^{commit}`]).trim();
    } catch {
      throw new UsageError(`--since ${since}: コミットが見つかりません`);
    }
    const at = firstParents.indexOf(base);
    if (at < 0) throw new UsageError(`--since ${since}: HEAD の第一親の履歴の上にありません（マージで取り込まれた側のコミットなど）。第一親の履歴のコミットかタグを指定してください`);
    range = firstParents.slice(0, at);
  }

  const shallow = new Set(readShallow(cwd));
  /** @type {Change[]} */
  const changes = [];
  for (const sha of range) {
    const [parents, date, subject, ...body] = git(cwd, ["show", "-s", "--format=%P%n%cI%n%s%n%B", sha]).split("\n");
    const parent = parents.split(" ").filter(Boolean)[0] ?? null;
    const message = body.join("\n").trim();
    if (!parent && shallow.has(sha)) {
      changes.push({ sha, parent: null, date, subject, message, lines: null, problem: "浅い履歴で親のコミットが無いので数えません（git fetch --unshallow で全部の履歴を取ってから動かす）" });
      continue;
    }
    changes.push({ sha, parent, date, subject, message, lines: diffLines(cwd, parent ?? empty, sha, extra) });
  }
  return { head, headDate, loc, changes };
}

/**
 * 浅い履歴の境目のコミット（親を持たないように見えるが、本当は親がある）
 * @param {string} cwd
 */
function readShallow(cwd) {
  const file = git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "shallow"]).trim();
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

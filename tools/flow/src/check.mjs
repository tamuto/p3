// p3-flow check: push の前に、公開するコミット（リモートの集約ブランチに無いもの。まだ無ければリモートの基準ブランチに無いもの）が、
// 全部その要望のものかを確かめる。git を読むだけ（fetch はする）で、マージや push はしない
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * @typedef {{ branch: string, base: string, id: string, data: string }} CheckInput
 */

/**
 * @param {CheckInput} input data は p3 のデータのフォルダ（相対なら cwd から）
 * @param {string} cwd
 * @returns {{ from: string, count: number, bad: string[] }} bad は対象外のコミット（短い SHA・作者・件名）
 */
export function checkCommits({ branch, base, id, data }, cwd) {
  const raw = (/** @type {string[]} */ ...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "pipe"] });
  const git = (/** @type {string[]} */ ...args) => raw(...args).trim();
  git("fetch", "-q", "origin");
  const from = git("ls-remote", "origin", `refs/heads/${branch}`) ? branch : base;
  // 要望 ID の読み方は p3-gitstats と同じ（前後が英小文字・数字でないもの。同じ ID が何度あっても1つ）
  const idsOf = (/** @type {string} */ sha) => [...new Set(git("log", "-1", "--format=%B", sha).match(/(?<![0-9a-z])\d{6}-[a-z0-9]{5}(?![0-9a-z])/g))];
  const dir = relative(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(resolve(cwd, data)));
  const inData = (/** @type {string} */ path) => dir !== "" && !isAbsolute(dir) && dir.split(sep)[0] !== ".." && path.startsWith(`${dir.split(sep).join("/")}/`);
  // -z の出力は端を削らない（空白で始まる名前を、データのフォルダの中と取り違えない）
  const pathsOf = (/** @type {string} */ sha) => raw("diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--no-renames", "-z", sha).split("\0").filter(Boolean);
  const ok = (/** @type {string} */ sha, /** @type {boolean} */ merge) => {
    const ids = idsOf(sha);
    if (ids.length) return ids.length === 1 && ids[0] === id;
    if (merge) return false; // マージは、どの要望のものかをメッセージだけで決める
    const paths = pathsOf(sha); // ID が無くてよいのは、p3 のデータだけを変えた記録のコミット
    return paths.length > 0 && paths.every(inData);
  };
  // マージも含めて全部並べる（1行が SHA と親。親が2つ以上ならマージ）
  const list = git("log", "--format=%H %P", `refs/remotes/origin/${from}..HEAD`).split("\n").filter(Boolean).map((l) => l.trim().split(" "));
  const bad = list.filter(([sha, ...parents]) => !ok(sha, parents.length > 1));
  return { from, count: list.length, bad: bad.map(([sha]) => git("log", "-1", "--format=%h %an %s", sha)) };
}

// Docker の検証スクリプト（verify-docker・verify-host-paths）が、外側の準備でマウントの元を決めるときのパスの対応。
// 製品の設定の読み方と自動の決め方（packages/tasks/src/core）は使わず、検証する p3 にも渡さない

/** 末尾の / を除く（ルートは空の文字列になる） @param {string} p */
const trimSlash = (p) => p.replace(/\/+$/, "");

/**
 * from の下（か from そのもの）の p を、to の下のパスにする。下に無ければ undefined（/w と /w2 は別のフォルダ）
 * @param {string} p
 * @param {string} from
 * @param {string} to
 * @returns {string | undefined}
 */
export function movePath(p, from, to) {
  const base = trimSlash(from);
  if (p !== from && p !== base && !p.startsWith(`${base}/`)) return undefined;
  return trimSlash(trimSlash(to) + p.slice(base.length)) || "/";
}

/**
 * P3_CODEX_PATH_MAP の形（このマシンのパス=ホストのパス をカンマ区切り）で p を変える。いちばん長く一致する組を使い（同じ長さなら先のもの）、無ければ undefined
 * @param {string} p
 * @param {string | undefined} spec
 * @returns {string | undefined}
 */
export function mapHostPath(p, spec) {
  let best = { length: -1, host: /** @type {string | undefined} */ (undefined) };
  for (const pair of (spec ?? "").split(",")) {
    const at = pair.indexOf("=");
    if (at < 0) continue;
    const from = pair.slice(0, at).trim();
    const host = from ? movePath(p, from, pair.slice(at + 1).trim()) : undefined;
    const { length } = trimSlash(from);
    if (host !== undefined && length > best.length) best = { length, host };
  }
  return best.host;
}

import YAML from "yaml";

const FENCE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** `---\nyaml\n---\nbody` 形式を分解する。frontmatter が無い・空なら空オブジェクト。「キー: 値」の対応でなければ投げる */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = FENCE.exec(text);
  if (!m) return { data: {}, body: text };
  const data: unknown = YAML.parse(m[1]) ?? {};
  if (!isPlainObject(data)) throw new Error("frontmatter は「キー: 値」の対応で書いてください");
  // stringify は frontmatter と本文の間に空行を1つ入れるので、それを取り除く
  return { data, body: text.slice(m[0].length).replace(/^\r?\n/, "") };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string {
  // undefined / 空配列は書かない（差分を小さく、人が読みやすく保つ）
  const clean = Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)),
  );
  const yaml = YAML.stringify(clean, { lineWidth: 0 }).trimEnd();
  const text = body.trim();
  return `---\n${yaml}\n---\n${text ? `\n${text}\n` : ""}`;
}

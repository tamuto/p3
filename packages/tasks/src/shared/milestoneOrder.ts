/**
 * マイルストーンの版と表示の順。人が見て指定するのは版（version）だけで、ID は p3 が振る中の識別子（参照に使う）。
 *
 * 表示の順は版の降順（新しいものが先）。CLI・API・画面のどの一覧・選ぶ欄でも使う。
 * 保存してある順（project.yaml）は変えない（表示のたびに並べる）。
 *
 *   - 比べるのは版だけ（タイトル・期限・リリース済みかは見ない）
 *   - 先頭の v / V は比べるときだけ外す。数字の続きは数として比べる（0.10.0 > 0.9.0、v2.0 > v1.10 > v1.9）
 *   - バージョンでない ID も同じ規則で比べる（厳密な SemVer のプレリリースの順は持たない）
 *   - それでも同じなら、元の ID の文字列で決める（登録の順によらない）
 */
export function compareMilestoneIds(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const c = compareToken(ta[i], tb[i]);
    if (c) return -c;
  }
  if (ta.length !== tb.length) return tb.length - ta.length;
  return a < b ? 1 : a > b ? -1 : 0;
}

/** 版の降順に並べた新しい配列（元の配列は変えない） */
export function sortMilestones<T extends { version: string }>(list: readonly T[]): T[] {
  return [...list].sort((x, y) => compareMilestoneIds(x.version, y.version));
}

/** 版に使える文字（URL・コマンドの引数にそのまま書ける） */
export const MILESTONE_VERSION = /^[A-Za-z0-9._-]+$/;

/** 人が指定した版のマイルストーン（版だけで引く。改版の前の版や ID では当たらない） */
export function findMilestone<T extends { version: string }>(list: readonly T[], version: string | null | undefined): T | undefined {
  return version ? list.find((m) => m.version === version) : undefined;
}

/**
 * 記録を読むときに、人が指した版を参照（ID）にする。登録の版に当たればその ID。登録の ID にだけ当たる（改版の前の版）なら undefined。
 * どちらでもなければ、登録から消えたマイルストーンの記録としてそのまま返す（書き込みには使わない。書くときは findMilestone）
 */
export function milestoneIdFor(list: readonly { id: string; version: string }[], version: string): string | undefined {
  const hit = findMilestone(list, version);
  if (hit) return hit.id;
  return list.some((m) => m.id === version) ? undefined : version;
}

/** 参照（ID）を人向けの版にする。登録に無い参照は、p3 が振った ID の形なら中身を見せず「未登録」とする */
export function milestoneLabel(list: readonly { id: string; version: string }[], id: string): string {
  return list.find((m) => m.id === id)?.version ?? (/^\d{6}-[0-9a-z]{5}$/.test(id) ? "未登録のマイルストーン" : id);
}

/** 版と名称はどちらも必須（空白だけも空）。保存できない理由（1件のマイルストーンの分） */
export function milestoneRequiredProblems(m: { version: string; title: string }): string[] {
  const version = m.version.trim();
  const title = m.title.trim();
  return [
    ...(version ? [] : [title ? `名称「${title}」のマイルストーンの版を入力してください` : "マイルストーンの版を入力してください"]),
    ...(title ? [] : [version ? `版 ${version} の名称を入力してください` : "マイルストーンの名称を入力してください"]),
  ];
}

/** 保存できない版と名称（版か名称の空、版に使えない文字・重複） */
export function milestoneNameProblems(list: readonly { version: string; title: string }[]): string[] {
  const seen = new Set<string>();
  return list.flatMap((m) => {
    const missing = milestoneRequiredProblems(m);
    if (missing.length) return missing;
    if (!MILESTONE_VERSION.test(m.version)) return [`版に使えるのは英数字と . _ - です: ${m.version}`];
    if (seen.has(m.version)) return [`同じ版のマイルストーンが既にあります: ${m.version}`];
    seen.add(m.version);
    return [];
  });
}

/**
 * 要望のマイルストーンを選ぶ欄（新しい要望・要望の概要）の候補: 未リリースだけを版の降順に。今の値（current）がリリース済みなら、
 * その1件も残す（欄に見える値と送る値をそろえる。外すと別の値に見える）
 */
export function milestoneChoices<T extends { id: string; version: string; done?: boolean }>(list: readonly T[], current?: string | null): T[] {
  return sortMilestones(list.filter((m) => !m.done || m.id === current));
}

/** 数字の続きと、それ以外の続きに分ける（先頭の v / V は外す） */
function tokens(id: string): string[] {
  return id.replace(/^[vV]/, "").match(/\d+|\D+/g) ?? [];
}

/** 昇順の比較。数字どうしは数として（桁の多いほうが大きい。先頭の 0 は除く）、それ以外は文字列として */
function compareToken(a: string, b: string): number {
  const da = /^\d/.test(a);
  const db = /^\d/.test(b);
  if (da && db) {
    const na = a.replace(/^0+(?=\d)/, "");
    const nb = b.replace(/^0+(?=\d)/, "");
    if (na.length !== nb.length) return na.length - nb.length;
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  // 数字の続きと文字の続きでは、数字を小さいとする（どちらかに決めて順を一意にする）
  if (da !== db) return da ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

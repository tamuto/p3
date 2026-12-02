import { readFileSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { appVersion } from "./appInfo.ts";

/**
 * データの形の版（project.yaml の dataFormat）。古い p3 で書くとデータが壊れる変更をしたときだけ上げる（semver とは別）。
 * 上げる前に、準備済みの手元の評価を含めて共有している人の作業を止めてもらう（docs/architecture.md「データの形の版」）
 */
export const DATA_FORMAT = 1;
export const PROJECT_FILE = "project.yaml";
/** project.yaml の保存のロック（Workspace の設定の保存・参照先・品質基準と、形の版の記録で共有する） */
export const PROJECT_LOCK = ".project.yaml.lock";

/** データのフォルダの形の状態。recorded: 書いてある値（無い・読めなければ undefined）。effective: 判定に使う値（無い・読めなければ 1） */
export interface DataFormatState {
  recorded?: number;
  effective: number;
  /** この p3 で書けるか */
  writable: boolean;
  /** dataFormat があるが正の整数として読めない・project.yaml が YAML として読めない（1 と扱い、書き換えない） */
  unreadable?: true;
}

/** 自分より新しい形のデータへの書き込みを断った（何も書いていない） */
export class DataFormatNewerError extends Error {
  readonly code = "data_format_newer";
  readonly supported = DATA_FORMAT;
  readonly version = appVersion();
  constructor(readonly dataFormat: number) {
    super(
      `このデータは新しい p3 で書かれています（データの形 ${dataFormat}。この p3 ${appVersion()} が扱えるのは ${DATA_FORMAT} まで）。` +
        `データを守るため書き込みません（読むことはできます）。${UPDATE_HINT}`,
    );
  }
}

/** 更新のしかた（断ったとき・whoami の案内で共通） */
export const UPDATE_HINT = "p3 を新しくしてください: npx @infodb/p3@latest（pnpm は pnpx @infodb/p3@latest）。Docker はイメージのタグを新しい版にします";

const formatOf = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined);

function stateOf(doc: Record<string, unknown> | undefined, broken: boolean): DataFormatState {
  const raw = doc?.dataFormat;
  const recorded = formatOf(raw);
  const unreadable = broken || (raw !== undefined && recorded === undefined);
  const effective = recorded ?? 1;
  return { ...(recorded !== undefined ? { recorded } : {}), effective, writable: effective <= DATA_FORMAT, ...(unreadable ? { unreadable: true as const } : {}) };
}

const cache = new Map<string, { key: string; state: DataFormatState }>();

/** データのフォルダの形の状態を、project.yaml から毎回確かめる（中身が変わっていなければ前に読んだ結果。ほかのプロセスの引き上げも見落とさない） */
export function readDataFormat(dataDir: string): DataFormatState {
  const file = resolve(dataDir, PROJECT_FILE);
  let key: string;
  try {
    const st = statSync(file);
    key = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return stateOf(undefined, false);
  }
  const hit = cache.get(file);
  if (hit?.key === key) return hit.state;
  let state: DataFormatState;
  try {
    const v: unknown = YAML.parse(readFileSync(file, "utf8"));
    state = stateOf(v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined, false);
  } catch {
    state = stateOf(undefined, true);
  }
  cache.set(file, { key, state });
  return state;
}

/** 保護するデータのフォルダ（Workspace・観測のストアが開いたときに登録する）。ここに入る書き込みは guardDataWrite を通る */
const protectedDirs = new Set<string>();

export function protectDataDir(dataDir: string): void {
  protectedDirs.add(resolve(dataDir));
}

function dataDirOf(path: string): string | undefined {
  const p = resolve(path);
  let found: string | undefined;
  for (const d of protectedDirs) if ((p === d || p.startsWith(d + sep)) && (!found || d.length > found.length)) found = d;
  return found;
}

/**
 * データのフォルダへの書き込みの前の判定（fsutil の書き込み・ロックと dataFs が呼ぶ。保護していない場所は undefined）。
 *   - データの形が自分より新しければ DataFormatNewerError（呼ぶ側はロック・一時ファイルも作らない）
 *   - dataFormat が無い・自分より小さく、読める値で、書く先が project.yaml とそのロックでなければ、先に記録が要る（stamp）。
 *     記録は fsutil がロックの中で stampedProjectText を書く。project.yaml 自身の保存は、それぞれの書き手が stampDataFormat で文書に書く
 */
export function checkDataWrite(path: string): { dataDir: string; stamp: boolean } | undefined {
  const dir = dataDirOf(path);
  if (!dir) return undefined;
  const st = readDataFormat(dir);
  if (!st.writable) throw new DataFormatNewerError(st.effective);
  const rel = relative(dir, resolve(path));
  return { dataDir: dir, stamp: !st.unreadable && (st.recorded ?? 0) < DATA_FORMAT && rel !== PROJECT_FILE && rel !== PROJECT_LOCK };
}

/** project.yaml の中身に自分の形の版を書いた中身（書く必要が無い・壊れた YAML なら undefined。新しければ DataFormatNewerError） */
export function stampedProjectText(text: string): string | undefined {
  const doc = YAML.parseDocument(text);
  if (doc.errors.length || !YAML.isMap(doc.contents)) return undefined;
  return stampDataFormat(doc) ? doc.toString({ lineWidth: 0 }) : undefined;
}

/**
 * project.yaml の文書に自分の形の版を書く（無い・小さいとき）。新しければ DataFormatNewerError、読めない値なら書かない。書いたら true
 */
export function stampDataFormat(doc: YAML.Document): boolean {
  const s = stateOf(YAML.isMap(doc.contents) ? (doc.toJS() as Record<string, unknown>) : undefined, !!doc.errors.length);
  if (!s.writable) throw new DataFormatNewerError(s.effective);
  if (s.unreadable || (s.recorded ?? 0) >= DATA_FORMAT) return false;
  doc.set("dataFormat", DATA_FORMAT);
  return true;
}

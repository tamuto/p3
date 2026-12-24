import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";
import { ATTACHMENT_LIMITS, AttachmentError, inspectAttachment } from "../core/store/attachments.ts";
import type { EvidenceFileInput } from "../core/store/evidenceFiles.ts";
import { cleanBasis, EVIDENCE_BASIS_KINDS, isEvidenceBasisKind, LEGACY_BASIS, LEGACY_BASIS_MESSAGE, parseEvidenceArg, parseEvidenceFile, parseEvidenceJson, type AcceptanceOp, type EvidenceBasis } from "../features/requirements/shared/acceptance.ts";
import { type Task, TASK_STATUSES, isTaskStatus, type TaskStatus } from "../shared/types.ts";
import { type P3Context } from "../core/context.ts";
import { repoArg } from "../core/workTargets.ts";
import { UsageError } from "@infodb/p3-shared/node/usage.ts";
import { Output } from "./output.ts";

/** CLI の入力の解釈（オプション・キー=値・本文・添付のファイル）と、コマンドに渡すもの（CommandEnv） */

const OPTIONS = {
  dir: { type: "string" },
  project: { type: "string" },
  "all-projects": { type: "boolean" },
  products: { type: "string" },
  req: { type: "string" },
  request: { type: "string" },
  json: { type: "boolean" },
  brief: { type: "boolean" },
  actor: { type: "string" },
  rev: { type: "string" },
  help: { type: "boolean", short: "h" },
  all: { type: "boolean" },
  status: { type: "string" },
  area: { type: "string", multiple: true },
  label: { type: "string", multiple: true },
  output: { type: "string", multiple: true },
  "repo-output": { type: "string", multiple: true },
  q: { type: "string", short: "q" },
  due: { type: "string" },
  milestone: { type: "string" },
  parent: { type: "string" },
  tag: { type: "string", multiple: true },
  attach: { type: "string", multiple: true },
  title: { type: "string" },
  input: { type: "string" },
  expected: { type: "string" },
  aggregate: { type: "string" },
  direction: { type: "string" },
  done: { type: "boolean" },
  off: { type: "boolean" },
  body: { type: "string" },
  record: { type: "string" },
  criterion: { type: "string", multiple: true },
  evidence: { type: "string", multiple: true },
  "evidence-file": { type: "string" },
  "evidence-json": { type: "string" },
  "attach-evidence": { type: "string", multiple: true },
  basis: { type: "string" },
  "check-result": { type: "string" },
  target: { type: "string", multiple: true },
  reason: { type: "string" },
  text: { type: "string" },
  command: { type: "string" },
  reference: { type: "string" },
  // 品質基準の確かめ方（p3 quality add / set）
  how: { type: "string" },
  decision: { type: "string" },
  resolution: { type: "string" },
  blocked: { type: "boolean" },
  note: { type: "string" },
  engine: { type: "string" },
  run: { type: "string" },
  only: { type: "string" },
  skip: { type: "string" },
  name: { type: "string" },
  // 繰り返せるのは MULTI_REPO_COMMANDS だけ（ほかは checkRepeatedRepo が断る。後勝ちで黙って成功させない）
  repo: { type: "string", multiple: true },
  description: { type: "string" },
  instructions: { type: "string" },
  // 値なしの --agents は both（joinValues が --agents=both にする）
  agents: { type: "string" },
  force: { type: "boolean" },
  "note-only": { type: "boolean" },
  prepare: { type: "boolean" },
  "acknowledge-stopped": { type: "boolean" },
  complete: { type: "boolean" },
  cancel: { type: "boolean" },
  rerender: { type: "boolean" },
  "archive-superseded": { type: "boolean" },
  archived: { type: "boolean" },
  paste: { type: "boolean" },
  "no-browser": { type: "boolean" },
  forget: { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  local: { type: "boolean" },
  "repo-name": { type: "string" },
  port: { type: "string" },
  host: { type: "string" },
  out: { type: "string" },
  source: { type: "string" },
  width: { type: "string" },
  version: { type: "string" },
  "if-match": { type: "string" },
  file: { type: "string" },
  "based-on": { type: "string" },
  // 確認事項への回答（p3 answer）
  by: { type: "string" },
  on: { type: "string" },
  unit: { type: "string" },
  // 観測の項目キーと値（p3 observer key / value）
  type: { type: "string" },
  min: { type: "string" },
  max: { type: "string" },
  at: { type: "string" },
  "answer-json": { type: "string" },
} as const;

/**
 * 引数を読む。--repo は全部を repos に、1つだけのときは repo にも入れる（繰り返したときの repo は undefined。
 * 繰り返してよいかは checkRepeatedRepo で確かめる）
 */
export function parse(argv: string[]) {
  const { values, positionals } = parseArgs({ args: joinValues(argv), options: OPTIONS, allowPositionals: true });
  const { repo: repos, ...rest } = values;
  return { positionals, values: { ...rest, repos, repo: repos?.length === 1 ? repos[0] : undefined } };
}

/** --repo を繰り返して複数の参照先を渡せるコマンド（品質基準の対象。ほかは作業先などの1つだけを取る） */
const MULTI_REPO_COMMANDS = new Set(["quality"]);

/** --repo を繰り返せないコマンドで繰り返したら断る（最後の1つだけで黙って成功させない） */
export function checkRepeatedRepo(cmd: string, o: { repos?: string[] }) {
  if ((o.repos?.length ?? 0) > 1 && !MULTI_REPO_COMMANDS.has(cmd)) {
    throw new UsageError(`p3 ${cmd} の --repo は1つだけ指定できます（指定: ${o.repos!.join(", ")}）。--repo を繰り返して複数の参照先を指定できるのは p3 quality add / set だけです`);
  }
}

/** `--body "- 箇条書き"` のように値が - で始まっても受け取れるよう、`--body=...` の形にまとめる。区切りの -- から後は触らない */
function joinValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") return [...out, ...argv.slice(i)];
    const name = /^--([a-z][a-z-]*)$/.exec(argv[i])?.[1];
    const opt = name ? (OPTIONS as Record<string, { type: string }>)[name] : undefined;
    if (name === "agents") {
      // 値は省ける（both）。次がオプション（- で始まる）か無ければ値なし。値は確かめる側（init）で断る
      const next = argv[i + 1];
      out.push(next !== undefined && !next.startsWith("-") ? `--agents=${argv[++i]}` : "--agents=both");
    } else if (opt?.type === "string" && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      out.push(`${argv[i]}=${argv[++i]}`);
    } else {
      out.push(argv[i]);
    }
  }
  return out;
}

// --- 入力 -----------------------------------------------------------------

const TASK_KEYS = ["title", "status", "labels", "areas", "outputs", "repo", "repoOutputs"];

export function parseTaskAssignments(pairs: string[]): Partial<Task> {
  const patch: Record<string, unknown> = {};
  for (const pair of pairs) {
    const [key, raw] = splitPair(pair);
    if (!TASK_KEYS.includes(key)) throw new UsageError(`変更できるキー: ${TASK_KEYS.join(", ")}`);
    if (key === "repo") {
      // repo=<名前> / repo=none・repo= は作業先なし
      patch.repo = repoArg(raw);
      continue;
    }
    if (key === "repoOutputs") {
      if (raw !== "") throw new UsageError("repoOutputs= は空で全部外すだけ。足すときは --repo-output <名前>=<成果物>");
      patch.repoOutputs = [];
      continue;
    }
    if (raw === "") {
      patch[key] = key === "labels" || key === "areas" || key === "outputs" ? [] : undefined;
      continue;
    }
    if (key === "labels" || key === "areas" || key === "outputs") patch[key] = list(raw);
    else if (key === "status") {
      checkStatus(raw);
      patch[key] = raw;
    } else patch[key] = raw;
  }
  return patch;
}

export function splitPair(pair: string): [string, string] {
  const eq = pair.indexOf("=");
  if (eq < 1) throw new UsageError(`キー=値 の形で指定してください: ${pair}`);
  return [pair.slice(0, eq), pair.slice(eq + 1).trim()];
}

export function checkStatus(status: string | undefined): asserts status is TaskStatus {
  if (!isTaskStatus(status)) throw new UsageError(`ステータスは ${TASK_STATUSES.join(", ")} のいずれか`);
}

export const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

export function num(v: string, name: string) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`${name} は数値で指定してください`);
  return n;
}

export function date(v: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new UsageError(`日付は YYYY-MM-DD: ${v}`);
  return v;
}

/**
 * set / move / evidence の証拠の入力を操作にする:
 *   --evidence <ID>=<結果>[:本文] を繰り返す（根拠は省いた扱い）/ --evidence-file <Markdown>|-（同じ）/ --evidence-json <JSON>|-（根拠つき）
 * --evidence-file と --evidence-json は一緒に使えない。- は標準入力で、--record - / --body - とは取り合うので一緒に使えない
 */
export function evidenceOps(o: { evidence?: string[]; "evidence-file"?: string; "evidence-json"?: string; record?: string; body?: string }): AcceptanceOp[] {
  const ops: AcceptanceOp[] = (o.evidence ?? []).map(parseEvidenceArg);
  const md = o["evidence-file"];
  const json = o["evidence-json"];
  if (md !== undefined && json !== undefined) throw new UsageError("--evidence-file（Markdown）と --evidence-json（JSON）はどちらか一方です");
  const file = md ?? json;
  if (file !== undefined) {
    const flag = md !== undefined ? "--evidence-file" : "--evidence-json";
    if (file === "-" && (o.record === "-" || o.body === "-")) throw new UsageError(`標準入力（-）は ${flag} と --record / --body のどちらか一方だけに使えます（もう一方はファイルか文字で渡してください）`);
    let src: string;
    try {
      src = file === "-" ? readFileSync(0, "utf8") : readFileSync(resolvePath(process.cwd(), file), "utf8");
    } catch {
      throw new UsageError(`証拠のファイルが読めません: ${file}`);
    }
    ops.push(...(md !== undefined ? parseEvidenceFile(src) : parseEvidenceJson(src)));
  }
  const dup = ops.map((x) => (x.op === "record" ? x.id : "")).find((id, i, a) => id && a.indexOf(id) !== i);
  if (dup) throw new UsageError(`${dup} の証拠が2回指定されています`);
  return ops;
}

/**
 * evidence <タスク> <ID> <結果> の根拠（--basis 種類 と、read は --reference、machine は --command・--check-result・--target）。
 * 省けば undefined（根拠を省いた扱い）。種類に合わない項目・種類なしの項目は断る（黙って捨てない）
 */
export function basisFromOptions(o: { basis?: string; reference?: string; command?: string; "check-result"?: string; target?: string[] }): EvidenceBasis | undefined {
  const given = { reference: o.reference, command: o.command, result: o["check-result"], target: o.target?.length ? o.target : undefined };
  const names: Record<keyof typeof given, string> = { reference: "--reference", command: "--command", result: "--check-result", target: "--target" };
  const present = (Object.keys(given) as (keyof typeof given)[]).filter((k) => given[k] !== undefined);
  if (o.basis === undefined) {
    if (present.length) throw new UsageError(`${present.map((k) => names[k]).join("・")} を使うときは --basis（${EVIDENCE_BASIS_KINDS.join("|")}）も指定してください`);
    return undefined;
  }
  if (!isEvidenceBasisKind(o.basis)) throw new UsageError(o.basis === LEGACY_BASIS ? LEGACY_BASIS_MESSAGE : `--basis は ${EVIDENCE_BASIS_KINDS.join(" / ")} のどれかです: ${o.basis}`);
  const allowed: Record<string, (keyof typeof given)[]> = { unverified: [], read: ["reference"], machine: ["command", "result", "target"] };
  const extra = present.filter((k) => !allowed[o.basis!].includes(k));
  if (extra.length) throw new UsageError(`--basis ${o.basis} には ${extra.map((k) => names[k]).join("・")} を使いません`);
  if ((given.target?.length ?? 0) > 1) throw new UsageError("--target は1つだけ指定できます");
  return cleanBasis({ kind: o.basis, reference: given.reference, command: given.command, result: given.result, target: given.target?.[0] });
}

export function readBody(v: string | undefined): string {
  if (v === undefined) return "";
  return v === "-" ? readFileSync(0, "utf8") : v;
}

/** request new --attach のファイルを読み、要望を作る前に全部確かめる（1つでもだめなら作らない） */
export async function readAttachFiles(paths: string[]): Promise<{ path: string; data: Buffer }[]> {
  if (paths.length > ATTACHMENT_LIMITS.count) throw new UsageError(`添付は1つの要望に ${ATTACHMENT_LIMITS.count} 件までです`);
  const files = [];
  for (const path of paths) {
    const data = await readFile(resolvePath(process.cwd(), path)).catch(() => {
      throw new UsageError(`ファイルが読めません: ${path}`);
    });
    try {
      inspectAttachment(data, basename(path));
    } catch (e) {
      throw e instanceof AttachmentError ? new UsageError(`${path}: ${e.message}（要望は作っていません）`) : e;
    }
    files.push({ path, data });
  }
  const total = files.reduce((n, f) => n + f.data.length, 0);
  if (total > ATTACHMENT_LIMITS.totalBytes) throw new UsageError(`添付の合計が上限（${ATTACHMENT_LIMITS.totalBytes} バイト）を超えます（要望は作っていません）`);
  return files;
}

/**
 * 証拠のファイルを読む（move の --attach-evidence [<基準ID>=]<パス> と evidence-file add）。読めなければ使い方の誤り。
 * 形式・上限は保存のときに確かめる（core/requestOps.ts の updateTask。1つでもだめなら何も保存しない）
 */
export async function readEvidenceFileArgs(specs: readonly string[], cwd: string, common: { criterionId?: string; description?: string } = {}): Promise<EvidenceFileInput[]> {
  const out: EvidenceFileInput[] = [];
  for (const spec of specs) {
    const m = /^([A-Za-z0-9._-]{1,32})=(.+)$/.exec(spec);
    const [criterionId, path] = m ? [m[1], m[2]] : [common.criterionId, spec];
    const data = await readFile(resolvePath(cwd, path)).catch(() => {
      throw new UsageError(`ファイルが読めません: ${path}`);
    });
    out.push({ data, name: basename(path), ...(criterionId ? { criterionId } : {}), ...(common.description ? { description: common.description } : {}) });
  }
  return out;
}

/** コマンドに渡すもの（main がプロジェクト・変更者・今の要望を決めてから渡す） */
export interface CommandEnv {
  ctx: P3Context;
  out: Output;
  args: string[];
  o: ReturnType<typeof parse>["values"];
  actor: string;
  current: string | undefined;
  expectedRev: number | undefined;
  requestArg: (raw: string | undefined) => string;
  taskArg: (raw: string | undefined) => string;
  split: (ref: string) => { col: ReturnType<P3Context["ws"]["tasksOf"]>; rid: string; tid: string };
  cwd: string;
  target: { name?: string; dataDir: string };
}

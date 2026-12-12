import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { InputField, InputMatch, PreflightInput, PreflightRun, Request } from "../../shared/types.ts";
import { changedLabel, normalizeInput } from "../../shared/preflightInput.ts";
import {
  answerKey,
  readRequirementInput,
  renderRequirement,
  requirementInputKey,
  requirementInputOf,
  type RequirementInput,
  type StaleAnswers,
} from "../../features/requirements/shared/clarify.ts";

export { normalizeInput };

/**
 * Preflight の評価対象（要望のタイトルと本文）の固定と比較。正規化の規則は shared/preflightInput.ts。
 *
 * 比べるのは保存されたタイトルと本文そのもの（rev や lastPreflight では比べない。Preflight 自身の状態の更新や、
 * タグ・期限・ステータスだけの変更では古い評価にしない）。本文を元に戻せば一致に戻る。
 * 確認事項への回答（shared/clarify.ts）も評価対象に入れる。ただし元の run の後でタイトル・本文が書き換えられた回答（以前の本文への回答。staleAnswers）は
 * 渡さず、比べもしない。以前の run（記録なし）は、今の要望にも回答が無ければ同じとみなし、
 * あれば変わったとみなす。以前の run に固定した要求の根拠（sources）と、回答の出典・根拠・対応する記録は比べない（読まない）。
 */

/** run の request.md（人が読む評価対象）。input と同じ内容にする */
export function renderRequestSnapshot(requestId: string, input: PreflightInput): string {
  const req = renderRequirement(input.requirement);
  return `# ${requestId} ${input.title}\n\n${input.body}${req ? `\n\n<!-- p3: ここから下は P3 が固定した確認事項への回答（要望の本文ではありません） -->\n${req}` : ""}`;
}

/** 要望の評価対象の回答（無ければ undefined） */
export const requirementOf = (r: Request): RequirementInput | undefined => requirementInputOf(r);

/** run.json に固定した回答を読む（以前の run の要求の根拠は読まない。壊れていれば理由） */
function fixedRequirement(v: unknown): RequirementInput | undefined | { error: string } {
  if (v === undefined || v === null) return undefined;
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
  if (!o || !Array.isArray(o.answers)) return { error: "run.json の確認事項への回答（input.requirement）が壊れています" };
  return readRequirementInput(o);
}

/**
 * run の評価対象。run.json の input が無い以前の run は request.md（`# <要望ID> <タイトル>\n\n<本文>`）から読む。
 * 読めない・形が違うときは理由を返す（一致とはみなさない）
 */
export async function runInput(run: PreflightRun, runDir: string): Promise<PreflightInput | { error: string }> {
  if (run.input) {
    const { title, body, requirement } = run.input as Partial<PreflightInput>;
    if (typeof title !== "string" || typeof body !== "string") return { error: "run.json の評価対象（input）が壊れています" };
    const req = fixedRequirement(requirement);
    if (req && "error" in req) return req;
    return { ...normalizeInput({ title, body }), ...(req ? { requirement: req } : {}) };
  }
  let text: string;
  try {
    text = await readFile(join(runDir, "request.md"), "utf8");
  } catch {
    return { error: "この run には評価対象の記録（request.md）がありません" };
  }
  const m = /^# (\S+) ([^\r\n]*)(?:\r?\n\r?\n([\s\S]*))?$/.exec(text);
  if (!m || m[1] !== run.requestId) return { error: "この run の request.md の形が読めません" };
  return normalizeInput({ title: m[2], body: m[3] ?? "" });
}

/** 要望の題と本文の識別子（親の目的・子の要望を run に固定して比べる。正規化してから作る） */
export function inputHash(r: { title: string; body: string; clarifyAnswers?: Request["clarifyAnswers"] }): string {
  const n = normalizeInput(r);
  // 回答の無い要望は以前と同じ値（以前の run の親子の記録と比べられるように）
  const req = requirementInputKey(requirementInputOf(r));
  return createHash("sha256").update(`${n.title}\n${n.body}${req ? `\n${req}` : ""}`).digest("hex").slice(0, 16);
}

/**
 * 親子の評価対象を比べる（run に記録が無ければ比べない）。変わった項目を返す。
 *   parent: 今の親が記録と違う・無い・題か本文が変わった / children: 今の子（この run の採用で作った子は除く）の集合か題・本文が違う
 */
export function compareFamily(saved: PreflightInput | undefined, runId: string, request: Request, parent: Request | undefined, children: readonly Request[]): InputField[] {
  const out: InputField[] = [];
  if (saved?.parent && (request.parent !== saved.parent.id || !parent || inputHash(parent) !== saved.parent.hash)) out.push("parent");
  if (saved?.children) {
    const now = children.filter((c) => !c.splitFrom?.startsWith(`${runId}/`)).map((c) => `${c.id}:${inputHash(c)}`).sort();
    const then = saved.children.map((c) => `${c.id}:${c.hash}`).sort();
    if (now.join(",") !== then.join(",")) out.push("children");
  }
  return out;
}

/** stale: 以前の本文への回答（今の要望の側から除いて比べる。staleAnswers） */
export function compareInput(saved: PreflightInput | { error: string }, current: Pick<Request, "title" | "body" | "clarifyAnswers" | "requirementProblems">, stale?: StaleAnswers): InputMatch {
  if ("error" in saved) return { status: "unknown", reason: saved.error };
  const now = normalizeInput(current);
  const changed: InputField[] = (["title", "body"] as const).filter((k) => saved[k] !== now[k]);
  // 今の要望の回答が読めなければ、同じとはみなさない
  if (current.requirementProblems?.length || requirementInputKey(saved.requirement) !== requirementInputKey(requirementInputOf(current, stale))) changed.push("requirement");
  return changed.length ? { status: "changed", changed } : { status: "same" };
}

/** run の評価対象を読む（run が無い・読めなければ理由） */
export type RunInputLoader = (runId: string) => Promise<PreflightInput | { error: string }>;

/** 要望の run の評価対象を読む（同じ run は1回だけ読む） */
export function runInputLoader(
  store: { get(requestId: string, runId: string): Promise<PreflightRun | undefined>; runDir(requestId: string, runId: string): string },
  requestId: string,
): RunInputLoader {
  const cache = new Map<string, Promise<PreflightInput | { error: string }>>();
  return (runId) => {
    let p = cache.get(runId);
    if (!p) {
      p = (async () => {
        if (!/^PF-[\w-]+$/.test(runId)) return { error: `${runId} は run の ID の形ではありません` };
        const run = await store.get(requestId, runId);
        if (!run) return { error: `${runId} が見つからないか読めません` };
        return runInput(run, store.runDir(requestId, runId));
      })();
      cache.set(runId, p);
    }
    return p;
  };
}

/**
 * 以前の本文への回答（鍵 `<run>/Q1` と理由）。回答ごとに元の run が評価したタイトル・本文と今の要望を比べ、違う・確かめられないものを返す
 * （迷ったら渡さない）。回答と親子は比べない。要望 261209-69y8s
 */
export async function staleAnswers(request: Pick<Request, "title" | "body" | "clarifyAnswers">, load: RunInputLoader): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const now = normalizeInput(request);
  for (const a of request.clarifyAnswers ?? []) {
    const before = await load(a.run);
    if ("error" in before) {
      out.set(answerKey(a), `${a.run} が何を評価したか確かめられません（${before.error}）`);
      continue;
    }
    const changed = (["title", "body"] as const).filter((k) => before[k] !== now[k]);
    if (changed.length) out.set(answerKey(a), `${a.run} の評価のあとで要望の${changedLabel(changed)}が書き換えられました`);
  }
  return out;
}

/**
 * 要望の保存で新たに渡さなくなった回答（鍵 `<run>/Q1` と理由）。保存の前は渡していて、保存の後は渡さない組だけ（前から渡していない回答は数えない）。
 * 回答が無い・タイトルと本文が変わらない保存では run を読まない。要望 261212-h19x1
 */
export async function newlyStaleAnswers(
  before: Pick<Request, "title" | "body" | "clarifyAnswers">,
  after: Pick<Request, "title" | "body" | "clarifyAnswers">,
  load: RunInputLoader,
): Promise<Map<string, string>> {
  if (!after.clarifyAnswers?.length) return new Map();
  const b = normalizeInput(before);
  const a = normalizeInput(after);
  if (b.title === a.title && b.body === a.body) return new Map();
  const [was, now] = await Promise.all([staleAnswers(before, load), staleAnswers(after, load)]);
  return new Map([...now].filter(([k]) => !was.has(k)));
}

/** 要望の保存で回答を渡さなくなったことの警告（保存の応答の warnings に入れる。回答の本文は入れない） */
export interface AnswersStaleWarning {
  code: "answers_stale";
  /** 保存した要望 */
  target: string;
  /** 渡さなくなった回答（`<run>/Q1`） */
  answers: string[];
  message: string;
}

export function answersStaleWarning(requestId: string, stale: ReadonlyMap<string, string>): AnswersStaleWarning | undefined {
  if (!stale.size) return undefined;
  const answers = [...stale.keys()];
  const reasons = [...new Set(stale.values())];
  return {
    code: "answers_stale",
    target: requestId,
    answers,
    message:
      `${requestId} の確認事項への回答 ${answers.length} 件（${answers.join("、")}）を、次の Preflight に渡さなくなりました（${reasons.join(" / ")}）。` +
      "回答で決めたことは本文に書いてください。同じ確認事項に回答し直しても渡りません（回答の記録は消えずに残ります）",
  };
}

/** 評価対象が今の要望と違う（か分からない）run からタスク化しようとした */
export class StaleInputError extends Error {
  readonly code = "stale_input";
  constructor(
    readonly requestId: string,
    readonly runId: string,
    readonly match: InputMatch,
  ) {
    super(staleMessage(requestId, runId, match));
  }
}

export function staleMessage(requestId: string, runId: string, m: InputMatch): string {
  const why =
    m.status === "changed"
      ? `${runId} の評価のあとで要望の${changedLabel(m.changed)}が変わりました`
      : `${runId} が何を評価したか確かめられません（${m.reason ?? "不明"}）`;
  return `${why}。古い評価からはタスク化しません。今の内容でもう一度 Preflight を実行してください（p3 preflight ${requestId}）。この評価のままタスク化するなら、要望を評価した時点の内容に戻してください`;
}

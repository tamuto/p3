import type { InputMatch, PreflightInput, PreflightNote, PreflightRun } from "../../shared/types.ts";
import type { Workspace } from "../store/workspace.ts";
import { compareInput, inputHash, runInput, runInputLoader, staleAnswers } from "./input.ts";
import { changedLabel } from "../../shared/preflightInput.ts";

/** 次の Preflight に引き継ぐもの: 前回の結果と、その後に書き足されたメモ */
export interface Carryover {
  /** 引き継ぐ前回の run（直近の run が完了していて結果を読めるときだけ） */
  previous?: PreflightRun;
  /** 前回の run を引き継がない理由（前回が無いときは undefined） */
  previousSkipped?: string;
  /** まだ渡していないメモ（古い順） */
  notes: PreflightNote[];
  /**
   * 以前の本文へのメモ（まだ渡していないもののうち、書いた後で要望のタイトル・本文が書き換えられたもの。渡さない・消さない）。
   * 識別子（requestHash）の無い以前のメモは、前回の後でタイトル・本文が変わった（か確かめられない）なら、書いたのが前か後か分からないので渡さない
   */
  staleNotes: PreflightNote[];
  /** 以前の本文への回答（鍵 `<run>/Q1` と理由。渡さない・消さない。input.ts の staleAnswers） */
  staleAnswers: Map<string, string>;
  /** 読めなかったメモ（渡さない） */
  invalidNotes: { file: string; error: string }[];
  /**
   * 前回の評価のあとで要望（タイトル・本文）が変わったか。前回を引き継ぐときだけ。
   * before は前回が評価した内容（読めなければ無し）
   */
  requestChange?: { match: InputMatch; before?: PreflightInput };
}

/**
 * 引き継ぐものを選ぶ。
 *   - 前回: 直近の run が completed で評価を読めるときだけ。失敗・欠損なら、古い成功 run に戻らず「前回なし」
 *   - メモ: 前回を引き継ぐなら、前回までの引き継ぎの経路（previous を辿った run）で渡し済みのものを除く。
 *           失敗した run に渡しただけのメモは渡し済みにしない。前回を引き継がないなら全部渡す
 */
export async function selectCarryover(ws: Workspace, requestId: string): Promise<Carryover> {
  const runs = await ws.preflight.list(requestId);
  const latest = runs[0];
  const { notes, invalid } = await ws.notes.list(requestId);
  let previous: PreflightRun | undefined;
  let previousSkipped: string | undefined;
  if (latest) {
    if (latest.status !== "completed") previousSkipped = `直近の ${latest.id} が${latest.status === "failed" ? "失敗" : "実行中"}のため`;
    else if (!latest.assessment) previousSkipped = `直近の ${latest.id} に評価がないため`;
    else previous = latest;
  }
  const used = new Set<string>();
  const seen = new Set<string>();
  for (let r = previous; r && !seen.has(r.id); r = r.previous ? runs.find((x) => x.id === r.previous) : undefined) {
    seen.add(r.id);
    for (const n of r.notes ?? []) used.add(n);
  }
  const request = ws.requests.require(requestId);
  const stale = await staleAnswers(request, runInputLoader(ws.preflight, requestId));
  let requestChange: Carryover["requestChange"];
  if (previous) {
    const before = await runInput(previous, ws.preflight.runDir(requestId, previous.id));
    const match = compareInput(before, request, stale);
    if (match.status !== "same") requestChange = { match, ...("error" in before ? {} : { before }) };
  }
  // 前回の後でタイトル・本文が変わった（か確かめられない）
  const textChanged = !!requestChange && (requestChange.match.status === "unknown" || !!requestChange.match.changed?.some((k) => k === "title" || k === "body"));
  const hashNow = inputHash({ title: request.title, body: request.body });
  const pending = notes.filter((n) => !used.has(n.id));
  const isStale = (n: PreflightNote) => (n.requestHash ? n.requestHash !== hashNow : textChanged);
  return {
    previous,
    previousSkipped,
    notes: pending.filter((n) => !isStale(n)),
    staleNotes: pending.filter(isStale),
    staleAnswers: stale,
    invalidNotes: invalid,
    ...(requestChange ? { requestChange } : {}),
  };
}

/**
 * 前回の確認事項の見出しの注記。前回の run への回答を渡していなければ、そのことと理由を書く（回答の本文は書かない）。
 * 渡している・回答が無いときは、回答の置き場所を書く。要望 261212-h19x1
 */
function clarificationsNote(c: Carryover, runId: string): string {
  const reasons = [...new Set([...c.staleAnswers].filter(([k]) => k.startsWith(`${runId}/`)).map(([, why]) => why))];
  return reasons.length ? `この評価への回答は渡していません: ${reasons.join(" / ")}。今の要望を基準にしてください` : "回答は要望の「確認事項への回答」に元の組のまま載せています";
}

/** 渡していない以前の本文への回答・メモの件数（中身は渡さない。無ければ undefined） */
function staleLine(c: Carryover): string | undefined {
  const parts = [c.staleAnswers.size ? `確認事項への回答 ${c.staleAnswers.size} 件` : "", c.staleNotes.length ? `メモ ${c.staleNotes.length} 件` : ""].filter(Boolean);
  return parts.length ? `以前の本文への${parts.join("・")}は渡していません（元の評価・メモの後で要望のタイトル・本文が書き換えられたため。今の要望を基準にしてください）。` : undefined;
}

/**
 * 前回の評価のあとの要望の変更。今の要望を基準にし、前回の評価・案との食い違いは確認事項にさせる（回答・メモは本文より優先: instructions.ts の decisionSection）。
 * 以前の本文への回答・メモを渡していなければ、その件数も書く（中身は書かない）
 */
function requestChangeSection(c: NonNullable<Carryover["requestChange"]>, previousId: string, stale: string | undefined): string {
  const quote = (s: string) => (s ? s.split("\n").map((l) => `> ${l}`).join("\n") : "> （空）");
  const head = "## 前回の評価のあとで変わった要望（評価の基準は今の要望。前回の評価・タスク案と食い違う点は確認事項に。回答・メモとの食い違いは回答・メモを優先し risks に）";
  if (c.match.status === "unknown" || !c.before) {
    return [`${head}\n前回 ${previousId} が何を評価したか確かめられません（${c.match.reason ?? "不明"}）。前回の評価は今の要望に合っていないものとして扱ってください。`, ...(stale ? [stale] : [])].join("\n\n");
  }
  const parts = [head, `前回 ${previousId} の後で、要望の${changedLabel(c.match.changed)}が書き換えられました。前回が評価した内容:`];
  if (c.match.changed?.includes("title")) parts.push(`### 前回の時点のタイトル\n${quote(c.before.title)}`);
  if (c.match.changed?.includes("body")) parts.push(`### 前回の時点の本文\n${quote(c.before.body)}`);
  if (stale) parts.push(stale);
  return parts.join("\n\n");
}

/**
 * 前回の画面イメージ（固定した参照）。前回の提案であり、今の画面の証拠ではない。パスはデータのフォルダからの相対
 * （コンテナの中では /data/ の下）。作り直すときは今回の run の ui/ に書く
 */
function uiCarryover(p: PreflightRun): string {
  const ui = p.ui;
  const head = "## 前回の画面イメージ（前回の提案。今の画面の証拠ではありません。案を変えたら今回の ui/ に原稿を書き直す）";
  if (!ui) return `${head}
（記録なし）`;
  if (ui.status === "not_needed") return `${head}
不要としていました（${ui.reason ?? "理由なし"}）`;
  const dir = `requests/${p.requestId}/preflight/${p.id}/ui`;
  const items = ui.items.map(
    (m) =>
      `- ${m.id} ${m.title}（対象 ${m.drafts.join(", ")}${m.viewport ? ` / 幅 ${m.viewport}` : ""}）: 画像 ${dir}/${m.file}${m.html ? ` / 原稿 ${dir}/${m.html}` : ""}${
        m.assumptions.length ? ` / 前提: ${m.assumptions.join("・")}` : ""
      }`,
  );
  return [head, ...(items.length ? items : ["（なし）"]), ...(ui.status === "missing" ? [`足りなかったもの: ${ui.reason ?? "不明"}`] : [])].join("\n");
}

/**
 * 引き継ぐものを Markdown にする。run ディレクトリの carryover.md に固定して残し、そのままエンジンに渡す
 * （前回のタスク案やメモが後から直されても、この run が何を根拠にしたかは変わらない）。
 * 引き継ぐものが無ければ undefined。
 */
export function renderCarryover(c: Carryover): string | undefined {
  const stale = staleLine(c);
  if (!c.previous && !c.notes.length && !stale) return undefined;
  const out: string[] = ["# 引き継ぎ"];
  const p = c.previous;
  // 以前の本文への回答・メモの件数は「変わった要望」の節に書く（節が無ければ別の節に）
  const staleInChange = !!(p?.assessment && c.requestChange);
  if (stale && !staleInChange) out.push(`## 渡していない回答・メモ\n${stale}`);
  if (p?.assessment) {
    const a = p.assessment;
    const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "（なし）");
    if (c.requestChange) out.push(requestChangeSection(c.requestChange, p.id, stale));
    out.push(
      `## 前回の評価（${p.id}）`,
      `判定: ${a.verdict} / 妥当性 ${a.validity.score} / 実現可能性 ${a.feasibility.score}`,
      a.summary,
      `### 確認事項\n${list(a.questions)}`,
      ...(a.clarifications?.length
        ? [
            `### 構造化した確認事項（${clarificationsNote(c, p.id)}）\n${list(
              a.clarifications.map((q) => `${p.id}/${q.id}: ${q.question}（確認先: ${q.ask} / 対象: ${q.target}${q.needed ? ` / 必要な根拠: ${q.needed}` : ""}）`),
            )}`,
          ]
        : []),
      `### リスク\n${list(a.risks)}`,
      // 前回の根拠は前回の時点のもの。今回の確かめた根拠としてそのまま写させない
      `### 前回の根拠（前回の時点のもの。使うなら今回あらためて確かめ、確かめていなければ assumed にする）\n${
        a.evidence === undefined
          ? "（記録なし）"
          : list(a.evidence.map((e) => `${e.kind === "verified" ? "確かめた" : "推測"}: ${e.claim}${e.repo && e.file ? `（${e.repo}:${e.file}${e.location ? ` ${e.location}` : ""}）` : ""}`))
      }`,
      `## 前回のタスク案（人の編集と採否を含む）`,
      ...(p.drafts.length
        ? p.drafts.map(
            (d) =>
              `### ${d.key} ${d.title}（${d.include ? "採用" : "不採用"}${d.dependsOn.length ? ` / 依存: ${d.dependsOn.join(", ")}` : ""}${d.repo !== undefined ? ` / 作業先: ${d.repo ?? "なし"}` : ""}）\n${d.description}${
                d.acceptanceCriteria?.length ? `\n\n受け入れ基準（人の編集を含む）:\n${d.acceptanceCriteria.map((c) => `- ${c.text}`).join("\n")}` : ""
              }`,
          )
        : [p.children ? "（なし。前回は子の要望に分ける案でした）" : "（なし）"]),
      ...(p.children
        ? [
            `## 前回の子の要望の案（人の編集と採否を含む）${p.adoption?.done ? `。採用済み: ${Object.values(p.adoption.reserved).join(", ")}` : ""}`,
            ...p.children.map((c) => `### ${c.key} ${c.title}（${c.include ? "採用" : "不採用"}${c.estimatedTasks !== undefined ? ` / 想定 ${c.estimatedTasks} 件` : ""}）\n${c.description}`),
          ]
        : []),
      uiCarryover(p),
    );
  } else if (c.previousSkipped) {
    out.push(`## 前回の評価\n引き継ぎません（${c.previousSkipped}）。`);
  }
  if (c.notes.length) {
    out.push(
      "## その後のメモ（確認事項への回答・方針の変更。古い順）",
      ...c.notes.map((n) => `### ${n.id}（${n.createdBy ?? "不明"}, ${n.createdAt}）\n${n.body}`),
    );
  }
  return `${out.join("\n\n")}\n`;
}

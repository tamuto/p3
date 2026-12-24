import { Alert, Badge } from "@infodb/p3-shared/web/ui.tsx";
import type { ReviewDetailView } from "../../../web/lib/api.ts";
import { QUALITY_VERDICT_LABELS, type ReviewRun } from "../shared/milestoneReview.ts";
import { RefLink } from "./reviewParts.tsx";

/** 品質（目的・予定機能の達成とは別の欄）。基準ごとの判定・品質の低下。古い記録は品質を評価していない */
export function ReviewQualityView({ detail }: { detail: Extract<ReviewDetailView, { run: ReviewRun }> }) {
  const { input, result } = detail;
  const q = input?.quality;
  return (
    <section aria-label="品質" className="space-y-2">
      <p className="text-base font-medium">品質（プロジェクトの品質基準への適合。目的の達成とは別）</p>
      {!q ? (
        <p className="text-base text-fg-4">品質は評価していません（品質基準を材料に入れる前の記録です）。</p>
      ) : q.state !== "set" ? (
        <p className="text-base text-fg-4">
          品質は評価していません（品質基準が{q.state === "unset" ? "未設定" : "読めません"}）。設定の「品質基準」で設定できます。
        </p>
      ) : (
        <>
          {(result?.quality ?? []).some((r) => r.verdict === "violated") && <Alert box>品質の指摘: {(result?.quality ?? []).filter((r) => r.verdict === "violated").map((r) => `${r.standard}${r.regression ? "（品質の低下）" : ""}`).join(", ")}</Alert>}
          <ul className="space-y-2 text-base">
            {(result?.quality ?? []).map((r) => (
              <li key={r.standard} aria-label={`品質 ${r.standard}`} className="space-y-1 rounded-md border border-line p-2">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold">{r.standard}</span>
                  <Badge tone={r.verdict === "violated" ? "rose" : r.verdict === "satisfied" ? "emerald" : r.verdict === "undetermined" ? "amber" : "slate"}>{QUALITY_VERDICT_LABELS[r.verdict]}</Badge>
                  {r.regression && <Badge tone="rose">品質の低下（履歴で裏付け）</Badge>}
                  <span className="min-w-0 break-words">{q.standards?.find((x) => x.id === r.standard)?.text}</span>
                </p>
                <p className="break-words">{r.reason}</p>
                {r.evidence.length > 0 && (
                  <p className="flex flex-wrap gap-x-2">
                    <span className="text-fg-4">根拠:</span>
                    {r.evidence.map((e) => (
                      <RefLink key={e} r={e} />
                    ))}
                  </p>
                )}
                {r.unread && <p className="break-words text-fg-4">確かめられなかった範囲: {r.unread}</p>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

import { Alert, Button, cx, Empty } from "@infodb/p3-shared/web/ui.tsx";
import type { ReviewDetailView } from "../../../web/lib/api.ts";
import { REVIEW_STATUS_LABELS, REVIEW_VERDICT_LABELS, type ReviewRun, type ReviewVerdict } from "../shared/milestoneReview.ts";
import { CodeList, Purpose, RefLink, STATUS_JA } from "./reviewParts.tsx";
import { ReviewQualityView } from "./ReviewQualityView.tsx";

const VERDICT_CLS: Record<ReviewVerdict, string> = {
  achieved: "bg-ok-muted text-ok-strong",
  partial: "bg-warn-muted text-warn-strong",
  not_achieved: "bg-danger-muted text-danger-strong",
  insufficient: "bg-surface-2 text-fg-2",
};

/** 評価の結果（所見・比較単位ごとの判定・品質・評価したときの材料） */
export function ReviewResultView({ detail, changed, canRerun, onRerun, busy }: { detail: Extract<ReviewDetailView, { run: ReviewRun }>; changed: boolean; canRerun: boolean; onRerun: () => void; busy: boolean }) {
  const { input, result } = detail;
  if (!result) return <Empty plain>結果がありません（{REVIEW_STATUS_LABELS[detail.run.status]}）。</Empty>;
  const text = new Map(input?.units.map((u) => [u.id, u.text]));
  return (
    <div className="space-y-4">
      {changed && (
        <Alert tone="warn" live="status" box className="flex flex-wrap items-center gap-3 p-3!">
          評価した後に、目的・予定機能か要望・タスク、参照先のコードが変わっています（この記録は評価したときの材料のままです）。
          {canRerun && (
            <Button disabled={busy} onClick={onRerun}>
              今の内容でもう一度実行
            </Button>
          )}
        </Alert>
      )}
      <div>
        <p className="text-base font-medium">全体の所見</p>
        <p className="mt-1 whitespace-pre-wrap break-words">{result.overall}</p>
      </div>
      <ul className="space-y-3" aria-label="比較単位ごとの判定">
        {result.units.map((u) => (
          <li key={u.unit} className="space-y-1 rounded-md border border-line p-3">
            <p className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-sm text-fg-4">{u.unit === "purpose" ? "目的" : u.unit}</span>
              <span className={cx("rounded px-2 py-0.5 text-base font-medium", VERDICT_CLS[u.verdict])}>{REVIEW_VERDICT_LABELS[u.verdict]}</span>
              <span className="min-w-0 break-words">{(text.get(u.unit) ?? "").split("\n")[0]}</span>
            </p>
            <p className="text-base break-words">
              <span className="text-fg-4">理由: </span>
              {u.reason}
            </p>
            {u.evidence.length > 0 && (
              <p className="flex flex-wrap gap-x-2 text-base">
                <span className="text-fg-4">根拠:</span>
                {u.evidence.map((r) => (
                  <RefLink key={r} r={r} />
                ))}
              </p>
            )}
            {u.gaps.length > 0 && (
              <ul className="list-disc pl-5 text-base">
                {u.gaps.map((g, i) => (
                  <li key={i} className="break-words">
                    {g}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {result.unplanned && (
        <div>
          <p className="text-base font-medium">目的・予定機能に無い変更（意図しない変更の候補）</p>
          {result.unplanned.length ? (
            <ul className="mt-1 space-y-2 text-base" aria-label="意図しない変更の候補">
              {result.unplanned.map((u, i) => (
                <li key={i} className="space-y-1 rounded-md border border-warn-line p-2">
                  <p className="break-words">{u.text}</p>
                  {u.evidence.length > 0 && (
                    <p className="flex flex-wrap gap-x-2">
                      <span className="text-fg-4">根拠:</span>
                      {u.evidence.map((r) => (
                        <RefLink key={r} r={r} />
                      ))}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-base text-fg-4">（見つかっていません）</p>
          )}
        </div>
      )}
      <ReviewQualityView detail={detail} />
      {detail.run.inputChanged && <Alert tone="warn" live="off">実行中に材料が変わりました（結果は始めたときの材料に対するものです）。</Alert>}
      <p className="text-base text-fg-4">範囲: {result.scope}</p>
      {input && (
        <details className="rounded-md border border-line p-3">
          <summary className="cursor-pointer text-base font-medium">評価したときの材料（目的・予定機能・参照先のコード・要望の文面）</summary>
          <div className="mt-3 max-h-96 space-y-3 overflow-y-auto text-base">
            <Purpose text={input.milestone.purpose} />
            <CodeList code={input.code} detail />
            {input.units.length > 0 && (
              <ul>
                {input.units.map((u) => (
                  <li key={u.id}>
                    <span className="mr-2 font-mono text-fg-4">{u.id}</span>
                    {u.text}
                  </li>
                ))}
              </ul>
            )}
            {input.requests.map((r) => (
              <div key={r.id} className="space-y-1 border-t border-line-soft pt-2">
                <p className="font-medium break-words">
                  <span className="font-mono text-fg-4">{r.id}</span> {r.title}（{STATUS_JA[r.status] ?? r.status}）
                </p>
                {r.body && <p className="whitespace-pre-wrap break-words text-fg-3">{r.body}</p>}
                {r.tasks.map((t) => (
                  <div key={t.ref} className="pl-3">
                    <p className="break-words">
                      <span className="font-mono text-fg-4">{t.id}</span> {t.title}（{t.status}）
                    </p>
                    {t.body && <p className="whitespace-pre-wrap break-words text-fg-3">{t.body}</p>}
                    {t.record && (
                      <p className="whitespace-pre-wrap break-words text-fg-3">
                        <span className="text-fg-4">変更の記録: </span>
                        {t.record}
                      </p>
                    )}
                    {t.outputs.length > 0 && <p className="break-all text-fg-4">成果物: {t.outputs.join(" / ")}</p>}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

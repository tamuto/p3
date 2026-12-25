import { Link } from "@tanstack/react-router";
import { Heading, Empty, Alert, Button, cx, PlainButton } from "@infodb/p3-shared/web/ui.tsx";
import { fmtTime } from "../../../web/lib/format.ts";
import { REVIEW_STATUS_LABELS, REVIEW_VERDICT_LABELS, REVIEW_VERDICTS, type ReviewVerdict } from "../shared/milestoneReview.ts";
import { CodeList, Purpose, STATUS_JA } from "./reviewParts.tsx";
import { ReviewResultView } from "./ReviewResultView.tsx";
import { useMilestoneReview } from "./useMilestoneReview.ts";

/**
 * 1つのマイルストーンのレビュー（リリースノートの画面の「レビュー」タブ）。規則（材料・判定・排他・回復）はサーバ
 * （core/milestoneReview）のもので、画面は見せて頼むだけ。
 *
 *   - 実行の前に、保存してある目的・予定機能と、所属する要望の件数・状態・範囲・警告を出す（マイルストーンのタブの書きかけは使わないと知らせる）
 *   - 最新の実行（実行中・失敗・取消）と、最後の成功結果を分けて出す。実行中・失敗の後も前の成功結果を読める
 *   - 履歴から選んだ run は URL（?run=）で開ける。読めない記録も隠さない。評価した後に材料が変わっていれば知らせ、もう一度実行できる
 *   - 所有者を確かめられない実行は、人が「止まっていることを確かめて中断」できる（記録を終えるだけ）
 *   - 結果は参考の記録で、ほかの操作（要望の完了・リリースノート）を止めない
 */
export function MilestoneReviewPanel({
  milestone,
  id,
  run,
  onSelectRun,
  milestonesDirty,
}: {
  /** サーバに渡す指定（版。登録から消えたものは ID） */
  milestone: string;
  /** 変更通知と照らす ID */
  id: string;
  run?: string;
  onSelectRun: (run: string | undefined) => void;
  milestonesDirty: boolean;
}) {
  const { preview, items, loadError, load, msg, busy, ok, newest, lastDone, shownId, running, runningDetail, noUnits, shown, shownItem, changed, owner, ownerUnknown, start, cancel } = useMilestoneReview({ milestone, id, run, onSelectRun });

  if (!items)
    return loadError ? (
      <div className="space-y-2">
        <Alert>読み込めませんでした: {loadError.message}</Alert>
        <Button onClick={() => void load()}>もう一度読み込む</Button>
      </div>
    ) : (
      <p className="text-fg-4">Loading…</p>
    );

  return (
    <div className="min-w-0 space-y-6">
      <p className="rounded-md bg-page p-3 text-base text-fg-3">
        保存してある目的・予定機能に対して、Codex が参照先のコードと git の履歴を読み、達成の度合い・不足・意図しない変更を確かめた参考の記録です（要望・タスクの記録は手がかり）。リリースするかは人が読んで決めます
        （レビューをしなくても、要望の完了やリリースノートの操作はできます）。
      </p>

      <section aria-labelledby="rv-target" className="space-y-3">
        <Heading level={2} id="rv-target">評価する内容</Heading>
        {milestonesDirty && <Alert tone="warn" live="status">⚠ 「マイルストーン」タブに保存していない変更があります。レビューは保存した目的・予定機能で行います。</Alert>}
        {preview ? (
          <>
            <Purpose text={preview.milestone.purpose} />
            <div>
              <p className="text-base font-medium">予定している機能・目標</p>
              {preview.milestone.goals?.length ? (
                <ul className="mt-1 space-y-1 text-base">
                  {preview.milestone.goals.map((g) => (
                    <li key={g.id} className="break-words">
                      <span className="mr-2 font-mono text-fg-4">{g.id}</span>
                      {g.text}
                    </li>
                  ))}
                </ul>
              ) : (
                <Empty plain className="mt-1">（なし{preview.milestone.purpose ? "。目的そのものを評価します" : ""}）</Empty>
              )}
            </div>
            <p className="text-base text-fg-3">
              所属する要望 {preview.requests} 件
              {preview.requests > 0 && `（${Object.entries(preview.statuses).map(([s, n]) => `${STATUS_JA[s] ?? s} ${n}`).join("・")}）`}
              {preview.context > 0 && `・別のマイルストーンの親子 ${preview.context} 件（文脈として渡し、成果に数えません）`}
            </p>
            <CodeList code={preview.code} />
            {preview.warnings.length > 0 && (
              <ul className="space-y-1 text-base text-warn">
                {preview.warnings.map((w) => (
                  <li key={`${w.code}:${w.target}`}>⚠ {w.message}</li>
                ))}
              </ul>
            )}
            {preview.quality && (
              <p className="text-base text-fg-4">
                品質基準:{" "}
                {preview.quality.state === "set"
                  ? `${preview.quality.standards.length} 件を評価`
                  : preview.quality.state === "unset"
                    ? "未設定（品質は評価しません）"
                    : "読めません（品質は評価しません）"}
              </p>
            )}
            <p className="text-base text-fg-4">範囲: {preview.scope}</p>
          </>
        ) : (
          <Alert tone="warn" live="off">このマイルストーンは project.yaml にありません（過去の記録だけを読めます）。</Alert>
        )}
        <p className="text-base">
          <Link to="/release-notes" search={{ m: milestone, tab: "milestones" }} className="underline">
            目的・予定機能を書く・直す（「マイルストーン」タブ）
          </Link>
        </p>
        {noUnits && <Alert tone="warn" live="status" box className="p-3!">目的も予定機能もまだありません。「マイルストーン」タブで行の「目的・予定機能」を開いて書き、保存してから実行してください。</Alert>}
        <div className="flex flex-wrap items-center gap-3">
          {!running && preview && (
            <Button variant="primary" disabled={busy || noUnits} onClick={() => void start()}>
              {ok.length ? "もう一度実行" : "レビューを実行"}
            </Button>
          )}
          {running && !ownerUnknown && (
            <Button disabled={busy} onClick={() => void cancel(running.run.id)}>
              取消
            </Button>
          )}
          {msg && <Alert tone={msg.ok ? "ok" : "danger"} live={msg.ok ? "status" : "alert"}>{msg.text}</Alert>}
        </div>
      </section>

      {newest && newest.run.status !== "completed" && (
        <section aria-labelledby="rv-latest" className="space-y-2 rounded-md border border-line p-3">
          <Heading level={2} id="rv-latest">
            最新の実行: {REVIEW_STATUS_LABELS[newest.run.status]}
            <span data-aux className="ml-2 text-sm font-normal text-fg-4">{fmtTime(newest.run.startedAt)}</span>
          </Heading>
          {newest.run.status === "running" && (
            <>
              <Alert tone="plain" live="status">実行中です（Codex に頼んでいます）。終わると結果がここに出ます。</Alert>
              {ownerUnknown && owner && "reason" in owner && (
                <Alert tone="warn" live="off" box className="space-y-2 p-3!">
                  <p>実行しているプロセスを確かめられません（{owner.reason}）。止まっていると確かめたら、この実行を中断にできます。</p>
                  <p>中断は記録を終えるだけで、ほかの環境で動いているプロセスを止めるとは限りません。</p>
                  <Button disabled={busy} onClick={() => void cancel(newest.run.id, true)}>
                    止まっていることを確かめて中断
                  </Button>
                </Alert>
              )}
              {runningDetail && "run" in runningDetail && runningDetail.run.log.length > 0 && (
                <ol className="max-h-40 overflow-y-auto font-mono text-sm text-fg-4" aria-label="進み具合">
                  {runningDetail.run.log.map((l, i) => (
                    <li key={i}>{l.text}</li>
                  ))}
                </ol>
              )}
            </>
          )}
          {newest.run.status !== "running" && (
            <Alert live="off">
              {newest.run.error ?? REVIEW_STATUS_LABELS[newest.run.status]}
              {lastDone && "（前の成功結果は下で読めます）"}
            </Alert>
          )}
        </section>
      )}

      <section aria-labelledby="rv-result" className="space-y-3">
        <Heading level={2} id="rv-result">
          {run ? "選んだ記録" : "最後の成功結果"}
          {shownItem && <span data-aux className="ml-2 text-sm font-normal text-fg-4">{fmtTime(shownItem.run.startedAt)}</span>}
        </Heading>
        {run && (
          <Button variant="link" onClick={() => onSelectRun(undefined)}>
            最後の成功結果に戻る
          </Button>
        )}
        {!shownId ? (
          <Empty plain>まだ成功した記録はありません。</Empty>
        ) : !shown ? (
          <p className="text-fg-4">Loading…</p>
        ) : "error" in shown ? (
          <Alert>記録を読めません: {shown.error}</Alert>
        ) : (
          <ReviewResultView detail={shown} changed={changed} canRerun={!running && !noUnits && !!preview} onRerun={() => void start()} busy={busy} />
        )}
      </section>

      <section aria-labelledby="rv-history" className="space-y-2">
        <Heading level={2} id="rv-history">履歴</Heading>
        {!items.length ? (
          <p className="text-fg-4">まだ実行していません。</p>
        ) : (
          <ul className="space-y-1" aria-label="レビューの履歴">
            {items.map((x) =>
              x.state === "broken" ? (
                <li key={x.id} className="text-base text-danger break-words">
                  ⚠ 読めない記録 <span className="font-mono">{x.id}</span>: {x.error}
                </li>
              ) : (
                <li key={x.run.id}>
                  <PlainButton
                    aria-current={x.run.id === shownId ? "true" : undefined}
                    onClick={() => onSelectRun(x.run.id)}
                    className={cx("w-full rounded-md px-3 py-2 text-base", x.run.id === shownId ? "bg-accent-soft" : "hover:bg-surface-2")}
                  >
                    <span className="mr-2">{fmtTime(x.run.startedAt)}</span>
                    <span className="mr-2 font-medium">{REVIEW_STATUS_LABELS[x.run.status]}</span>
                    {x.verdicts && <span className="mr-2 text-fg-4">{verdictSummary(x.verdicts)}</span>}
                    {preview && x.inputHash !== preview.hash && x.run.status === "completed" && <span className="text-warn">評価の後に材料が変わっています</span>}
                    <span data-aux className="block text-sm text-fg-4 break-words">
                      評価した目的・予定機能: {x.purpose ? `${x.purpose.split("\n")[0]} / ` : ""}
                      {x.units.map((u) => u.id).join(", ")}
                    </span>
                  </PlainButton>
                </li>
              ),
            )}
          </ul>
        )}
      </section>
    </div>
  );
}

const verdictSummary = (v: Partial<Record<ReviewVerdict, number>>) =>
  REVIEW_VERDICTS.filter((k) => v[k])
    .map((k) => `${REVIEW_VERDICT_LABELS[k]} ${v[k]}`)
    .join("・");

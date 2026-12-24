import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  QUALITY_VERDICT_LABELS,
  REVIEW_STATUS_LABELS,
  REVIEW_VERDICT_LABELS,
  REVIEW_VERDICTS,
  type ReviewCodeRef,
  type ReviewListItem,
  type ReviewRun,
  type ReviewVerdict,
} from "../shared/milestoneReview.ts";
import { api, type ReviewDetailView, type ReviewPreview } from "../../../web/lib/api.ts";
import { useAppData } from "../../../web/lib/appData.tsx";
import { fmtTime } from "../../../web/lib/format.ts";
import { latestOnly, STALE } from "../../../web/lib/latest.ts";
import { useServerEvents } from "../../../web/lib/live.ts";
import { pollWhileVisible } from "../../../web/lib/preflightWatch.ts";
import { Heading, Empty, Alert, Badge, Button, cx, PlainButton } from "@infodb/p3-shared/web/ui.tsx";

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
  const { tick } = useAppData();
  const [preview, setPreview] = useState<ReviewPreview>();
  const [items, setItems] = useState<ReviewListItem[]>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, ReviewDetailView>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(latestOnly());

  const load = useCallback(async () => {
    try {
      const r = await latest.current.run(() => Promise.all([api.reviewPreview(milestone).catch(() => undefined), api.reviews(milestone)]));
      if (r === STALE) return;
      setPreview(r[0]);
      setItems(r[1].items);
      setLoadError(null);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [milestone]);
  useEffect(() => {
    void load();
  }, [load, tick]);
  useServerEvents((e) => {
    if (e.type === "milestone-review" && e.milestone === id) void load();
  });

  const ok = (items ?? []).filter((x): x is Extract<ReviewListItem, { state: "ok" }> => x.state === "ok");
  const newest = ok[0];
  const lastDone = ok.find((x) => x.run.status === "completed");
  const shownId = run ?? lastDone?.run.id;
  const running = newest?.run.status === "running" ? newest : undefined;

  // 出す run の詳細（材料・結果）を読む。取得は run ごとに最後に始めたものだけを使い、出さなくなった run の応答は捨てる
  const fetches = useRef(new Map<string, ReturnType<typeof latestOnly>>());
  const stopDetail = (id: string) => fetches.current.get(id)?.cancel();
  /** poll: 進み具合の読み直し（失敗しても、前に読めた内容を残す） */
  const loadDetail = async (id: string, poll = false) => {
    const fetch = fetches.current.get(id) ?? latestOnly();
    fetches.current.set(id, fetch);
    try {
      const d = await fetch.run(() => api.review(milestone, id));
      if (d === STALE) return;
      setDetails((cur) => ({ ...cur, [id]: d }));
      return d;
    } catch (e) {
      setDetails((cur) => (poll && cur[id] ? cur : { ...cur, [id]: { error: (e as Error).message } }));
    }
  };
  // 実行中でない run は、選んだとき・状態が変わったときに1回
  const runningId = running?.run.id;
  // 実行中かは一覧で決まるので、一覧が届くまで待つ
  const still = !items || shownId === runningId ? undefined : shownId;
  useEffect(() => {
    if (!still) return;
    void loadDetail(still);
    return () => stopDetail(still);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [milestone, still, newest?.run.status, tick]);
  // 実行中の run は、見えている間だけ進み具合（ログ）を読み直す。最初の1回も一巡に含める（表示中と同じ run でも二重に取らない）
  useEffect(() => {
    if (!runningId) return;
    const p = pollWhileVisible({
      intervalMs: 1500,
      check: async () => {
        const d = await loadDetail(runningId, true);
        // 終わりの知らせを受け取れていなければ、一覧を読み直して実行中の表示を終える
        if (d && "run" in d && d.run.status !== "running") await load();
      },
    });
    return () => {
      p.stop();
      stopDetail(runningId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [milestone, runningId, tick]);

  if (!items)
    return loadError ? (
      <div className="space-y-2">
        <Alert>読み込めませんでした: {loadError}</Alert>
        <Button onClick={() => void load()}>もう一度読み込む</Button>
      </div>
    ) : (
      <p className="text-fg-4">Loading…</p>
    );

  async function start() {
    setBusy(true);
    setMsg(null);
    try {
      // 確かめた材料（品質基準を含む）の hash で始める（変わっていれば断られる）
      await api.startReview(milestone, preview?.hash);
      onSelectRun(undefined);
      // 実行中の表示を読み直してから押せるように戻す（開始の操作が再び押せる間を挟まない）
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  async function cancel(id: string, acknowledgeStopped = false) {
    if (acknowledgeStopped && !window.confirm("実行しているプロセスが止まっていることを確かめましたか？ この実行の記録を中断にします（ほかの環境で動いているプロセスを止めるものではありません）")) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.cancelReview(milestone, id, acknowledgeStopped);
      setMsg({ ok: true, text: r.requested ? "取消を頼みました（実行しているプロセスが止めます）" : acknowledgeStopped ? "中断にしました" : "取り消しました" });
      void load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const noUnits = !!preview && !preview.units.length;
  const shown = shownId ? details[shownId] : undefined;
  const shownItem = ok.find((x) => x.run.id === shownId);
  const changed = !!preview && !!shownItem && shownItem.inputHash !== preview.hash;
  const runningDetail = running ? details[running.run.id] : undefined;
  const owner = runningDetail && "run" in runningDetail ? runningDetail.owner : undefined;
  const ownerUnknown = owner?.state === "unknown";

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

const STATUS_JA: Record<string, string> = { draft: "下書き", active: "進行中", resolved: "対応済", done: "完了済", rejected: "見送り" };

const verdictSummary = (v: Partial<Record<ReviewVerdict, number>>) =>
  REVIEW_VERDICTS.filter((k) => v[k])
    .map((k) => `${REVIEW_VERDICT_LABELS[k]} ${v[k]}`)
    .join("・");

const VERDICT_CLS: Record<ReviewVerdict, string> = {
  achieved: "bg-ok-muted text-ok-strong",
  partial: "bg-warn-muted text-warn-strong",
  not_achieved: "bg-danger-muted text-danger-strong",
  insufficient: "bg-surface-2 text-fg-2",
};

/** 品質（目的・予定機能の達成とは別の欄）。基準ごとの判定・品質の低下。古い記録は品質を評価していない */
function ReviewQualityView({ detail }: { detail: Extract<ReviewDetailView, { run: ReviewRun }> }) {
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

function Purpose({ text }: { text?: string }) {
  return (
    <div>
      <p className="text-base font-medium">目的</p>
      {text ? <p className="mt-1 text-base whitespace-pre-wrap break-words">{text}</p> : <Empty plain className="mt-1">（なし）</Empty>}
    </div>
  );
}

/** 確かめるコード（参照先ごとの状態・HEAD・タスクに残したコミット）。detail: コミットを1件ずつ出す（評価したときの材料） */
function CodeList({ code, detail = false }: { code?: ReviewCodeRef[]; detail?: boolean }) {
  if (!code) return null;
  const ok = code.filter((c) => c.status === "ok");
  return (
    <div>
      <p className="text-base font-medium">確かめるコード（参照先。読むだけで Codex に渡します）</p>
      {code.length ? (
        <ul className="mt-1 space-y-1 text-base" aria-label="確かめるコード">
          {code.map((c) => (
            <li key={c.name} className="break-words">
              <span className="font-mono">{c.name}</span>
              {c.status === "ok" ? (
                <span className="text-fg-3">
                  {c.head ? ` · ${c.branch ? `${c.branch} ` : ""}${c.head.slice(0, 7)}` : c.history === "unavailable" ? " · git の履歴なし" : ""}
                  {c.dirty ? ` · 未コミットの変更 ${c.dirty} 件` : ""}
                  {c.commits.length > 0 &&
                    ` · タスクのコミット ${c.commits.filter((x) => x.found).length} 件${c.commits.some((x) => !x.found) ? `（見つからない ${c.commits.filter((x) => !x.found).length} 件）` : ""}`}
                </span>
              ) : (
                <span className="text-warn"> · 読めません（{c.reason ?? c.status}）</span>
              )}
              {detail && c.commits.length > 0 && (
                <ul className="mt-1 pl-4" aria-label={`${c.name} のタスクのコミット`}>
                  {c.commits.map((x) => (
                    <li key={`${x.sha}:${x.from}`} className="break-all">
                      <code className="font-mono">{x.sha.slice(0, 12)}</code> <RefLink r={x.from} />
                      {!x.found && <span className="text-warn">（履歴に無い）</span>}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {!ok.length && <Alert tone="warn" live="off" className="mt-1">読める参照先がありません。実装は確かめられず、記録だけの点検になります（達成とは判定しません）。</Alert>}
    </div>
  );
}

const RECORD_REF = /^\d{6}-[0-9a-z]{5}(\/T\d+)?$/;

/** 根拠の参照。要望 ID・<要望ID>/T001 は今の要望・タスクへのリンク（消されていれば開いた先で「無い」と出る）。コードの場所・コミットは文字のまま */
function RefLink({ r }: { r: string }) {
  if (!RECORD_REF.test(r)) return <code className="font-mono break-all">{r}</code>;
  const [rid, tid] = r.split("/");
  return tid ? (
    <Link to="/" search={{ task: r }} className="font-mono underline">
      {r}
    </Link>
  ) : (
    <Link to="/requests/$requestId" params={{ requestId: rid }} className="font-mono underline">
      {r}
    </Link>
  );
}

function ReviewResultView({ detail, changed, canRerun, onRerun, busy }: { detail: Extract<ReviewDetailView, { run: ReviewRun }>; changed: boolean; canRerun: boolean; onRerun: () => void; busy: boolean }) {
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

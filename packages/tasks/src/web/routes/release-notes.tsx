import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReleaseNoteSummary, ReleaseWarning } from "../../shared/types.ts";
import { MilestoneEditor } from "../components/releaseNotes/MilestoneEditor.tsx";
import { MilestoneReviewPanel } from "../../features/milestoneReview/web/MilestoneReview.tsx";
import { useServerEvents } from "../lib/live.ts";
import { ReleaseNotePanel } from "../../features/releaseNotes/web/ReleaseNotePanel.tsx";
import { Heading, Alert, Button, cx, Disclosure, Empty, TabPanel, Tabs } from "@infodb/p3-shared/web/ui.tsx";
import { api } from "../lib/api.ts";
import { useAppData } from "../lib/appData.tsx";
import { latestOnly, STALE } from "../lib/latest.ts";
import { optionalString } from "../lib/search.ts";
import { milestoneLabel } from "../../shared/milestoneOrder.ts";

/** URL（?m=）とサーバに渡す指定: 登録にあるものは版、登録から消えた記録は ID（版が無い） */
const keyOf = (m: ReleaseNoteSummary) => (m.known ? m.version : m.milestone);

const TABS = [
  { id: "review", label: "レビュー", hint: "マイルストーンの目的・予定機能に対して実装のコードと履歴を確かめた達成の度合い・不足・意図しない変更（参考の記録）" },
  { id: "notes", label: "リリースノート", hint: "マイルストーンごとのノートの生成・編集" },
  { id: "milestones", label: "マイルストーン", hint: "マイルストーンの追加・変更・リリース済み・目的と予定機能（project.yaml）" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/**
 * レビュー・リリースノート（マイルストーンごとに1件）・マイルストーンの管理を、タブ（URL の ?tab=。review がレビュー、notes がノート、
 * 省略・ほかはマイルストーンの管理）で切り替える。ノートのタブは、左でマイルストーンを選び（URL の ?m=。タブを移っても保つ）、右で対象の要望と警告・機能の要約の生成・
 * 本文の編集と保存・ダウンロードを行う。規則（収録・警告・材料）はサーバ（core/releaseNotes）のもので、画面では判定しない。
 * 狭い画面では一覧の下に詳細を並べる。選んでいないタブは隠すだけにして、書きかけの入力を残す。
 * レビューのタブ（?tab=review）も左でマイルストーンを選び（?m= をほかのタブと共有）、選んだ記録は ?run= で開ける。
 */
export const Route = createFileRoute("/release-notes")({
  validateSearch: (s: Record<string, unknown>): { m?: string; tab?: Tab; run?: string } => ({
    m: optionalString(s.m),
    tab: s.tab === "notes" || s.tab === "milestones" || s.tab === "review" ? s.tab : undefined,
    run: optionalString(s.run),
  }),
  component: ReleaseNotesPage,
});

function ReleaseNotesPage() {
  const { tick } = useAppData();
  const { m, tab = "milestones", run } = Route.useSearch();
  const navigate = Route.useNavigate();
  const [unsaved, setUnsaved] = useState<Record<Tab, boolean>>({ notes: false, milestones: false, review: false });
  /** レビューの履歴のあるマイルストーン（削除を止める。project.yaml に無いものもレビューのタブで読める） */
  const [reviewed, setReviewed] = useState<string[]>([]);
  const onNoteDirty = useCallback((d: boolean) => setUnsaved((u) => (u.notes === d ? u : { ...u, notes: d })), []);
  const onMilestonesDirty = useCallback((d: boolean) => setUnsaved((u) => (u.milestones === d ? u : { ...u, milestones: d })), []);
  const [list, setList] = useState<{ milestones: ReleaseNoteSummary[]; warnings: ReleaseWarning[] }>();
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(latestOnly());

  const load = useCallback(async () => {
    try {
      const r = await latest.current.run(() => api.releaseNotes());
      if (r === STALE) return;
      setList(r);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, tick]);
  const loadReviewed = useCallback(() => void api.reviewedMilestones().then((r) => setReviewed(r.milestones), () => undefined), []);
  useEffect(() => loadReviewed(), [loadReviewed, tick]);
  useServerEvents((e) => {
    if (e.type === "milestone-review") loadReviewed();
  });

  const noteIds = useMemo(() => new Set(list?.milestones.filter((x) => x.note.state !== "none").map((x) => x.milestone)), [list]);
  const unknownNotes = useMemo(() => list?.milestones.filter((x) => !x.known).map((x) => x.version) ?? [], [list]);
  const reviewIds = useMemo(() => new Set(reviewed), [reviewed]);
  /** レビューのタブの一覧: ノートの一覧（登録したマイルストーンと孤立したノート）に、孤立したレビューの履歴を足す */
  const reviewItems = useMemo<ReleaseNoteSummary[]>(
    () => [
      ...(list?.milestones ?? []),
      ...reviewed.filter((id) => !list?.milestones.some((x) => x.milestone === id)).map((id) => ({ milestone: id, version: milestoneLabel([], id), title: milestoneLabel([], id), known: false, requests: 0, note: { state: "none" as const } })),
    ],
    [list, reviewed],
  );
  /** 指定（?m=）が無いときにタブごとに選ぶもの（defaultSelection） */
  const selected = m ?? defaultSelection(list?.milestones ?? []);
  const reviewSelected = m ?? defaultSelection(reviewItems);
  /** 選んだ指定の ID（変更通知と照らす）と人向けの名前。一覧に無い指定（改版の前の版など）はそのまま渡し、サーバが該当なしを返す */
  const pick = (items: readonly ReleaseNoteSummary[], key: string) => items.find((x) => keyOf(x) === key) ?? { milestone: key, version: key };
  const selectTab = (t: Tab) => void navigate({ search: (prev) => ({ ...prev, tab: t === "milestones" ? undefined : t, run: undefined }), replace: true });
  return (
    <div className="w-full space-y-6 px-4 pt-6 pb-10 sm:px-6 lg:px-8 lg:pt-8">
      <header className="space-y-1">
        <Heading level={1}>リリースノート</Heading>
        <p className="text-fg-4">
          マイルストーンごとに、対応済・完了済の要望のタスクの変更の記録から機能の要約をまとめます。生成した案は確かめてから保存します。
        </p>
      </header>
      <Tabs
        tabs={TABS}
        tab={tab}
        unsaved={unsaved}
        label="リリースノートの分類"
        prefix="rn"
        onSelect={selectTab}
      />
      <TabPanel id="milestones" tab={tab} prefix="rn">
        <MilestoneEditor noteIds={noteIds} reviewIds={reviewIds} unknownNotes={unknownNotes} onDirtyChange={onMilestonesDirty} />
      </TabPanel>
      <TabPanel id="review" tab={tab} prefix="rn">
        {/* 書きかけの入力を持たないので、選んでいるときだけ描く（履歴の読み込みもそのときだけ） */}
        {tab !== "review" ? null : !list ? (
          !error && <p className="text-fg-4">Loading…</p>
        ) : !reviewItems.length ? (
          <Empty>
            マイルストーンがありません。
            <Link to="/release-notes" search={{ tab: "milestones" }} className="underline">
              「マイルストーン」タブ
            </Link>
            で作り、目的と予定している機能を書いてください。
          </Empty>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
            <MilestoneList items={reviewItems} warnings={[]} selected={reviewSelected} tab="review" label="レビューするマイルストーン" />
            {reviewSelected && (
              <MilestoneReviewPanel
                key={reviewSelected}
                milestone={reviewSelected}
                id={pick(reviewItems, reviewSelected).milestone}
                run={run}
                milestonesDirty={unsaved.milestones}
                onSelectRun={(r) => void navigate({ search: (prev) => ({ ...prev, run: r }) })}
              />
            )}
          </div>
        )}
      </TabPanel>
      <TabPanel id="notes" tab={tab} prefix="rn" className="space-y-6">
        {error && (
          <Alert>
            一覧を読み込めませんでした: {error}{" "}
            <Button variant="link" onClick={() => void load()}>
              もう一度
            </Button>
          </Alert>
        )}
        {!list ? (
          !error && <p className="text-fg-4">Loading…</p>
        ) : !list.milestones.length ? (
          <Empty>
            マイルストーンがありません。
            <Link to="/release-notes" search={{ tab: "milestones" }} className="underline">
              「マイルストーン」タブ
            </Link>
            で作り、要望に付けてください。
          </Empty>
        ) : (
          <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
            <MilestoneList items={list.milestones} warnings={list.warnings} selected={selected} tab="notes" />
            {selected && (
              <ReleaseNotePanel key={selected} milestone={selected} id={pick(list.milestones, selected).milestone} name={pick(list.milestones, selected).version} onDirtyChange={onNoteDirty} />
            )}
          </div>
        )}
      </TabPanel>
    </div>
  );
}

function MilestoneList({
  items,
  warnings,
  selected,
  tab,
  label = "マイルストーン",
}: {
  items: ReleaseNoteSummary[];
  warnings: ReleaseWarning[];
  selected?: string;
  /** 選んだときに開くタブ */
  tab: "notes" | "review";
  label?: string;
}) {
  const shown = items.filter((m) => !(m.known && m.done));
  const released = items.filter((m) => m.known && m.done);
  // リリース済みは閉じた欄にまとめる。選んでいるものがリリース済みなら開く（URL の ?m=・既定の選択・選び直し）
  const selectedReleased = released.some((m) => keyOf(m) === selected);
  const [open, setOpen] = useState(selectedReleased);
  useEffect(() => {
    if (selectedReleased) setOpen(true);
  }, [selectedReleased, selected]);
  const link = (m: ReleaseNoteSummary) => (
    <li key={m.milestone}>
      <Link
        to="/release-notes"
        search={{ m: keyOf(m), tab }}
        aria-current={keyOf(m) === selected ? "page" : undefined}
        className={cx(
          "block rounded-md px-3 py-2 focus-visible:ring-2 focus-visible:ring-accent-solid focus-visible:outline-none",
          keyOf(m) === selected ? "bg-accent-soft text-accent-strong" : "hover:bg-surface-2",
        )}
      >
        <span className="block font-medium break-words">
          {m.title} <span className="font-mono text-sm text-fg-4">{m.version}</span>
        </span>
        <span className="block text-base text-fg-4">
          {tab === "review" ? "" : `${noteLabel(m)}・`}要望 {m.requests} 件{m.done ? "・リリース済み" : ""}
        </span>
        {!m.known && <span className="block text-base text-warn">⚠ project.yaml にありません</span>}
      </Link>
    </li>
  );
  return (
    <nav aria-label={label} className="space-y-2">
      <Heading level={2} className="text-fg">マイルストーン</Heading>
      {shown.length > 0 ? <ul className="space-y-1">{shown.map(link)}</ul> : <p className="text-base text-fg-4">未リリースのマイルストーンはありません。</p>}
      {released.length > 0 && (
        <Disclosure summary={`リリース済み（${released.length}件）`} open={open} onToggle={setOpen}>
          <ul className="space-y-1">{released.map(link)}</ul>
        </Disclosure>
      )}
      {warnings.map((w) => (
        <Alert key={`${w.code}:${w.target}`} tone="warn" live="off">⚠ {w.message}</Alert>
      ))}
    </nav>
  );
}

/**
 * ?m= が無いときに選ぶマイルストーン: 先頭の定義済みの未リリース → 無ければ最も新しいリリース済み（一覧は版の降順）→ 無ければ先頭
 * （project.yaml に無いノート・レビューの履歴だけのとき）
 */
function defaultSelection(items: readonly ReleaseNoteSummary[]): string | undefined {
  const m = items.find((x) => x.known && !x.done) ?? items.find((x) => x.known && x.done) ?? items[0];
  return m && keyOf(m);
}

const noteLabel = (m: ReleaseNoteSummary) => (m.note.state === "ok" ? "保存済み" : m.note.state === "invalid" ? "ノートを読めません" : "ノートなし");

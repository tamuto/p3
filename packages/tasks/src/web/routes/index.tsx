import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { Heading, Button, buttonCls, cx, Empty, Segmented } from "@infodb/p3-shared/web/ui.tsx";
import { localToday } from "../../shared/dates.ts";
import { Hint } from "../components/Hint.tsx";
import { Legend } from "../components/progress/Legend.tsx";
import { HEAD_H, ROW_H } from "../components/progress/layout.ts";
import { ProgressTaskDrawer } from "../components/progress/ProgressTaskDrawer.tsx";
import { RequestCell } from "../components/progress/RequestCell.tsx";
import { RequestLane } from "../components/progress/RequestLane.tsx";
import { useProgressRows } from "../components/progress/useProgressRows.ts";
import { useScheduleView } from "../components/progress/useScheduleView.ts";
import { TagFilter } from "../components/TagFilter.tsx";
import { useAppCtx } from "../lib/appCtx.ts";
import { parseShow, parseTagsSearch, SHOW_OPTIONS, type Show } from "../lib/requestFilter.ts";
import { optionalString } from "../lib/search.ts";
import { ZOOMS, type Zoom } from "../lib/timeline.ts";

/**
 * 進捗: 左に要望、右にスケジュール。
 *   完了 ○（完了にした日）、作業中 ◐（作業中にした日）、未着手 □（今日の右に残りの数）
 *   要望の期限 ⚑、マイルストーン ◆ と縦の破線、今日は縦の線
 * 期間に上限はなく、見えている範囲だけを描く（仮想スクロール）。ズーム（日 / 週 / 月）で幅を変える。
 * 狭い画面（スマートフォン）では左の一覧を縮め（lib/timeline.ts の leftWidth）、ステータスとタイトルを2段で出す。
 */
export const Route = createFileRoute("/")({
  validateSearch: (s: Record<string, unknown>): { show?: Show; tags?: string[]; task?: string; zoom?: Zoom; blocked?: boolean } => ({
    show: parseShow(s.show),
    /** 選んだタグ（JSON の配列）。以前の ?tag= も読む（lib/requestFilter.ts の parseTagsSearch） */
    tags: parseTagsSearch(s.tags, s.tag),
    /** 詳細を開いているタスク（<要望ID>/T003） */
    task: optionalString(s.task),
    zoom: s.zoom === "week" || s.zoom === "month" ? s.zoom : undefined,
    /** 止まっているタスクのある要望だけ（表示範囲・タグと AND） */
    blocked: s.blocked === true || s.blocked === 1 || s.blocked === "1" || s.blocked === "true" ? true : undefined,
  }),
  component: ProgressPage,
});

const ZOOM_LABEL: Record<Zoom, string> = { day: "日", week: "週", month: "月" };


/** URL に残っている以前の ?tag= を外す */
const withoutLegacyTag = <T extends object>(search: T): T => {
  const { tag: _legacy, ...rest } = search as T & { tag?: unknown };
  return rest as T;
};

function ProgressPage() {
  const ctx = useAppCtx();
  const { show = "open", tags, task, zoom = "day", blocked: onlyBlocked } = Route.useSearch();
  // URL から読むたびに別の配列になるので、中身で決める
  const tagsKey = JSON.stringify(tags ?? []);
  const selectedTags = useMemo<string[]>(() => JSON.parse(tagsKey), [tagsKey]);
  const navigate = Route.useNavigate();
  const openTask = useCallback((ref: string) => void navigate({ search: (prev) => ({ ...prev, task: ref }) }), [navigate]);
  const closeTask = () => void navigate({ search: (prev) => ({ ...prev, task: undefined }) });
  const today = localToday();
  const { milestones, matched, blockedTotal, tree, rows, toggle, range } = useProgressRows({
    requests: ctx.requests,
    projectMilestones: ctx.info.project.milestones,
    show,
    selectedTags,
    onlyBlocked: !!onlyBlocked,
    zoom,
    today,
  });
  const hasRows = rows.length > 0;
  const { scroller, px, x, leftW, narrow, width, height, inView, first, last, visibleTicks, scrollToDate, keepCenter } = useScheduleView({ range, zoom, today, rowCount: rows.length });
  const changeZoom = (z: Zoom) => {
    keepCenter();
    void navigate({ search: (prev) => ({ ...prev, zoom: z === "day" ? undefined : z }) });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line bg-surface px-5 py-2.5">
        <Heading level={1}>進捗</Heading>
        <span className="text-base text-fg-4" title="絞り込みに合う要望の数（位置を示すために出す親は数えない）">
          {matched.length} 件
        </span>
        <nav className="flex max-w-full gap-1 overflow-x-auto rounded-lg bg-surface-2 p-1">
          {SHOW_OPTIONS.map(([v, label]) => (
            <Link
              key={v}
              to="/"
              search={(prev) => ({ ...prev, show: v === "open" ? undefined : v })}
              className={cx("rounded-md px-3 py-0.5 whitespace-nowrap", show === v ? "bg-surface shadow-sm" : "text-fg-4")}
            >
              {label}
            </Link>
          ))}
        </nav>
        <label className="flex items-center gap-1.5 text-base">
          <input type="checkbox" checked={!!onlyBlocked} onChange={(e) => void navigate({ search: (prev) => ({ ...prev, blocked: e.target.checked || undefined }), replace: true })} />
          停止中のみ
        </label>
        {onlyBlocked && (
          <span className="text-base text-fg-4" title="止まっている自分のタスクの合計（配下を二重に数えない）">
            停止中 {blockedTotal} 件・{matched.length} 要望
          </span>
        )}
        <TagFilter
          requests={ctx.requests}
          selected={selectedTags}
          // 以前の ?tag= は書き直すときに外す（選択は tags に移っている）
          onChange={(next) => void navigate({ search: (prev) => ({ ...withoutLegacyTag(prev), tags: next.length ? next : undefined }) })}
        />
        <div className="flex items-center gap-2">
          <Segmented label="ズーム" options={ZOOMS.map((z) => ({ value: z, label: ZOOM_LABEL[z] }))} value={zoom} onChange={changeZoom} />
          <Button onClick={() => scrollToDate(today)} className="py-1">
            今日
          </Button>
        </div>
        <Legend />
      </div>

      {!hasRows && onlyBlocked ? (
        <div className="p-10">
          <Empty>
            停止中のタスクはありません。
            <Button variant="link" onClick={() => void navigate({ search: (prev) => ({ ...prev, blocked: undefined }), replace: true })} className="ml-2">
              絞り込みを解除
            </Button>
          </Empty>
        </div>
      ) : !hasRows ? (
        <div className="p-10">
          <Empty>
            {show === "open" ? "未完了の要望はありません。" : "該当する要望はありません。"}
            <Link to="/requests/new" className={buttonCls("link", "ml-2 underline")}>
              新しい要望を作る
            </Link>
          </Empty>
        </div>
      ) : (
        <div ref={scroller} className="min-h-0 flex-1 overflow-auto" data-testid="schedule">
          <div className="flex" style={{ width: leftW + width, height }}>
            {/* 左: 要望（見えている行だけ） */}
            <div className="sticky left-0 z-30 shrink-0 border-r border-line bg-surface" style={{ width: leftW }}>
              <div className="sticky top-0 z-10 border-b border-line bg-surface" style={{ height: HEAD_H }} />
              {tree.slice(first, last).map((t, k) => (
                <RequestCell key={t.p.request.id} t={t} top={HEAD_H + (first + k) * ROW_H} narrow={narrow} milestones={milestones} onToggle={toggle} />
              ))}
            </div>

            {/* 右: スケジュール（見えている範囲だけ） */}
            <div className="relative" style={{ width, height }}>
              <div className="sticky top-0 z-20 border-b border-line bg-surface" style={{ height: HEAD_H }}>
                {milestones
                  .filter((m) => m.due && inView(x(m.due)))
                  .map((m) => (
                    <span key={m.id} className="absolute top-1 -translate-x-1/2" style={{ left: x(m.due!) + px / 2 }}>
                      <Hint content={`${m.title}\n${m.due}${m.done ? "（リリース済み）" : ""}`}>
                        <span className={cx("text-base whitespace-nowrap", m.done ? "text-fg-4" : "font-medium text-special")}>◆ {m.version}</span>
                      </Hint>
                    </span>
                  ))}
                {visibleTicks.map((k) => (
                  <div key={k.start} className="absolute bottom-0 flex flex-col items-center pb-1 text-base" style={{ left: k.x, width: k.width }}>
                    <span className="h-4 text-sm whitespace-nowrap text-fg-4">{k.group ?? ""}</span>
                    <span
                      className={cx(
                        "flex h-6 min-w-6 items-center justify-center rounded-full px-1 whitespace-nowrap",
                        k.today ? "bg-accent-solid font-bold text-white" : k.weekend ? "text-fg-4" : "text-fg-3",
                      )}
                    >
                      {k.label}
                    </span>
                  </div>
                ))}
              </div>
              {visibleTicks
                .filter((k) => k.weekend)
                .map((k) => (
                  <div key={k.start} className="absolute bg-surface-2/50" style={{ left: k.x, width: k.width, top: HEAD_H, bottom: 0 }} />
                ))}
              {zoom !== "day" &&
                visibleTicks.map((k) => (
                  <div key={`l${k.start}`} className="absolute border-l border-line-soft" style={{ left: k.x, top: HEAD_H, bottom: 0 }} />
                ))}
              {milestones
                .filter((m) => m.due && inView(x(m.due)))
                .map((m) => (
                  <div
                    key={m.id}
                    className={cx("absolute z-[1] border-l-2 border-dashed", m.done ? "border-line-strong" : "border-special-solid")}
                    style={{ left: x(m.due!) + px / 2 - 1, top: HEAD_H, bottom: 0 }}
                  />
                ))}
              <div className="absolute z-[2] w-0.5 bg-accent-solid" style={{ left: x(today) + px / 2 - 1, top: 0, bottom: 0 }} />
              {rows.slice(first, last).map((p, k) => (
                <RequestLane
                  key={p.request.id}
                  p={p}
                  top={HEAD_H + (first + k) * ROW_H}
                  today={today}
                  x={x}
                  px={px}
                  zoom={zoom}
                  inView={inView}
                  onOpen={openTask}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      {task && <ProgressTaskDrawer ctx={ctx} taskRef={task} onClose={closeTask} />}
    </div>
  );
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addDays, centerDate as centerDateAt, daysBetween, leftWidth, PX_PER_DAY, scheduleSpan, scrollLeftFor, ticks, visibleRows, WIDE_LEFT_W, type Zoom } from "../../lib/timeline.ts";
import { HEAD_H, ROW_H } from "./layout.ts";

/** 見えている範囲の外にも少し余分に描く（スクロールしたとき端が欠けないように） */
const OVERSCAN_PX = 300;

/** スケジュールの見えている範囲: スクロールの監視・今日への移動・ズームのときの中央の維持と、描く行・目盛り */
export function useScheduleView({ range, zoom, today, rowCount }: { range: { from: string; to: string }; zoom: Zoom; today: string; rowCount: number }) {
  const hasRows = rowCount > 0;
  const px = PX_PER_DAY[zoom];
  const x = useCallback((d: string) => daysBetween(range.from, d) * px, [range.from, px]);

  // 仮想スクロール: スクロール位置と大きさを見て、見えている範囲だけを描く
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ left: 0, top: 0, width: 1200, height: 800 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setView({ left: el.scrollLeft, top: el.scrollTop, width: el.clientWidth, height: el.clientHeight }));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [hasRows]);
  // 左の一覧の幅（狭い画面では縮める）。スケジュールの見える幅・今日への移動・ズームの中央はすべてこの幅から決める
  const leftW = leftWidth(view.width);
  const narrow = leftW < WIDE_LEFT_W;
  // データの期間が画面より短いときは、画面の右端まで日付を描く（何も無い帯を作らない）
  const shown = { from: range.from, to: [range.to, addDays(range.from, Math.ceil(scheduleSpan(view.width) / px))].sort().at(-1)! };
  const width = (daysBetween(shown.from, shown.to) + 1) * px;
  const viewFrom = view.left - OVERSCAN_PX;
  const viewTo = view.left + scheduleSpan(view.width) + OVERSCAN_PX;
  const inView = useCallback((left: number, w = 0) => left + w >= viewFrom && left <= viewTo, [viewFrom, viewTo]);
  const { first, last } = visibleRows(view.top, view.height, HEAD_H, ROW_H, rowCount);

  // 今日へスクロール（最初に開いたとき・ボタン）。ズームを変えたら、画面の中央にあった日付を中央に保つ
  const scrollToDate = useCallback(
    (d: string, at = 0.4) => {
      const el = scroller.current;
      if (el) el.scrollLeft = scrollLeftFor(d, range.from, px, el.clientWidth, at);
    },
    [range.from, px],
  );
  const centerDate = useRef<string | null>(null);
  const initialized = useRef(false);
  useLayoutEffect(() => {
    if (!scroller.current) return;
    if (!initialized.current) {
      initialized.current = true;
      scrollToDate(today);
    } else if (centerDate.current) {
      scrollToDate(centerDate.current, 0.5);
      centerDate.current = null;
    }
  }, [zoom, scrollToDate, today, hasRows]);
  /** ズームを変える前に、画面の中央の日付を覚える */
  const keepCenter = () => {
    const el = scroller.current;
    if (el) centerDate.current = centerDateAt(el.scrollLeft, range.from, px, el.clientWidth);
  };

  const visibleTicks = useMemo(
    () => ticks(shown, zoom, today, Math.max(0, viewFrom), viewTo),
    [shown.from, shown.to, zoom, today, viewFrom, viewTo], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const height = Math.max(HEAD_H + rowCount * ROW_H, view.height);

  return { scroller, px, x, leftW, narrow, width, height, inView, first, last, visibleTicks, scrollToDate, keepCenter };
}

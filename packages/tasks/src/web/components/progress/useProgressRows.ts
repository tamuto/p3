import { useCallback, useMemo, useState } from "react";
import type { RequestProgress } from "../../../shared/types.ts";
import type { AppCtx } from "../../lib/appCtx.ts";
import { sortMilestones } from "../../../shared/milestoneOrder.ts";
import { progressTree } from "../../lib/progressTree.ts";
import { filterRequests, type Show } from "../../lib/requestFilter.ts";
import { timeRange, type Zoom } from "../../lib/timeline.ts";
import { dateOf } from "./layout.ts";

/** 進捗に出す行: 絞り込み・並び・親子の木（畳んだ親を含む）と、描く期間 */
export function useProgressRows({
  requests,
  projectMilestones,
  show,
  selectedTags,
  onlyBlocked,
  zoom,
  today,
}: {
  requests: RequestProgress[];
  projectMilestones: AppCtx["info"]["project"]["milestones"];
  show: Show;
  selectedTags: string[];
  onlyBlocked: boolean;
  zoom: Zoom;
  today: string;
}) {
  // マイルストーンは ID のバージョンの降順（新しいものが上）
  const milestones = useMemo(() => sortMilestones(projectMilestones), [projectMilestones]);
  // マイルストーンの順（未所属は最後）→ 期限の順。既定（未完了）では対応済・完了済・見送りを隠す
  const matched = useMemo(() => {
    const order = (p: RequestProgress) => {
      const i = milestones.findIndex((m) => m.id === p.request.milestone);
      return [i < 0 ? milestones.length : i, p.request.due ?? "9999"] as const;
    };
    const base = filterRequests(requests, show, selectedTags);
    // 停止中のみ: 止まっている自分のタスクがある要望だけ（祖先は文脈として木が出す）。印は止まっているタスクだけを描き、完了率は絞る前のまま
    const blockedHit = onlyBlocked ? base.filter((p) => p.blocked > 0).map((p) => ({ ...p, tasks: p.tasks.filter((t) => t.block) })) : base;
    return blockedHit.sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1].localeCompare(order(b)[1]));
  }, [requests, milestones, show, selectedTags, onlyBlocked]);
  const blockedTotal = matched.reduce((n, p) => n + p.blocked, 0);
  // 親子の木: 子は親の下に並べ、絞り込みに合う子の祖先は文脈として出す（数えない）。畳んだ親はこの画面の間だけ覚える
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const tree = useMemo(() => progressTree(requests, matched, collapsed), [requests, matched, collapsed]);
  const rows = useMemo(() => tree.map((t) => t.p), [tree]);
  const toggle = useCallback(
    (id: string) =>
      setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );

  // 描く期間: データのある全期間（上限なし）
  const range = useMemo(() => {
    const dates = [
      ...rows.flatMap((p) => [
        dateOf(p.request.createdAt),
        p.request.due,
        ...p.tasks.flatMap((x) => [x.startedAt && dateOf(x.startedAt), x.doneAt && dateOf(x.doneAt)]),
      ]),
      ...milestones.map((m) => m.due),
    ].filter((d): d is string => !!d);
    return timeRange(dates, today, zoom);
  }, [rows, milestones, today, zoom]);
  return { milestones, matched, blockedTotal, tree, rows, toggle, range };
}

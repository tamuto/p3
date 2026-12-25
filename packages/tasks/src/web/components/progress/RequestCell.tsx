import { Link } from "@tanstack/react-router";
import { Badge, cx, IconButton } from "@infodb/p3-shared/web/ui.tsx";
import { milestoneLabel } from "../../../shared/milestoneOrder.ts";
import type { TreeRow } from "../../lib/progressTree.ts";
import { Hint } from "../Hint.tsx";
import { RequestStatusBadge } from "../RequestStatus.tsx";
import { ROW_H } from "./layout.ts";

/**
 * 左の要望の行。狭い画面では、ステータスを上に、タイトルを下に2行まで出す（全文は Hint と要望の画面で）。
 * 子は深さだけ字下げし（深いものは4段まで）、子のある親には畳む・開くの印を出す。文脈として出す親は薄くし「文脈」と添える。
 * 子のある親には配下の集計（自分と子孫のタスク）を添える（自分の値はスケジュールの印）
 * マイルストーンに入っている要望は、タイトルの下に小さく版を出す（行の高さは変えない。狭い画面ではタイトルを1行にして版の行を空ける）
 */
export function RequestCell({
  t,
  top,
  narrow,
  milestones,
  onToggle,
}: {
  t: TreeRow;
  top: number;
  narrow: boolean;
  milestones: readonly { id: string; version: string }[];
  onToggle: (id: string) => void;
}) {
  const { p } = t;
  const r = p.request;
  const milestone = r.milestone ? milestoneLabel(milestones, r.milestone) : null;
  const indent = Math.min(t.depth, 4) * (narrow ? 8 : 16);
  return (
    <div data-row={r.id} className={cx("absolute inset-x-0 flex border-b border-line", t.context && "opacity-60")} style={{ top, height: ROW_H, paddingLeft: indent }}>
      {t.hasChildren ? (
        <IconButton onClick={() => onToggle(r.id)} aria-expanded={!t.collapsed} aria-label={`${r.title} の子を${t.collapsed ? "開く" : "畳む"}`} className={narrow ? "w-5" : "w-6"}>
          {t.collapsed ? "▸" : "▾"}
        </IconButton>
      ) : (
        // 開閉の印の無い行も同じ幅を空けて、同じ深さの題をそろえる
        <span className={cx("shrink-0", narrow ? "w-5" : "w-6")} />
      )}
      <Link
        to="/requests/$requestId"
        params={{ requestId: r.id }}
        className={cx("flex min-w-0 flex-1 hover:bg-surface-2", narrow ? "flex-col justify-center gap-0.5 pr-2" : "items-center gap-2 pr-4")}
      >
        {/* 広い画面では印を縮めず、題のほうを切る（重ならないように） */}
        <span className={cx("flex items-center gap-1", narrow ? "min-w-0" : "shrink-0")}>
          <RequestStatusBadge status={r.status} size={narrow ? "sm" : "md"} />
          {t.context && <span data-aux className="shrink-0 text-sm text-fg-4">文脈</span>}
          {!narrow && p.children.length > 0 && (
            <span data-aux className="shrink-0 text-sm whitespace-nowrap text-fg-4" title="配下全体（自身を含む）の完了したタスク / 全部">
              配下 {p.subtree.done}/{p.subtree.total}
            </span>
          )}
          {p.blocked > 0 && (
            <Badge tone="amber" className="shrink-0 px-1! py-0!" title="止まっている自分のタスクの数">
              ⏸停止 {p.blocked}
            </Badge>
          )}
          {p.subtree.blocked > p.blocked && (
            <span data-aux className="shrink-0 text-sm whitespace-nowrap text-warn" title="子孫の要望で止まっているタスクの数">
              配下の停止 {p.subtree.blocked - p.blocked}
            </span>
          )}
          {p.hierarchyIssues.length > 0 && (
            <span data-aux className="shrink-0 text-sm text-warn" title={p.hierarchyIssues.map((i) => i.message).join("\n")}>
              ※親子
            </span>
          )}
        </span>
        <Hint content={`${r.title}\n${r.id}${milestone ? `\nマイルストーン ${milestone}` : ""}`} className={cx("min-w-0", milestone && "flex flex-col")}>
          {/* 狭い幅は2行で切る（line-clamp は display: -webkit-box が要るので block を付けない）。版の行があるときは1行。全文は Hint で見る */}
          <span className={cx("font-medium", narrow ? (milestone ? "block truncate leading-5" : "line-clamp-2 leading-5 break-all") : "block truncate")}>{r.title}</span>
          {milestone && (
            <span data-aux data-testid="request-milestone" className="block truncate text-sm leading-5 text-fg-3">
              {milestone}
            </span>
          )}
        </Hint>
      </Link>
    </div>
  );
}

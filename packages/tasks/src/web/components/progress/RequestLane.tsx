import { useMemo, useState } from "react";
import { PlainButton } from "@infodb/p3-shared/web/ui.tsx";
import type { RequestProgress, TaskMark } from "../../../shared/types.ts";
import { CLOSED_STATUSES } from "../../lib/requestFilter.ts";
import { bucketStart, groupMarks, type Zoom } from "../../lib/timeline.ts";
import { Hint, Picker } from "../Hint.tsx";
import { BlockedMark, DoingMark, DoneMark, Flag, TodoMark } from "../Marks.tsx";
import { dateOf, ROW_H } from "./layout.ts";

type MarkKind = "done" | "doing" | "blocked";

/** 印の説明に添える注意（停止） */
const markNote = (m: TaskMark) => (m.block ? [`⏸ 停止中（${m.block.reason.split("\n")[0]}）`] : []);

/** 右の要望の行（期限・タスクの印） */
export function RequestLane({
  p,
  top,
  today,
  x,
  px,
  zoom,
  inView,
  onOpen,
}: {
  p: RequestProgress;
  top: number;
  today: string;
  x: (d: string) => number;
  px: number;
  zoom: Zoom;
  inView: (left: number, width?: number) => boolean;
  /** 印をクリックしたらタスクの詳細を開く（どの印でも同じ。まとまっていれば一覧から選ぶ） */
  onOpen: (ref: string) => void;
}) {
  const r = p.request;
  const closed = CLOSED_STATUSES.has(r.status);
  const [picker, setPicker] = useState<{ anchor: DOMRect; items: TaskMark[] } | null>(null);

  // 印を、ズームのまとまり（日 / 週 / 月）ごと・種類ごとにまとめる
  const groups = useMemo(() => {
    const marks: { date: string; kind: MarkKind; item: TaskMark }[] = [];
    for (const task of p.tasks) {
      if (task.status === "done" && task.doneAt) marks.push({ date: dateOf(task.doneAt), kind: "done", item: task });
      else if (task.status === "doing") marks.push({ date: task.startedAt ? dateOf(task.startedAt) : today, kind: task.block ? "blocked" : "doing", item: task });
    }
    return groupMarks(marks, zoom);
  }, [p.tasks, zoom, today]);
  const todo = p.tasks.filter((m) => m.status === "todo");
  const overdue = !closed && !!r.due && r.due < today && p.tasks.some((m) => m.status !== "done");
  const cy = top + ROW_H / 2;
  const icon = (kind: string) => (kind === "blocked" ? <BlockedMark /> : kind === "doing" ? <DoingMark /> : <DoneMark />);

  // 同じまとまりに種類の違う印が並ぶときは横にずらす（件数の丸が付くぶん広めに）
  const slot = new Map<string, number>();
  const placed = groups.map((g) => {
    const offset = slot.get(g.start) ?? 0;
    const w = g.items.length > 1 ? 30 : 18;
    slot.set(g.start, offset + w);
    return { g, left: x(g.start) + (zoom === "day" ? px / 2 - 7 : 4) + offset, w };
  });
  // 未着手の □ は今日の線の右、今日を含むまとまりの印より右に並べる（週・月のズームで重ならないように）
  const todayBucket = bucketStart(today, zoom);
  const pileLeft = Math.max(x(today) + px / 2 + 6, ...placed.filter((p) => p.g.start === todayBucket).map((p) => p.left + p.w + 2));

  return (
    <>
      {/* 行の区切り（左の一覧の線とそろえる） */}
      <div data-lane={r.id} className="absolute inset-x-0 border-b border-line" style={{ top, height: ROW_H }} />
      {r.due && inView(x(r.due)) && (
        <span className="absolute z-[4]" style={{ left: x(r.due) + px / 2 - 2, top: cy - 20 }}>
          <Hint content={`期限 ${r.due}${overdue ? "（過ぎています）" : ""}`}>
            <Flag overdue={overdue} />
          </Hint>
        </span>
      )}
      {placed.map(({ g, left }) => {
        if (!inView(left, 40)) return null;
        return (
          <span key={`${g.start}|${g.kind}`} className="absolute z-[5]" style={{ left, top: cy - 7 }}>
            <Hint content={g.items.map((m) => [`${m.id} ${m.title}`, ...markNote(m)].join("\n")).join("\n")}>
              <PlainButton
                aria-label={g.items.map((m) => (m.block ? `${m.id} 停止中` : m.id)).join("、")}
                className="relative block transition hover:scale-125"
                onClick={(e) =>
                  g.items.length === 1
                    ? onOpen(g.items[0].ref)
                    : setPicker({ anchor: (e.currentTarget as HTMLElement).getBoundingClientRect(), items: g.items })
                }
              >
                {icon(g.kind)}
                {g.items.length > 1 && (
                  <span className="absolute -top-2 -right-2.5 rounded-full bg-inverse px-1 text-sm leading-4 text-white">{g.items.length}</span>
                )}
              </PlainButton>
            </Hint>
          </span>
        );
      })}
      {todo.length > 0 && inView(pileLeft, 120) && (
        <div
          className="absolute z-[5] flex flex-wrap content-center items-center gap-[3px]"
          style={{ left: pileLeft, top, height: ROW_H, width: Math.min(8, Math.ceil(todo.length / 2)) * 13 }}
        >
          {todo.map((m) => (
            <Hint key={m.ref} content={`${m.id} ${m.title}`}>
              <PlainButton onClick={() => onOpen(m.ref)} className="block transition hover:scale-125">
                <TodoMark />
              </PlainButton>
            </Hint>
          ))}
        </div>
      )}
      {picker && (
        <Picker
          anchor={picker.anchor}
          items={picker.items.map((m) => ({
            key: m.ref,
            label: (
              <>
                {icon(m.status === "done" ? "done" : m.block ? "blocked" : "doing")}
                <span className="font-mono text-sm text-fg-4">{m.id}</span>
                <span className="truncate">{m.title}</span>
              </>
            ),
          }))}
          onPick={(ref) => {
            setPicker(null);
            onOpen(ref);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </>
  );
}

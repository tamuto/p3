import type { RequestStatus } from "../../shared/types.ts";
import { Badge, cx, type Tone } from "@infodb/p3-shared/web/ui.tsx";

/** 要望のステータス。並べたときに位置がそろうよう、すべて3文字 */
const STATUS: Record<RequestStatus, { label: string; tone: Tone; hint: string }> = {
  draft: { label: "下書き", tone: "slate", hint: "Preflight 前" },
  preflight: { label: "評価中", tone: "violet", hint: "Preflight を実行中" },
  reviewed: { label: "開始前", tone: "amber", hint: "評価が済み、タスク化の前" },
  active: { label: "進行中", tone: "indigo", hint: "タスク化して作業中" },
  resolved: { label: "対応済", tone: "sky", hint: "作業は全部終わり、人の確認待ち（確認したら完了済にする）" },
  done: { label: "完了済", tone: "emerald", hint: "要望が完了" },
  rejected: { label: "見送り", tone: "rose", hint: "やらないことにした" },
};

export const REQUEST_STATUS_LABEL = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.label])) as Record<RequestStatus, string>;

/** 要望のステータス（固定幅。一覧でタイトルの開始位置がそろう） */
export function RequestStatusBadge({ status, size = "md" }: { status: RequestStatus; size?: "sm" | "md" }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone} title={s.hint} className={cx("shrink-0 justify-center px-0!", size === "sm" ? "w-11 py-0! leading-4" : "w-14 text-base!")}>
      {s.label}
    </Badge>
  );
}

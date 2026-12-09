import type { PreflightRun, Task } from "../../shared/types.ts";
import type { Tone } from "@infodb/p3-shared/web/ui.tsx";
import { isMaterialized } from "../../shared/preflightInput.ts";

/**
 * 要望がタスク化済みか（見出しの ID とコピーの横に出す。AI はタスクのある要望だけを進めるので、ID を渡す前に分かるように）。
 * 手で変えられるステータスは使わず、run の採用の記録とタスクの有無で決める。
 *   accepted: タスク案を採用した（isMaterialized）か、分割の案を採用して子を作った（adoption.done）
 *   manual: 採用の記録は無いが、タスクがある（p3 new などで手で作った）。AI は進められるのでタスク化済みとして出す
 *   waiting: 採用の記録もタスクも無く、最新の Preflight の評価が終わっている（タスク化を待っている）
 *   none: それ以外（Preflight 前・評価中・評価の失敗）
 */
export type TaskifiedState = "accepted" | "manual" | "waiting" | "none";

export function taskifiedState(
  runs: readonly Pick<PreflightRun, "id" | "status" | "materialized" | "materialization" | "adoption">[],
  tasks: readonly Pick<Task, "id">[],
  lastPreflight?: string,
): TaskifiedState {
  if (runs.some((r) => isMaterialized(r) || r.adoption?.done)) return "accepted";
  if (tasks.length) return "manual";
  return runs.find((r) => r.id === lastPreflight)?.status === "completed" ? "waiting" : "none";
}

export const TASKIFIED_VIEW: Record<TaskifiedState, { label: string; tone: Tone; hint: string }> = {
  accepted: { label: "タスク化済み", tone: "indigo", hint: "Preflight の案を採用してタスク（または子の要望）にしました" },
  manual: { label: "タスク化済み", tone: "indigo", hint: "Preflight の案の採用はしていませんが、手で作ったタスクがあります" },
  waiting: { label: "タスク化前（採用待ち）", tone: "amber", hint: "Preflight の評価が済み、案の採用（タスク化）を待っています" },
  none: { label: "タスク化前", tone: "slate", hint: "まだタスク化していません（Preflight の案を採用するとタスクになります）" },
};

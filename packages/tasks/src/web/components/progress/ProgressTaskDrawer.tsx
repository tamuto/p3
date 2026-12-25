import type { ReactNode } from "react";
import { Empty } from "@infodb/p3-shared/web/ui.tsx";
import { REQUEST_ID, TASK_ID } from "../../../shared/refs.ts";
import type { AppCtx } from "../../lib/appCtx.ts";
import { RequestDataProvider, useRequestData } from "../../lib/requestData.tsx";
import { DrawerFrame } from "../DrawerFrame.tsx";
import { TaskDrawer } from "../TaskDrawer.tsx";

/** 進捗の画面に重ねるタスク詳細（その要望のデータを読んで、要望の画面と同じドロワーを出す） */
export function ProgressTaskDrawer({ ctx, taskRef, onClose }: { ctx: AppCtx; taskRef: string; onClose: () => void }) {
  const frame = (content: ReactNode) => (
    <DrawerFrame title={<span id="task-drawer-title" className="min-w-0 font-mono text-base break-all text-fg-4">{taskRef}</span>} onClose={onClose}>
      {content}
    </DrawerFrame>
  );
  // URL から来るので、要望 ID とタスク ID の形のときだけ取りにいく
  const [requestId, taskId, ...rest] = taskRef.split("/");
  if (rest.length || !REQUEST_ID.test(requestId) || !TASK_ID.test(taskId ?? "")) return frame(<Empty className="m-5">タスクの指定が正しくありません（<code>要望ID/T001</code> の形）</Empty>);
  return (
    <RequestDataProvider key={requestId} requestId={requestId} frame={frame} fallback={<Empty className="m-5">要望 {requestId} は見つかりません</Empty>}>
      <DrawerFor ctx={ctx} taskId={taskId} onClose={onClose} />
    </RequestDataProvider>
  );
}

function DrawerFor({ ctx, taskId, onClose }: { ctx: AppCtx; taskId: string; onClose: () => void }) {
  const data = useRequestData();
  return <TaskDrawer ctx={ctx} data={data} id={taskId} onClose={onClose} />;
}

import type { PreflightLogEntry, PreflightRun } from "../../shared/types.ts";
import { nowIso } from "@infodb/p3-shared/node/fsutil.ts";
import type { Workspace } from "../store/workspace.ts";
import { redact } from "../redact.ts";

/** run のログに1行足して、画面に知らせる（保存は呼ぶ側） */
export function logRun(ws: Workspace, run: PreflightRun, e: Omit<PreflightLogEntry, "at">) {
  // トークンらしいもの（Codex のエラーが一部を見せるキーなど）は残さない
  const entry = { ...e, text: redact(e.text), at: nowIso() };
  run.log.push(entry);
  ws.emit({ type: "preflight-log", runId: run.id, entry });
}

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentOwner } from "../../../packages/tasks/src/core/preflight/owner.ts";

/** 使っている間の様子を、呼び出し元の用意したフォルダに書く */
export function report(name: string, seen: { dirs: string[]; alive: boolean }) {
  writeFileSync(join(process.env.CASE_REPORT!, `${name}.json`), JSON.stringify({ ...seen, state: process.env.XDG_STATE_HOME, instance: currentOwner()?.instance }));
}

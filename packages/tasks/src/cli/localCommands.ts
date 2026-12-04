import { UsageError } from "@infodb/p3-shared/node/usage.ts";
import { LocalResultError, type LocalPrepared } from "../core/localRun.ts";
import type { CommandEnv } from "./args.ts";
import type { Output } from "./output.ts";

/**
 * 手元のエージェントに頼む操作の CLI（Preflight・マイルストーンのレビュー・リリースノートの案で共通。契約は core/localRun.ts）:
 *   <cmd> --prepare / <cmd> --complete --run <run> / <cmd> --cancel --run <run>
 */
export type LocalMode = "prepare" | "complete" | "cancel";

/**
 * 操作を読む（どれでもなければ undefined）。曖昧な組み合わせは何も書かずに断る。
 * cmd: 「p3 preflight」など / runForm: run の ID の形（PF-...）/ runHint: --run だけを付けたときの案内
 */
export function localMode(o: CommandEnv["o"], cmd: string, runForm: string, runHint = ""): LocalMode | undefined {
  const modes = (["prepare", "complete", "cancel"] as const).filter((m) => o[m]);
  if (o["acknowledge-stopped"] && !o.cancel) throw new UsageError(`--acknowledge-stopped は --cancel --run <${runForm}> と一緒に使います（止まっていることを確かめた run を中断にする）`);
  if (!modes.length) {
    if (o.run !== undefined) throw new UsageError(`${cmd} の --run は --complete / --cancel と一緒に使います${runHint}`);
    return undefined;
  }
  if (modes.length > 1) throw new UsageError(`--${modes.join(" と --")} は一緒に使えません`);
  const mode = modes[0];
  if (o.engine !== undefined) throw new UsageError(mode === "cancel" ? "--cancel に --engine は使えません（指定した run を中断します）" : `--${mode} は手元のエージェントの実行なので --engine は使えません`);
  if (mode === "prepare" && o.run !== undefined) throw new UsageError("--prepare は新しい run を作るので --run は使えません");
  if (mode !== "prepare" && o.run === undefined) throw new UsageError(`--${mode} には --run <${runForm}> で run を指定してください（--prepare が返した ID）`);
  return mode;
}

/** prepare の結果を出す（JSON は extra と run・runDir・instructions・outputs・next） */
export function printPrepared(out: Output, what: string, p: LocalPrepared<{ id: string; status: string }>, extra: Record<string, unknown> = {}): number {
  return out.result({ ...extra, run: p.run.id, status: p.run.status, engine: "local", runDir: p.runDir, instructions: p.instructions, outputs: p.outputs, next: p.next }, () =>
    [
      `${what} ${p.run.id} を準備しました（手元のエージェントの結果を待っています）`,
      `指示: ${p.instructions}`,
      `書く成果物（run のフォルダ ${p.runDir}/ の中だけ）:`,
      ...p.outputs.map((x) => `  ${x}`),
      `書き終えたら: ${p.next.complete}`,
      `やめるなら:   ${p.next.cancel}`,
    ].join("\n"),
  );
}

/** complete の LocalResultError を、--json では機械可読で返す（終了コード 1。run は待ったまま）。ほかのエラーはそのまま投げる */
export async function completeOrProblems(out: Output, json: boolean | undefined, ids: Record<string, string>, fn: () => Promise<number>): Promise<number> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof LocalResultError) || !json) throw e;
    out.result({ error: e.message, code: "invalid_result", ...ids, problems: e.problems }, () => "");
    return 1;
  }
}

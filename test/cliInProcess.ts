import { vi } from "vitest";
import { parse, type CommandEnv } from "../packages/tasks/src/cli/args.ts";
import { Output } from "../packages/tasks/src/cli/output.ts";
import { reportError } from "../packages/tasks/src/cli/tasksCli.ts";
import type { P3Context } from "../packages/tasks/src/core/context.ts";

/**
 * コマンドの関数を、同じプロセスの中で本物の引数の読み取りと終了コードの対応を通して動かす（処理の途中を差し替えて確かめるとき用。
 * プロセスごと確かめるのは cliHelpers.ts の p3）。要望・タスクの引数は省かずに書く
 */
export async function runCommand(
  command: (cmd: string, env: CommandEnv) => Promise<number | undefined>,
  ctx: P3Context,
  argv: string[],
  actor = "human:test",
): Promise<{ code: number | undefined; out: string; err: string; error?: unknown }> {
  const { positionals, values } = parse(argv);
  const [cmd, ...args] = positionals;
  const need = (raw: string | undefined) => {
    if (!raw) throw new Error("テストでは要望・タスクを省かない");
    return raw;
  };
  const env: CommandEnv = {
    ctx,
    out: new Output(!!values.json),
    args,
    o: values,
    actor,
    current: undefined,
    expectedRev: undefined,
    requestArg: need,
    taskArg: need,
    split: (ref) => {
      const [rid, tid] = ref.split("/");
      return { col: ctx.ws.tasksOf(rid), rid, tid };
    },
    cwd: process.cwd(),
    target: { dataDir: ctx.ws.dataDir },
  };
  let [out, err] = ["", ""];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true)),
  ];
  try {
    return { code: await command(cmd, env), out, err };
  } catch (error) {
    const code = reportError(error);
    return { code, out, err, error };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

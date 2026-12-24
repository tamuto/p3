import { describe, expect, it } from "vitest";
import { taskCommand } from "../packages/tasks/src/cli/taskCommands.ts";
import { runCommand } from "./cliInProcess.ts";
import { makeProject, newRequest, newTask } from "./helpers.ts";

/** AI が完了にするとき、保存した後に変更の記録が残ることを確かめる（set status=done と move done で同じ） */
const AI = "ai:test";
describe.each([
  ["set", (ref: string, status: string) => ["set", ref, `status=${status}`]],
  ["move", (ref: string, status: string) => ["move", ref, status]],
])("%s", (_name, argv) => {
  async function setup(record?: string) {
    const { ctx } = await makeProject();
    const { id } = await newRequest(ctx);
    const t = await newTask(ctx, id, { title: "作業", ...(record ? { record } : {}) });
    const run = (status: string, args: string[] = [], actor = AI) => runCommand(taskCommand, ctx, [...argv(`${id}/${t.id}`, status), ...args], actor);
    return { run, task: () => ctx.ws.tasksOf(id).require(t.id) };
  }

  it.each(["", "  \n "])("前の記録があっても、--record %j で消しながらは完了にできず、何も変えない", async (record) => {
    const { run, task } = await setup("前の記録");
    const before = task();
    expect(await run("done", ["--record", record])).toMatchObject({ code: 1, err: expect.stringContaining("--record で変更の記録") });
    expect(task()).toEqual(before);
  });

  it("記録を省けば前の記録のまま完了にでき、前の記録も無ければ断る。渡せばその記録で完了にする", async () => {
    const kept = await setup("前の記録");
    expect((await kept.run("done")).code).toBe(0);
    expect(kept.task()).toMatchObject({ status: "done", record: "前の記録" });
    const none = await setup();
    expect((await none.run("done")).code).toBe(1);
    expect(none.task().status).toBe("todo");
    expect((await none.run("done", ["--record", "新しい記録"])).code).toBe(0);
    expect(none.task()).toMatchObject({ status: "done", record: "新しい記録" });
  });

  it("人の完了と、AI の完了以外への移動には記録を求めない", async () => {
    const { run, task } = await setup();
    expect((await run("doing")).code).toBe(0);
    expect((await run("done", [], "human:a")).code).toBe(0);
    expect(task().status).toBe("done");
    expect((await run("todo", ["--record", ""])).code).toBe(0);
  });
});

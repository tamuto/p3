import { describe, expect, it, vi } from "vitest";
import { preflightCommand } from "../packages/tasks/src/cli/preflightCommands.ts";
import { InputError } from "../packages/tasks/src/core/inputError.ts";
import { PreflightBusyError, PreflightClosedError } from "../packages/tasks/src/core/preflight/service.ts";
import { NotFoundError } from "../packages/tasks/src/core/store/collection.ts";
import { runCommand } from "./cliInProcess.ts";
import { makeProject, newRequest } from "./helpers.ts";

/** p3 preflight の開始: --engine の確かめと、始められなかったときのメモ・終了コード・案内 */
async function setup() {
  const { ctx } = await makeProject();
  const { id } = await newRequest(ctx, { title: "要望", body: "- 送信基盤", status: "draft" });
  const run = (...args: string[]) => runCommand(preflightCommand, ctx, ["preflight", id, ...args]);
  return { ctx, id, run, notes: async () => (await ctx.ws.notes.list(id)).notes, runs: () => ctx.ws.preflight.list(id) };
}

describe("p3 preflight --engine", () => {
  it.each(["", "gpt", "local", "Codex"])("codex・mock でない %j は、メモも run も残さず断る", async (engine) => {
    const { run, notes, runs } = await setup();
    const r = await run("--engine", engine, "--note", "後回し");
    expect(r).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/^engine .* は利用できません（--engine は codex か mock）\n[^]*p3 new /) });
    expect([await notes(), await runs()]).toEqual([[], []]);
  });

  it("mock と省略は始められ、--note-only は始めずにメモだけを残す", async () => {
    const { run, notes, runs } = await setup();
    expect((await run("--engine", "mock", "--json")).code).toBe(0);
    expect((await run("--json")).code).toBe(0);
    expect(await runs()).toHaveLength(2);
    expect((await run("--note", "後回し", "--note-only")).code).toBe(0);
    expect((await run("--note", "後回し", "--note-only", "--engine", "mock")).code).toBe(1);
    expect([(await notes()).length, (await runs()).length]).toEqual([1, 2]);
  });
});

describe("p3 preflight を始められないとき", () => {
  const cases: [string, (id: string) => Error, number, boolean][] = [
    ["要望が無い", (id) => new NotFoundError(id), 2, false],
    ["ほかの操作の途中", () => new PreflightBusyError("途中です"), 1, false],
    ["タスク化した後", () => new PreflightClosedError("締め切りました"), 1, false],
    ["エンジンが使えない", () => new InputError("engine は利用できません"), 1, true],
  ];
  for (const json of [false, true]) {
    it.each(cases)(`%s: 元のエラーと終了コードのまま、保存したメモとやり直し方を標準エラーに出す（--json: ${json}）`, async (_n, make, code, direct) => {
      const { ctx, id, run, notes } = await setup();
      vi.spyOn(ctx.preflight, "start").mockImplementation(() => Promise.reject(make(id)));
      const flag = json ? ["--json"] : [];
      const plain = await run(...flag);
      expect(await notes()).toEqual([]);
      const noted = await run("--note", "後回し", ...flag);
      const saved = await notes();
      expect(saved).toHaveLength(1);
      expect(noted.err).toContain(`メモ ${saved[0].id} は保存済みです`);
      expect(noted.err).toContain(`p3 preflight ${id} で再実行`);
      expect(plain.err).not.toContain("メモ");
      for (const r of [plain, noted]) {
        expect(r.code).toBe(code);
        expect(r.error).toBeInstanceOf(make(id).constructor);
        expect(r.err.includes("p3 new ")).toBe(direct);
        expect(r.out).toBe("");
      }
    });
  }
});

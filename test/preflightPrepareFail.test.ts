import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreflightService } from "../packages/tasks/src/core/preflight/service.ts";
import type { PreflightRun } from "../packages/tasks/src/shared/types.ts";
import { makeRepo, newRequest, openTestProject } from "./helpers.ts";
import { makeXlsx } from "./zipFixture.ts";

/** 手元の評価の準備（prepare）が途中で失敗した run を終わらせ、同じ要望を準備し直せるようにする（service.ts の prepareReserved） */

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  vi.spyOn(console, "error").mockImplementation((m: string) => void logs.push(m));
});
afterEach(() => void vi.restoreAllMocks());

async function setup(status: "draft" | "reviewed" | "active" = "draft") {
  const { dataDir } = await makeRepo();
  const ctx = await openTestProject(dataDir);
  const service = new PreflightService(ctx.ws, {}, "codex");
  const rid = (await newRequest(ctx, { title: "通知", status, body: "通知を送る" })).id;
  const request = async () => {
    await ctx.ws.requests.reload(rid);
    return ctx.ws.requests.get(rid)!;
  };
  /** 指示書を書けなくする（同じ名前のフォルダを先に置く） */
  const blockInstructions = (also?: () => void) => {
    const update = ctx.ws.requests.update.bind(ctx.ws.requests);
    vi.spyOn(ctx.ws.requests, "update").mockImplementationOnce(async (id, patch, opts) => {
      const r = await update(id, patch, opts);
      mkdirSync(join(ctx.ws.preflight.runDir(rid, r.lastPreflight!), "instructions.md", "x"), { recursive: true });
      also?.();
      return r;
    });
  };
  const only = async () => {
    const runs = await service.list(rid);
    expect(runs).toHaveLength(1);
    return runs[0];
  };
  return { dataDir, ctx, service, rid, request, blockInstructions, only };
}
const diskFull = () => Promise.reject(new Error("ENOSPC: 空きがありません"));

describe("手元の評価の準備の失敗", () => {
  it("初めに保存する run.json に、始める前の要望の状態を残す", async () => {
    const s = await setup();
    const saved: PreflightRun[] = [];
    const save = s.ctx.ws.preflight.save.bind(s.ctx.ws.preflight);
    vi.spyOn(s.ctx.ws.preflight, "save").mockImplementation(async (run) => {
      await save(run);
      saved.push(JSON.parse(readFileSync(join(s.ctx.ws.preflight.runDir(s.rid, run.id), "run.json"), "utf8")));
    });
    await s.service.prepare(s.rid);
    expect(saved[0]).toMatchObject({ engine: "local", status: "running", local: { before: "draft" } });
  });

  it("添付の展開の保存・指示書の書き込みの失敗は、呼び出し元に返し、run を理由付きの失敗にして要望を戻し、準備し直せる", async () => {
    for (const where of ["展開", "指示書"] as const) {
      const s = await setup();
      if (where === "展開") {
        await s.service.addAttachment(s.rid, { data: makeXlsx(), name: "仕様.xlsx" });
        const save = s.ctx.ws.preflight.save.bind(s.ctx.ws.preflight);
        // 初めの保存は通し、展開した結果の保存だけを失敗させる
        vi.spyOn(s.ctx.ws.preflight, "save").mockImplementationOnce(save).mockImplementationOnce(diskFull);
      } else s.blockInstructions();
      await expect(s.service.prepare(s.rid), where).rejects.toThrow(where === "展開" ? /ENOSPC/ : /instructions\.md/);
      const run = await s.only();
      expect(run, where).toMatchObject({ status: "failed", finishedAt: expect.any(String), error: expect.stringMatching(/^手元の評価を準備できませんでした: /) });
      expect(run.log.at(-1)).toMatchObject({ kind: "error", text: run.error });
      expect((await s.request()).status, where).toBe("draft");
      const next = await s.service.prepare(s.rid);
      expect(next.run.status).toBe("running");
      expect((await s.request()).lastPreflight).toBe(next.run.id);
    }
  });

  it("準備の途中で人が変えた状態と、評価中にしていない要望の状態は変えない", async () => {
    const s = await setup();
    s.blockInstructions();
    // 評価中にした後・失敗の前に、人が見送りにした
    const emit = s.ctx.ws.emit.bind(s.ctx.ws);
    let changed: Promise<unknown> | undefined;
    vi.spyOn(s.ctx.ws, "emit").mockImplementation((e) => {
      emit(e);
      if (!changed && e.type === "changed" && e.kind === "request") changed = s.ctx.ws.requests.update(s.rid, { status: "rejected" });
    });
    await expect(s.service.prepare(s.rid)).rejects.toThrow(/instructions\.md/);
    await changed;
    expect((await s.request()).status).toBe("rejected");
    expect((await s.only()).status).toBe("failed");

    const reviewed = await setup("reviewed");
    reviewed.blockInstructions();
    await expect(reviewed.service.prepare(reviewed.rid)).rejects.toThrow(/instructions\.md/);
    expect((await reviewed.request()).status).toBe("reviewed");
  });

  it("失敗も記録できなければ覚えておき、記録できるようになったら元の理由で失敗にして準備し直せる", async () => {
    const s = await setup();
    let fix = () => {};
    s.blockInstructions(() => {
      const save = vi.spyOn(s.ctx.ws.preflight, "save").mockImplementation(diskFull);
      fix = () => save.mockRestore();
    });
    await expect(s.service.prepare(s.rid)).rejects.toThrow(/instructions\.md/);
    const run = await s.only();
    expect(run.status).toBe("running");
    expect(logs.join("\n")).toContain(run.id);
    expect(s.service.liveness(run)).toMatchObject({ state: "dead", reason: expect.stringContaining("ENOSPC") });
    await expect(s.service.prepare(s.rid)).rejects.toThrow(/まだ記録できません/);
    fix();
    const next = await s.service.prepare(s.rid);
    expect(await s.ctx.ws.preflight.get(s.rid, run.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/^手元の評価を準備できませんでした: .*instructions\.md/) });
    expect(next.run.status).toBe("running");
  });

  it("1つの xlsx を読めないだけなら、未読と残して準備を続ける", async () => {
    const s = await setup();
    await s.service.addAttachment(s.rid, { data: makeXlsx(), name: "仕様.xlsx" });
    const { ctx, rid } = s;
    const snapshot = ctx.ws.attachments.snapshot.bind(ctx.ws.attachments);
    // 固定した後のファイルが無い
    vi.spyOn(ctx.ws.attachments, "snapshot").mockImplementationOnce(async (id, dir) => (await snapshot(id, dir)).map((a) => ({ ...a, path: "attachments/無い.xlsx" })));
    const p = await s.service.prepare(rid);
    expect(p.run.status).toBe("running");
    expect((await ctx.ws.preflight.get(rid, p.run.id))?.attachments?.[0].extract?.error).toContain("読めません");
  });
});

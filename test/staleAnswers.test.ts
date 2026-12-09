import { readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectCarryover } from "../packages/tasks/src/core/preflight/carryover.ts";
import type { PreflightEngine, PreflightJob } from "../packages/tasks/src/core/preflight/engine.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { saveClarifyAnswer, updateRequest } from "../packages/tasks/src/core/requestOps.ts";
import { makeRepo, newRequest, openTestProject } from "./helpers.ts";

/**
 * 要望の本文を書き換えたら、以前の本文への確認事項の回答とメモを Preflight に渡さない（消さない）。要望 261209-69y8s
 */

/** 渡された要望（job.request）を残す mock */
class RecordingEngine implements PreflightEngine {
  readonly name = "mock" as const;
  jobs: PreflightJob["request"][] = [];
  private inner = new MockEngine({ delay: 0 });
  status = () => this.inner.status();
  run(job: PreflightJob, log: Parameters<PreflightEngine["run"]>[1], signal: AbortSignal) {
    this.jobs.push(structuredClone(job.request));
    return this.inner.run(job, log, signal);
  }
}

async function setup() {
  const repo = await makeRepo();
  const engine = new RecordingEngine();
  const ctx = await openTestProject(repo.dataDir, { mock: engine });
  const req = await newRequest(ctx, { title: "請求", status: "draft", body: "短い" });
  const rid = req.id;
  const preflight = async () => {
    const { id } = await ctx.preflight.start(rid, { engine: "mock", actor: "human:a" });
    return (await ctx.preflight.wait(rid, id))!;
  };
  /** 最初の評価の確認事項 Q1 に回答する */
  const answered = async () => {
    const r1 = await preflight();
    const cq = r1.assessment!.clarifications![0];
    await saveClarifyAnswer(ctx, rid, r1.id, cq, { answer: "前の本文では A にする" });
    return r1;
  };
  const rewrite = (body: string) => updateRequest(ctx, rid, { body });
  const file = (runId: string, name: string) => readFileSync(join(ctx.ws.preflight.runDir(rid, runId), name), "utf8");
  return { ...repo, ctx, engine, rid, preflight, answered, rewrite, file };
}

describe("以前の本文への確認事項の回答", () => {
  it("本文を書き換えていなければ回答を渡し、書き換えたら request.md・input・指示に入れず、件数だけを引き継ぎに書く。回答は消さない", async () => {
    const { ctx, engine, rid, preflight, answered, rewrite, file } = await setup();
    const r1 = await answered();
    const r2 = await preflight();
    expect(r2.input?.requirement?.answers.map((a) => `${a.run}/${a.question}`)).toEqual([`${r1.id}/Q1`]);
    expect(engine.jobs.at(-1)!.clarifyAnswers).toHaveLength(1);

    await rewrite("書き直した本文");
    const p = await ctx.preflight.prepare(rid, { actor: "ai:test" });
    expect(p.run.input?.requirement).toBeUndefined();
    expect(file(p.run.id, "request.md")).not.toContain("確認事項への回答");
    const instructions = readFileSync(p.instructions, "utf8");
    expect(instructions).not.toContain("前の本文では A にする");
    const carry = file(p.run.id, "carryover.md");
    expect(carry).toContain("## 前回の評価のあとで変わった要望");
    expect(carry).toContain("以前の本文への確認事項への回答 1 件は渡していません");
    expect(carry).not.toContain("前の本文では A にする");
    expect(p.run.log.map((l) => l.text)).toContainEqual(expect.stringContaining(`以前の本文への回答 1 件は渡しません: ${r1.id}/Q1`));
    // 回答は要望に残る
    expect(ctx.ws.requests.require(rid).clarifyAnswers?.map((a) => a.answer)).toEqual(["前の本文では A にする"]);
    await ctx.preflight.cancelLocal(rid, p.run.id);
  });

  it("元の run が無い・読めない回答は渡さない", async () => {
    const { ctx, rid, preflight, answered } = await setup();
    const r1 = await answered();
    // 元の run の記録を壊す
    writeFileSync(join(ctx.ws.preflight.runDir(rid, r1.id), "run.json"), "{");
    const r2 = await preflight();
    expect(r2.input?.requirement).toBeUndefined();
  });

  it("書き換えた後の評価に、渡さない回答だけを足し直してもタスク化の判定は古くならない", async () => {
    const { ctx, rid, preflight, answered, rewrite } = await setup();
    const r1 = await answered();
    await rewrite("書き直した本文\n- 一\n- 二");
    const r2 = await preflight();
    expect((await ctx.preflight.inputMatch(rid, r2, { fresh: true })).status).toBe("same");
    // 以前の run の確認事項に回答し直す（渡さない回答）
    await saveClarifyAnswer(ctx, rid, r1.id, r1.assessment!.clarifications![0], { answer: "答え直した" });
    expect((await ctx.preflight.inputMatch(rid, r2, { fresh: true })).status).toBe("same");
    expect((await selectCarryover(ctx.ws, rid)).staleAnswers.has(`${r1.id}/Q1`)).toBe(true);
  });
});

describe("以前の本文へのメモ", () => {
  it("書いた後で本文が書き換えられたメモは渡さず、書き換えた後のメモは渡す。メモは消さない", async () => {
    const { ctx, rid, preflight, rewrite, file } = await setup();
    await preflight();
    const before = await ctx.preflight.addNote(rid, "前の本文へのメモ", "human:a");
    expect(before.requestHash).toMatch(/^[0-9a-f]{16}$/);
    await rewrite("書き直した本文");
    const after = await ctx.preflight.addNote(rid, "今の本文へのメモ", "human:a");
    const r2 = await preflight();
    expect(r2.notes).toEqual([after.id]);
    expect(file(r2.id, "carryover.md")).toContain("以前の本文へのメモ 1 件は渡していません");
    expect(file(r2.id, "carryover.md")).not.toContain("前の本文へのメモ\n");
    expect((await ctx.ws.notes.list(rid)).notes.map((n) => n.id)).toEqual([before.id, after.id]);
    // 本文を元に戻せば、渡していないメモはまた渡す
    await rewrite("短い");
    expect((await selectCarryover(ctx.ws, rid)).notes.map((n) => n.id)).toEqual([before.id]);
  });

  it("識別子の無い以前のメモは、前回の後でタイトル・本文が変わっていれば渡さず、変わっていなければ渡す", async () => {
    const { ctx, rid, dataDir, preflight, rewrite } = await setup();
    await preflight();
    const dir = join(dataDir, "requests", rid, "notes");
    await mkdir(dir, { recursive: true });
    const legacy = "N-20991231-000000-abcd";
    writeFileSync(join(dir, `${legacy}.md`), "---\nid: N-20991231-000000-abcd\ncreatedAt: 2099-12-31T00:00:00.000Z\n---\n\n以前のメモ\n");
    expect((await selectCarryover(ctx.ws, rid)).notes.map((n) => n.id)).toEqual([legacy]);
    await rewrite("書き直した本文");
    const c = await selectCarryover(ctx.ws, rid);
    expect(c.notes).toEqual([]);
    expect(c.staleNotes.map((n) => n.id)).toEqual([legacy]);
  });
});

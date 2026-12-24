import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_FORMAT, DataFormatNewerError } from "../packages/shared/src/node/dataFormat.ts";
import type { Summarizer } from "../packages/tasks/src/core/preflight/engine.ts";
import { ReviewRunner } from "../packages/tasks/src/core/reviewRuns.ts";
import { MilestoneReviewService } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import type { ReviewRecord, ReviewResult, ReviewRun } from "../packages/tasks/src/features/milestoneReview/shared/milestoneReview.ts";
import { makeRepo, newRequest, openTestProject } from "./helpers.ts";

/** 終わりを記録できなかったレビューを、プロセスを落とさずに覚えておき、同じプロセスで失敗に確定する（reviewRuns.ts の RunControl） */

const logs: string[] = [];
const rejections: unknown[] = [];
const onRejection = (e: unknown) => void rejections.push(e);
beforeEach(() => {
  logs.length = rejections.length = 0;
  vi.spyOn(console, "error").mockImplementation((m: string) => void logs.push(m));
  process.on("unhandledRejection", onRejection);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((r) => setTimeout(r, 0));
  process.off("unhandledRejection", onRejection);
  if (rejections.length) throw new Error(`受け取られない例外があります: ${rejections.join(" / ")}`);
});

const units = (prompt: string) => (JSON.parse(/<material>\n([\s\S]*?)\n<\/material>/.exec(prompt)![1]) as { units: { id: string }[] }).units;
const answer = (prompt: string) => JSON.stringify({ overall: "全体", units: units(prompt).map((u) => ({ unit: u.id, verdict: "insufficient", reason: "理由", evidence: [], gaps: [] })) });

async function setup(ask: Summarizer["ask"] = async (i) => ({ message: answer(i.prompt), seconds: 0 })) {
  const { dataDir } = await makeRepo({ milestones: ["v1", "v2"].map((id) => ({ id, version: id, title: id, purpose: "速くする" })) });
  const ctx = await openTestProject(dataDir);
  await newRequest(ctx, { title: "一覧", milestone: "v1", status: "resolved" });
  const service = new MilestoneReviewService(ctx.ws, { codex: { ask } }, { pollMs: 20 });
  const store = ctx.ws.milestoneReviews;
  const file = (run: string, name = "run.json") => join(store.runDir("v1", run), name);
  const saved = (run: string) => JSON.parse(readFileSync(file(run), "utf8")) as ReviewRun;
  /** 終わりの保存を失敗させる（返した関数で直す） */
  const breakFinish = (e: Error = new Error("ENOSPC: 空きがありません")) => {
    const spy = vi.spyOn(store, "finish").mockRejectedValue(e);
    return () => spy.mockRestore();
  };
  /** 待たずに始め、終わるのを数で見る（wait を呼ぶ人がいない） */
  const ended = () => vi.waitFor(() => expect(service.running()).toBe(0));
  return { ctx, dataDir, service, store, file, saved, breakFinish, ended };
}

describe("終わりを記録できなかったレビュー", () => {
  it("待つ人がいなくてもプロセスを落とさず、対象と原因を残し、直るまで同じ対象を始めない。ほかのマイルストーンは始められる", async () => {
    const s = await setup();
    const fix = s.breakFinish();
    const run = await s.service.start("v1");
    await s.ended();
    expect(logs.join("\n")).toMatch(new RegExp(`v1/${run.id}.*ENOSPC`));
    expect(await s.service.get("v1", run.id)).toMatchObject({ run: { status: "running" }, owner: { state: "dead", reason: expect.stringContaining("ENOSPC") } });
    for (const again of [() => s.service.start("v1"), () => s.service.prepare("v1")]) {
      await expect(again()).rejects.toMatchObject({ code: "running", running: run.id, message: expect.stringMatching(/記録できていません.*ENOSPC/) });
    }
    expect(await s.store.runIds("v1")).toEqual([run.id]);
    const other = await s.service.start("v2");
    await s.ended();
    fix();
    expect((await s.service.get("v2", other.id)).run.status).toBe("failed");
  });

  it("直った後の取得・一覧・再開始のどれでも、元の run を理由付きの失敗に確定する（結果は取り込まない）", async () => {
    for (const how of ["get", "list", "start", "wait"] as const) {
      const s = await setup();
      const fix = s.breakFinish();
      const run = await s.service.start("v1");
      await s.ended();
      fix();
      if (how === "get" || how === "wait") await s.service[how]("v1", run.id);
      else if (how === "list") await s.service.list("v1");
      else expect((await s.service.start("v1")).id).not.toBe(run.id);
      expect(s.saved(run.id), how).toMatchObject({ status: "failed", failure: "error", error: expect.stringMatching(/結果を記録できませんでした（ENOSPC/) });
      expect((await s.service.get("v1", run.id)).result).toBeUndefined();
      const next = how === "start" ? undefined : await s.service.start("v1");
      if (next) expect((await s.service.wait("v1", next.id)).run.status).toBe("completed");
      await s.service.settle();
    }
  });

  it("結果のファイルまで書いてから失敗しても、成功とは扱わない。失敗・取り消しは元の終わり方で確定する", async () => {
    const s = await setup();
    const write = vi.spyOn(s.store, "finish").mockImplementationOnce(async (mid, id, patch, result) => {
      // review.json は書けて、run.json の書き換えだけが失敗した
      const { writeJson } = await import("../packages/tasks/src/core/reviewRuns.ts");
      expect(patch.status).toBe("completed");
      await writeJson(join(s.store.runDir(mid, id), "review.json"), result);
      throw new Error("EIO");
    });
    const run = await s.service.start("v1");
    await s.ended();
    write.mockRestore();
    const d = await s.service.get("v1", run.id);
    expect(d).toMatchObject({ run: { status: "failed", error: expect.stringContaining("EIO") } });
    expect(d.result).toBeUndefined();
    expect(existsSync(s.file(run.id, "review.json"))).toBe(true);

    const bad = await setup(async () => ({ message: "JSON ではない", seconds: 0 }));
    let fix = bad.breakFinish();
    const invalid = await bad.service.start("v1");
    await bad.ended();
    fix();
    expect((await bad.service.get("v1", invalid.id)).run).toMatchObject({ status: "failed", failure: "invalid_output" });

    const slow = await setup((_i, _p, signal) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason as Error))));
    fix = slow.breakFinish();
    const cancelled = await slow.service.start("v1");
    await slow.service.cancel("v1", cancelled.id, "human:a");
    await slow.ended();
    fix();
    expect((await slow.service.get("v1", cancelled.id)).run).toMatchObject({ status: "cancelled", error: "取り消しました" });
  });

  it("記録し直す前に終わりが決まっていれば変えず、ほかの run にも触れない", async () => {
    const s = await setup();
    const ok = await s.service.start("v1");
    await s.service.wait("v1", ok.id);
    const fix = s.breakFinish();
    const run = await s.service.start("v1");
    await s.ended();
    fix();
    // 別のプロセスで人が中断にした
    await s.store.finish("v1", run.id, { status: "cancelled", error: "人が中断しました" });
    const files = [s.file(ok.id), s.file(run.id)].map((f) => readFileSync(f, "utf8"));
    expect((await s.service.get("v1", run.id)).run).toMatchObject({ status: "cancelled", error: "人が中断しました" });
    expect([s.file(ok.id), s.file(run.id)].map((f) => readFileSync(f, "utf8"))).toEqual(files);
    expect((await s.service.wait("v1", (await s.service.start("v1")).id)).run.status).toBe("completed");
  });

  it("記録ごと消されていれば忘れて、新しく始められる", async () => {
    const s = await setup();
    const fix = s.breakFinish();
    const run = await s.service.start("v1");
    await s.ended();
    fix();
    rmSync(s.store.runDir("v1", run.id), { recursive: true });
    expect((await s.service.wait("v1", (await s.service.start("v1")).id)).run.status).toBe("completed");
  });

  it("実行中にデータの形が新しくなったら何も書かず、読めるようにしたまま、同じ対象を始めない", async () => {
    const s = await setup();
    const newer = new DataFormatNewerError(DATA_FORMAT + 1);
    s.breakFinish(newer);
    const run = await s.service.start("v1");
    await s.ended();
    const before = readFileSync(s.file(run.id), "utf8");
    expect((await s.service.get("v1", run.id)).run.status).toBe("running");
    await expect(s.service.start("v1")).rejects.toMatchObject({ code: "running" });
    expect(readFileSync(s.file(run.id), "utf8")).toBe(before);
  });
});

describe("終わる前の確かめ（after）の失敗", () => {
  it("原因を残して失敗にし、成功した結果を取り込まない。もともと失敗なら、その理由を保つ", async () => {
    const s = await setup();
    for (const ok of [true, false]) {
      const runner = new ReviewRunner<ReviewRun, ReviewResult, ReviewRecord>(s.store, { timeoutMs: 10_000, emit: () => undefined });
      const input = await (async () => {
        const first = await s.service.start("v2");
        await s.service.wait("v2", first.id);
        return s.store.readInput("v2", first.id);
      })();
      const run = await s.store.createNew(input, (id) => ({ id, milestone: "v1", status: "running", engine: "codex", startedAt: new Date().toISOString(), inputHash: input.hash, log: [] }));
      const work = async () => {
        if (!ok) throw new Error("頼む先の失敗");
        return { result: { overall: "o", units: [], unplanned: [] } as unknown as ReviewResult };
      };
      runner.launch("v1", run, work, (e) => ["error", (e as Error).message], () => Promise.reject(new Error("材料を読めません")));
      await runner.waitLocal(run.id);
      expect(runner.running()).toBe(0);
      const saved = s.saved(run.id);
      expect(saved).toMatchObject({ status: "failed", failure: "error", error: ok ? "材料を読めません" : "頼む先の失敗" });
      expect(saved.log.some((l) => l.text.includes("材料を読めません"))).toBe(true);
      expect(existsSync(s.file(run.id, "review.json"))).toBe(false);
    }
  });
});

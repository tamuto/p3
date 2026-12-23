import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { selectCarryover } from "../packages/tasks/src/core/preflight/carryover.ts";
import type { PreflightEngine, PreflightJob } from "../packages/tasks/src/core/preflight/engine.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { saveClarifyAnswer, updateRequest } from "../packages/tasks/src/core/requestOps.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { nextRunLabel } from "../packages/tasks/src/web/lib/notes.ts";
import { makeRepo, newRequest, openTestProject, tempDir } from "./helpers.ts";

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

describe("引き継ぎの前回の確認事項の見出し（要望 261212-h19x1）", () => {
  const heading = (carry: string) => carry.split("\n").find((l) => l.startsWith("### 構造化した確認事項"));
  const KEPT = "### 構造化した確認事項（回答は要望の「確認事項への回答」に元の組のまま載せています）";

  it("前回の回答を本文の書き換えで渡していなければ、見出しにそのことと理由を書く（回答の本文は書かない）", async () => {
    const { ctx, rid, answered, rewrite, file } = await setup();
    const r1 = await answered();
    await rewrite("書き直した本文");
    const p = await ctx.preflight.prepare(rid, { actor: "ai:test" });
    const carry = file(p.run.id, "carryover.md");
    expect(heading(carry)).toBe(`### 構造化した確認事項（この評価への回答は渡していません: ${r1.id} の評価のあとで要望の本文が書き換えられました。今の要望を基準にしてください）`);
    expect(carry).not.toContain("前の本文では A にする");
    await ctx.preflight.cancelLocal(rid, p.run.id);
  });

  it("前回の回答を渡すなら、別の評価の渡さない回答や渡さないメモがあっても今の見出しのまま", async () => {
    const { ctx, rid, preflight, answered, rewrite, file } = await setup();
    await answered();
    await ctx.preflight.addNote(rid, "前の本文へのメモ", "human:a");
    await rewrite("書き直した本文");
    const r2 = await preflight();
    expect(r2.assessment?.clarifications?.length).toBeGreaterThan(0);
    await saveClarifyAnswer(ctx, rid, r2.id, r2.assessment!.clarifications![0], { answer: "今の本文では B にする" });
    const p = await ctx.preflight.prepare(rid, { actor: "ai:test" });
    const carry = file(p.run.id, "carryover.md");
    expect(carry).toContain(`## 前回の評価（${r2.id}）`);
    expect(carry).toContain("以前の本文への確認事項への回答 1 件・メモ 1 件は渡していません");
    expect(heading(carry)).toBe(KEPT);
    await ctx.preflight.cancelLocal(rid, p.run.id);
  });

  it("前回の回答が無ければ今の見出しのまま。前回が何を評価したか確かめられなければ、書き換えたとは書かずにそう書く", async () => {
    const { ctx, rid, preflight, answered, file } = await setup();
    await preflight();
    let p = await ctx.preflight.prepare(rid, { actor: "ai:test" });
    expect(heading(file(p.run.id, "carryover.md"))).toBe(KEPT);
    await ctx.preflight.cancelLocal(rid, p.run.id);

    const r1 = await answered();
    // 評価対象の記録（run.json の input と request.md）を無くす
    const dir = ctx.ws.preflight.runDir(rid, r1.id);
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as Record<string, unknown>;
    delete run.input;
    writeFileSync(join(dir, "run.json"), JSON.stringify(run));
    rmSync(join(dir, "request.md"));
    p = await ctx.preflight.prepare(rid, { actor: "ai:test" });
    const h = heading(file(p.run.id, "carryover.md"));
    expect(h).toContain(`この評価への回答は渡していません: ${r1.id} が何を評価したか確かめられません`);
    expect(h).not.toContain("書き換えられました");
    await ctx.preflight.cancelLocal(rid, p.run.id);
  });
});

describe("以前の本文へのメモ", () => {
  it("書いた後で本文が書き換えられたメモは渡さず、書き換えた後のメモは渡す。メモは消さない", async () => {
    const { ctx, rid, preflight, rewrite, file } = await setup();
    await preflight();
    const before = await ctx.preflight.addNote(rid, "前の本文へのメモ", "human:a");
    // 後のメモの作成時刻が前のメモより古くなる（時計が巻き戻った）条件にする
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(before.createdAt) - 1000 });
    expect(before.requestHash).toMatch(/^[0-9a-f]{16}$/);
    await rewrite("書き直した本文");
    const after = await ctx.preflight.addNote(rid, "今の本文へのメモ", "human:a");
    vi.useRealTimers();
    expect(after.createdAt < before.createdAt).toBe(true);
    const r2 = await preflight();
    expect(r2.notes).toEqual([after.id]);
    expect(file(r2.id, "carryover.md")).toContain("以前の本文へのメモ 1 件は渡していません");
    expect(file(r2.id, "carryover.md")).not.toContain("前の本文へのメモ\n");
    // どちらも1件ずつ残る（一覧は作成時刻の順なので、並びは問わない）
    expect((await ctx.ws.notes.list(rid)).notes.map((n) => n.id).toSorted()).toEqual([before.id, after.id].toSorted());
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

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));
function p3(dataDir: string, args: string[], input?: string) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: tempDir("p3-config-"), P3_ACTOR: "ai:test" };
  const r = spawnSync(process.execPath, [BIN, "--dir", dataDir, ...args], { encoding: "utf8", env, input, cwd: dataDir });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("以前の本文への回答・メモの表示", () => {
  it("CLI: show・request show --brief・clarify・answer・notes で、以前の本文への回答・メモを分けて見せる", async () => {
    const { ctx, rid, dataDir, answered, rewrite } = await setup();
    const r1 = await answered();
    const label = "以前の本文への回答（Preflight に渡しません）";
    expect(JSON.parse(p3(dataDir, ["clarify", rid, "--json"]).out).items[0].state).toBe("answered");
    await ctx.preflight.addNote(rid, "前の本文へのメモ", "human:a");
    await rewrite("書き直した本文");

    const clarify = JSON.parse(p3(dataDir, ["clarify", rid, "--json"]).out);
    expect(clarify.items[0]).toMatchObject({ state: "stale", staleReason: expect.stringContaining("書き換えられました"), answer: { answer: "前の本文では A にする" } });
    expect(p3(dataDir, ["clarify", rid]).out).toContain(`[${label}]`);
    expect(p3(dataDir, ["show", rid]).out).toContain(`${r1.id}/Q1  [${label}]`);
    const full = JSON.parse(p3(dataDir, ["request", "show", rid, "--json"]).out);
    expect(full.requirement.answers).toMatchObject([{ question: "Q1", state: "stale" }]);
    expect(JSON.parse(p3(dataDir, ["request", "show", rid, "--brief", "--json"]).out).requirement.answers).toMatchObject([{ state: "stale" }]);

    const an = p3(dataDir, ["answer", rid, "Q1", "--body", "答え直した", "--run", r1.id, "--json"]);
    expect(an.code, an.err).toBe(0);
    expect(JSON.parse(an.out).stale).toContain("書き換えられました");
    expect(p3(dataDir, ["answer", rid, "Q1", "--body", "もう一度", "--run", r1.id]).out).toContain("Preflight に渡しません");

    const notes = JSON.parse(p3(dataDir, ["notes", rid, "--json"]).out);
    expect(notes.notes).toMatchObject([{ body: "前の本文へのメモ", pending: false, stale: true }]);
    const text = p3(dataDir, ["notes", rid]).out;
    expect(text).toContain("メモ 0 件を渡す（以前の本文へのメモ 1 件は渡さない）");
    expect(text).toContain("[以前の本文へのメモ・渡さない]");
  });

  it("API: 要望詳細・回答の保存・メモの一覧で、以前の本文への回答・メモを別の状態で返す。画面の件数の文は渡すメモだけを数える", async () => {
    const { ctx, rid, answered, rewrite } = await setup();
    const app = apiRoutes(ctx);
    const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const r1 = await answered();
    await ctx.preflight.addNote(rid, "前の本文へのメモ", "human:a");
    await rewrite("書き直した本文");
    const got = (await (await send("GET", `/requests/${rid}`)).json()) as { requirement: { answers: { state: string; staleReason?: string }[] } };
    expect(got.requirement.answers).toMatchObject([{ state: "stale", staleReason: expect.stringContaining(r1.id) }]);
    const saved = (await (await send("POST", `/requests/${rid}/answers`, { run: r1.id, question: "Q1", answer: "答え直した" })).json()) as { requirement: { answers: { state: string }[] } };
    expect(saved.requirement.answers.map((a) => a.state)).toEqual(["stale"]);
    const info = (await (await send("GET", `/requests/${rid}/notes`)).json()) as Parameters<typeof nextRunLabel>[0];
    expect(info.notes).toMatchObject([{ pending: false, stale: true }]);
    expect(nextRunLabel(info)).toContain("メモ 0 件を渡します（以前の本文へのメモ 1 件は渡しません）");
  });
});

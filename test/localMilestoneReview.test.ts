// 手元のエージェントのマイルストーンレビュー（--prepare → result.json → --complete / --cancel）: 固定した材料と実パスの指示、
// Codex と同じ確かめ（壊れた JSON・単位の欠け・実在しない根拠）と同じ run でのやり直し、材料の変更、待っている間の開始の断り、
// 取消の後の取り込みの拒否、取り込みと取消の競合、回復で失敗にしないこと、認証の無い別プロセスの CLI を確かめる。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_INSTRUCTIONS_FILE, LocalResultError, LocalRunError } from "../packages/tasks/src/core/localRun.ts";
import type { OwnerProbe } from "../packages/tasks/src/core/preflight/owner.ts";
import { LOCAL_REVIEW_RESULT, MilestoneReviewService, ReviewRejected } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import type { Summarizer } from "../packages/tasks/src/features/releaseNotes/core/generate.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { git, gitInit, makeRepo, newRequest, newTask, openTestProject, tempDir } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));

/** 呼ばれたら失敗する頼む先（手元の経路はモデルを呼ばない） */
const forbidden: Summarizer = {
  ask: async () => {
    throw new Error("Codex を呼びました");
  },
};
/** どの所有者も終わっているとみなす（local の run は所有者が無いので、回復の対象にならないことを確かめる） */
const deadProbe: OwnerProbe = { self: () => ({ instance: "i", pidNs: "", boot: "b", pid: 1 }), startOf: () => null };

async function setup() {
  const repo = await makeRepo({ milestones: [{ id: "v1", version: "v1", title: "最初", purpose: "在庫の確認を速くする", goals: [{ id: "G1", text: "在庫の一覧" }] }, { id: "v3", version: "v3", title: "空" }] });
  mkdirSync(join(repo.root, "src"), { recursive: true });
  writeFileSync(join(repo.root, "src", "stock.ts"), "export const list = () => [];\n");
  git(repo.root, "add", "src");
  git(repo.root, "commit", "-q", "-m", "在庫の一覧");
  const ctx = await openTestProject(repo.dataDir);
  const svc = new MilestoneReviewService(ctx.ws, { codex: forbidden }, { probe: deadProbe });
  const a = await newRequest(ctx, { title: "一覧", body: "在庫を一覧で見たい", milestone: "v1", status: "resolved" });
  await newTask(ctx, a.id, { title: "一覧画面", status: "done", record: "在庫の一覧を表示できるようにした" });
  return { ...repo, ctx, svc, a: a.id };
}

const result = (units: Record<string, unknown>[], extra = {}) => JSON.stringify({ overall: "全体", units, unplanned: [], ...extra });
const unit = (id: string, extra = {}) => ({ unit: id, verdict: "partial", reason: "一部だけ", evidence: [], gaps: [], ...extra });

describe("手元のエージェントのマイルストーンレビュー", () => {
  it("prepare は材料を固定して実パスの指示を書き、Codex を呼ばずに待つ。確かめに通らなければ同じ run で直して取り込める", async () => {
    const { svc, root, a } = await setup();
    const p = await svc.prepare("v1", "ai:claude");
    expect(p.run).toMatchObject({ engine: "local", status: "running", startedBy: "ai:claude" });
    expect(p.run.owner).toBeUndefined();
    expect(p.instructions).toBe(join(p.runDir, LOCAL_INSTRUCTIONS_FILE));
    expect(p.outputs).toEqual([join(p.runDir, LOCAL_REVIEW_RESULT)]);
    expect(p.next.complete).toBe(`p3 milestone review v1 --complete --run ${p.run.id}`);
    const text = readFileSync(p.instructions, "utf8");
    expect(text).toContain("# P3 のマイルストーンのレビューの指示（v1）");
    expect(text).toContain(`  - ${root} — main`);
    expect(text).toContain(`結果は ${p.outputs[0]} に、次の形の JSON だけを書いてください`);
    expect(text).toMatch(/書き込んでよいのは、run のフォルダ .* の次の成果物だけです: result\.json/);
    expect(text).not.toContain("/workspace/");

    const fails = async (body: string | undefined, re: RegExp) => {
      if (body !== undefined) writeFileSync(p.outputs[0], body);
      const err = await svc.complete("v1", p.run.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LocalResultError);
      expect((err as LocalResultError).problems.join("\n")).toMatch(re);
    };
    await fails(undefined, /result\.json がありません/);
    await fails("{ 壊れた", /JSON として読めません/);
    await fails(result([]), /欠けています: G1/);
    await fails(result([unit("G1", { evidence: ["main:src/none.ts"] })]), /参照先に無いパス/);
    await fails(result([unit("G1", { verdict: "achieved", evidence: [a] })]), /根拠にコードの場所がありません/);
    expect((await svc.get("v1", p.run.id)).run.status).toBe("running");

    writeFileSync(p.outputs[0], result([unit("G1", { verdict: "achieved", evidence: ["main:src/stock.ts:1", `${a}/T001`] })]));
    const done = await svc.complete("v1", p.run.id);
    expect(done.already).toBe(false);
    const d = await svc.get("v1", p.run.id);
    expect(d.run).toMatchObject({ status: "completed", engine: "local" });
    expect(d.run.inputChanged).toBeUndefined();
    expect(d.result?.units.map((u) => [u.unit, u.verdict])).toEqual([["G1", "achieved"]]);
    expect(d.run.log.filter((e) => e.kind === "error")).toHaveLength(5);
    expect(existsSync(join(p.runDir, "review.json"))).toBe(true);
    expect((await svc.list("v1"))[0]).toMatchObject({ state: "ok", verdicts: { achieved: 1 } });
    expect((await svc.complete("v1", p.run.id)).already).toBe(true);
  });

  it("目的も予定機能も無い・上限を超えるときは通常と同じ理由で断り、run を作らない", async () => {
    const { svc, ctx, a } = await setup();
    await expect(svc.prepare("v3")).rejects.toMatchObject({ code: "no_goals" });
    await ctx.ws.tasksOf(a).create({ title: "大きい", status: "done", record: "x".repeat(210_000) } as never);
    await expect(svc.prepare("v1")).rejects.toMatchObject({ code: "too_large" });
    expect(await svc.list("v1")).toEqual([]);
  });

  it("準備の後で材料が変わったら、固定した材料に対する結果と inputChanged を記録する", async () => {
    const { svc, ctx } = await setup();
    const p = await svc.prepare("v1");
    await newRequest(ctx, { title: "通知", body: "在庫切れを知らせる", milestone: "v1" });
    writeFileSync(p.outputs[0], result([unit("G1")]));
    await svc.complete("v1", p.run.id);
    const d = await svc.get("v1", p.run.id);
    expect(d.run.inputChanged).toBe(true);
    expect(d.input?.requests).toHaveLength(1);
  });

  it("待っている間は始めずに取り込み・取消のコマンドを返す。所有者が終わっても失敗にせず、取り消した run は取り込めない", async () => {
    const { svc } = await setup();
    const p = await svc.prepare("v1");
    for (const start of [() => svc.start("v1"), () => svc.prepare("v1")]) {
      const err = (await start().catch((e: unknown) => e)) as ReviewRejected;
      expect(err).toBeInstanceOf(ReviewRejected);
      expect(err.code).toBe("running");
      expect(err.message).toContain(`p3 milestone review v1 --complete --run ${p.run.id}`);
      expect(err.message).toContain(`p3 milestone review v1 --cancel --run ${p.run.id}`);
    }
    // 回復（一覧の前に走る）でも待っている run は失敗にならない
    expect((await svc.list("v1"))[0]).toMatchObject({ state: "ok", run: { status: "running" } });
    await expect(svc.cancel("v1", p.run.id, undefined, { acknowledgeStopped: true })).rejects.toMatchObject({ code: "not_needed" });
    const c = await svc.cancel("v1", p.run.id, "ai:claude");
    expect(c).toMatchObject({ requested: false, run: { status: "cancelled" } });
    writeFileSync(p.outputs[0], result([unit("G1")]));
    await expect(svc.complete("v1", p.run.id)).rejects.toThrow(LocalRunError);
    await expect(svc.cancel("v1", p.run.id)).rejects.toMatchObject({ code: "finished" });
    expect(readFileSync(p.outputs[0], "utf8")).toContain("全体");
    // 取り消した後は新しく始められる
    expect((await svc.prepare("v1")).run.id).not.toBe(p.run.id);
  });

  it("画面の API（一覧・詳細・取消・開始）でも、待っている run を同じ状態で扱う", async () => {
    const { svc, ctx } = await setup();
    ctx.milestoneReview = svc;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await apiRoutes(ctx).request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const p = await svc.prepare("v1");
    expect((await call("GET", "/milestones/v1/reviews")).body.items[0]).toMatchObject({ run: { id: p.run.id, status: "running", engine: "local" } });
    const busy = await call("POST", "/milestones/v1/reviews", {});
    expect(busy.status).toBe(409);
    expect(busy.body.error).toContain("--complete --run");
    expect((await call("POST", `/milestones/v1/reviews/${p.run.id}/cancel`, {})).status).toBe(200);
    expect((await call("GET", `/milestones/v1/reviews/${p.run.id}`)).body.run.status).toBe("cancelled");
  });

  it("取り込んだ後の取消は断り、取り消した後の取り込みも断る（終わりの状態は一度だけ）", async () => {
    const { svc } = await setup();
    const p = await svc.prepare("v1");
    writeFileSync(p.outputs[0], result([unit("G1")]));
    await svc.complete("v1", p.run.id);
    await expect(svc.cancel("v1", p.run.id)).rejects.toThrow("終わっています");
    expect((await svc.get("v1", p.run.id)).run.status).toBe("completed");
    const q = await svc.prepare("v1");
    writeFileSync(q.outputs[0], result([unit("G1")]));
    await svc.cancel("v1", q.run.id);
    await expect(svc.complete("v1", q.run.id)).rejects.toThrow("取り消し済み");
    const d = await svc.get("v1", q.run.id);
    expect(d.run.status).toBe("cancelled");
    expect(d.result).toBeUndefined();
  });

  it("Codex にサインインしていない別プロセスの CLI で prepare → result.json → complete を通せ、履歴と詳細で読める。曖昧な指定は書く前に断る", () => {
    const root = tempDir("p3-local-review-");
    gitInit(root);
    const configHome = tempDir("p3-config-");
    const p3 = (args: string[]) => {
      const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_")));
      const r = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf8", env: { ...base, XDG_CONFIG_HOME: configHome, PATH: "/nonexistent", P3_ACTOR: "ai:claude" } });
      return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
    };
    expect(p3(["init", "--yes", "--description", "在庫", "--dir", ".p3", "--repo-name", "main"]).code).toBe(0);
    expect(p3(["milestone", "add", "v1", "--title", "最初"]).code).toBe(0);
    expect(p3(["milestone", "purpose", "v1", "--body", "在庫の確認を速くする"]).code).toBe(0);
    for (const bad of [["--prepare", "--complete"], ["--prepare", "--engine", "codex"], ["--prepare", "--run", "MR-x"], ["--complete"], ["--run", "MR-x"], ["--acknowledge-stopped"]]) {
      expect(p3(["milestone", "review", "v1", ...bad, "--json"]).code, bad.join(" ")).toBe(1);
    }
    expect(p3(["milestone", "reviews", "v1", "--json"]).json()).toEqual([]);

    const prep = p3(["milestone", "review", "v1", "--prepare", "--json"]);
    expect(prep.code, prep.err).toBe(0);
    const p = prep.json();
    expect(p).toMatchObject({ version: "v1", status: "running", engine: "local", next: { complete: `p3 milestone review v1 --complete --run ${p.run}` } });
    expect(p3(["milestone", "review", "v1", "--prepare", "--json"]).code).toBe(3);

    writeFileSync(p.outputs[0], "x");
    const bad = p3(["milestone", "review", "v1", "--complete", "--run", p.run, "--json"]);
    expect(bad.code).toBe(1);
    expect(bad.json()).toMatchObject({ code: "invalid_result", version: "v1", run: p.run });

    writeFileSync(p.outputs[0], result([unit("purpose")]));
    const done = p3(["milestone", "review", "v1", "--complete", "--run", p.run, "--json"]);
    expect(done.code, done.err).toBe(0);
    expect(done.json()).toMatchObject({ already: false, run: { status: "completed", engine: "local" }, result: { units: [{ unit: "purpose" }] } });
    expect(p3(["milestone", "reviews", "v1", "--json"]).json()[0]).toMatchObject({ state: "ok", run: { id: p.run, status: "completed" } });
    expect(p3(["milestone", "review-show", "v1", p.run]).out).toContain("全体の所見");
  });
});

import { readdir, readFile, writeFile, mkdir, symlink, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { PreflightRun } from "../packages/tasks/src/shared/types.ts";
import type { PreflightEngine } from "../packages/tasks/src/core/preflight/engine.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { PreflightService, RerenderBusyError, RerenderRefusedError } from "../packages/tasks/src/core/preflight/service.ts";
import { RERENDER_LOCK_FILE } from "../packages/tasks/src/core/preflight/rerenderLock.ts";
import { currentOwner } from "../packages/tasks/src/core/preflight/owner.ts";
import { renderManuscripts, type Renderer } from "../packages/tasks/src/core/preflight/uiRender.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { renderHtml } from "../packages/tasks/src/core/preflight/render.ts";
import { devcontainer } from "./devcontainerProbe.ts";
import { makeRepo, newRequest, openTestProject, tempDir } from "./helpers.ts";
import { png } from "./imageFixture.ts";

const manuscript = (id: string, patch: Record<string, unknown> = {}) => ({ id, html: `src/${id}.html`, title: `${id} の画面`, drafts: ["D1"], viewport: 1280, assumptions: [], ...patch });

/** mock の結果に、描画に失敗した画面資料（原稿と、描けた・描けなかった一覧）を書き足すエンジン */
function engineWith(items: Record<string, unknown>[], extra: (runDir: string) => Promise<void> = async () => {}, verdict?: string): PreflightEngine {
  const mock = new MockEngine({ delay: 0 });
  return {
    name: "mock",
    status: () => mock.status(),
    async run(job, log, signal) {
      const out = await mock.run(job, log, signal);
      const ui = join(job.runDir, "ui");
      await mkdir(join(ui, "src"), { recursive: true });
      for (const it of items) await writeFile(join(ui, "src", `${String(it.id)}.html`), `<p>${String(it.id)}</p>`);
      await writeFile(join(ui, "index.json"), JSON.stringify({ needed: true, targets: [...new Set(items.flatMap((x) => x.drafts as string[]))], items }));
      {
        const file = join(job.runDir, "assessment.json");
        await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), verdict: verdict ?? "go" }));
      }
      await extra(job.runDir);
      return out;
    },
  };
}

/** 描画の差し替え: ok の資料は PNG を書き、ほかは失敗にする */
function fakeRender(calls: string[][], ok: (id: string) => boolean = () => true): Renderer {
  return async (jobs, _work, outDir) => {
    calls.push(jobs.map((j) => j.id));
    const results = [];
    for (const j of jobs) {
      if (ok(j.id)) {
        await writeFile(join(outDir, `${j.id}.png`), png(1280, 800));
        results.push({ id: j.id, ok: true, file: join(outDir, `${j.id}.png`), clipped: false, blocked: [] });
      } else results.push({ id: j.id, ok: false, error: "描画が 85 秒で終わりませんでした", blocked: [] });
    }
    return results;
  };
}

async function setup(items: Record<string, unknown>[], opts: { ok?: (id: string) => boolean; extra?: (runDir: string) => Promise<void>; verdict?: string; pathMap?: [string, string][]; render?: Renderer } = {}) {
  const { dataDir } = await makeRepo();
  const ctx = await openTestProject(dataDir);
  const calls: string[][] = [];
  const service = new PreflightService(ctx.ws, { mock: engineWith(items, opts.extra, opts.verdict) }, "mock", { pathMap: async () => opts.pathMap ?? [], render: opts.render ?? fakeRender(calls, opts.ok) });
  const req = await newRequest(ctx, { title: "一覧画面に絞り込みを足す", status: "draft", body: `- 絞り込み欄\n- 結果の表\n\n${"一覧画面の上に、状態で絞り込む欄を置く。".repeat(4)}` });
  const run = (await service.wait(req.id, (await service.start(req.id)).id))!;
  const runDir = ctx.ws.preflight.runDir(req.id, run.id);
  return { ctx, service, req, run, runDir, calls };
}

const failed = (id: string) => manuscript(id, { renderError: "描画が 85 秒で終わりませんでした" });

describe("画面イメージの描き直し", () => {
  it("描けなかった画面イメージだけを描き、足りれば go に戻して確認事項を消す（評価のファイル・要望の状態は変えない）", async () => {
    const { ctx, service, req, run, runDir, calls } = await setup([failed("U1")]);
    expect(run.assessment!.verdict).toBe("clarify");
    expect(run.ui).toMatchObject({ status: "missing", verdictAdjusted: { from: "go", to: "clarify" } });
    expect(run.assessment!.questions.some((q) => q.startsWith("画面イメージが足りません"))).toBe(true);
    expect(await service.rerenderState(req.id, run)).toEqual({ ok: true, targets: ["U1"] });
    const assessmentBefore = await readFile(join(runDir, "assessment.json"), "utf8");
    const statusBefore = ctx.ws.requests.get(req.id)!.status;

    const r = await service.rerenderUi(req.id, undefined, { actor: "human:a" });
    expect(calls).toEqual([["U1"]]);
    expect(r).toMatchObject({ rendered: ["U1"], failed: [], verdict: "go", restored: true });
    expect(r.run.assessment!.verdict).toBe("go");
    expect(r.run.assessment!.questions.some((q) => q.startsWith("画面イメージが足りません"))).toBe(false);
    expect(r.run.ui).toMatchObject({ status: "ready", items: [{ id: "U1", file: "U1.png", rendered: { by: "p3" } }] });
    expect(r.run.ui!.verdictAdjusted).toBeUndefined();
    const log = r.run.log.map((l) => l.text).join("\n");
    expect(log).toContain("画面イメージの描き直しを始めます（human:a）: U1");
    expect(log).toContain("描き直しの結果: 描けた 1 枚（U1）");
    expect(log).toContain("判定を clarify から go に戻しました");
    // 保存したものを読み直しても同じ。評価のファイル・要望の状態は変わらない。実行中の記録は残らない
    const saved = (await ctx.preflight.get(req.id, run.id))!;
    expect(saved.assessment!.verdict).toBe("go");
    expect(await readFile(join(runDir, "assessment.json"), "utf8")).toBe(assessmentBefore);
    await ctx.ws.requests.reload(req.id);
    expect(ctx.ws.requests.get(req.id)!.status).toBe(statusBefore);
    expect(existsSync(join(runDir, RERENDER_LOCK_FILE))).toBe(false);
    // 足りた後は描き直せない
    expect(await service.rerenderState(req.id, saved)).toEqual({ ok: false, reason: "画面イメージは足りています" });
    await expect(service.rerenderUi(req.id, run.id)).rejects.toThrow(RerenderRefusedError);
  });

  it("描けている画像はそのまま残し、描けなかったものだけを描く。続けて失敗しても確認事項は重ならず、最新の理由が残る", async () => {
    const good = png(1280, 900);
    let fail = true;
    const { service, req, run, runDir, calls } = await setup([manuscript("U1", { file: "U1.png", rendered: { by: "p3", clipped: false, blocked: 0 } }), { ...failed("U2"), drafts: ["D2"] }], {
      ok: () => !fail,
      extra: async (dir) => writeFile(join(dir, "ui", "U1.png"), good),
    });
    expect(run.ui!.status).toBe("missing");
    const first = await service.rerenderUi(req.id, run.id);
    expect(calls).toEqual([["U2"]]);
    expect(first).toMatchObject({ rendered: [], failed: [{ id: "U2", error: "描画が 85 秒で終わりませんでした" }], verdict: "clarify", restored: false });
    expect(first.run.assessment!.questions.filter((q) => q.startsWith("画面イメージが足りません"))).toHaveLength(1);
    expect(first.run.ui!.problems.join("\n")).toContain("U2: 画像がありません（描画できませんでした: 描画が 85 秒で終わりませんでした）");
    expect(first.run.log.map((l) => l.text).join("\n")).toContain("判定は clarify のままです");
    expect(await readFile(join(runDir, "ui", "U1.png"))).toEqual(good);

    fail = false;
    const second = await service.rerenderUi(req.id, run.id);
    expect(calls).toEqual([["U2"], ["U2"]]);
    expect(second).toMatchObject({ rendered: ["U2"], verdict: "go", restored: true });
    expect(await readFile(join(runDir, "ui", "U1.png"))).toEqual(good);
    const index = JSON.parse(await readFile(join(runDir, "ui", "index.json"), "utf8"));
    expect(index.items[0]).toMatchObject({ id: "U1", file: "U1.png", rendered: { by: "p3" } });
    expect(index.items[1]).toMatchObject({ id: "U2", file: "U2.png", rendered: { by: "p3" } });
    expect(index.items[1].renderError).toBeUndefined();
  });

  it("元の評価が clarify なら、画像が足りても go にしない", async () => {
    const { service, req, run } = await setup([failed("U1")], { verdict: "clarify" });
    expect(run.ui!.verdictAdjusted).toBeUndefined();
    const r = await service.rerenderUi(req.id, run.id);
    expect(r).toMatchObject({ rendered: ["U1"], verdict: "clarify", restored: false });
    expect(r.run.assessment!.questions.some((q) => q.startsWith("画面イメージが足りません"))).toBe(false);
  });

  it("描き直した run は、直した案のまま同じ run からタスク化できる", async () => {
    const { service, req, run } = await setup([failed("U1")]);
    await service.updateDraft(req.id, run.id, "D1", { title: "直した題" });
    const r = await service.rerenderUi(req.id, run.id);
    expect(r.run.drafts.find((d) => d.key === "D1")!.title).toBe("直した題");
    const { tasks } = await service.materialize(req.id, run.id, "human:a");
    expect(tasks.some((t) => t.title === "直した題")).toBe(true);
    expect((await service.rerenderState(req.id, (await service.get(req.id, run.id))!)).ok).toBe(false);
  });

  it("描画のコンテナを起こせない理由を、このマシンとホストのパスを伏せて残す（手で書いた対応でも、自動で求めた対応でも）", async () => {
    const dir = tempDir();
    const docker = join(dir, "docker");
    await writeFile(docker, `#!/bin/sh\nFAKE_DOCKER_MODE=fail,rmfail exec "${process.execPath}" "${fileURLToPath(new URL("./fixtures/fake-render-docker.mjs", import.meta.url))}" "$@"\n`, { mode: 0o755 });
    for (const how of ["manual", "auto"]) {
      const { service, req, runDir } = await setup([failed("U1")], {
        pathMap: how === "manual" ? [["/", "/HOST/"]] : [],
        render: (jobs, work, out, o) => renderHtml(jobs, work, out, { ...o, docker, ...(how === "auto" ? { hostProbe: devcontainer({ [dirname(work)]: `/HOST${dirname(work)}` }) } : {}) }),
      });
      const { run } = await service.rerenderUi(req.id, undefined);
      const saved = [await readFile(join(runDir, "run.json"), "utf8"), await readFile(join(runDir, "ui", "index.json"), "utf8")];
      expect(run.ui!.problems.join("\n")).toMatch(/原稿のフォルダをマウントできません（.*bind source path does not exist: <描画の原稿>/);
      expect(saved[0]).toContain("を消せませんでした");
      for (const text of saved) {
        expect(text, how).toContain("bind source path does not exist");
        expect(text, how).not.toContain("/HOST");
        expect(text, how).not.toContain(runDir);
      }
    }
  });

  it("最新でない run・評価のファイルが読めない run は断り、何も変えない", async () => {
    const { service, req, run, runDir, calls } = await setup([failed("U1")]);
    await writeFile(join(runDir, "assessment.json"), "{");
    await expect(service.rerenderUi(req.id, run.id)).rejects.toThrow("評価のファイル（assessment.json）が読めないので描き直しません");
    expect(calls).toEqual([]);
    expect(JSON.parse(await readFile(join(runDir, "ui", "index.json"), "utf8")).items[0].file).toBeUndefined();

    const next = (await service.wait(req.id, (await service.start(req.id)).id))!;
    const state = await service.rerenderState(req.id, run);
    expect(state).toEqual({ ok: false, reason: `最新の run ではありません（最新は ${next.id}）` });
    await expect(service.rerenderUi(req.id, run.id)).rejects.toThrow("最新の run ではありません");
  });

  it("同じ run の描き直しが動いていれば断り、終わったプロセスの記録は取り除いて描き直す", async () => {
    const { service, req, run, runDir, calls } = await setup([failed("U1")]);
    const lock = join(runDir, RERENDER_LOCK_FILE);
    await writeFile(lock, JSON.stringify({ token: "x", at: new Date().toISOString(), owner: currentOwner() }));
    await expect(service.rerenderUi(req.id, run.id)).rejects.toThrow(RerenderBusyError);
    expect(calls).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    // 終わったプロセス（使われていない番号）の記録
    await writeFile(lock, JSON.stringify({ token: "x", at: new Date().toISOString(), owner: { ...currentOwner()!, pid: 2 ** 22 + 7 } }));
    const r = await service.rerenderUi(req.id, run.id);
    expect(r.rendered).toEqual(["U1"]);
    expect(existsSync(lock)).toBe(false);
  });

  /** run のフォルダの ui/ の中身（ファイル名 → 中身）と、残った一時のもの */
  async function snapshot(runDir: string) {
    const files: Record<string, string> = {};
    for (const e of await readdir(join(runDir, "ui"), { recursive: true, withFileTypes: true })) {
      if (!e.isDirectory()) files[join(e.parentPath, e.name).slice(runDir.length)] = (await readFile(join(e.parentPath, e.name))).toString("base64");
    }
    return { files, left: (await readdir(runDir)).filter((f) => f.startsWith(".") || f === RERENDER_LOCK_FILE) };
  }
  /** U1 は描けていて、U2・U3 は描けていない run。描いている間に during を行う */
  async function midway(during: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, ok: (id: string) => boolean = () => true) {
    let hook = async (): Promise<unknown> => undefined;
    const s = await setup([manuscript("U1", { file: "U1.png", rendered: { by: "p3", clipped: false, blocked: 0 } }), { ...failed("U2"), drafts: ["D2"] }, { ...failed("U3"), drafts: ["D2"] }], {
      render: async (jobs, work, out, o) => {
        const results = await fakeRender([], ok)(jobs, work, out, o);
        await hook();
        return results;
      },
      // U2.png は、前に描きかけて残ったもの（一覧には無い）
      extra: async (dir) => void (await Promise.all([writeFile(join(dir, "ui", "U1.png"), png(1280, 900)), writeFile(join(dir, "ui", "U2.png"), "old")])),
    });
    hook = () => during(s);
    return { ...s, before: await snapshot(s.runDir) };
  }

  it("描いている間にタスク化・分割の採用・新しい run があれば断り、一覧も画像も、ほかの処理が保存した run も変えない", async () => {
    const change = (patch: Partial<PreflightRun>) => async ({ ctx, req, run }: Awaited<ReturnType<typeof setup>>) => {
      const now = (await ctx.ws.preflight.get(req.id, run.id))!;
      await ctx.ws.preflight.save({ ...now, ...patch, assessment: { ...now.assessment!, summary: "ほかの処理が書いた" } });
    };
    const cases: [string, Parameters<typeof midway>[0]][] = [
      ["タスク化", change({ materialized: ["T001"] })],
      ["分割の採用", change({ adoption: { at: "2026-12-24T00:00:00.000Z" } as unknown as PreflightRun["adoption"] })],
      ["最新の run ではありません", async ({ service, req }) => service.wait(req.id, (await service.start(req.id)).id)],
    ];
    for (const [reason, during] of cases) {
      let saved = "";
      const s = await midway(async (x) => {
        await during(x);
        saved = await readFile(join(x.runDir, "run.json"), "utf8");
      });
      const e = await s.service.rerenderUi(s.req.id, s.run.id).catch((x: unknown) => x);
      expect(e, reason).toBeInstanceOf(RerenderRefusedError);
      expect((e as Error).message).toContain(reason);
      expect(await snapshot(s.runDir), reason).toEqual(s.before);
      expect(await readFile(join(s.runDir, "run.json"), "utf8"), reason).toBe(saved);
    }
  });

  it("一部だけ描けたときも、一覧・画像・保存した判定が合い、描けた画像と原稿は変えない", async () => {
    const s = await midway(async () => undefined, (id) => id === "U2");
    const r = await s.service.rerenderUi(s.req.id, s.run.id);
    expect(r).toMatchObject({ rendered: ["U2"], failed: [{ id: "U3" }] });
    const after = await snapshot(s.runDir);
    const kept = Object.keys(s.before.files).filter((f) => !["/ui/U2.png", "/ui/index.json"].includes(f));
    for (const f of kept) expect(after.files[f], f).toBe(s.before.files[f]);
    expect(Object.keys(after.files).sort()).toEqual(Object.keys(s.before.files).sort());
    expect(after.files["/ui/U2.png"]).toBe(png(1280, 800).toString("base64"));
    expect(after.left).toEqual([]);
    const index = JSON.parse(await readFile(join(s.runDir, "ui", "index.json"), "utf8"));
    expect(index.items.map((x: { file?: string; renderError?: string }) => [x.file, !!x.renderError])).toEqual([["U1.png", false], ["U2.png", false], [undefined, true]]);
    const saved = (await s.ctx.ws.preflight.get(s.req.id, s.run.id))!;
    expect(saved.ui!.items.map((x) => x.id)).toEqual(["U1", "U2"]);
    expect(saved.assessment!.verdict).toBe(r.verdict);
  });

  it("描いている間に出力先がリンクになっていれば断り、run の保存に失敗すれば元に戻す。続けて描き直せる", async () => {
    const outside = join(tempDir(), "outside.png");
    await writeFile(outside, "keep");
    const linked = await midway(async ({ runDir }) => symlink(outside, join(runDir, "ui", "U3.png")));
    await expect(linked.service.rerenderUi(linked.req.id, linked.run.id)).rejects.toThrow("出力先 U3.png がふつうのファイルではありません");
    expect(await readFile(outside, "utf8")).toBe("keep");
    await unlink(join(linked.runDir, "ui", "U3.png"));
    expect(await snapshot(linked.runDir)).toEqual(linked.before);

    const s = await midway(async () => undefined);
    const save = vi.spyOn(s.ctx.ws.preflight, "save").mockRejectedValueOnce(new Error("ENOSPC"));
    await expect(s.service.rerenderUi(s.req.id, s.run.id)).rejects.toThrow("ENOSPC");
    expect(save).toHaveBeenCalledTimes(1);
    expect(await snapshot(s.runDir)).toEqual(s.before);
    // 前に強制終了で残った一時の出力があっても、作り直して続ける
    await mkdir(join(s.runDir, ".rerender", "ui"), { recursive: true });
    expect(await s.service.rerenderUi(s.req.id, s.run.id)).toMatchObject({ rendered: ["U2", "U3"], failed: [] });
    expect((await snapshot(s.runDir)).left).toEqual([]);
  });

  it("手元のエージェントの run も描き直せる", async () => {
    const { dataDir } = await makeRepo();
    const ctx = await openTestProject(dataDir);
    const calls: string[][] = [];
    let ok = false;
    const service = new PreflightService(ctx.ws, {}, "codex", { pathMap: async () => [], render: fakeRender(calls, () => ok) });
    const req = await newRequest(ctx, { title: "通知", status: "draft", body: "通知を送る画面" });
    const prepared = await service.prepare(req.id);
    const dir = prepared.runDir;
    await writeFile(
      join(dir, "assessment.json"),
      JSON.stringify({ summary: "s", verdict: "go", validity: { score: 80, reasons: ["r"] }, feasibility: { score: 70, reasons: ["f"] }, risks: [], questions: [], areas: ["src"] }),
    );
    await mkdir(join(dir, "drafts"), { recursive: true });
    await writeFile(join(dir, "drafts", "D1.md"), "---\nkey: D1\ntitle: 通知の画面\nrepo: null\ninclude: true\n---\n通知の画面を作る\n");
    await mkdir(join(dir, "ui", "src"), { recursive: true });
    await writeFile(join(dir, "ui", "src", "U1.html"), "<p>通知</p>");
    await writeFile(join(dir, "ui", "index.json"), JSON.stringify({ needed: true, targets: ["D1"], items: [manuscript("U1")] }));
    const { run } = await service.complete(req.id, prepared.run.id);
    expect(run.engine).toBe("local");
    expect(run.assessment!.verdict).toBe("clarify");
    ok = true;
    const r = await service.rerenderUi(req.id, run.id);
    expect(r).toMatchObject({ rendered: ["U1"], verdict: "go", restored: true });
    expect(calls).toEqual([["U1"], ["U1"]]);
  });

  it("出力先がシンボリックリンク・ほかの資料の画像なら、その資料は描かずに理由を残す（上書きしない）", async () => {
    const runDir = join(tempDir(), "PF-1");
    await mkdir(join(runDir, "ui", "src"), { recursive: true });
    for (const id of ["U1", "U2", "U3"]) await writeFile(join(runDir, "ui", "src", `${id}.html`), "<p>x</p>");
    await writeFile(join(runDir, "ui", "U2.png"), png());
    const outside = join(tempDir(), "outside.png");
    await writeFile(outside, "keep");
    await symlink(outside, join(runDir, "ui", "U3.png"));
    await writeFile(join(runDir, "ui", "index.json"), JSON.stringify({ needed: true, items: [manuscript("U1", { file: "U2.png" }), failed("U2"), failed("U3"), failed("../x")] }));
    const calls: string[][] = [];
    const summary = await renderManuscripts(runDir, { log: () => {}, render: fakeRender(calls), retry: true });
    expect(calls).toEqual([]);
    expect(summary.rendered).toEqual([]);
    expect(summary.failed).toEqual([
      { id: "U2", error: "出力先 U2.png はほかの資料の画像です" },
      { id: "U3", error: "出力先 U3.png がふつうのファイルではありません" },
      { id: "../x", error: "id は英数字・_・- で書いてください（../x）" },
    ]);
    expect(await readFile(outside, "utf8")).toBe("keep");
  });

  it("API: run の詳細に描き直せるかを添え、POST で描き直す。描き直せない run は 409（理由）、無い run は 404", async () => {
    let ok = false;
    const { ctx, service, req, run } = await setup([failed("U1")], { ok: () => ok });
    const app = apiRoutes({ ...ctx, preflight: service });
    const detail = async () => (await (await app.request(`/requests/${req.id}/preflight/${run.id}`)).json()) as { rerender?: unknown; assessment: { verdict: string } };
    expect((await detail()).rerender).toEqual({ ok: true, targets: ["U1"] });
    // 要望の詳細の run の一覧にも同じものが付く
    const reqDetail = (await (await app.request(`/requests/${req.id}`)).json()) as { runs: { id: string; rerender?: unknown }[] };
    expect(reqDetail.runs.find((r) => r.id === run.id)!.rerender).toEqual({ ok: true, targets: ["U1"] });

    const post = () => app.request(`/requests/${req.id}/preflight/${run.id}/rerender`, { method: "POST", headers: { "x-p3-actor": "human:web" } });
    const failedRes = await post();
    expect(failedRes.status).toBe(200);
    expect(await failedRes.json()).toMatchObject({ rendered: [], failed: [{ id: "U1" }], verdict: "clarify", restored: false, run: { rerender: { ok: true, targets: ["U1"] } } });

    ok = true;
    const res = await post();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: { rerender?: unknown; log: { text: string }[] } };
    expect(body).toMatchObject({ rendered: ["U1"], failed: [], verdict: "go", restored: true, run: { assessment: { verdict: "go" }, inputMatch: { status: "same" } } });
    expect(body.run.rerender).toBeUndefined();
    expect(body.run.log.map((l) => l.text).join("\n")).toContain("描き直しを始めます（human:web）");
    expect((await detail()).rerender).toBeUndefined();

    // 古い画面から押しても API が確かめ直して断る
    const again = await post();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "rerender_refused", error: "画面イメージは足りています" });
    expect((await app.request(`/requests/${req.id}/preflight/PF-none/rerender`, { method: "POST" })).status).toBe(404);
  });
});

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../packages/app/src/core/projectRegistry.ts";
import { GENERATION_HEADER, projectsRoutes } from "../packages/app/src/server/api/projectsRoutes.ts";
import { singleProjectApp } from "../packages/app/src/server/server.ts";
import { chatgptAccount } from "../packages/tasks/src/core/chatgpt.ts";
import type { P3Context } from "../packages/tasks/src/core/context.ts";
import { fixedSettings, resolveMachineSettings } from "../packages/tasks/src/core/machineSettings.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { PreflightBusyError } from "../packages/tasks/src/core/preflight/service.ts";
import { ReloadError } from "../packages/tasks/src/core/store/workspace.ts";
import { makeRepo, newRequest, newTask, openTestProject, tempDir } from "./helpers.ts";

/** API の失敗の返し方。通常の serve と、プロジェクトを跨ぐ serve の転送の両方で同じになること（表の中身は errorContract.test.ts） */

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of closers.splice(0)) await c();
});

async function setup() {
  const { dataDir } = await makeRepo({ name: "alpha", milestones: [{ id: "v1", version: "v1", title: "最初" }] });
  const root = tempDir("p3-fail-");
  await writeFile(join(root, "config.yaml"), `projects:\n  alpha:\n    dir: ${dataDir}\n`);
  const chatgpt = chatgptAccount(join(root, "chatgpt.json"));
  const registry = new ProjectRegistry({
    settings: fixedSettings(resolveMachineSettings({ settings: {} }, {})),
    chatgpt,
    configPath: join(root, "config.yaml"),
    open: async (dir) => ({ ...(await openTestProject(dir, { mock: new MockEngine({ delay: 0 }) })), projectName: "alpha", chatgpt }),
  });
  closers.push(() => registry.close({ timeoutMs: 1000 }));
  await registry.refresh();
  const ctx: P3Context = await registry.open("alpha");
  const all = projectsRoutes(registry, { products: ["tasks", "observer"] });
  const generation = registry.list().projects[0].generation;
  const env = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
  const caller = (app: { request: typeof all.request }, prefix: string) => async (method: string, path: string, body?: string) => {
    const headers = { "content-type": "application/json", origin: "http://localhost", [GENERATION_HEADER]: generation };
    const res = await app.request(prefix + path, { method, headers, body }, env);
    const text = await res.text();
    return { status: res.status, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as Record<string, any> };
  };
  const entries = { 通常: caller(singleProjectApp(ctx), ""), 転送: caller(all, "/projects/alpha") };
  const rid = (await newRequest(ctx, { title: "要望", status: "draft", milestone: "v1", body: "- x\n" })).id;
  return { ctx, registry, entries, top: caller(all, ""), rid };
}

describe("API の失敗", () => {
  it("タスクの ID の形でないものは 404。T1・t001・1 は同じタスク", async () => {
    const { ctx, entries, rid } = await setup();
    await newTask(ctx, rid, { title: "A" });
    for (const [name, call] of Object.entries(entries)) {
      for (const id of ["T1", "t001", "1"]) expect((await call("GET", `/requests/${rid}/tasks/${id}`)).body.task, `${name} ${id}`).toMatchObject({ id: "T001", title: "A" });
      for (const id of ["x", "T", "..%2Frequest", "T1x"]) {
        for (const [method, path, body] of [
          ["GET", `tasks/${id}`],
          ["PATCH", `tasks/${id}`, '{"title":"B"}'],
          ["DELETE", `tasks/${id}`],
          ["GET", `tasks/${id}/files/F001`],
          ["GET", `archived-tasks/${id}`],
        ] as const) {
          const r = await call(method, `/requests/${rid}/${path}`, body);
          expect([r.status, typeof r.body.error], `${name} ${method} ${path}`).toEqual([404, "string"]);
        }
      }
    }
    expect(ctx.ws.tasksOf(rid).get("T001")!.title).toBe("A");
  });

  it("分かっていない失敗は、中の SyntaxError も JSON の 500", async () => {
    const { ctx, registry, entries, top } = await setup();
    for (const e of [new Error("想定外"), new SyntaxError("Unexpected token")]) {
      const broken = () => {
        throw e;
      };
      vi.spyOn(ctx.ws.requests, "list").mockImplementation(broken);
      vi.spyOn(ctx.ws.milestoneReviews, "milestones").mockImplementation(broken);
      vi.spyOn(ctx.releaseGenerator, "list").mockImplementation(broken);
      const failure = { status: 500, body: { error: e.message } };
      for (const [name, call] of Object.entries(entries)) {
        for (const path of ["/requests", "/milestone-reviews", "/release-notes/v1/generations"]) expect(await call("GET", path), `${name} ${path}`).toEqual(failure);
      }
      vi.spyOn(registry, "refresh").mockRejectedValueOnce(e);
      expect(await top("GET", "/projects")).toEqual(failure);
      vi.spyOn(registry, "open").mockRejectedValueOnce(e);
      expect(await top("GET", "/projects/alpha/requests")).toEqual(failure);
    }
  });

  it("JSON を受ける経路は、読めない本文を 400 で断り、何も変えない", async () => {
    const { ctx, entries, rid } = await setup();
    await newTask(ctx, rid, { title: "A" });
    const start = vi.spyOn(ctx.preflight, "start");
    const before = await readFile(join(ctx.ws.dataDir, "project.yaml"), "utf8");
    const routes = [
      ["PUT", "/project"],
      ["POST", "/requests"],
      ["PATCH", `/requests/${rid}`],
      ["POST", `/requests/${rid}/answers`],
      ["PUT", `/requests/${rid}/child-order`],
      ["POST", "/quality"],
      ["POST", `/requests/${rid}/tasks`],
      ["PATCH", `/requests/${rid}/tasks/T001`],
      ["POST", `/requests/${rid}/notes`],
      ["POST", `/requests/${rid}/preflight`],
      ["POST", `/requests/${rid}/preflight/P-1/cancel`],
      ["PATCH", `/requests/${rid}/preflight/P-1/drafts/D1`],
      ["PATCH", `/requests/${rid}/preflight/P-1/children/C1`],
      ["POST", `/requests/${rid}/preflight/P-1/materialize`],
      ["PUT", "/release-notes/v1"],
      ["POST", "/release-notes/v1/complete-requests"],
      ["POST", "/release-notes/v1/generate"],
      ["POST", "/milestones/v1/reviews"],
      ["POST", "/milestones/v1/reviews/MR-1/cancel"],
      ["POST", "/repos"],
      ["PATCH", "/repos/repo"],
      ["PUT", "/repos/repo/path"],
      ["POST", "/chatgpt/paste"],
      ["POST", "/chatgpt/logout"],
      ["PUT", "/user-theme"],
    ];
    for (const [name, call] of Object.entries(entries)) {
      for (const [method, path] of routes) {
        const r = await call(method, path, '{"title": ');
        expect([r.status, typeof r.body.error], `${name} ${method} ${path}`).toEqual([400, "string"]);
      }
    }
    for (const [method, path] of [["POST", "/observer/keys"], ["PUT", "/observer/keys/x"], ["POST", "/observer/keys/x/values"]] as const) {
      expect((await entries.転送(method, path, "{")).status, path).toBe(400);
    }
    expect(start).not.toHaveBeenCalled();
    expect(await readFile(join(ctx.ws.dataDir, "project.yaml"), "utf8")).toBe(before);
    expect(ctx.ws.requests.list()).toHaveLength(1);
  });

  it("本文を省ける操作は、省いても空でも今までどおり動く", async () => {
    const { ctx, entries, rid } = await setup();
    for (const [name, call] of Object.entries(entries)) {
      for (const body of [undefined, "", "{}"]) {
        const started = await call("POST", `/requests/${rid}/preflight`, body);
        expect(started.status, name).toBe(202);
        await ctx.preflight.wait(rid, started.body.id);
        expect(await call("POST", `/requests/${rid}/preflight/${started.body.id}/cancel`, body)).toMatchObject({ status: 409, body: { code: "completed" } });
        expect(await call("POST", "/release-notes/v1/complete-requests", body)).toMatchObject({ status: 400, body: { issues: [{ path: ["basedOn"] }] } });
        expect((await call("POST", "/chatgpt/logout", body)).status).toBe(200);
      }
    }
  });

  it("メモを残した後に始められなければ、失敗の状態・code・追加の項目に、保存したメモを添える", async () => {
    const { ctx, entries, rid } = await setup();
    const cases = [
      [new PreflightBusyError("実行中です"), 409, { error: "実行中です", code: "preflight_busy" }],
      [new ReloadError("読み直せません"), 503, { error: "読み直せません" }],
      [new Error("想定外"), 500, { error: "想定外" }],
    ] as const;
    for (const [name, call] of Object.entries(entries)) {
      for (const [e, status, body] of cases) {
        vi.spyOn(ctx.preflight, "start").mockRejectedValue(e);
        const text = `${name}: ${e.message}`;
        const r = await call("POST", `/requests/${rid}/preflight`, JSON.stringify({ note: text }));
        expect(r, text).toEqual({ status, body: { ...body, note: expect.objectContaining({ id: expect.stringMatching(/^N-/), body: text }) } });
        expect((await ctx.ws.notes.list(rid)).notes.map((n) => n.id)).toContain(r.body.note.id);
        expect(await call("POST", `/requests/${rid}/preflight`, "{}"), text).toEqual({ status, body });
      }
    }
    vi.restoreAllMocks();
    // 使えないエンジンは、分かっている断り
    const refused = await entries.通常("POST", `/requests/${rid}/preflight`, JSON.stringify({ engine: "codex", note: "残す" }));
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining("codex"), note: { body: "残す" } } });
  });
});

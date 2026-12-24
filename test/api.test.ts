import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { makeProject, newRequest, newTask } from "./helpers.ts";

async function setup(config: Parameters<typeof makeProject>[0] = {}) {
  const p = await makeProject(config);
  const app = apiRoutes(p.ctx);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const req = await newRequest(p.ctx, { title: "要望", status: "draft" });
  return { ...p, call, rid: req.id };
}

describe("REST API", () => {
  it("要望を作るとフォルダごとの ID が振られ、一覧は進捗つきで返る", async () => {
    const { call } = await setup();
    const created = await call("POST", "/requests", { title: "新しい要望", body: "本文" }, { "x-p3-actor": "human:a" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ title: "新しい要望", status: "draft", updatedBy: "human:a" });
    const list = await call("GET", "/requests");
    expect(list.body.map((p: any) => p.request.id)).toContain(created.body.id);
    expect(list.body[0]).toMatchObject({ total: 0, done: 0, counts: { todo: 0, doing: 0, done: 0 } });
  });

  it("タスクは要望の中に作り、null で項目を消し、T3 / 3 でも指せる", async () => {
    const { call, rid } = await setup();
    const created = await call("POST", `/requests/${rid}/tasks`, { title: "A", labels: ["x"] }, { "x-p3-actor": "ai:claude" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: "T001", ref: `${rid}/T001`, status: "todo", updatedBy: "ai:claude" });
    const patched = await call("PATCH", `/requests/${rid}/tasks/1`, { labels: [], outputs: ["https://example.com/pull/1"], rev: 1 });
    expect(patched.body.labels).toEqual([]);
    expect(patched.body.outputs).toEqual(["https://example.com/pull/1"]);
    expect((await call("GET", `/requests/${rid}/tasks/T1`)).body.task.title).toBe("A");
  });

  it("メモを書き足して Preflight を実行する。実行できなくてもメモは残し、その ID を返す", async () => {
    const { call, rid, ctx } = await setup();
    const note = await call("POST", `/requests/${rid}/notes`, { body: "Web は不要" }, { "x-p3-actor": "human:a" });
    expect(note.status).toBe(201);
    expect(note.body).toMatchObject({ body: "Web は不要", createdBy: "human:a" });
    expect((await call("POST", `/requests/${rid}/notes`, { body: " " })).status).toBe(400);
    expect((await call("GET", `/requests/${rid}/notes`)).body).toMatchObject({ notes: [{ id: note.body.id, pending: true }], previous: null });

    const started = await call("POST", `/requests/${rid}/preflight`, { engine: "mock", note: "CLI だけ" });
    expect(started.status).toBe(202);
    expect(started.body.notes).toHaveLength(2);
    // 実行中にもう一度: 始められないが、メモは保存済みで ID が返る
    const busy = await call("POST", `/requests/${rid}/preflight`, { engine: "mock", note: "追加" });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ error: expect.stringContaining("実行中"), code: "preflight_busy", note: { id: expect.stringMatching(/^N-/), body: "追加" } });
    expect(await call("POST", `/requests/${rid}/preflight`, { engine: "mock" })).toMatchObject({ status: 409, body: { code: "preflight_busy" } });
    await ctx.preflight.wait(rid, started.body.id);
    const listed = (await call("GET", `/requests/${rid}/notes`)).body;
    expect(listed.previous).toBe(started.body.id);
    expect(listed.notes.map((n: any) => n.pending)).toEqual([false, false, true]);
  });

  it("Preflight を通さずに画面から直接作るタスク（題・本文・未着手・作業先なし）は、要望の状態を変えず、Preflight の記録も作らない", async () => {
    const { call } = await setup();
    const rid = (await call("POST", "/requests", { title: "下書きの要望", body: "" })).body.id;
    const made = await call("POST", `/requests/${rid}/tasks`, { title: "直接作る", body: "- 完了条件\n", status: "todo", repo: null });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ id: "T001", title: "直接作る", body: "- 完了条件\n", status: "todo", relations: [] });
    expect(made.body.repo ?? null).toBeNull();
    expect(made.body.reopened).toBeUndefined();
    const shown = (await call("GET", `/requests/${rid}`)).body;
    expect(shown.request.status).toBe("draft");
    expect(shown.request.lastPreflight).toBeUndefined();
    expect(shown.runs).toEqual([]);
  });

  it("古い rev での更新は 409 と最新状態を返す", async () => {
    const { call, rid } = await setup();
    await call("POST", `/requests/${rid}/tasks`, { title: "A" });
    await call("PATCH", `/requests/${rid}/tasks/T001`, { status: "doing", rev: 1 });
    const stale = await call("PATCH", `/requests/${rid}/tasks/T001`, { status: "done" }, { "if-match": "1" });
    expect(stale.status).toBe(409);
    expect(stale.body.current).toMatchObject({ status: "doing", rev: 2 });
  });

  it("入力の検証に失敗したら 400、無い要望・タスクは 404", async () => {
    const { call, rid } = await setup();
    expect((await call("POST", `/requests/${rid}/tasks`, { title: "" })).status).toBe(400);
    expect((await call("PATCH", `/requests/${rid}`, { due: "10/8" })).status).toBe(400);
    expect((await call("PATCH", `/requests/${rid}`, { milestone: "nope" })).status).toBe(400);
    expect((await call("GET", `/requests/${rid}/tasks/T404`)).status).toBe(404);
    expect((await call("GET", "/requests/261001-nopee")).status).toBe(404);
  });

  it("関係を手で張る API は無い。resolve はタイトルで探し、今の要望を優先する", async () => {
    const { call, ctx, rid } = await setup();
    const other = await newRequest(ctx, { title: "別の要望" });
    await newTask(ctx, rid, { title: "ガント", status: "doing" });
    await newTask(ctx, rid, { title: "かんばん" });
    await newTask(ctx, other.id, { title: "かんばんの色" });
    const app = apiRoutes(ctx);
    const status = async (method: string, path: string) => (await app.request(path, { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" })).status;
    expect(await status("POST", `/requests/${rid}/tasks/T001/relations`)).toBe(404);
    expect((await call("GET", `/requests/${rid}/tasks/T002`)).body).not.toHaveProperty("graph");
    expect(await status("GET", "/graph")).toBe(404);
    expect((await call("GET", `/requests/${rid}/tasks?status=doing`)).body.map((t: any) => t.id)).toEqual(["T001"]);
    const found = await call("GET", `/resolve?q=${encodeURIComponent("かんばん")}&request=${rid}`);
    expect(found.body.candidates.map((c: any) => c.ref)).toEqual([`${rid}/T002`, `${other.id}/T001`]);
  });

  it("プロジェクト設定を保存できる。タスクのステータスは 未着手 / 作業中 / 完了 だけ", async () => {
    const { call, ctx, rid } = await setup();
    const t = await newTask(ctx, rid, { title: "A" });
    expect((await call("PATCH", `/requests/${rid}/tasks/${t.id}`, { status: "hold" })).status).toBe(400);
    expect((await call("PATCH", `/requests/${rid}/tasks/${t.id}`, { status: "doing" })).body.status).toBe("doing");
    const ok = await call("PUT", "/project", { name: "新しい名前" });
    expect(ok.body).toMatchObject({ name: "新しい名前" });
    // 送った項目だけを変える（設定の基本とマイルストーンのタブは、互いの項目を送らない）
    await call("PUT", "/project", { milestones: [{ id: "v1", version: "v1", title: "最初" }] });
    expect((await call("PUT", "/project", { name: "もう一度", description: "説明" })).body).toMatchObject({ name: "もう一度", milestones: [{ id: "v1", version: "v1", title: "最初" }] });
    expect((await call("PUT", "/project", { milestones: [{ id: "v1", version: "v1", title: "最初", done: true }] })).body).toMatchObject({ name: "もう一度", description: "説明" });
    // ブランチの設定: 省いた項目は残り、空・null で外れる。規則は CLI と同じ
    const branches = await call("PUT", "/project", { baseBranch: "develop", milestoneBranchPattern: "stage/{version}" });
    expect(branches.body).toMatchObject({ baseBranch: "develop", milestoneBranchPattern: "stage/{version}", name: "もう一度", milestones: [{ id: "v1" }] });
    expect((await call("PUT", "/project", { description: "説明" })).body).toMatchObject({ baseBranch: "develop", milestoneBranchPattern: "stage/{version}", repos: [{ name: "main" }] });
    const badPattern = await call("PUT", "/project", { milestoneBranchPattern: "stage" });
    expect(badPattern.status).toBe(400);
    expect(badPattern.body.error).toContain("{version} を含めて");
    expect((await call("PUT", "/project", { milestoneBranchPattern: "stage/{id}" })).status).toBe(400);
    // 空・null は既定の形に戻る。キーを省けば独自の形が残る
    for (const value of ["", "  ", null]) {
      expect((await call("PUT", "/project", { milestoneBranchPattern: "release/{version}-{id}" })).body.milestoneBranchPattern).toBe("release/{version}-{id}");
      expect((await call("PUT", "/project", { description: "説明" })).body.milestoneBranchPattern).toBe("release/{version}-{id}");
      expect((await call("PUT", "/project", { milestoneBranchPattern: value })).body.milestoneBranchPattern, JSON.stringify(value)).toBe("stage/{version}");
    }
    expect((await call("PUT", "/project", { baseBranch: "", milestoneBranchPattern: null })).body).toMatchObject({ baseBranch: null, milestoneBranchPattern: "stage/{version}" });
  });

  it("マイルストーン: 重複と使用中の削除を拒み、要望には定義済みのものだけ付けられる", async () => {
    const { call, rid } = await setup();
    const dup = await call("PUT", "/project", { milestones: [{ id: "v1", version: "v1", title: "a" }, { id: "v1", version: "v2", title: "b" }] });
    expect(dup.status).toBe(400);
    expect((await call("PUT", "/project", { milestones: [{ id: "v1", version: "v1", title: "最初", due: "2026-11-30" }] })).status).toBe(200);
    const r = await call("PATCH", `/requests/${rid}`, { milestone: "v1", due: "2026-11-01", tags: ["ui"] });
    expect(r.body).toMatchObject({ milestone: "v1", due: "2026-11-01", tags: ["ui"] });
    expect((await call("PUT", "/project", { milestones: [] })).body.error).toContain("使用中のマイルストーン");
    expect((await call("PATCH", `/requests/${rid}`, { milestone: null, due: null })).body).not.toHaveProperty("milestone");
    expect((await call("PUT", "/project", { milestones: [] })).status).toBe(200);
    // 作成のときから期限・マイルストーン・タグを付けられる
    await call("PUT", "/project", { milestones: [{ id: "v2", version: "v2", title: "次" }] });
    const created = await call("POST", "/requests", { title: "最初から", milestone: "v2", due: "2026-12-01", tags: ["ui"] });
    expect(created.body).toMatchObject({ milestone: "v2", due: "2026-12-01", tags: ["ui"], status: "draft" });
    expect((await call("POST", "/requests", { title: "x", milestone: "nope" })).status).toBe(400);
  });

  it("マイルストーン: 版か名称が欠けた行が1つでもあれば 400 で、他の行も同時に送った設定も変えない", async () => {
    const { call } = await setup({ milestones: [{ id: "v1", version: "v1", title: "最初" }] });
    const before = (await call("GET", "/project")).body.project;
    const bad = [undefined, null, "", "  "];
    for (const id of ["v1", undefined])
      for (const key of ["version", "title"])
        for (const value of bad) {
          const row = { id, version: "v9", title: "次", [key]: value };
          const res = await call("PUT", "/project", { name: "変わらない", milestones: [{ id: "v1", version: "v1", title: "改名" }, ...(id ? [] : [row])].map((m) => (id && m.id === id ? row : m)) });
          expect(res.status, `${id} ${key}=${JSON.stringify(value)}`).toBe(400);
        }
    expect((await call("GET", "/project")).body.project).toEqual(before);
  });

  it("マイルストーン: 版を書いていない既存の 1.0.2 を 1.1.0 にしても、ID・要望・ノートの保存先・データの形は変わらない", async () => {
    // 以前の p3 が書いた形（版を書かない。ID がそのまま版）
    const { call, ctx, rid, dataDir } = await setup({ milestones: [{ id: "1.0.2", version: "1.0.2", title: "機能改善" }] });
    const yaml0 = await readFile(join(dataDir, "project.yaml"), "utf8");
    expect(yaml0).not.toContain("version:");
    expect((await call("PATCH", `/requests/${rid}`, { milestone: "1.0.2" })).body.milestone).toBe("1.0.2");
    expect((await call("PUT", "/release-notes/1.0.2", { body: "本文" })).status).toBe(200);
    const project = (await call("GET", "/project")).body;
    expect(project.project.milestones).toEqual([{ id: "1.0.2", version: "1.0.2", title: "機能改善" }]);

    const renamed = await call("PUT", "/project", { milestones: [{ id: "1.0.2", version: "1.1.0", title: "機能改善" }], milestonesVersion: project.milestonesVersion });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const yaml1 = await readFile(join(dataDir, "project.yaml"), "utf8");
    expect(yaml1).toContain("id: 1.0.2");
    expect(yaml1).toContain("version: 1.1.0");
    expect(yaml1.match(/dataFormat.*/)?.[0]).toBe(yaml0.match(/dataFormat.*/)?.[0]);
    expect(ctx.ws.requests.get(rid)?.milestone).toBe("1.0.2");
    expect(await readdir(join(dataDir, "release-notes"))).toContain("1.0.2.md");
    // 版で指す。改版の前の版は該当なし
    expect((await call("GET", "/release-notes/1.1.0")).body.note.body).toBe("本文");
    expect((await call("GET", "/release-notes/1.0.2")).status).toBe(404);
    expect((await call("PATCH", `/requests/${rid}`, { milestone: "1.0.2" })).status).toBe(400);
    expect((await call("GET", "/release-notes")).body.milestones.map((m: any) => [m.milestone, m.version])).toEqual([["1.0.2", "1.1.0"]]);
    // 古い照合の値・版の重複・新しい行（ID はサーバが振る）
    expect((await call("PUT", "/project", { milestones: [{ id: "1.0.2", version: "1.3.0", title: "古い" }], milestonesVersion: project.milestonesVersion })).status).toBe(409);
    const cur = (await call("GET", "/project")).body.project;
    expect((await call("PUT", "/project", { milestones: [...cur.milestones, { version: "1.1.0", title: "重複" }] })).status).toBe(400);
    const added = await call("PUT", "/project", { milestones: [...cur.milestones, { version: "1.2.0", title: "次" }] });
    expect(added.body.milestones[1]).toMatchObject({ id: expect.stringMatching(/^\d{6}-[0-9a-z]{5}$/), version: "1.2.0" });
  });

  it("タスクを完了にでき、以前の版の済み（checked）は入力にしても書かない", async () => {
    const { call, rid } = await setup();
    await call("POST", `/requests/${rid}/tasks`, { title: "A" });
    const done = await call("PATCH", `/requests/${rid}/tasks/T001`, { status: "done", checked: true });
    expect(done.status).toBe(200);
    expect(done.body.checkedAt).toBeUndefined();
    const list = await call("GET", "/requests");
    expect(list.body[0].tasks).toEqual([expect.objectContaining({ id: "T001", status: "done", doneAt: expect.any(String) })]);
  });

  it("消した機能の API（見直し候補・振り返り・前提・要求の出典・タスクの AI レビュー・品質の改善要望とテンプレート・差分の取り込み）は無い", async () => {
    const { call, rid, ctx } = await setup();
    await call("POST", `/requests/${rid}/tasks`, { title: "A" });
    const app = apiRoutes(ctx);
    for (const [method, path] of [
      ["GET", "/revisit"],
      ["GET", `/requests/${rid}/retrospective`],
      ["POST", `/requests/${rid}/premises`],
      ["POST", `/requests/${rid}/sources`],
      ["POST", `/requests/${rid}/tasks/T001/review-preview`],
      ["GET", `/requests/${rid}/tasks/T001/reviews`],
      ["POST", "/quality/improvements/preview"],
      ["GET", "/quality/templates/basic"],
      ["GET", `/requests/${rid}/tasks/T001/quality-diff`],
      ["POST", `/requests/${rid}/tasks/T001/quality-import`],
    ]) expect((await app.request(path, { method, ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" }) })).status, `${method} ${path}`).toBe(404);
    const detail = await call("GET", `/requests/${rid}`);
    expect(detail.body.review).toBeUndefined();
  });

  it("エンジンの状態を返す（テストの Mock）", async () => {
    const { call } = await setup();
    expect((await call("GET", "/engine")).body).toMatchObject({ name: "mock", ok: true });
  });

  it("Preflight を API から実行し、案を直してタスク化する", async () => {
    const { call, ctx } = await setup();
    const rid = (await call("POST", "/requests", { title: "Export", body: "- CSV\n- ボタン" })).body.id;
    const started = await call("POST", `/requests/${rid}/preflight`, { engine: "mock" });
    expect(started.status).toBe(202);
    await ctx.preflight.wait(rid, started.body.id);
    expect((await call("GET", `/requests/${rid}/preflight/${started.body.id}`)).body.status).toBe("completed");
    await call("PATCH", `/requests/${rid}/preflight/${started.body.id}/drafts/D2`, { include: false });
    const tasks = await call("POST", `/requests/${rid}/preflight/${started.body.id}/materialize`);
    expect(tasks.body.tasks.map((t: any) => [t.id, t.title])).toEqual([["T001", "CSV"]]);
    const detail = await call("GET", `/requests/${rid}`);
    expect(detail.body.request.status).toBe("active");
    expect(detail.body.tasks).toHaveLength(1);
    expect(detail.body.runs).toHaveLength(1);
  });
});

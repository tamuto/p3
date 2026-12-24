import { spawnSync } from "node:child_process";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evidenceFileContent } from "../packages/tasks/src/core/ops.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { archiveTask, createTask, updateTask } from "../packages/tasks/src/core/requestOps.ts";
import { inspectAttachment } from "../packages/tasks/src/core/store/attachments.ts";
import { NotFoundError } from "../packages/tasks/src/core/store/collection.ts";
import { RepoTargetError } from "../packages/tasks/src/core/workTargets.ts";
import { EvidenceFileError } from "../packages/tasks/src/features/requirements/shared/evidenceFiles.ts";
import { ATTACHMENT_FILE_LIMITS, EVIDENCE_FILE_FORMAT_LIST } from "../packages/tasks/src/shared/types.ts";
import { makeProject, newRequest, tempDir } from "./helpers.ts";
import { png } from "./imageFixture.ts";

/**
 * タスクの証拠のファイル: 足す・外す・原本の確かめ・件数と合計・基準の写し・完了と一緒の保存・アーカイブ（docs/architecture.md「証拠のファイル」）
 */

const actor = "ai:test";
const pdf = Buffer.from("%PDF-1.7\n%test\n");

async function setup() {
  const p = await makeProject();
  const req = await newRequest(p.ctx, { title: "要望", status: "active" });
  const { task } = await createTask(p.ctx, req.id, { title: "作業", criteria: ["一覧に出る", "保存できる"] }, actor);
  const files = (tid = task.id) => readdir(p.ctx.ws.evidenceFiles.dir(req.id, tid)).catch(() => [] as string[]);
  return { ...p, rid: req.id, tid: task.id, files };
}

describe("形式の確かめ（要望の添付と共通）", () => {
  it("証拠のファイルはテキスト（UTF-8・NUL なし）と PDF も受け付け、要望の添付は従来どおり画像と xlsx だけ", () => {
    const ok = (data: Buffer, name: string) => inspectAttachment(data, name, EVIDENCE_FILE_FORMAT_LIST).format;
    expect(ok(Buffer.from("﻿ok\n"), "a.log")).toBe("text");
    expect(ok(Buffer.from('{"a":'), "a.json")).toBe("text");
    expect(ok(pdf, "a.PDF")).toBe("pdf");
    expect(ok(png(), "a.png")).toBe("png");
    expect(() => ok(Buffer.from([0x61, 0x00]), "a.txt")).toThrow("NUL");
    expect(() => ok(Buffer.from([0xff, 0xfe, 0x41]), "a.csv")).toThrow("UTF-8");
    expect(() => ok(Buffer.from("x"), "a.pdf")).toThrow("PDF として読めません");
    expect(() => ok(Buffer.alloc(ATTACHMENT_FILE_LIMITS.textBytes + 1, 0x61), "a.txt")).toThrow("大きすぎます");
    expect(() => ok(Buffer.from("x"), "a.zip")).toThrow("テキスト（txt / log / json / csv / md）");
    expect(() => inspectAttachment(Buffer.from("x"), "a.txt")).toThrow("PNG / JPEG / xlsx");
  });
});

describe("足す・読む・外す", () => {
  it("基準の有無を問わず足せ、一覧・付けた人と日時を読み直せる。基準を直す・消しても付けたときの ID と文が残る", async () => {
    const { ctx, rid, tid } = await setup();
    const { task } = await updateTask(ctx, rid, tid, { files: { add: [{ data: png(), name: "/tmp/画面.png", description: "一覧", criterionId: "A1" }, { data: Buffer.from("ok"), name: "test.log" }] } }, { actor });
    const [a, b] = task.evidenceFiles!;
    expect(a).toMatchObject({ name: "画面.png", format: "png", description: "一覧", criterionId: "A1", criterionText: "一覧に出る", createdBy: actor, width: 640, height: 480 });
    expect(b).toMatchObject({ name: "test.log", format: "text", bytes: 2 });
    expect(b.criterionId).toBeUndefined();
    await updateTask(ctx, rid, tid, { acceptance: [{ op: "edit", id: "A1", text: "直した" }, { op: "remove", id: "A1" }] }, { actor });
    await ctx.ws.tasksOf(rid).reload(tid);
    expect(ctx.ws.tasksOf(rid).require(tid).evidenceFiles?.[0]).toMatchObject({ criterionId: "A1", criterionText: "一覧に出る" });
    expect((await evidenceFileContent(ctx, rid, tid, a.id)).data).toEqual(png());
    await updateTask(ctx, rid, tid, { files: { rm: [a.id] } }, { actor });
    await expect(evidenceFileContent(ctx, rid, tid, a.id)).rejects.toThrow(NotFoundError);
  });

  it("規則に合わないもの（形式・無い基準・件数・合計・無い ID・壊れた一覧）は理由を返し、一覧・原本・状態を変えない", async () => {
    const { ctx, rid, tid, files } = await setup();
    const rev = ctx.ws.tasksOf(rid).require(tid).rev;
    const bad: [Parameters<typeof updateTask>[3], string][] = [
      [{ files: { add: [{ data: Buffer.from("x"), name: "a.png" }] } }, "PNG / JPEG として読めません"],
      [{ status: "done", files: { add: [{ data: pdf, name: "ok.pdf" }, { data: Buffer.from("x"), name: "a.exe" }] } }, "置けるのは"],
      [{ status: "done", files: { add: [{ data: pdf, name: "ok.pdf", criterionId: "A9" }] } }, "受け入れ基準 A9 はありません"],
      [{ files: { add: Array.from({ length: ATTACHMENT_FILE_LIMITS.count + 1 }, (_, i) => ({ data: pdf, name: `${i}.pdf` })) } }, "20 件まで"],
      [{ files: { rm: ["E-20260101-000000-abcd"] } }, "はありません"],
    ];
    for (const [patch, want] of bad) await expect(updateTask(ctx, rid, tid, patch, { actor }), want).rejects.toThrow(want);
    const t = ctx.ws.tasksOf(rid).require(tid);
    expect([t.rev, t.status, t.evidenceFiles]).toEqual([rev, "todo", undefined]);
    expect((await files()).filter((n) => !n.startsWith("."))).toEqual([]);
    // 壊れた一覧: 足す・外すは断り、関係のない更新ではファイルの元の値のまま残す
    const path = ctx.ws.tasksOf(rid).path(tid);
    await writeFile(path, (await readFile(path, "utf8")).replace("rev:", "evidenceFiles: 壊れた\nrev:"));
    await ctx.ws.tasksOf(rid).reload(tid);
    await expect(updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor })).rejects.toThrow(EvidenceFileError);
    await updateTask(ctx, rid, tid, { title: "変えた" }, { actor });
    expect(await readFile(path, "utf8")).toContain("evidenceFiles: 壊れた");
  });

  it("完了と一緒に足せ、失敗したら状態も原本も残さない。完了の後に足す・外しても完了と完了日時は変わらない", async () => {
    const { ctx, rid, tid, files } = await setup();
    // 保存で失敗（rev の競合）しても、置いた原本は消す
    await expect(updateTask(ctx, rid, tid, { status: "done", files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor, expectedRev: 99 })).rejects.toThrow("rev conflict");
    expect((await files()).filter((n) => !n.startsWith("."))).toEqual([]);
    expect(ctx.ws.tasksOf(rid).require(tid).status).toBe("todo");
    const done = (await updateTask(ctx, rid, tid, { status: "done", files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor })).task;
    expect(done.evidenceFiles).toHaveLength(1);
    const later = (await updateTask(ctx, rid, tid, { files: { add: [{ data: Buffer.from("x"), name: "b.md" }], rm: [done.evidenceFiles![0].id] } }, { actor })).task;
    expect([later.status, later.doneAt, later.evidenceFiles?.map((f) => f.name)]).toEqual(["done", done.doneAt, ["b.md"]]);
    expect(await files()).toEqual([later.evidenceFiles![0].id]);
  });

  it("作業先・成果物の参照先が使えない・版が古いときは、今回の原本を残さず、前からの原本とタスクを変えない", async () => {
    const { ctx, rid, tid, files } = await setup();
    const kept = (await updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "前から.pdf" }] } }, { actor })).task.evidenceFiles![0];
    const path = ctx.ws.tasksOf(rid).path(tid);
    const saved = await readFile(path, "utf8");
    const add = [{ data: Buffer.from("今回"), name: "今回.txt" }];
    await expect(updateTask(ctx, rid, tid, { repo: "無い参照先", files: { add } }, { actor })).rejects.toThrow(RepoTargetError);
    await expect(updateTask(ctx, rid, tid, { repoOutputs: [{ repo: "無い参照先", output: "x" }], files: { add } }, { actor })).rejects.toThrow(RepoTargetError);
    await expect(updateTask(ctx, rid, tid, { files: { add } }, { actor, expectedRev: 1 })).rejects.toThrow("rev conflict");
    expect(await files()).toEqual([kept.id]);
    expect(await readFile(path, "utf8")).toBe(saved);
    expect((await evidenceFileContent(ctx, rid, tid, kept.id)).data).toEqual(pdf);
  });

  it("同じ更新で足した基準に付けられ、同じ更新で消す・直す基準は変えた後の内容で確かめる", async () => {
    const { ctx, rid, tid, files } = await setup();
    const add = (criterionId: string) => ({ add: [{ data: pdf, name: "a.pdf", criterionId }] });
    await updateTask(ctx, rid, tid, { acceptance: [{ op: "add", text: "後から足した" }], files: add("A3") }, { actor });
    await ctx.ws.tasksOf(rid).reload(tid);
    const t = ctx.ws.tasksOf(rid).require(tid);
    expect(t.evidenceFiles).toMatchObject([{ criterionId: "A3", criterionText: "後から足した" }]);
    expect(t.acceptanceCriteria?.find((c) => c.id === "A3")?.text).toBe("後から足した");
    expect((await evidenceFileContent(ctx, rid, tid, t.evidenceFiles![0].id)).data).toEqual(pdf);

    const edited = (await updateTask(ctx, rid, tid, { acceptance: [{ op: "edit", id: "A2", text: "直した文" }], files: add("A2") }, { actor })).task;
    expect(edited.evidenceFiles?.[1]).toMatchObject({ criterionId: "A2", criterionText: "直した文" });

    const path = ctx.ws.tasksOf(rid).path(tid);
    const [saved, before] = [await readFile(path, "utf8"), (await files()).sort()];
    await expect(updateTask(ctx, rid, tid, { acceptance: [{ op: "remove", id: "A1" }], files: add("A1") }, { actor })).rejects.toThrow("受け入れ基準 A1 はありません");
    expect(await readFile(path, "utf8")).toBe(saved);
    expect((await files()).sort()).toEqual(before);
  });

  it("順に足しても件数の上限を超えず、一覧と取り出せる原本が合う", async () => {
    const { ctx, rid, tid, files } = await setup();
    const add = (i: number) => updateTask(ctx, rid, tid, { files: { add: Array.from({ length: 5 }, (_, j) => ({ data: Buffer.from(`${i}-${j}`), name: `${i}-${j}.txt` })) } }, { actor });
    for (const i of [0, 1, 2, 3]) await add(i);
    await expect(add(4)).rejects.toThrow("件までです");
    await ctx.ws.tasksOf(rid).reload(tid);
    const list = ctx.ws.tasksOf(rid).require(tid).evidenceFiles!;
    expect(list).toHaveLength(20);
    expect((await files()).sort()).toEqual(list.map((f) => f.id).sort());
    for (const f of list) expect((await evidenceFileContent(ctx, rid, tid, f.id)).data.toString()).toBe(f.name.slice(0, -4));
  });

  it("差し替えた原本を断る", async () => {
    const { ctx, rid, tid } = await setup();
    const f = (await updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor })).task.evidenceFiles![0];
    await writeFile(join(ctx.ws.evidenceFiles.dir(rid, tid), f.id, "file.pdf"), Buffer.from("%PDF-changed"));
    await expect(evidenceFileContent(ctx, rid, tid, f.id)).rejects.toThrow("変わっています");
  });
});

describe("アーカイブ", () => {
  it("原本も一緒に移り、アーカイブの側から読める。移す途中で止まって通常の側に残った原本も読める", async () => {
    const { ctx, rid, tid, files } = await setup();
    const f = (await updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor })).task.evidenceFiles![0];
    await archiveTask(ctx, rid, tid);
    expect(await files()).toEqual([]);
    expect((await evidenceFileContent(ctx, rid, tid, f.id, true)).data).toEqual(pdf);
    await expect(evidenceFileContent(ctx, rid, tid, f.id)).rejects.toThrow(NotFoundError);
    // 途中で止まった（タスクのファイルだけ移った）ときを作る
    await rename(ctx.ws.evidenceFiles.dir(rid, tid, true), ctx.ws.evidenceFiles.dir(rid, tid));
    expect((await evidenceFileContent(ctx, rid, tid, f.id, true)).data).toEqual(pdf);
  });

  it("原本を移せなければタスクも戻す", async () => {
    const { ctx, rid, tid } = await setup();
    await updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor });
    // 移す先に同じ名前のファイルがある → 断って何も移さない
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(ctx.ws.evidenceFiles.dir(rid, tid, true), "x"), { recursive: true });
    await expect(archiveTask(ctx, rid, tid)).rejects.toThrow("既にアーカイブにあります");
    expect(ctx.ws.tasksOf(rid).get(tid)).toBeDefined();
  });
});

describe("要望の添付との分離", () => {
  it("Preflight に固定するのは要望の添付だけで、証拠のファイルは入らない", async () => {
    const { ctx, rid, tid } = await setup();
    await updateTask(ctx, rid, tid, { files: { add: [{ data: png(), name: "証拠.png" }] } }, { actor });
    const a = await ctx.ws.attachments.add(rid, { data: png(), name: "今の画面.png" });
    const { tempDir } = await import("./helpers.ts");
    const fixed = await ctx.ws.attachments.snapshot(rid, tempDir());
    expect(fixed.map((f) => [f.id, f.format, f.path])).toEqual([[a.id, "png", `ui/current/${a.id}.png`]]);
  });
});

describe("CLI（evidence-file と move --attach-evidence）", () => {
  const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));
  const p3 = (dataDir: string, args: string[], cwd: string) => {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: tempDir("p3-config-"), P3_ACTOR: "ai:test" };
    const r = spawnSync(process.execPath, [BIN, "--dir", dataDir, ...args], { encoding: "utf8", env, cwd });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  it("足す（基準あり・なし）・一覧・書き出し・外す。完了の後に足しても状態と完了日時は変わらない", async () => {
    const { dataDir, rid, tid } = await setup();
    const dir = tempDir();
    await writeFile(join(dir, "画面.png"), png());
    await writeFile(join(dir, "run.log"), "ok\n");
    expect(p3(dataDir, ["move", tid, "done", "--req", rid, "--record", "記録", "--json"], dir).code).toBe(0);
    const doneAt = p3(dataDir, ["show", `${rid}/${tid}`, "--json"], dir).json().item.doneAt;
    const add = p3(dataDir, ["evidence-file", `${rid}/${tid}`, "add", "画面.png", "--criterion", "A1", "--description", "一覧", "--json"], dir);
    expect(add.code, add.err).toBe(0);
    const [f] = add.json().added;
    expect(f).toMatchObject({ name: "画面.png", criterionId: "A1", criterionText: "一覧に出る", description: "一覧", createdBy: "ai:test" });
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "add", "run.log", "--json"], dir).json().added[0].criterionId).toBeUndefined();
    const ls = p3(dataDir, ["evidence-file", `${rid}/${tid}`, "--json"], dir).json();
    expect(ls.items.map((x: { name: string }) => x.name)).toEqual(["画面.png", "run.log"]);
    const show = p3(dataDir, ["show", `${rid}/${tid}`, "--json"], dir).json().item;
    expect([show.status, show.doneAt]).toEqual(["done", doneAt]);
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "get", f.id, "--out", "out.png"], dir).code).toBe(0);
    expect(await readFile(join(dir, "out.png"))).toEqual(png());
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "get", f.id, "--out", "out.png"], dir).err).toContain("既にあります");
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "rm", f.id], dir).code).toBe(0);
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "get", f.id], dir).code).toBe(2);
  });

  it("move done と一緒に付け、文の証拠と併用できる。だめなファイルがあれば状態も証拠も保存しない。形式・上限の誤りは理由と使える種類を出す", async () => {
    const { dataDir, rid, tid, files } = await setup();
    const dir = tempDir();
    await writeFile(join(dir, "a.pdf"), pdf);
    await writeFile(join(dir, "a.exe"), "x");
    const bad = p3(dataDir, ["move", tid, "done", "--req", rid, "--record", "記録", "--evidence", "A1=met:見た", "--attach-evidence", "A1=a.pdf", "--attach-evidence", "a.exe"], dir);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("テキスト（txt / log / json / csv / md）");
    const t = p3(dataDir, ["show", `${rid}/${tid}`, "--json"], dir).json().item;
    expect([t.status, t.acceptanceEvidence, t.evidenceFiles]).toEqual(["todo", undefined, undefined]);
    expect((await files()).filter((n) => !n.startsWith("."))).toEqual([]);
    const ok = p3(dataDir, ["move", tid, "done", "--req", rid, "--record", "記録", "--evidence", "A1=met:見た", "--attach-evidence", "A1=a.pdf", "--json"], dir);
    expect(ok.code, ok.err).toBe(0);
    expect(ok.json()).toMatchObject({ status: "done", acceptanceEvidence: [{ criterionId: "A1" }], evidenceFiles: [{ name: "a.pdf", criterionId: "A1" }] });
    await writeFile(join(dir, "big.txt"), Buffer.alloc(ATTACHMENT_FILE_LIMITS.textBytes + 1, 0x61));
    const big = p3(dataDir, ["evidence-file", `${rid}/${tid}`, "add", "big.txt"], dir);
    expect([big.code, big.err.includes(`上限 ${ATTACHMENT_FILE_LIMITS.textBytes} バイト`)]).toEqual([1, true]);
  });

  it("アーカイブしたタスクは --archived で一覧と書き出しだけができる", async () => {
    const { ctx, dataDir, rid, tid } = await setup();
    const f = (await updateTask(ctx, rid, tid, { files: { add: [{ data: pdf, name: "a.pdf" }] } }, { actor })).task.evidenceFiles![0];
    await archiveTask(ctx, rid, tid);
    const dir = tempDir();
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "get", f.id], dir).code).toBe(2);
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "--archived", "--json"], dir).json().items).toHaveLength(1);
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "get", f.id, "--archived"], dir).code).toBe(0);
    expect(await readFile(join(dir, "a.pdf"))).toEqual(pdf);
    expect(p3(dataDir, ["evidence-file", `${rid}/${tid}`, "rm", f.id, "--archived"], dir).err).toContain("読むだけ");
  });
});

describe("API", () => {
  it("足す（multipart）・原本（画像は表示、ほかはダウンロード）・外す・アーカイブの原本。別のタスクの ID や規則外は断る", async () => {
    const { ctx, rid, tid } = await setup();
    const app = apiRoutes(ctx);
    const other = (await createTask(ctx, rid, { title: "別" }, actor)).task.id;
    const post = (file: File, fields: Record<string, string> = {}, t = tid) => {
      const form = new FormData();
      form.append("file", file);
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      return app.request(`/requests/${rid}/tasks/${t}/files`, { method: "POST", body: form, headers: { "x-p3-actor": "human:web" } });
    };
    const res = await post(new File([new Uint8Array(png())], "画面.png"), { criterionId: "A1", description: "一覧" });
    expect(res.status).toBe(201);
    const img = ((await res.json()) as { evidenceFiles: { id: string; createdBy: string }[] }).evidenceFiles[0];
    expect(img.createdBy).toBe("human:web");
    const log = ((await (await post(new File(["ok"], "a.log"))).json()) as { evidenceFiles: { id: string }[] }).evidenceFiles[1];
    const got = await app.request(`/requests/${rid}/tasks/${tid}/files/${img.id}`);
    expect([got.status, got.headers.get("content-type"), got.headers.get("content-disposition")?.startsWith("inline")]).toEqual([200, "image/png", true]);
    const txt = await app.request(`/requests/${rid}/tasks/${tid}/files/${log.id}`);
    expect([txt.headers.get("content-disposition")?.startsWith("attachment"), await txt.text()]).toEqual([true, "ok"]);
    // 別のタスクの一覧には無い ID・規則外のファイル・無い基準
    expect((await app.request(`/requests/${rid}/tasks/${other}/files/${img.id}`)).status).toBe(404);
    const bad = await post(new File(["x"], "a.exe"));
    expect([bad.status, ((await bad.json()) as { code: string }).code]).toEqual([400, "evidence_file_invalid"]);
    expect((await post(new File(["x"], "a.txt"), { criterionId: "A9" })).status).toBe(400);
    const del = await app.request(`/requests/${rid}/tasks/${tid}/files/${log.id}`, { method: "DELETE" });
    expect(((await del.json()) as { evidenceFiles: unknown[] }).evidenceFiles).toHaveLength(1);
    await archiveTask(ctx, rid, tid);
    expect((await app.request(`/requests/${rid}/archived-tasks/${tid}/files/${img.id}`)).status).toBe(200);
    expect((await app.request(`/requests/${rid}/tasks/${tid}/files/${img.id}`)).status).toBe(404);
  });
});

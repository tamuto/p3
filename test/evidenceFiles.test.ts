import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evidenceFileContent } from "../packages/tasks/src/core/ops.ts";
import { archiveTask, createTask, updateTask } from "../packages/tasks/src/core/requestOps.ts";
import { inspectAttachment } from "../packages/tasks/src/core/store/attachments.ts";
import { NotFoundError } from "../packages/tasks/src/core/store/collection.ts";
import { EvidenceFileError } from "../packages/tasks/src/features/requirements/shared/evidenceFiles.ts";
import { ATTACHMENT_FILE_LIMITS, EVIDENCE_FILE_FORMAT_LIST } from "../packages/tasks/src/shared/types.ts";
import { makeProject, newRequest } from "./helpers.ts";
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

  it("同時に足しても件数の上限を超えず、一覧と取り出せる原本が合う", async () => {
    const { ctx, rid, tid, files } = await setup();
    const add = (i: number) => updateTask(ctx, rid, tid, { files: { add: Array.from({ length: 5 }, (_, j) => ({ data: Buffer.from(`${i}-${j}`), name: `${i}-${j}.txt` })) } }, { actor });
    const results = await Promise.allSettled([0, 1, 2, 3, 4].map(add));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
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

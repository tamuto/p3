import { newRequestId } from "@infodb/p3-shared/node/fsutil.ts";
import { MILESTONE_VERSION } from "../../shared/milestoneOrder.ts";
import { apiError } from "../../core/errorOutcome.ts";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { normalizeTaskId } from "../../shared/refs.ts";
import { REQUEST_STATUSES, type Request, type ServerEvent, type Task, TASK_STATUSES, type FileFormat } from "../../shared/types.ts";
import type { P3Context } from "../../core/context.ts";
import { evidenceFileContent, listTasks, progress, resolve } from "../../core/ops.ts";
import { EvidenceFileError } from "../../features/requirements/shared/evidenceFiles.ts";
import { ConflictError, NotFoundError } from "../../core/store/collection.ts";
import { ACCEPTANCE_RESULTS, acceptanceStatus, type EvidenceBasis } from "../../features/requirements/shared/acceptance.ts";
import { requestRequirementView } from "../../features/requirements/shared/clarify.ts";
import type { QualityOp } from "../../features/quality/shared/quality.ts";
import { qualityState, updateQuality } from "../../features/quality/core/quality.ts";
import { ATTACHMENT_LIMITS, ATTACHMENT_TYPES, AttachmentError, safeFileName } from "../../core/store/attachments.ts";
import { bodyLimit } from "hono/body-limit";
import { getArchivedTask, listArchivedTasks } from "../../core/store/archivedTasks.ts";
import { completionCheckOf, hierarchyNow, resolvedIssue } from "../../core/requestStatus.ts";
import { hierarchyView } from "../../core/hierarchy.ts";
import { chatgptRoutes } from "./chatgptRoutes.ts";
import { userThemeRoutes, userThemeScriptRoute } from "../../features/settings/server/userThemeRoutes.ts";
import { AI_MANIFEST } from "./manifest.ts";
import { repoRoutes } from "../../features/settings/server/repoRoutes.ts";
import { releaseNoteRoutes } from "../../features/releaseNotes/server/releaseNoteRoutes.ts";
import { milestoneReviewRoutes } from "../../features/milestoneReview/server/milestoneReviewRoutes.ts";
import { archiveTask, checkMilestoneRemoval, createRequest, createTask, orderChildren, updateRequest, updateTask, saveClarifyAnswer } from "../../core/requestOps.ts";
import { CancelRefusedError, PulseInputError } from "../../core/preflight/service.ts";

/**
 * ブラウザ用のローカル API。AI や人の操作は CLI（ファイルを直接読み書き）が主で、ここは画面のため。
 *
 *   /requests                              要望（進捗つき）
 *   /requests/:rid                         要望の詳細
 *   /requests/:rid/tasks[/:tid]            要望のタスク
 *   /requests/:rid/archived-tasks[/:tid]   アーカイブしたタスク（読むだけ）
 *   /requests/:rid/preflight[/:run]        Preflight
 *   /requests/:rid/notes                   Preflight へのメモ
 *   /release-notes[/:mid]                  マイルストーンのリリースノート（releaseNoteRoutes.ts）
 *   /milestones/:mid/review[s...]          マイルストーンレビュー（milestoneReviewRoutes.ts）
 */

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const taskInput = z.object({
  title: z.string().min(1),
  /** 作業先（参照先の名前）。null は作業先なし */
  repo: z.string().nullable().optional(),
  repoOutputs: z.array(z.object({ repo: z.string().min(1), output: z.string().min(1) })).optional(),
  status: z.enum(TASK_STATUSES).optional(),
  labels: z.array(z.string()).optional(),
  areas: z.array(z.string()).optional(),
  outputs: z.array(z.string()).optional(),
  body: z.string().optional(),
  /** 変更の記録（Markdown。完了にするときに書く） */
  record: z.string().nullable().optional(),
});
/** 受け入れ基準・証拠への操作（規則は shared/acceptance.ts。CLI の criteria / evidence と同じ） */
const acceptanceOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), text: z.string() }),
  z.object({ op: z.literal("edit"), id: z.string(), text: z.string() }),
  z.object({ op: z.literal("remove"), id: z.string() }),
  z.object({ op: z.literal("order"), ids: z.array(z.string()) }),
  // basis（根拠）の形と組み合わせは shared/acceptance.ts の cleanBasis・basisMismatch が確かめる（規則を2か所に書かない）
  z.object({ op: z.literal("record"), id: z.string(), result: z.enum(ACCEPTANCE_RESULTS), evidence: z.string().default(""), basis: z.custom<EvidenceBasis>((v) => v !== null && typeof v === "object").optional() }),
  z.object({ op: z.literal("unrecord"), id: z.string() }),
]);
/** 品質基準の操作（規則は shared/quality.ts。CLI の p3 quality と同じ） */
const qualityInput = z.object({ text: z.string(), repos: z.array(z.string()).optional(), how: z.string().optional() });
const qualityOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), standard: qualityInput }),
  z.object({
    op: z.literal("replace"),
    standards: z.array(qualityInput.extend({ id: z.string().optional() })).max(200),
    base: z.array(qualityInput.extend({ id: z.string() })).max(200).optional(),
  }),
  z.object({ op: z.literal("edit"), id: z.string(), standard: qualityInput.partial() }),
  z.object({ op: z.literal("remove"), id: z.string() }),
]);
/** 作るとき: 受け入れ基準は文の並び（ID は p3 が振る） */
const taskCreate = taskInput.extend({ criteria: z.array(z.string()).optional() });
/** acceptance: 基準・証拠への操作（順に当て、1つでも合わなければ何も書かない） */
/** 停止の操作（規則は shared/taskBlock.ts。CLI の block / unblock と同じ。日時・履歴は受け付けない） */
const blockOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set"), reason: z.string(), decision: z.string().optional() }),
  z.object({ op: z.literal("clear"), resolution: z.string() }),
]);
const taskPatch = taskInput
  .partial()
  .extend({ rev: z.number().int().optional(), acceptance: z.array(acceptanceOp).optional(), blockOp: blockOp.optional() });
const requestInput = z.object({
  title: z.string().min(1),
  body: z.string().optional(),
  areas: z.array(z.string()).optional(),
  due: date.nullish(),
  milestone: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  /** 親の要望 ID（子の要望にする。PATCH の null は親を外す） */
  parent: z.string().nullish(),
});
const requestPatch = requestInput
  .partial()
  .extend({ status: z.enum(REQUEST_STATUSES as [string, ...string[]]).optional(), rev: z.number().int().optional() });
/** 子の表示順: 直下の子の ID を全部、上から順に */
const childOrderInput = z.object({ children: z.array(z.string().min(1)), rev: z.number().int().optional() });
const projectPatch = z
  .object({
    name: z.string().min(1),
    description: z.string(),
    milestones: z.array(
      z.object({
        /** 既にある行の ID（照合に使う。新しい行は省き、サーバが振る） */
        id: z.string().min(1).optional(),
        /** 人が見て指定する版（重複は保存の側で断る）。省くと、既にある行は今の版（無ければ id）のまま */
        version: z.string().regex(MILESTONE_VERSION, "マイルストーンの版は英数字と . _ -").optional(),
        title: z.string().min(1),
        due: date.optional(),
        done: z.boolean().optional(),
        // 目的・予定機能（キーを省くと今の値を残す。null・空で消す）。件数・文字数・空・重複の規則は保存の側（shared/milestoneGoals.ts）
        purpose: z.string().nullish().transform((v) => (v === null ? "" : v)),
        goals: z
          .array(z.object({ id: z.string(), text: z.string() }))
          .nullish()
          .transform((v) => (v === null ? [] : v)),
      }),
    ),
    branchPattern: z.string().includes("{id}"),
    // 空・null で外す。使える名前かは保存の側（shared/branchRules.ts）
    baseBranch: z.string().nullable().transform((v) => v?.trim() || null),
    milestoneBranchPattern: z.string().nullable().transform((v) => v?.trim() || null),
    preflight: z.object({ instructions: z.string().optional() }),
    /** 編集を始めたときのマイルストーンの版（GET /api/project の milestonesVersion）。違えば 409 milestones_conflict */
    milestonesVersion: z.string(),
  })
  .partial()
  .superRefine((p, ctx) => {
    const ids = p.milestones?.flatMap((x) => (x.id ? [x.id] : [])) ?? [];
    const dup = ids.find((x, i) => ids.indexOf(x) !== i);
    if (dup) ctx.addIssue({ code: "custom", message: `マイルストーンの id が重複しています: ${dup}` });
    if (p.milestones?.some((x) => !x.id && !x.version)) ctx.addIssue({ code: "custom", message: "新しいマイルストーンには版（version）が要ります" });
  });

/** null は「項目を消す」意味。frontmatter から外すため undefined に変換 */
const unnull = <T extends object>(o: T) =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === null ? undefined : v])) as {
    [K in keyof T]: Exclude<T[K], null>;
  };

/** 誰が変更したか */
const actorOf = (c: Context) => c.req.header("x-p3-actor") ?? "human:web";

/** 楽観ロック: body.rev か If-Match ヘッダ */
const expectedRev = (c: Context, body: { rev?: number }) => body.rev ?? (c.req.header("if-match") ? Number(c.req.header("if-match")) : undefined);

/** 原本を返す。画像のほかは必ずダウンロードにし、画像も中身を推測させない */
function download(c: Context, data: Buffer, format: FileFormat, name: string) {
  const file = safeFileName(name, format);
  return c.body(new Uint8Array(data), 200, {
    "Content-Type": ATTACHMENT_TYPES[format],
    "Content-Disposition": `${format === "png" || format === "jpeg" ? "inline" : "attachment"}; filename="${file.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Cache-Control": "private, no-cache",
  });
}

/**
 * notify: プロジェクトに属さない変更（ChatGPT の接続・テーマ）の知らせ方。省くとこのプロジェクトの画面へだけ流す
 * （プロジェクトを跨ぐ serve では開いている全プロジェクトへ）
 */
export function apiRoutes(ctx: P3Context, opts: { notify?: (kind: "user" | "chatgpt") => void } = {}) {
  const { ws, preflight } = ctx;
  const notify = opts.notify ?? ((kind: "user" | "chatgpt") => ws.emit({ type: "changed", kind }));
  const app = new Hono();

  // エラーの状態と code は core/errorOutcome.ts の表（CLI の終了コードと同じ所）。版の競合は今の値（要望・タスク）を添える
  app.onError((err, c) => {
    if (err instanceof ConflictError) {
      const current = err.id.includes("/") ? ws.task(err.id) : c.req.param("tid") ? ws.tasksOf(c.req.param("rid")!).get(err.id) : ws.requests.get(err.id);
      return c.json({ error: err.message, code: "rev_conflict", current }, 409);
    }
    if (err instanceof z.ZodError) return c.json({ error: "invalid input", issues: err.issues }, 400);
    const r = apiError(err);
    if (r) return c.json(r.body, r.status);
    console.error(err);
    return c.json({ error: err.message }, 400);
  });

  /** パスの要望 ID（存在しなければ 404） */
  const rid = (c: Context) => ws.requests.require(c.req.param("rid")!).id;
  /** パスのタスク ID（T3 / 3 も可） */
  const tid = (c: Context) => normalizeTaskId(c.req.param("tid")!) ?? c.req.param("tid")!;

  // --- meta ---------------------------------------------------------------
  app.get("/project", (c) =>
    c.json({
      project: ws.project,
      milestonesVersion: ws.milestonesVersion,
      dataDir: ws.dataDir,
      engines: preflight.availableEngines(),
      defaultEngine: preflight.defaultEngine,
      errors: ws.errors(),
    }),
  );
  app.put("/project", async (c) => {
    const { milestonesVersion, milestones: rows, ...patch } = projectPatch.parse(await c.req.json());
    // 使っている要望・リリースノートのあるマイルストーンは消さない（CLI の milestone rm と同じ規則）
    if (rows) await checkMilestoneRemoval(ctx, rows.flatMap((m) => (m.id ? [m.id] : [])));
    // 新しい行（id なし）には ID を振る。人には版だけを見せる
    const now = (id?: string) => ws.project.milestones.find((x) => x.id === id);
    const milestones = rows?.map((m) => ({
      ...(Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as typeof m),
      id: m.id ?? newRequestId(),
      version: m.version ?? now(m.id)?.version ?? m.id!,
    }));
    return c.json(await ws.saveProject({ ...patch, ...(milestones ? { milestones } : {}) }, { milestonesVersion }));
  });
  app.get("/ai/manifest", (c) => c.json(AI_MANIFEST));
  /** 参照先（設定画面。このマシンのパスはローカルの画面からだけ） */
  app.route("/repos", repoRoutes(ctx));
  /** データのフォルダを全部読み直す（ファイル監視に頼らない取り込み）。終わったら変更通知 kind: "reload" */
  app.post("/reload", async (c) => c.json(await ws.reloadAll()));
  /** Preflight のエンジンが使えるか（Codex なら Docker・認証・イメージを確かめる） */
  app.get("/engine", async (c) => c.json(await preflight.engineStatus()));
  if (ctx.chatgpt) app.route("/chatgpt", chatgptRoutes(ctx.chatgpt, { changed: () => notify("chatgpt"), engine: () => preflight.engineStatus() }));
  /** 個人設定のテーマ（このマシンのすべてのプロジェクトで共通。ほかの個人設定は扱わない） */
  app.route("/user-theme", userThemeRoutes(() => notify("user")));
  /** 最初の描画の前に読むスクリプト（index.html の先頭）。テーマだけを埋め込み、キャッシュさせない */
  app.route("/user-theme.js", userThemeScriptRoute());

  /** マイルストーンのリリースノート（材料・保存・出力・要約の生成） */
  app.route("/", releaseNoteRoutes(ctx));
  app.route("/", milestoneReviewRoutes(ctx));

  // --- requests -------------------------------------------------------------
  app.get("/requests", (c) => {
    // ?parent=<ID>: 直下の子だけを、親の表示順（子の一覧・詳細と同じ）で。省くと更新の新しい順
    const parent = c.req.query("parent");
    const all = progress(ctx);
    if (parent === undefined) return c.json(all);
    const rows = new Map(all.map((p) => [p.request.id, p]));
    return c.json(hierarchyNow(ws).children(parent).flatMap((r) => rows.get(r.id) ?? []));
  });
  app.post("/requests", async (c) => {
    const b = unnull(requestInput.parse(await c.req.json()));
    return c.json(await createRequest(ctx, b, actorOf(c)), 201);
  });
  app.get("/requests/:rid", async (c) => {
    const id = rid(c);
    return c.json({
      request: ws.requests.get(id),
      // 確認事項への回答（shared/clarify.ts）
      requirement: requestRequirementView(ws.requests.require(id), await preflight.staleAnswers(id)),
      tasks: ws.tasksOf(id).list(),
      runs: await Promise.all((await preflight.list(id)).map((r) => preflight.withInputMatch(id, r))),
      // 対応済なのに未完了のタスクがある（外部の直接編集など）
      issue: resolvedIssue(ws, ws.requests.require(id)) ?? null,
      // 親子（parent・ancestors・children・hierarchyIssues）と、対応済にできるか（blocker・見送りで対象外の子 excluded）
      ...(await hierarchyView(ws, id)),
      completion: completionCheckOf(ws, hierarchyNow(ws), id),
    });
  });
  app.patch("/requests/:rid", async (c) => {
    const { rev, ...patch } = requestPatch.parse(await c.req.json());
    return c.json(await updateRequest(ctx, rid(c), unnull(patch) as Partial<Request>, { expectedRev: expectedRev(c, { rev }), actor: actorOf(c) }));
  });

  /** Preflight の確認事項に回答する（CLI の p3 answer と同じ）。answer: null で回答を消す。回答は要望に残し、過去の run は書き換えない。再評価は別に明示して始める */
  app.post("/requests/:rid/answers", async (c) => {
    const b = z
      .object({
        run: z.string(),
        question: z.string(),
        answer: z.string().nullable(),
        by: z.string().optional(),
        on: z.string().optional(),
        rev: z.number().int().optional(),
      })
      .parse(await c.req.json());
    const id = rid(c);
    const run = await preflight.get(id, b.run);
    if (!run) throw new NotFoundError(b.run);
    const q = run.assessment?.clarifications?.find((x) => x.id === b.question);
    if (!q) return c.json({ error: `${b.run} に確認事項 ${b.question} はありません`, code: "requirement_invalid" }, 400);
    const input = b.answer === null ? null : { answer: b.answer, by: b.by, on: b.on };
    const r = await saveClarifyAnswer(ctx, id, b.run, q, input, { expectedRev: expectedRev(c, b), actor: actorOf(c) });
    return c.json({ request: r.request, answer: r.answer ?? null, requirement: requestRequirementView(r.request, await preflight.staleAnswers(id)) });
  });

  /** 子の表示順（直下の子を全部、上から順に。CLI の request order と同じ操作） */
  app.put("/requests/:rid/child-order", async (c) => {
    const { children, rev } = childOrderInput.parse(await c.req.json());
    const id = rid(c);
    const r = await orderChildren(ctx, id, children, { expectedRev: expectedRev(c, { rev }), actor: actorOf(c) });
    return c.json({ request: r, children: hierarchyNow(ws).children(id).map((k) => k.id) });
  });

  // --- 品質基準（project.yaml の quality。core/quality.ts） ----------------------------
  app.get("/quality", (c) => c.json({ quality: qualityState(ws) }));
  app.post("/quality", async (c) => {
    const { ops } = z.object({ ops: z.array(qualityOp).min(1).max(200) }).parse(await c.req.json());
    return c.json({ quality: await updateQuality(ws, ops as QualityOp[]) });
  });

  // --- tasks（要望の中） --------------------------------------------------------
  app.get("/requests/:rid/tasks", (c) => {
    const { status, area, q, blocked } = c.req.query();
    return c.json(listTasks(ctx, { request: rid(c), status: status?.split(","), area, q, blocked: blocked === "true" }));
  });
  app.post("/requests/:rid/tasks", async (c) => {
    const raw = taskCreate.parse(await c.req.json());
    const { repo, ...b } = unnull(raw);
    // 作業先は null（作業先なし）を残す。書かなければ既定（requestOps.createTask）
    const input = { ...b, ...("repo" in raw ? { repo: raw.repo ?? null } : {}) } as Partial<Task> & { title: string };
    const { task, reopened, reopenedAncestors, warnings, observationSkipped } = await createTask(ctx, rid(c), input, actorOf(c));
    return c.json({ ...task, ...(reopened ? { reopened } : {}), ...(reopenedAncestors ? { reopenedAncestors } : {}), ...(warnings.length ? { warnings } : {}), ...(observationSkipped ? { observationSkipped } : {}) }, 201);
  });
  app.get("/requests/:rid/tasks/:tid", (c) => {
    const task = ws.tasksOf(rid(c)).require(tid(c));
    return c.json({ task, acceptance: acceptanceStatus(task) ?? null });
  });
  app.patch("/requests/:rid/tasks/:tid", async (c) => {
    const { rev, acceptance, blockOp: bop, ...patch } = taskPatch.parse(await c.req.json());
    const next = {
      ...(bop ? { blockOp: bop } : {}),
      ...(unnull(patch) as Partial<Task>),
      ...("repo" in patch ? { repo: patch.repo ?? null } : {}),
      ...(acceptance?.length ? { acceptance } : {}),
    };
    // 完了済の祖先の下に未完了ができたら警告を添える（操作は続ける）。手戻りの履歴が壊れていて足せなかったら reworkSkipped（状態は変えた）。
    // 観測のシステムの項目に記録できなかったら observationSkipped
    const { task, warnings, reopened, reopenedAncestors, reworkSkipped, observationSkipped } = await updateTask(ctx, rid(c), tid(c), next, { expectedRev: expectedRev(c, { rev }), actor: actorOf(c) });
    return c.json({
      ...task,
      ...(warnings.length ? { warnings } : {}),
      ...(reopened ? { reopened } : {}),
      ...(reopenedAncestors ? { reopenedAncestors } : {}),
      ...(reworkSkipped ? { reworkSkipped } : {}),
      ...(observationSkipped ? { observationSkipped } : {}),
    });
  });
  app.delete("/requests/:rid/tasks/:tid", async (c) => {
    await archiveTask(ctx, rid(c), tid(c));
    return c.json({ ok: true });
  });

  // --- アーカイブしたタスク（読むだけ。通常のタスクの道はアーカイブを探さない） ------------------------
  app.get("/requests/:rid/archived-tasks", async (c) => c.json(await listArchivedTasks(ws, c.req.param("rid"))));
  app.get("/requests/:rid/archived-tasks/:tid", async (c) => c.json({ task: await getArchivedTask(ws, c.req.param("rid"), tid(c)) }));

  // --- タスクの証拠のファイル（一覧はタスクの evidenceFiles。足す・外すは updateTask。原本は一覧にある ID だけ） ------------------------
  app.post("/requests/:rid/tasks/:tid/files", bodyLimit({ maxSize: ATTACHMENT_LIMITS.xlsxBytes + 1024 * 1024, onError: (c) => c.json({ error: "大きすぎます" }, 413) }), async (c) => {
    const form = await c.req.parseBody();
    const file = form.file;
    if (!(file instanceof File)) return c.json({ error: "file（ファイル）を付けてください" }, 400);
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
    const add = [{ data: Buffer.from(await file.arrayBuffer()), name: file.name, description: text(form.description), criterionId: text(form.criterionId) }];
    const { task } = await updateTask(ctx, rid(c), tid(c), { files: { add } }, { actor: actorOf(c) });
    return c.json(task, 201);
  });
  const evidenceFile = (archived: boolean) => async (c: Context) => {
    const { file, data } = await evidenceFileContent(ctx, rid(c), tid(c), c.req.param("fid") ?? "", archived).catch((e) => {
      throw e instanceof EvidenceFileError ? new NotFoundError(e.message) : e;
    });
    return download(c, data, file.format, file.name);
  };
  app.get("/requests/:rid/tasks/:tid/files/:fid", evidenceFile(false));
  app.get("/requests/:rid/archived-tasks/:tid/files/:fid", evidenceFile(true));
  app.delete("/requests/:rid/tasks/:tid/files/:fid", async (c) => {
    const { task } = await updateTask(ctx, rid(c), tid(c), { files: { rm: [c.req.param("fid")] } }, { actor: actorOf(c) });
    return c.json(task);
  });

  // --- preflight ----------------------------------------------------------
  app.post("/requests/:rid/preflight", async (c) => {
    const body = z
      .object({ engine: z.enum(["codex", "mock"]).optional(), note: z.string().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const id = rid(c);
    const actor = actorOf(c);
    // タスク化した後の要望は再評価しない（開始に付けるメモも残さない）
    await preflight.assertOpen(id);
    // メモを書き足してから実行する。実行を始められなくてもメモは残し、その ID を返す（再試行で書き直さない）
    const note = body.note?.trim() ? await preflight.addNote(id, body.note, actor) : undefined;
    try {
      return c.json(await preflight.start(id, { engine: body.engine, actor }), 202);
    } catch (e) {
      if (!note) throw e;
      return c.json({ error: (e as Error).message, note }, 400);
    }
  });
  app.get("/requests/:rid/notes", async (c) => {
    const id = rid(c);
    const [{ notes, invalid }, carry] = await Promise.all([ws.notes.list(id), preflight.carryover(id)]);
    const pending = new Set(carry.notes.map((n) => n.id));
    const stale = new Set(carry.staleNotes.map((n) => n.id));
    return c.json({
      // stale: 以前の本文へのメモ（書いた後で要望のタイトル・本文が書き換えられた。渡さない）
      notes: notes.map((n) => ({ ...n, pending: pending.has(n.id), stale: stale.has(n.id) })),
      invalid,
      previous: carry.previous?.id ?? null,
      previousSkipped: carry.previousSkipped ?? null,
    });
  });
  app.post("/requests/:rid/notes", async (c) => {
    const { body } = z.object({ body: z.string() }).parse(await c.req.json());
    return c.json(await preflight.addNote(rid(c), body, actorOf(c)), 201);
  });
  // run ごとに、評価対象と今の要望が同じか（inputMatch）を添える
  app.get("/requests/:rid/preflight", async (c) => {
    const id = rid(c);
    return c.json(await Promise.all((await preflight.list(id)).map((r) => preflight.withInputMatch(id, r))));
  });
  // 最新の Preflight と見ている run の今の状態（ディスクから読むだけ。開いている要望の画面が軽く確かめる）。キャッシュの要望は使わない
  app.get("/requests/:rid/preflight-status", async (c) => {
    try {
      return c.json(await preflight.pulse(c.req.param("rid"), c.req.query("run")));
    } catch (e) {
      if (e instanceof PulseInputError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });
  app.get("/requests/:rid/preflight/:run", async (c) => {
    const id = rid(c);
    const run = await preflight.get(id, c.req.param("run"));
    if (!run) throw new NotFoundError(c.req.param("run"));
    return c.json(await preflight.withInputMatch(id, run));
  });
  // 画面資料の画像（PNG / JPEG）。要望 / run / 資料 ID で決め、パスは受け取らない。原稿（HTML）は配信しない
  app.get("/requests/:rid/preflight/:run/ui/:material", async (c) => {
    const { data, type } = await preflight.uiImage(rid(c), c.req.param("run"), c.req.param("material"));
    return c.body(new Uint8Array(data), 200, {
      "Content-Type": type,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "private, max-age=3600",
    });
  });
  // 添付（画像・xlsx）。原本はダウンロードとして返す（画像も画面には ui の資料として出す）
  app.get("/requests/:rid/attachments", async (c) => c.json({ ...(await ws.attachments.list(rid(c))), limits: ATTACHMENT_LIMITS }));
  app.post("/requests/:rid/attachments", bodyLimit({ maxSize: ATTACHMENT_LIMITS.xlsxBytes + 1024 * 1024, onError: (c) => c.json({ error: "大きすぎます" }, 413) }), async (c) => {
    const id = rid(c);
    const form = await c.req.parseBody();
    const file = form.file;
    if (!(file instanceof File)) return c.json({ error: "file（ファイル）を付けてください" }, 400);
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    try {
      const a = await preflight.addAttachment(id, { data: Buffer.from(await file.arrayBuffer()), name: file.name, description: text(form.description), source: text(form.source) }, actorOf(c));
      return c.json(a, 201);
    } catch (e) {
      if (e instanceof AttachmentError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });
  app.get("/requests/:rid/attachments/:aid", async (c) => {
    const { meta, data } = await ws.attachments.content(rid(c), c.req.param("aid")).catch((e) => {
      throw e instanceof AttachmentError ? new NotFoundError(e.message) : e;
    });
    return download(c, data, meta.format, meta.name);
  });
  app.delete("/requests/:rid/attachments/:aid", async (c) => {
    try {
      await preflight.removeAttachment(rid(c), c.req.param("aid"));
    } catch (e) {
      throw e instanceof AttachmentError ? new NotFoundError(e.message) : e;
    }
    return c.json({ ok: true });
  });
  app.get("/requests/:rid/preflight/:run/attachments/:aid", async (c) => {
    const { meta, data } = await preflight.fixedAttachment(rid(c), c.req.param("run"), c.req.param("aid"));
    return download(c, data, meta.format, meta.name);
  });
  app.get("/requests/:rid/preflight/:run/attachments/:aid/extract", async (c) => {
    const text = await preflight.fixedExtract(rid(c), c.req.param("run"), c.req.param("aid"));
    return c.body(text, 200, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" });
  });
  // 画面イメージの描き直し（評価はやり直さない。規則は service.ts の rerenderUi）。終わるまで待って結果と run（inputMatch・rerender つき）を返す。
  // 描き直せない run は 409（code: rerender_refused）、同じ run の描き直しが動いていれば 409（rerender_busy）、無い run は 404
  app.post("/requests/:rid/preflight/:run/rerender", async (c) => {
    const id = rid(c);
    const r = await preflight.rerenderUi(id, c.req.param("run"), { actor: actorOf(c) });
    return c.json({ rendered: r.rendered, failed: r.failed, verdict: r.verdict ?? null, restored: r.restored, run: await preflight.withInputMatch(id, r.run) });
  });
  // 中断（最新でなくてもよい）。state: cancelled（中断した）/ requested（中断を頼んだ。まだ running）/ already（既に終わっている）。
  // acknowledgeStopped: 動いているか確かめられない run を、人が止まっていることを確かめて中断にする。完了した run・動いている run への
  // 確認は 409（code）。無い run は 404
  app.post("/requests/:rid/preflight/:run/cancel", async (c) => {
    const body = z.object({ acknowledgeStopped: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    try {
      const r = await preflight.cancelRun(rid(c), c.req.param("run"), { acknowledgeStopped: body.acknowledgeStopped, actor: actorOf(c) });
      return c.json({ state: r.state, message: r.message, run: r.run, ...(r.acknowledgeable ? { acknowledgeable: true } : {}) });
    } catch (e) {
      if (e instanceof CancelRefusedError) return c.json({ error: e.message, code: e.code }, 409);
      throw e;
    }
  });
  app.patch("/requests/:rid/preflight/:run/drafts/:key", async (c) => {
    // expectedTitle: 編集を始めたときの題（制御用。案には書かない）。今の題と違えば 409 で書かない
    // acceptanceCriteria: 受け入れ基準の並び全体（id は残し、無い項目に振る）。expectedCriteria: 編集を始めたときの基準（違えば 409）
    const criterion = z.object({ id: z.string().nullish(), text: z.string() });
    const { expectedTitle, expectedCriteria, ...patch } = z
      .object({
        title: z.string(),
        description: z.string(),
        include: z.boolean(),
        repo: z.string().nullable(),
        acceptanceCriteria: z.array(criterion),
        expectedTitle: z.string(),
        expectedCriteria: z.array(z.object({ id: z.string(), text: z.string() })),
      })
      .partial()
      .parse(await c.req.json());
    if (patch.acceptanceCriteria !== undefined && expectedCriteria === undefined) {
      return c.json({ error: "受け入れ基準を直すときは expectedCriteria（編集を始めたときの基準）を渡してください", code: "acceptance_invalid" }, 400);
    }
    return c.json(await preflight.updateDraft(rid(c), c.req.param("run"), c.req.param("key"), patch, { expectedTitle, expectedCriteria, actor: actorOf(c) }));
  });
  /** 子の要望の案（分割の run）を直す。expectedTitle は上と同じ */
  app.patch("/requests/:rid/preflight/:run/children/:key", async (c) => {
    const { expectedTitle, ...patch } = z
      .object({ title: z.string(), description: z.string(), include: z.boolean(), expectedTitle: z.string() })
      .partial()
      .parse(await c.req.json());
    return c.json(await preflight.updateChild(rid(c), c.req.param("run"), c.req.param("key"), patch, { expectedTitle }));
  });
  app.get("/requests/:rid/preflight/:run/materialize", async (c) => c.json(await preflight.previewMaterialize(rid(c), c.req.param("run"))));
  app.post("/requests/:rid/preflight/:run/materialize", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // 以前の置き換えられるタスクのアーカイブの指定は、何も変える前に断る（置き換えは無い）
    if (raw && typeof raw === "object" && "archive" in raw) return c.json({ error: "archive（置き換えられるタスクのアーカイブ）はなくなりました。不要なタスクは個別にアーカイブしてください", code: "archive_removed" }, 400);
    const body = z.object({ version: z.string().optional() }).parse(raw);
    const run = await preflight.get(rid(c), c.req.param("run"));
    // 分割の run は子の要望を作る（version: 確認したときの子の案の版。違えば 409 drafts_changed）
    if (run?.children) {
      const r = await preflight.adopt(rid(c), c.req.param("run"), actorOf(c), { version: body.version });
      return c.json(r, r.failed.length ? 207 : 201);
    }
    return c.json(await preflight.materialize(rid(c), c.req.param("run"), actorOf(c)), 201);
  });

  // --- 横断 --------------------------------------------------------------
  app.get("/tasks", (c) => {
    const { status, area, q, blocked } = c.req.query();
    return c.json(listTasks(ctx, { status: status?.split(","), area, q, blocked: blocked === "true" }));
  });
  /** 参照・タイトルから対象を特定する（?request= で今の要望を優先） */
  app.get("/resolve", (c) => c.json(resolve(ctx, c.req.query("q") ?? "", c.req.query("request"))));

  // --- events (SSE) ------------------------------------------------------
  app.get("/events", (c) => eventStream(c, (push) => ws.on(push)));

  return app;
}

/** 変更の知らせを SSE で流す（subscribe は知らせを受け取る関数を登録し、外す関数を返す）。25 秒ごとに ping */
export function eventStream(c: Context, subscribe: (push: (e: ServerEvent) => void) => () => void) {
  return streamSSE(c, async (stream) => {
    const queue: ServerEvent[] = [];
    let wake: (() => void) | undefined;
    const off = subscribe((e) => {
      queue.push(e);
      wake?.();
    });
    stream.onAbort(() => {
      off();
      wake?.();
    });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), stream.sleep(25000)]);
        wake = undefined;
        if (!queue.length) await stream.writeSSE({ event: "ping", data: "" });
      }
      while (queue.length) await stream.writeSSE({ data: JSON.stringify(queue.shift()) });
    }
  });
}

import { milestoneName, milestoneRecordId } from "../../../core/milestones.ts";
import { apiError } from "../../../core/errorOutcome.ts";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { P3Context } from "../../../core/context.ts";
import { contentDisposition } from "../../../server/api/contentDisposition.ts";
import { exportReleaseNote, releaseNoteDetail, releaseOverview, saveReleaseNote, startGeneration } from "../core/service.ts";
import { ReleaseNoteError } from "../core/store.ts";
import { completeMilestoneRequests } from "../core/completeRequests.ts";

/**
 * リリースノート（画面のため）。規則と保存は core/releaseNotes（CLI の p3 release-notes と同じ）。
 *
 *   GET  /release-notes                     マイルストーンごとのノートの有無
 *   GET  /release-notes/:mid                保存したノートと材料（対象の要望・警告・出典）
 *   PUT  /release-notes/:mid                保存（version 無しは新規、ありは更新。違えば 409 rev_conflict）
 *   GET  /release-notes/:mid/export         保存した本文（Markdown のダウンロード）
 *   POST /release-notes/:mid/complete-requests  対応済の要望を一括で完了済にする（basedOn 必須。判定は詳細の completion）。
 *                                           頼めなければ何も書かずに 409（material_changed / blocked と今の判定 plan）。
 *                                           途中で止まったら 409 partial と結果（完了済にしたもの・失敗・未実行）
 *   POST /release-notes/:mid/generate       要約の生成を始める（202。保存しない）
 *   GET  /release-notes/:mid/generations    このマイルストーンの生成（新しい順）
 *   GET  /release-generations/:id           生成1件 / POST .../cancel 取り消す
 */

const saveInput = z.object({
  body: z.string(),
  title: z.string().min(1).optional(),
  /** 本文の元にした材料の hash */
  basedOn: z.string().optional(),
  /** 読んだときの版（更新のときは必須）。無ければ新規 */
  version: z.string().optional(),
});

const actorOf = (c: Context) => c.req.header("x-p3-actor") ?? "human:web";

export function releaseNoteRoutes(ctx: P3Context) {
  const app = new Hono();
  /** URL の版をマイルストーンの ID にする（登録から消えたものは ID のまま。改版の前の版は 404） */
  const mid = (c: Context) => milestoneRecordId(ctx.ws, c.req.param("mid") ?? "");

  // エラーの状態と code は core/errorOutcome.ts の表。版の競合・既にあるときは今のノート（読めれば）を添える（画面は入力を残したまま見比べる）
  app.onError(async (err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: "invalid input", issues: err.issues }, 400);
    const r = apiError(err);
    if (r) {
      if (err instanceof ReleaseNoteError && (err.code === "conflict" || err.code === "exists")) r.body.current = await ctx.ws.releaseNotes.read(err.milestone).catch(() => null);
      return c.json(r.body, r.status);
    }
    console.error(err);
    return c.json({ error: err.message }, 400);
  });

  app.get("/release-notes", async (c) => c.json(await releaseOverview(ctx)));
  app.get("/release-notes/:mid", async (c) => c.json(await releaseNoteDetail(ctx, mid(c))));
  app.put("/release-notes/:mid", async (c) => {
    const b = saveInput.parse(await c.req.json());
    return c.json(await saveReleaseNote(ctx, mid(c), b, actorOf(c)));
  });
  app.get("/release-notes/:mid/export", async (c) => {
    const id = mid(c);
    const body = await exportReleaseNote(ctx, id);
    return c.body(body, 200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": contentDisposition("attachment", `release-notes-${milestoneName(ctx.ws, id)}.md`),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
  });
  app.post("/release-notes/:mid/complete-requests", async (c) => {
    const { basedOn } = z.object({ basedOn: z.string().min(1) }).parse(await c.req.json().catch(() => ({})));
    const r = await completeMilestoneRequests(ctx, mid(c), basedOn, actorOf(c));
    if (r.failed) return c.json({ error: `${r.failed.id} で止まりました: ${r.failed.reason}`, code: "partial", result: r }, 409);
    return c.json(r);
  });
  app.post("/release-notes/:mid/generate", async (c) => {
    const { engine } = z.object({ engine: z.enum(["codex", "mock"]).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await startGeneration(ctx, mid(c), actorOf(c), engine), 202);
  });
  app.get("/release-notes/:mid/generations", (c) => c.json(ctx.releaseGenerator.list(mid(c))));
  app.get("/release-generations/:id", (c) => {
    const g = ctx.releaseGenerator.get(c.req.param("id"));
    return g ? c.json(g) : c.json({ error: `生成がありません: ${c.req.param("id")}（serve を起動し直すと消えます）`, code: "not_found" }, 404);
  });
  app.post("/release-generations/:id/cancel", (c) => c.json({ cancelled: ctx.releaseGenerator.cancel(c.req.param("id")) }));

  return app;
}

import { milestoneRecordId } from "../../../core/milestones.ts";
import { apiError } from "../../../core/errorOutcome.ts";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { P3Context } from "../../../core/context.ts";
import { extractReviewInput } from "../core/material.ts";
import { checkReviewMilestoneId } from "../core/store.ts";

/**
 * マイルストーンレビュー（画面のため）。規則と保存は core/milestoneReview（CLI の p3 milestone review と同じ）。
 *
 *   GET  /milestone-reviews                     履歴のあるマイルストーン（project.yaml に無い孤立も）
 *   GET  /milestones/:mid/review-preview        今の材料（比較単位・目的・要望の件数と状態・参照先のコード・範囲・警告・hash）。何も書かない
 *   GET  /milestones/:mid/reviews               履歴（新しい順。読めない記録も broken で出す）
 *   POST /milestones/:mid/reviews               実行を始める（202。目的も予定機能も無ければ 400 no_goals、実行中なら 409 running）
 *   GET  /milestones/:mid/reviews/:run          1回分（固定した材料・結果。実行中は所有者の状態 owner）
 *   POST /milestones/:mid/reviews/:run/cancel   取り消す（ほかのプロセスの run は要求を残す）。{ acknowledgeStopped: true } は
 *                                               所有者の分からない run を人が明示して中断する（ほかの環境のプロセスを止めたとは限らない）
 */

const actorOf = (c: Context) => c.req.header("x-p3-actor") ?? "human:web";

export function milestoneReviewRoutes(ctx: P3Context) {
  const app = new Hono();
  /** URL の版をマイルストーンの ID にする（登録から消えたものは ID のまま。改版の前の版は 404） */
  const mid = (c: Context) => milestoneRecordId(ctx.ws, c.req.param("mid") ?? "");
  const svc = () => ctx.milestoneReview;

  // エラーの状態と code は core/errorOutcome.ts の表
  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: "invalid input", issues: err.issues }, 400);
    const r = apiError(err);
    if (r) return c.json(r.body, r.status);
    console.error(err);
    return c.json({ error: err.message }, 400);
  });

  app.get("/milestone-reviews", async (c) => c.json({ milestones: await ctx.ws.milestoneReviews.milestones() }));
  app.get("/milestones/:mid/review-preview", async (c) => {
    const id = mid(c);
    checkReviewMilestoneId(id);
    const i = await extractReviewInput(ctx.ws.dataDir, id, ctx.ws.refs());
    const statuses: Record<string, number> = {};
    for (const r of i.requests) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    return c.json({
      milestone: i.milestone,
      units: i.units,
      requests: i.requests.length,
      statuses,
      context: i.context.length,
      code: i.code ?? [],
      warnings: i.warnings,
      ...(i.quality ? { quality: { state: i.quality.state, standards: (i.quality.standards ?? []).map((q) => ({ id: q.id, text: q.text })) } } : {}),
      scope: i.scope,
      hash: i.hash,
      extractedAt: i.extractedAt,
    });
  });
  app.get("/milestones/:mid/reviews", async (c) => c.json({ items: await svc().list(mid(c)) }));
  app.post("/milestones/:mid/reviews", async (c) => {
    const { engine, expectedHash } = z.object({ engine: z.enum(["codex", "mock"]).optional(), expectedHash: z.string().optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await svc().start(mid(c), actorOf(c), engine, { expectedHash }), 202);
  });
  app.get("/milestones/:mid/reviews/:run", async (c) => c.json(await svc().get(mid(c), c.req.param("run"))));
  app.post("/milestones/:mid/reviews/:run/cancel", async (c) => {
    const { acknowledgeStopped } = z.object({ acknowledgeStopped: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await svc().cancel(mid(c), c.req.param("run"), actorOf(c), { acknowledgeStopped }));
  });

  return app;
}

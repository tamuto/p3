import { Hono, type Context } from "hono";
import { DataFormatNewerError } from "@infodb/p3-shared/node/dataFormat.ts";
import { observerStatus } from "../../core/status.ts";
import { MetricError, MetricStore, milestoneChoices, milestoneLabels, milestoneRef, type MetricErrorCode } from "../../core/metricStore.ts";
import type { MetricTarget } from "../../shared/status.ts";

const STATUS: Record<MetricErrorCode, 400 | 403 | 404 | 409 | 422> = { invalid: 400, forbidden: 403, not_found: 404, conflict: 409, in_use: 409, unreadable: 422 };

/**
 * observer の API。アプリの serve が /api/observer（プロジェクトを跨ぐ serve は /api/projects/<名前>/observer）の下に付ける。
 *   GET    /status                     起動状態（ObserverStatus）。プロジェクトを決めなくても使える
 *   GET    /keys?milestone=<版>        項目キーの一覧（システムの項目を含む）と最後の値・値の数・値に付いたマイルストーン { keys, milestones（ID）, milestoneChoices（{ value: 指定, label: 版 }）, unreadable }
 *   POST   /keys                       項目キーを登録する（{ key, name, description?, type, unit?, guide?, aggregate?, direction?: higher|lower|none }）。201
 *   GET    /keys/:key?milestone=<版>   項目キーと値（新しい順）{ key, values（milestone は ID）, milestoneLabels }
 *   PUT    /keys/:key                  変える（{ rev, name, description?, type, unit?, guide?, aggregate?, direction? }。direction を省くと今のまま）。版が違えば 409（current に今の定義）
 *   DELETE /keys/:key?rev=<版>         消す（値があれば 409 の in_use）
 *   POST   /keys/:key/values           値を足す（{ value, at?, target?, milestone?（版）, note? }）。201
 *   DELETE /keys/:key/values/:id       値を消す
 * システムの項目（p3. で始まる）は作る・変える・消す・値を足す・消すのどれも 403（p3 が tasks の操作のその場で記録する）。
 * 入力の誤りは 400 の { error, code: "invalid", problems: [{ path, message }] }（CLI・画面と同じ検証）。
 * target を渡さないとき（プロジェクトを決めていない）は /status だけを付ける。プロジェクトを跨ぐ serve の登録世代はアプリが確かめる
 */
export function observerRoutes(opts: { products?: readonly string[]; target?: MetricTarget } = {}) {
  const app = new Hono();
  app.onError((e, c) => {
    // 自分より新しい形のデータ（tasks の errorOutcome と同じ形）
    if (e instanceof DataFormatNewerError) return c.json({ error: e.message, code: e.code, dataFormat: e.dataFormat, supported: e.supported, version: e.version }, 409);
    if (!(e instanceof MetricError)) throw e;
    return c.json({ error: e.message, code: e.code, ...(e.problems.length ? { problems: e.problems } : {}), ...(e.current ? { current: e.current } : {}) }, STATUS[e.code]);
  });
  app.use("*", async (c, next) => {
    await next();
    if (c.req.method === "GET") c.header("cache-control", "no-store");
  });
  app.get("/status", (c) => c.json({ ...observerStatus(), ...(opts.products ? { products: [...opts.products] } : {}) }));
  if (!opts.target) return app;
  const store = new MetricStore(opts.target.dataDir);
  const actorOf = (c: Context) => c.req.header("x-p3-actor") ?? "human:web";
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const text = await c.req.text();
    let b: unknown;
    try {
      b = text.trim() ? JSON.parse(text) : undefined;
    } catch {
      throw new MetricError("invalid", "本文を JSON として読めません");
    }
    return typeof b === "object" && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  };
  const names = opts.target.milestones;
  const milestone = (c: Context) => milestoneRef(names, c.req.query("milestone") || undefined, "read");
  const rev = (v: unknown) => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
    if (!Number.isInteger(n)) throw new MetricError("invalid", "読んだときの版（rev）を添えてください", [{ path: "rev", message: "版が要ります" }]);
    return n;
  };
  app.get("/keys", async (c) => {
    const l = await store.list(milestone(c));
    return c.json({ ...l, milestoneChoices: milestoneChoices(names, l.milestones) });
  });
  app.post("/keys", async (c) => c.json(await store.createKey(await body(c), actorOf(c)), 201));
  app.get("/keys/:key", async (c) => {
    const r = await store.get(c.req.param("key"), milestone(c));
    return c.json({ ...r, milestoneLabels: milestoneLabels(names, r.values.flatMap((v) => (v.milestone ? [v.milestone] : []))) });
  });
  app.put("/keys/:key", async (c) => {
    const b = await body(c);
    return c.json(await store.updateKey(c.req.param("key"), rev(b.rev), b, actorOf(c)));
  });
  app.delete("/keys/:key", async (c) => {
    await store.deleteKey(c.req.param("key"), rev(c.req.query("rev")));
    return c.json({ deleted: c.req.param("key") });
  });
  app.post("/keys/:key/values", async (c) => {
    const b = await body(c);
    const ms = typeof b.milestone === "string" ? milestoneRef(names, b.milestone, "write") : b.milestone;
    return c.json(await store.addValue(c.req.param("key"), { ...b, milestone: ms }, actorOf(c)), 201);
  });
  app.delete("/keys/:key/values/:id", async (c) => {
    await store.deleteValue(c.req.param("key"), c.req.param("id"));
    return c.json({ deleted: c.req.param("id") });
  });
  return app;
}

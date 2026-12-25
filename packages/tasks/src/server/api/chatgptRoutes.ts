import { jsonBody, optionalJsonBody } from "./failure.ts";
import { Hono } from "hono";
import { z } from "zod";
import type { ChatGptAccount } from "../../core/chatgpt.ts";
import { InputError } from "../../core/inputError.ts";
import type { EngineStatus } from "../../core/preflight/engine.ts";
import { localOnly } from "./local.ts";

/**
 * /api/chatgpt。サインインの待ち受けは serve のプロセスが行う（同時に1つ。ページを読み直しても待っている試行を返す）。
 * 返すのは状態だけで、トークンは返さない。
 * changed: 接続が変わったことを画面へ知らせる（プロジェクトを跨ぐ serve では開いている全プロジェクトへ）。
 * engine: Preflight のエンジンの状態（プロジェクトごと。プロジェクトを選んでいない入口では無い）
 */
export function chatgptRoutes(account: ChatGptAccount, opts: { changed: () => void; engine?: () => Promise<EngineStatus> }) {
  const app = new Hono();
  const changed = opts.changed;
  app.use("*", async (c, next) => {
    const why = localOnly(c, c.req.method !== "GET");
    if (why) return c.json({ error: why }, 403);
    await next();
  });

  app.get("/", async (c) => c.json({ ...(await account.status()), engine: opts.engine ? await opts.engine() : null }));

  app.post("/login", async (c) => {
    if (account.pending()) throw new InputError("サインインを待っています。先に取り消してください");
    const attempt = await account.startLogin();
    // 終わったら（成功・失敗・取消・タイムアウト）画面へ知らせる
    void attempt.done.finally(changed).catch(() => {});
    changed();
    return c.json({ url: attempt.url, redirectUri: attempt.redirectUri, expiresAt: attempt.expiresAt }, 201);
  });
  app.post("/cancel", (c) => {
    account.pending()?.cancel();
    return c.json({ ok: true });
  });
  // ブラウザがコールバックに届かない環境: 「接続できません」の画面のアドレスバーの URL を貼ってもらう
  app.post("/paste", async (c) => {
    const { url } = z.object({ url: z.string() }).parse(await jsonBody(c));
    const attempt = account.pending();
    if (!attempt) return c.json({ error: "待っているサインインがありません。もう一度「Continue with ChatGPT」から始めてください" }, 409);
    return c.json(await attempt.submit(url));
  });
  app.post("/logout", async (c) => {
    const { forget } = z.object({ forget: z.boolean().optional() }).parse(await optionalJsonBody(c));
    const r = await account.logout({ forget });
    changed();
    return c.json({ ...r, status: await account.status() });
  });
  return app;
}

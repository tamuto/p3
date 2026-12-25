import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type MiddlewareHandler } from "hono";
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { failed } from "@infodb/p3-tasks/server/api/failure.ts";
import { apiRoutes } from "@infodb/p3-tasks/server/api/routes.ts";
import { projectsRoutes } from "./api/projectsRoutes.ts";
import { chatgptAccount } from "@infodb/p3-tasks/core/chatgpt.ts";
import { openProject, type P3Context } from "@infodb/p3-tasks/core/context.ts";
import { milestoneNames } from "@infodb/p3-tasks/core/milestones.ts";
import { machineSettingsSource, type MachineSettings, type SettingsSource } from "@infodb/p3-tasks/core/machineSettings.ts";
import { ProjectRegistry } from "../core/projectRegistry.ts";
import { observerRoutes } from "@infodb/p3-observer/server/api/routes.ts";
import { PRODUCTS, type Product } from "../core/products.ts";
import { appVersion } from "@infodb/p3-shared/node/appInfo.ts";


export interface ServeOptions {
  /** 1つのプロジェクトのデータのフォルダ（allProjects のときは使わない） */
  dataDir?: string;
  /** 参照先の名前 → このマシンのパス（個人設定） */
  repos?: Record<string, string>;
  /** 個人設定に登録したプロジェクト名（設定画面で参照先のこのマシンのパスを書くため） */
  projectName?: string;
  /** 個人設定に登録したプロジェクトを跨いで扱う（p3 serve --all-projects） */
  allProjects?: boolean;
  port: number;
  host: string;
  /** ビルド済みの画面のフォルダ（入口のパッケージの dist/web。入口の CLI が渡す）。省くと API だけ */
  webDir?: string;
  /** マシンごとの設定（省くと環境変数と個人設定から、Preflight を始めるたびに読む） */
  settings?: MachineSettings | SettingsSource;
}

export interface RunningServer {
  /**
   * 止める。新しい接続を断り、開いている接続（SSE を含む）を閉じ、実行中の Preflight・生成を取り消して終わるまで待つ
   * （timeoutMs まで）。監視を外す。待ちきれなかった実行の数を返す
   */
  close(opts?: { timeoutMs?: number }): Promise<{ pending: number }>;
}

/**
 * 1つのプロジェクトの API（通常の serve）。/api の下。products は /api/mode で返す、実際に取り付けた製品（observer の API は startServer が
 * 付ける。この部品だけを使うときは observer を付けないので tasks だけ）
 */
export function singleProjectApp(ctx: P3Context, products: readonly Product[] = ["tasks"]) {
  const app = new Hono();
  app.onError(failed);
  app.get("/mode", (c) => c.json({ mode: "single", project: ctx.projectName ?? null, products }));
  app.route("/", apiRoutes(ctx));
  // 無い API は画面（index.html）に流さない
  app.all("*", (c) => c.json({ error: `API がありません: ${c.req.method} ${new URL(c.req.url).pathname}` }, 404));
  return app;
}

/** 画面とサーバの版（画面は web の version.ts で同じ名前を使う） */
export const VERSION_HEADER = "x-p3-version";

/**
 * 画面とサーバの版の照合（/api の下の全部。通常・プロジェクトを跨ぐ serve、tasks・観測・共通の API）:
 *   - 応答（成功もエラーも）に実行中の p3 の版を x-p3-version で返す
 *   - x-p3-version が付いていて版が違う変更の要求（GET・HEAD 以外）は、処理の前に 409 client_outdated で断る（開いたままの古い画面の
 *     保存。何も書かない）。付いていない要求（CLI・AI からの API の呼び出し）と GET・HEAD は照合しない
 */
export function versionCheck(version: () => string = appVersion): MiddlewareHandler {
  return async (c, next) => {
    const v = version();
    const sent = c.req.header(VERSION_HEADER);
    if (sent !== undefined && sent !== v && c.req.method !== "GET" && c.req.method !== "HEAD") {
      c.header(VERSION_HEADER, v);
      return c.json({ error: `p3 が更新されました（画面 ${sent} → ${v}）。ページを再読み込みしてください（この操作は保存していません）`, code: "client_outdated", version: v }, 409);
    }
    await next();
    c.res.headers.set(VERSION_HEADER, v);
  };
}

/**
 * ブラウザ用のローカルサーバ。ファイルを監視して画面へ流すビューア兼エディタ。待ち受けを始めてから返す。
 * 待ち受けられなければ（ポートが使われているなど）、開いたプロジェクト・監視を閉じてから、元のエラー（code 付き）で失敗する
 */
export async function startServer(opts: ServeOptions): Promise<RunningServer> {
  const app = new Hono();
  app.onError(failed);
  // 製品は常に全部（tasks・observer）を付ける（製品ごとの ON/OFF は無い）
  const products = PRODUCTS;
  let ctx: P3Context | undefined;
  let registry: ProjectRegistry | undefined;
  app.use("/api/*", versionCheck());
  // observer の API は tasks の API（/api の下の 404 の JSON）より先に付ける
  if (opts.allProjects) {
    const settings = !opts.settings ? machineSettingsSource() : "get" in opts.settings ? opts.settings : { path: "", get: async () => opts.settings as MachineSettings };
    registry = new ProjectRegistry({ settings, chatgpt: chatgptAccount() });
    await registry.refresh();
    // 起動状態だけ。項目キーと値はプロジェクトごと（/api/projects/<名前>/observer。projectsRoutes が付ける）
    app.route("/api/observer", observerRoutes({ products }));
    app.route("/api", projectsRoutes(registry, { products }));
  } else {
    if (!opts.dataDir) throw new Error("serve: データのフォルダが決まっていません");
    ctx = await openProject(opts.dataDir, { repos: opts.repos, settings: opts.settings, projectName: opts.projectName });
    app.route("/api/observer", observerRoutes({ products, target: { dataDir: opts.dataDir, milestones: milestoneNames(ctx.ws) } }));
    ctx.ws.watch();
    // 落ちたプロセスが残した run（実行していたプロセスが終わっていると確かめられるもの）を中断にする。失敗しても serve は続ける
    void ctx.preflight.recover().catch((e: Error) => console.error(`[preflight] 残った run を確かめられません: ${e.message}`));
    app.route("/api", singleProjectApp(ctx, products));
  }
  if (opts.webDir) {
    // serveStatic の root はカレントからの相対で解釈される
    const root = relative(process.cwd(), opts.webDir) || ".";
    app.use("/*", serveStatic({ root }));
    app.get("*", serveStatic({ path: `${root}/index.html` }));
  }

  /** 実行中のものを取り消して終わるまで待ち（timeoutMs まで）、監視を外す。待ちきれなかった実行の数 */
  const closeProjects = async (timeoutMs: number): Promise<number> => {
    if (registry) return (await registry.close({ timeoutMs })).pending;
    if (!ctx) return 0;
    const c = ctx;
    const settle = Promise.all([c.preflight.settle({ cancel: true }), c.releaseGenerator.settle({ cancel: true }), c.milestoneReview.settle({ cancel: true })]).then(() => false);
    const timedOut = await Promise.race([settle, new Promise<boolean>((r) => setTimeout(() => r(true), timeoutMs).unref())]);
    c.ws.close();
    return timedOut ? c.preflight.running() + c.releaseGenerator.running() + c.milestoneReview.running() : 0;
  };

  let server: ServerType;
  try {
    server = await listen(app.fetch, opts.port, opts.host);
  } catch (e) {
    // 後始末の失敗で、待ち受けられなかった理由を隠さない
    await closeProjects(10_000).catch((err: Error) => console.error(`p3: 開いたプロジェクトを閉じられません: ${err.message}`));
    throw e;
  }

  if (registry) {
    const l = registry.list();
    console.log("p3: プロジェクトを跨ぐ serve（--all-projects）");
    console.log(`  projects ${l.projects.map((p) => p.name).join(", ") || "（登録なし。p3 init / p3 join で登録して、画面の一覧を読み直す）"}`);
    if (l.configError) console.log(`  ⚠ ${l.configError}`);
    for (const i of l.invalid) console.log(`  ⚠ 使えない登録 ${i.name}: ${i.reason}`);
  } else if (ctx) {
    console.log(`p3: ${ctx.ws.project.name}`);
    console.log(`  data     ${opts.dataDir}`);
    console.log(`  repos    ${ctx.ws.project.repos.map((r) => r.name).join(", ") || "（なし）"}`);
    console.log(`  engines  ${ctx.preflight.availableEngines().join(", ")} (default: ${ctx.preflight.defaultEngine})`);
  }
  console.log(`  products ${products.join(", ")}`);
  console.log(`  listen   http://${opts.host}:${opts.port}${opts.webDir ? "" : "  (api only)"}`);
  if (opts.webDir && !existsSync(`${opts.webDir}/index.html`)) {
    console.log(`  ⚠ 画面がビルドされていません（${opts.webDir}）。リポジトリのルートで \`pnpm build\` を実行してください`);
  }

  return {
    async close({ timeoutMs = 10_000 } = {}) {
      // 新しい接続を断り、開いている接続（SSE）を閉じる
      const closed = new Promise<void>((r) => server.close(() => r()));
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      const pending = await closeProjects(timeoutMs);
      await Promise.race([closed, new Promise<void>((r) => setTimeout(r, 1000).unref())]);
      return { pending };
    },
  };
}

/** 待ち受けを始める。始まれば server、始められなければ元のエラーで失敗する（起動のときだけの error の受け取りは残さない） */
function listen(fetch: Hono["fetch"], port: number, hostname: string): Promise<ServerType> {
  return new Promise((resolve, reject) => {
    const server = serve({ fetch, port, hostname }, () => {
      server.off("error", reject);
      resolve(server);
    });
    server.once("error", reject);
  });
}

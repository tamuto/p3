// 開発版の画面（Vite。main.tsx の StrictMode が effect を2回動かす）の起動: 対象を一度だけ決めて開く・取得に失敗しても「もう一度読み込む」で
// 開ける。通常の serve とプロジェクトを跨ぐ serve（登録1つ・2つ）の両方。ビルドした画面では StrictMode が2回動かさないので、ここで確かめる
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { freePort, startServe, type Serve } from "./env.ts";
import { openScenario, until, type Scenario } from "./scenario.ts";

const P3_BIN = fileURLToPath(new URL("../p3.mjs", import.meta.url));
const CONFIG = fileURLToPath(new URL("../../vite.config.ts", import.meta.url));

/** 開発版の画面を、手元の pnpm dev と重ならないポートとキャッシュで起こす */
async function devServer(s: Scenario, api: string, name: string) {
  const port = await freePort();
  const vite = await createServer({
    configFile: CONFIG,
    logLevel: "error",
    cacheDir: join(s.env.root, `vite-${name}`),
    server: { port, strictPort: true, host: "127.0.0.1", proxy: { "/api": { target: api } } },
  });
  await vite.listen();
  return { vite, url: `http://127.0.0.1:${port}` };
}

/** 起動の取得（/api/mode・/api/projects）の回数を数える */
function countBoot(page: Page) {
  const seen: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path === "/api/mode" || path === "/api/projects") seen.push(path);
  });
  return { mode: () => seen.filter((p) => p === "/api/mode").length, reset: () => void (seen.length = 0) };
}

describe.skipIf(!inject("chromium").available)("開発版の画面の起動", () => {
  let s: Scenario;
  let all: Serve;
  const servers: ViteDevServer[] = [];
  const url = { single: "", all: "" };
  beforeAll(async () => {
    s = await openScenario("開発版の起動");
    all = await startServe(s.env, { args: ["--all-projects"] });
    for (const [name, api] of [["single", s.serve.url], ["all", all.url]] as const) {
      const d = await devServer(s, api, name);
      servers.push(d.vite);
      url[name] = d.url;
    }
    // 開発版は最初に読むときに変換するので、開くだけで時間がかかる
    s.context.setDefaultNavigationTimeout(30_000);
    s.context.setDefaultTimeout(30_000);
  }, 120_000);
  afterAll(async () => {
    await Promise.all(servers.map((v) => v.close()));
    await all?.stop();
    await s?.close();
  });

  it("通常の serve: 対象を一度だけ決めて開く。取得に失敗したら、もう一度読み込んで開ける", async () => {
    const { page, step } = s;
    const boot = countBoot(page);
    await step("開く", async () => {
      await page.goto(`${url.single}/`);
      await until.visible(page.getByRole("link", { name: "新しい要望", exact: true }));
      expect(boot.mode()).toBe(1);
    });
    await step("最初の取得に失敗したら理由を出し、もう一度読み込めば開く", async () => {
      await page.route("**/api/mode", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"いまは答えられません"}' }));
      boot.reset();
      await page.reload();
      await until.visible(page.getByText("画面を開けませんでした: いまは答えられません"));
      expect(boot.mode()).toBe(1);
      await page.unroute("**/api/mode");
      await page.getByRole("button", { name: "もう一度読み込む" }).click();
      await until.visible(page.getByRole("link", { name: "新しい要望", exact: true }));
      expect(boot.mode()).toBe(2);
    });
  });

  it("プロジェクトを跨ぐ serve: 登録1つの入口・一覧からの選択・URL の直接表示で、両方の製品が選んだプロジェクトと登録世代を使う", async () => {
    const { page, step } = s;
    const boot = countBoot(page);
    await step("登録が1つなら、入口から一度だけ移って開く", async () => {
      boot.reset();
      await page.goto(`${url.all}/`);
      await until.value(page.getByLabel("プロジェクト", { exact: true }), "uitest");
      // 入口と、移った先のページで1回ずつ
      expect(boot.mode()).toBe(2);
      await page.goto(`${url.all}/?list`);
      await until.visible(page.getByRole("link", { name: "uitest" }));
    });
    const repo = join(s.env.root, "second");
    await mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: s.env.env });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env: s.env.env });
    execFileSync("node", [P3_BIN, "init", "--yes", "--project", "second"], { cwd: repo, env: s.env.env });
    await step("2つなら一覧から選んで開く", async () => {
      await page.goto(`${url.all}/`);
      const second = page.getByRole("link", { name: "second" });
      await until.visible(second);
      boot.reset();
      await second.click();
      await until.value(page.getByLabel("プロジェクト", { exact: true }), "second");
      expect(boot.mode()).toBe(1);
    });
    await step("URL を直接開いても同じプロジェクトになり、tasks と observer の対象が一致する", async () => {
      boot.reset();
      await page.goto(`${url.all}/projects/second/observer`);
      await until.value(page.getByLabel("プロジェクト", { exact: true }), "second");
      expect(boot.mode()).toBe(1);
      // 画面が読んだのと同じモジュールから、決まった対象を読む
      // （import を関数で渡すと vitest が書き換えるので、文字列で渡す）
      const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
      const got = await page.evaluate<{ tasks: [string, Record<string, string>]; observer: [string, Record<string, string>] }>(`(async () => {
        const tasks = await import(${JSON.stringify(`/@fs${root}/packages/tasks/src/web/lib/scope.ts`)});
        const observer = (await import(${JSON.stringify(`/@fs${root}/packages/observer/src/web/lib/scope.ts`)})).observerScope();
        return { tasks: [tasks.apiBase(), tasks.scopeHeaders()], observer: [observer.apiBase, observer.headers] };
      })()`);
      expect(got.tasks[0]).toBe("/api/projects/second");
      expect(got.observer).toEqual(["/api/projects/second/observer", got.tasks[1]]);
      expect(got.tasks[1]).toEqual({ "x-p3-project-generation": expect.stringMatching(/./) });
    });
    await step("開けるかの確かめに失敗したら、一覧に理由を出す", async () => {
      await page.route("**/api/projects/second/project", (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"読めません"}' }));
      await page.goto(`${url.all}/projects/second/`);
      await until.visible(page.getByText("読めません"));
      await until.visible(page.getByRole("link", { name: "uitest" }));
    });
  });
});

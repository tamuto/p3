// 離れたページがブラウザに残る（bfcache。「戻る」用にページを凍結して残す仕組み）ときの、変更通知の接続（web/lib/live.ts）:
// プロジェクトの切り替え（ページの移動）を続けても接続が溜まらず、「戻る」で戻った画面が、離れていた間とその後の変更を取り込む。
// ふだんの UI テストの Chromium headless shell は bfcache を使えないので、通常版の Chromium で動かす（無ければ理由を出して飛ばす）
import { createServer, request, type Server } from "node:http";
import { chromium, type LaunchOptions } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeChromium } from "./chromium.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openScenario, until, type Scenario } from "./scenario.ts";

const P3_BIN = fileURLToPath(new URL("../p3.mjs", import.meta.url));
// Playwright は既定で bfcache を切って起こすので、その指定を外す
const launch: LaunchOptions = { channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] };
const full = await probeChromium(() => chromium.launch(launch));
if (!full.available) {
  console.warn(`\n⚠ bfcache の UI テストを飛ばします（通常版の Chromium が要ります）: ${full.reason}\n  入れるには: pnpm exec playwright-core install chromium --no-shell\n`);
}

/** p3 serve の手前の中継。ブラウザが開いている通知の接続を、離れたページの分も含めて数える */
async function countingProxy(target: string) {
  const open = new Set<object>();
  const server: Server = createServer((req, res) => {
    const up = request(new URL(req.url ?? "/", target), { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.destroy());
    if (req.url?.endsWith("/events")) open.add(res);
    res.on("close", () => {
      open.delete(res);
      up.destroy();
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("中継を始められません");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    open: () => open.size,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe.skipIf(!full.available)("離れたページがブラウザに残るとき", () => {
  let s: Scenario;
  let proxy: Awaited<ReturnType<typeof countingProxy>> | undefined;
  beforeAll(async () => {
    s = await openScenario("bfcache", {
      launch,
      serveArgs: ["--all-projects"],
      prepare: async (env) => {
        const repo = join(env.root, "second");
        mkdirSync(repo);
        execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: env.env });
        execFileSync("node", [P3_BIN, "init", "--yes", "--project", "second", "--description", "2つ目"], { cwd: repo, env: env.env });
      },
    });
    proxy = await countingProxy(s.serve.url);
  });
  afterAll(async () => {
    await s?.close();
    await proxy?.close();
  });

  it("切り替えを続けても通知の接続が溜まらず、「戻る」で戻ると、離れていた間とその後の変更が出る", async () => {
    const { page, step } = s;
    const { url, open } = proxy!;
    const switcher = page.getByLabel("プロジェクト", { exact: true });
    const restored = () => page.evaluate(() => (window as unknown as { restored?: boolean }).restored === true);
    await page.addInitScript(() => {
      window.addEventListener("pageshow", (e) => ((window as unknown as { restored: boolean }).restored = e.persisted));
    });

    await step("12 回切り替えても止まらず、開いている接続は今の画面の1本だけ", async () => {
      await page.goto(`${url}/projects/uitest/`);
      await until.value(switcher, "uitest");
      for (let i = 0; i < 12; i++) {
        const to = i % 2 ? "uitest" : "second";
        await expect.poll(open).toBe(1); // 通知がつながってから移る
        await switcher.selectOption(to);
        await page.waitForURL(`${url}/projects/${to}/`, { waitUntil: "commit" });
        await until.value(switcher, to);
      }
      await expect.poll(open).toBe(1);
    });
    await step("「戻る」で、残っていた second の画面に戻ると、離れていた間に足した要望が出る", async () => {
      await s.env.p3(["request", "new", "離れていた間の要望", "--project", "second"]);
      await page.goBack({ waitUntil: "commit" });
      await until.value(switcher, "second");
      expect(await restored()).toBe(true); // 読み込み直しではなく、残っていたページ
      await until.visible(page.getByText("離れていた間の要望").first());
      await expect.poll(open).toBe(1);
    });
    await step("戻った後に別の画面で足した要望が、通知で出る", async () => {
      const listing = (await (await fetch(`${s.serve.url}/api/projects`)).json()) as { projects: { name: string; generation: string }[] };
      const generation = listing.projects.find((p) => p.name === "second")!.generation;
      const r = await fetch(`${s.serve.url}/api/projects/second/requests`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-p3-project-generation": generation },
        body: JSON.stringify({ title: "戻った後の要望", body: "- 一つ" }),
      });
      expect(r.status).toBe(201);
      await until.visible(page.getByText("戻った後の要望").first());
    });
  });
});

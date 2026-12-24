// 変更通知の接続（web/lib/live.ts）: 要望の概要を2つのタブで開いても、通知の接続はタブごとに1本で、双方で読み込みと保存ができる。
// 別のタブからの変更（題・添付・Preflight のログと状態）が、通知で相手のタブに出る。
import { readFile } from "node:fs/promises";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

const PNG = new URL("../../packages/tasks/src/core/preflight/mock-ui.png", import.meta.url);
const ids = { shared: "" };

/** 開いている通知の接続の URL を、ページの初めから数える */
async function countSources(page: Page) {
  await page.addInitScript(() => {
    const open = new Set<string>();
    let n = 0;
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      private key = `${++n}`;
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        open.add(this.key);
      }
      close() {
        super.close();
        open.delete(this.key);
      }
    };
    (window as unknown as { openSources: () => number }).openSources = () => open.size;
  });
}
const openSources = (page: Page) => page.evaluate(() => (window as unknown as { openSources: () => number }).openSources());
const heading = (page: Page) => page.locator("main h1").first();
const titleInput = (page: Page) => page.getByLabel("タイトル", { exact: true });

describe.skipIf(!inject("chromium").available)("変更通知", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("変更通知", {
      prepare: async (env) => {
        ids.shared = (JSON.parse(await env.p3(["request", "new", "二つのタブで開く要望", "--body", "- 一覧を出す", "--json"])) as { id: string }).id;
      },
    });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("2つのタブで開いても通知の接続は1本ずつで、別のタブの変更が通知で出る", async () => {
    // 同じブラウザの2つのタブ（同時に張れる接続の数を分け合う）
    const a = s.page;
    const b = await s.context.newPage();
    await s.step("両方のタブが読み込みを終える", async () => {
      for (const p of [a, b]) {
        await countSources(p);
        await p.goto(`/requests/${ids.shared}`);
        await until.text(heading(p), "二つのタブで開く要望");
        await until.visible(p.getByText("一覧を出す").first());
      }
      for (const p of [a, b]) expect(await openSources(p)).toBe(1);
    });
    await s.step("双方で保存でき、題が相手のタブに出る", async () => {
      for (const [from, to, title] of [[a, b, "一つ目のタブで変えた"], [b, a, "二つ目のタブで変えた"]] as const) {
        await titleInput(from).fill(title);
        await titleInput(from).press("Enter");
        await until.text(heading(from), title);
        await until.text(heading(to), title);
      }
    });
    await s.step("添付が相手のタブに出る", async () => {
      await b.locator('input[type="file"]').first().setInputFiles({ name: "今の画面.png", mimeType: "image/png", buffer: await readFile(PNG) });
      await b.getByRole("button", { name: "添付する", exact: true }).click();
      await until.visible(b.getByText("今の画面.png", { exact: true }).first());
      await until.visible(a.getByRole("listitem").filter({ hasText: "今の画面.png" }));
    });
    // 通知とは別の経路（状態の問い合わせ）を止めて、通知だけで変わることを確かめる
    await a.route("**/preflight-status*", (r) => r.abort());
    const start = a.getByRole("button", { name: /^▶ (Preflight を実行|もう一度 Preflight)$/ });
    await s.step("Preflight のログが、通知だけで足される", async () => {
      await a.route(/\/preflight\/PF-/, (r) => r.abort());
      await start.click();
      await until.visible(a.getByText(/\$ rg -l/).first());
      await a.unroute(/\/preflight\/PF-/);
      await expect.poll(async () => (JSON.parse(await s.env.p3(["drafts", ids.shared, "--json"])) as { status: string }).status, { timeout: 15_000 }).toBe("completed");
    });
    await s.step("Preflight の終わりが、通知だけで出る", async () => {
      await a.reload();
      await start.click();
      await until.visible(a.getByRole("button", { name: "実行中…" }));
      await until.visible(start);
      await until.count(a.getByRole("button", { name: "中止" }), 0);
    });
    expect(await openSources(a)).toBe(1);
    await b.close();
  });
});

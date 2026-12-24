// 観測の詳細: 項目を切り替えると、編集・追加の入力・エラーを持ち越さず、前の項目の遅い結果も当たらない。連打・Enter で二重に送らない
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
async function hold(page: Page, url: RegExp, method: string) {
  const held: Route[] = [];
  let sent = 0;
  const handler = (r: Route) => (r.request().method() === method ? void (sent++, held.push(r)) : r.fallback());
  await page.route(url, handler);
  return {
    sent: () => sent,
    take: async () => {
      await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
      return held.shift()!;
    },
    end: () => page.unroute(url, handler),
  };
}

describe.skipIf(!inject("chromium").available)("観測の詳細の切り替え", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("観測の詳細", {
      prepare: async (env) => {
        await env.p3(["milestone", "add", "1.0.0", "--title", "一"]);
        for (const [k, n] of [["a.item", "項目A"], ["b.item", "項目B"], ["c.item", "項目C"]]) await env.p3(["observer", "key", "add", k, "--name", n, "--type", "number"]);
      },
    });
  });
  afterAll(async () => {
    await s?.close();
  });
  // 画面の中の移動（ルーターが見ている history.pushState）
  const go = (page: Page, url: string) => page.evaluate((u) => history.pushState(null, "", u), url);
  const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
  const edit = (page: Page) => page.getByRole("button", { name: "項目を変える" });
  const submitEdit = (page: Page) => page.getByRole("button", { name: "変える", exact: true });
  const add = (page: Page) => page.getByRole("button", { name: "足す", exact: true });
  const value = (page: Page) => page.getByLabel(/^値（/);

  it("編集中に別の項目へ移ると編集が閉じ、入力・エラーが残らず、前の項目の遅い成功と失敗も当たらない", async () => {
    const { page, step } = s;
    await step("失敗を出し、入力したまま B へ", async () => {
      await page.goto("/observer/a.item");
      await value(page).fill("abc");
      await add(page).click();
      await until.visible(page.getByRole("alert").first());
      await page.getByLabel("メモ（任意）").fill("Aのメモ");
      await edit(page).click();
      await page.getByLabel("名前", { exact: true }).fill("Aの書きかけ");
      await go(page, "/observer/b.item?m=1.0.0");
      await until.visible(heading(page, "項目B"));
      await until.visible(edit(page));
      expect(await submitEdit(page).count()).toBe(0);
      await until.value(value(page), "");
      await until.value(page.getByLabel("メモ（任意）"), "");
      await until.value(page.getByLabel(/^マイルストーン（任意/), "1.0.0");
      expect(await page.getByRole("alert").count()).toBe(0);
    });
    for (const [label, fail] of [["成功", false], ["失敗", true]] as const) {
      await step(`A の変更の遅い${label}`, async () => {
        await go(page, "/observer/a.item");
        await until.visible(edit(page).and(page.locator(":enabled")));
        await until.visible(page.getByRole("heading", { level: 1, name: /^項目A/ }));
        await edit(page).click();
        await page.getByLabel("名前", { exact: true }).fill(`項目A${label}`);
        const put = await hold(page, /\/keys\/a\.item$/, "PUT");
        await submitEdit(page).click();
        const r = await put.take();
        await go(page, "/observer/b.item");
        await until.visible(heading(page, "項目B"));
        await edit(page).click();
        await page.getByLabel("名前", { exact: true }).fill("Bの書きかけ");
        const done = page.waitForEvent(fail ? "requestfinished" : "requestfinished", (q) => q.method() === "PUT");
        if (fail) await json(r, { error: "Aの失敗" }, 500);
        else await r.continue();
        await done;
        await put.end();
        await page.waitForFunction(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
        await until.value(page.getByLabel("名前", { exact: true }), "Bの書きかけ");
        expect(await page.getByText("Aの失敗").count()).toBe(0);
      });
    }
    await step("A を消し終える前に B へ移ると、一覧へ連れて行かれない", async () => {
      page.once("dialog", (d) => void d.accept());
      await go(page, "/observer/c.item");
      await until.visible(heading(page, "項目C"));
      const del = await hold(page, /\/keys\/c\.item(\?|$)/, "DELETE");
      await page.getByRole("button", { name: "項目を消す" }).click();
      const r = await del.take();
      await go(page, "/observer/b.item");
      await until.visible(heading(page, "項目B"));
      const done = page.waitForEvent("requestfinished", (q) => q.method() === "DELETE");
      await r.continue();
      await done;
      await page.waitForFunction(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
      expect(new URL(page.url()).pathname).toBe("/observer/b.item");
    });
    await step("編集したままシステムの項目へ移ると、変える・足すが出ない", async () => {
      await edit(page).click();
      await until.visible(submitEdit(page));
      await go(page, "/observer/p3.request.unplanned_tasks");
      await until.visible(page.getByText(/システムの項目です/));
      expect(await submitEdit(page).count()).toBe(0);
      expect(await edit(page).count()).toBe(0);
      expect(await add(page).count()).toBe(0);
    });
  });

  it("変える・足すは、連打と Enter でも1件だけ送り、失敗すると入力と理由が残ってやり直せる", async () => {
    const { page, step, env } = s;
    await page.goto("/observer/b.item");
    await step("値を足す", async () => {
      const post = await hold(page, /\/keys\/b\.item\/values$/, "POST");
      await value(page).fill("5");
      await value(page).press("Enter");
      const r = await post.take();
      await value(page).press("Enter");
      await add(page).click({ force: true, timeout: 1000 }).catch(() => undefined);
      expect(post.sent()).toBe(1);
      await json(r, { error: "足せません" }, 500);
      await post.end();
      await until.visible(page.getByText("足せません"));
      await until.value(value(page), "5");
      await add(page).click();
      await until.visible(page.getByRole("heading", { name: "値 1 件" }));
      await until.value(value(page), "");
    });
    await step("項目を変える（表示している版を送る）", async () => {
      await edit(page).click();
      const name = page.getByLabel("名前", { exact: true });
      const put = await hold(page, /\/keys\/b\.item$/, "PUT");
      await name.fill("項目Bの新しい名前");
      await name.press("Enter");
      const r = await put.take();
      await name.press("Enter");
      await submitEdit(page).click({ force: true, timeout: 1000 }).catch(() => undefined);
      expect(put.sent()).toBe(1);
      const shown = JSON.parse(await env.p3(["observer", "key", "show", "b.item", "--json"]).catch(() => "null")) as { key?: { rev: number }; rev?: number } | null;
      const rev = shown?.key?.rev ?? shown?.rev;
      if (rev !== undefined) expect((r.request().postDataJSON() as { rev: number }).rev).toBe(rev);
      await json(r, { error: "変えられません" }, 500);
      await put.end();
      await until.visible(page.getByText("変えられません", { exact: true }));
      await until.value(name, "項目Bの新しい名前");
      await submitEdit(page).click();
      await until.visible(heading(page, "項目Bの新しい名前"));
    });
  });
});

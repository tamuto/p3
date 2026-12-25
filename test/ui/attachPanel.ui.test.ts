// 要望の添付: 入れ替わって届く一覧・付け直しの間の「やめる」・送信中の入力。応答は route で止めて順番を決める
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

/** 1×1 の PNG */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const png = (name: string) => ({ name, mimeType: "image/png", buffer: PNG });
const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const LIST = /\/attachments$/;

describe.skipIf(!inject("chromium").available)("要望の添付の欄", () => {
  let s: Scenario;
  let id = "";
  beforeAll(async () => {
    s = await openScenario("添付の欄", { prepare: async (env) => void (id = (JSON.parse(await env.p3(["request", "new", "添付の要望", "--json"])) as { id: string }).id) });
  });
  afterAll(async () => {
    await s?.close();
  });
  async function hold(page: Page, method: string) {
    const held: Route[] = [];
    let sent = 0;
    const handler = (r: Route) => (r.request().method() === method ? void (sent++, held.push(r)) : r.fallback());
    await page.route(LIST, handler);
    return {
      sent: () => sent,
      take: async () => {
        await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
        return held.shift()!;
      },
      end: () => page.unroute(LIST, handler),
    };
  }
  const section = (page: Page) => page.locator("section").filter({ has: page.getByRole("heading", { name: /^添付（次の Preflight に渡す）/ }) });
  const refresh = (page: Page) => page.evaluate(() => (document.querySelector('button[title^="データのフォルダを読み直して"]') as HTMLButtonElement).click());

  it("一覧の応答が逆の順で届いても、最後に始めた取得の一覧かエラーだけが出る", async () => {
    const { page, step } = s;
    const limits = { count: 10, totalBytes: 1000 };
    const list = (name: string) => ({ items: [{ id: name, name, format: "png", bytes: 1, description: "", source: "", createdBy: "x", createdAt: "" }], invalid: [], limits });
    await page.goto(`/requests/${id}`);
    await until.visible(section(page));
    const two = async () => {
      const get = await hold(page, "GET");
      await refresh(page);
      const first = await get.take();
      await refresh(page);
      const second = await get.take();
      return { first, second, end: get.end };
    };
    await step("新しい成功の後の、古い成功と古い失敗", async () => {
      for (const old of ["成功", "失敗"]) {
        const { first, second, end } = await two();
        await json(second, list(`新しい-${old}.png`));
        await until.visible(section(page).getByText(`新しい-${old}.png`));
        const done = page.waitForEvent("requestfinished", (q) => q === first.request());
        await (old === "成功" ? json(first, list("古い.png")) : json(first, { error: "古い失敗" }, 500));
        await done;
        await end();
        await page.waitForFunction(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
        expect(await section(page).getByText(`新しい-${old}.png`).count()).toBe(1);
        expect(await section(page).getByText(/古い/).count()).toBe(0);
      }
    });
    await step("新しい失敗の後の、古い成功", async () => {
      const { first, second, end } = await two();
      await json(second, { error: "新しい失敗" }, 500);
      await until.visible(section(page).getByText(/新しい失敗/));
      const done = page.waitForEvent("requestfinished", (q) => q === first.request());
      await json(first, list("古い.png"));
      await done;
      await end();
      await page.waitForFunction(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
      expect(await section(page).getByText(/新しい失敗/).count()).toBe(1);
      expect(await section(page).getByText("古い.png").count()).toBe(0);
    });
  });

  it("付け直している間に別の項目を「やめる」と、結果によらず戻らない。成功すれば消え、失敗は理由が出て付け直せる", async () => {
    const { page, step } = s;
    const row = (name: string) => section(page).locator("li").filter({ hasText: name }).filter({ has: page.getByRole("button", { name: "やめる" }) });
    const names = ["a.png", "b.png", "c.png", "d.png"];
    await step("作成と同時の添付が全部失敗する", async () => {
      const fail = (r: Route) => (r.request().method() === "POST" ? json(r, { error: "作成時の失敗" }, 500) : r.fallback());
      await page.route(LIST, fail);
      await page.goto("/requests/new");
      await page.getByLabel("タイトル").fill("添付に失敗した要望");
      await page.getByLabel("添付するファイルを選ぶ").setInputFiles(names.map(png));
      await page.getByRole("button", { name: "作成して 4 件を添付" }).click();
      await until.url(page, /\/requests\/\d{6}-[0-9a-z]{5}$/);
      for (const n of names) await until.visible(row(n));
      await page.unroute(LIST, fail);
    });
    const retry = async (name: string, drop: string, ok: boolean) => {
      const post = await hold(page, "POST");
      await row(name).getByRole("button", { name: "付け直す" }).click();
      const r = await post.take();
      await row(drop).getByRole("button", { name: "やめる" }).click();
      await until.count(row(drop), 0);
      if (ok) await r.continue();
      else await json(r, { error: "付け直しの失敗" }, 500);
      await post.end();
    };
    await step("失敗", async () => {
      await retry("a.png", "b.png", false);
      await until.visible(row("a.png").getByText("付け直しの失敗"));
      expect(await row("b.png").count()).toBe(0);
    });
    await step("成功", async () => {
      await retry("a.png", "c.png", true);
      await until.count(row("a.png"), 0);
      await until.visible(section(page).getByRole("link", { name: "原本" }));
      expect(await row("c.png").count()).toBe(0);
      expect(await row("d.png").count()).toBe(1);
    });
    await step("付け直している間は、同じ項目を送り直すことも、やめることもできない", async () => {
      const post = await hold(page, "POST");
      await row("d.png").getByRole("button", { name: "付け直す" }).click();
      const r = await post.take();
      await until.disabled(row("d.png").getByRole("button", { name: "添付中…" }));
      await until.disabled(row("d.png").getByRole("button", { name: "やめる" }));
      await json(r, { error: "もう一度の失敗" }, 500);
      await post.end();
      await until.visible(row("d.png").getByText("もう一度の失敗"));
    });
    await step("別の画面へ移って戻っても、やめたものは戻らない", async () => {
      const url = new URL(page.url()).pathname;
      await page.evaluate(() => history.pushState(null, "", "/"));
      await until.count(section(page), 0);
      await page.evaluate((u) => history.pushState(null, "", u), url);
      await until.visible(row("d.png"));
      for (const n of ["a.png", "b.png", "c.png"]) expect(await row(n).count(), n).toBe(0);
    });
  });

  it("送っている間は入力を変えられず二重にも送らない。失敗すると入力が残り、成功すると空になる", async () => {
    const { page, step } = s;
    await page.goto(`/requests/${id}`);
    const file = section(page).getByLabel("添付するファイルを選ぶ");
    const description = section(page).getByLabel("説明");
    const source = section(page).getByLabel("出典");
    const send = section(page).getByRole("button", { name: /^添付(する|中…)$/ });
    await step("失敗", async () => {
      await file.setInputFiles(png("now.png"));
      await description.fill("今の画面");
      await source.fill("本番");
      const post = await hold(page, "POST");
      await send.click();
      const r = await post.take();
      for (const l of [file, description, source, send]) await until.disabled(l);
      await send.click({ force: true, timeout: 1000 }).catch(() => undefined);
      expect(post.sent()).toBe(1);
      await json(r, { error: "置けません" }, 500);
      await post.end();
      await until.visible(section(page).getByText(/添付できませんでした: 置けません/));
      await until.value(description, "今の画面");
      await until.value(source, "本番");
      await until.enabled(file);
      await description.fill("直した説明");
    });
    await step("送り直し", async () => {
      await send.click();
      await until.visible(section(page).getByText(/直した説明/));
      await until.value(description, "");
      await until.value(source, "");
    });
  });
});

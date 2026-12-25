// タスク詳細（進捗と要望の画面）: 参照の検証・読み込み中と失敗でも閉じられる枠・対象ごとの作り直し・送信中の連打と書き足し、
// ボードのカードのキーボード操作とドラッグの中断。応答は route で止めて順番を決める
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const ids = { a: "", b: "" };
async function prepare(env: UiEnv) {
  const request = async (title: string) => (JSON.parse(await env.p3(["request", "new", title, "--body", "本文", "--json"])) as { id: string }).id;
  ids.a = await request("経費の申請");
  ids.b = await request("経費の承認");
  await env.p3(["new", "申請の画面", "--req", ids.a]);
  await env.p3(["new", "申請の保存", "--req", ids.a]);
  await env.p3(["new", "承認の画面", "--req", ids.b]);
}
const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

describe.skipIf(!inject("chromium").available)("タスク詳細とボード", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("タスク詳細とボード", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });
  // 画面の中の移動は、ルーターが見ている history.pushState で行う（page.goto はページごと読み直す）
  const drawer = (page: Page) => page.locator("aside");
  const close = (page: Page) => drawer(page).getByRole("button", { name: "✕" });
  /** 一致する要求を止めて溜める */
  async function hold(page: Page, url: string | RegExp, method = "GET") {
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

  it("進捗: 正しくない参照では取りにいかず、読み込み中・見つからない・失敗のどれでも閉じられ、ほかの検索条件は残る", async () => {
    const { page, step } = s;
    const asked: string[] = [];
    page.on("request", (r) => void (/\/api\/requests\/[^/?]+(\/tasks\/|$)/.test(r.url()) && asked.push(new URL(r.url()).pathname)));
    await step("片側だけ・余分・形違い", async () => {
      for (const bad of [ids.a, `/${"T001"}`, `${ids.a}/`, `${ids.a}/T001/x`, `${ids.a}/x001`, `nothing/T001`]) {
        await page.goto(`/?show=all&task=${encodeURIComponent(bad)}`);
        await until.visible(drawer(page).getByText(/タスクの指定が正しくありません/));
        expect(asked, bad).toEqual([]);
        await close(page).click();
        await until.count(drawer(page), 0);
        expect(new URL(page.url()).search).toBe("?show=all");
      }
    });
    await step("要望を読んでいる間に閉じる。要望の失敗は読み直せる", async () => {
      const held = await hold(page, new RegExp(`/api/requests/${ids.a}$`));
      await page.goto(`/?task=${ids.a}/T001`);
      await until.visible(drawer(page).getByText("Loading…"));
      await page.keyboard.press("Escape");
      await until.count(drawer(page), 0);
      await held.end();
      await page.route(new RegExp(`/api/requests/${ids.a}$`), (r) => json(r, { error: "読めません" }, 500));
      await page.goto(`/?task=${ids.a}/T001`);
      await until.visible(drawer(page).getByText("読み込めませんでした: 読めません"));
      await page.unroute(new RegExp(`/api/requests/${ids.a}$`));
      await drawer(page).getByRole("button", { name: "もう一度読み込む" }).click();
      await until.value(drawer(page).getByLabel("題", { exact: true }), "申請の画面");
    });
    await step("無い要望・無いタスク（4桁も形は正しい）は、見つからないと出す", async () => {
      await page.goto(`/?task=261224-zzzzz/T001`);
      await until.visible(drawer(page).getByText("要望 261224-zzzzz は見つかりません"));
      await page.goto(`/?task=${ids.a}/T1000`);
      await until.visible(drawer(page).getByText("このタスクは見つかりません"));
      expect(asked.at(-1)).toBe(`/api/requests/${ids.a}/tasks/T1000`);
      await close(page).click();
      await until.count(drawer(page), 0);
    });
  });

  it("要望の画面: タスクの失敗は読み直せ、取り直しに成功すれば取得のエラーだけが消えて、入力と競合の理由は残る", async () => {
    const { page, step } = s;
    const url = new RegExp(`/api/requests/${ids.a}/tasks/T001$`);
    await step("最初の失敗から読み直す", async () => {
      const fail = (r: Route) => (r.request().method() === "GET" ? json(r, { error: "読めません" }, 500) : r.fallback());
      await page.route(url, fail);
      await page.goto(`/requests/${ids.a}/board?task=T001`);
      await until.visible(drawer(page).getByText("タスクを読み込めませんでした: 読めません"));
      await page.unroute(url, fail);
      await drawer(page).getByRole("button", { name: "もう一度読み込む" }).click();
      await until.value(drawer(page).getByLabel("題", { exact: true }), "申請の画面");
    });
    await step("書きかけのまま外で変わり、保存が競合する", async () => {
      await drawer(page).getByLabel("本文 (Markdown)").fill("書きかけ");
      await s.env.p3(["edit", "T001", "--req", ids.a, "--title", "申請の画面（外で変更）"]).catch(async () => s.env.p3(["set", "T001", "--req", ids.a, "title=申請の画面（外で変更）"]));
      await drawer(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(drawer(page).getByText(/^競合: 他で更新されています/));
    });
    await step("取り直しの失敗は、成功すると消える", async () => {
      const fail = (r: Route) => (r.request().method() === "GET" ? json(r, { error: "読めません" }, 500) : r.fallback());
      await page.route(url, fail);
      await page.evaluate(() => (document.querySelector('button[title^="データのフォルダを読み直して"]') as HTMLButtonElement).click());
      await until.visible(drawer(page).getByText(/最新の内容を読み込めませんでした/));
      await page.unroute(url, fail);
      await page.evaluate(() => (document.querySelector('button[title^="データのフォルダを読み直して"]') as HTMLButtonElement).click());
      await until.count(drawer(page).getByText(/最新の内容を読み込めませんでした/), 0);
      expect(await drawer(page).getByText(/^競合: 他で更新されています/).count()).toBe(1);
      await until.visible(drawer(page).getByText(/^競合: 他で更新されています/));
      await until.value(drawer(page).getByLabel("本文 (Markdown)"), "書きかけ");
      await drawer(page).getByRole("button", { name: "破棄" }).click();
      await until.value(drawer(page).getByLabel("題", { exact: true }), "申請の画面（外で変更）");
    });
  });

  it("別のタスク・別の要望の同じ番号へ移ると、前の内容・入力・選んだファイルが残らず、前の保存と取得の結果も当たらない", async () => {
    const { page, step } = s;
    const file = join(s.env.root, "log.txt");
    writeFileSync(file, "ログ\n");
    const goto = (ref: string) => page.evaluate((u) => history.pushState(null, "", u), `/?task=${ref}`);
    await step("T001 に書きかけ、ファイルを選び、保存を止めたまま T002 へ移る", async () => {
      await page.goto(`/?task=${ids.a}/T001`);
      const d = drawer(page);
      await d.getByLabel("本文 (Markdown)").fill("T001 の本文");
      await d.getByLabel("証拠のファイルを選ぶ").setInputFiles(file);
      await d.getByLabel("説明（任意）").fill("T001 の説明");
      const saving = await hold(page, new RegExp(`/api/requests/${ids.a}/tasks/T001$`), "PATCH");
      await d.getByRole("button", { name: "保存", exact: true }).click();
      const patch = await saving.take();
      const loading = await hold(page, new RegExp(`/api/requests/${ids.a}/tasks/T002$`));
      await goto(`${ids.a}/T002`);
      await until.visible(d.getByText(/Loading…|読み込/));
      expect(await d.getByLabel("題", { exact: true }).count()).toBe(0);
      await json(patch, { error: "前の保存の失敗" }, 500);
      await (await loading.take()).continue();
      await until.value(d.getByLabel("題", { exact: true }), "申請の保存");
      await until.value(d.getByLabel("本文 (Markdown)"), "");
      await until.value(d.getByLabel("説明（任意）"), "");
      expect(await d.getByText("log.txt").count()).toBe(0);
      expect(await d.getByText(/前の保存の失敗/).count()).toBe(0);
      await saving.end();
      await loading.end();
    });
    await step("別の要望の T001 へ移る", async () => {
      await goto(`${ids.a}/T001`);
      await until.value(drawer(page).getByLabel("題", { exact: true }), "申請の画面（外で変更）");
      const loading = await hold(page, new RegExp(`/api/requests/${ids.b}$`));
      await goto(`${ids.b}/T001`);
      await until.visible(drawer(page).getByText("Loading…"));
      expect(await drawer(page).getByLabel("題", { exact: true }).count()).toBe(0);
      await (await loading.take()).continue();
      await until.value(drawer(page).getByLabel("題", { exact: true }), "承認の画面");
      await loading.end();
    });
  });

  it("本文・作業先・成果物・証拠は、送っている間に連打しても1件だけ送り、送っている間に書き足した本文は残る", async () => {
    const { page, step } = s;
    const d = drawer(page);
    const task = new RegExp(`/api/requests/${ids.b}/tasks/T001$`);
    /** 押して送信を止め、もう一度押しても1件だけなことを確かめてから通す。during は止めている間にすること */
    const twice = async (press: () => Promise<unknown>, during = async () => {}) => {
      const held = await hold(page, task, "PATCH");
      await press();
      const r = await held.take();
      await press().catch(() => undefined);
      expect(held.sent()).toBe(1);
      await during();
      await r.continue();
      await held.end();
    };
    await step("本文の保存", async () => {
      await page.goto(`/requests/${ids.b}/board?task=T001`);
      const body = d.getByLabel("本文 (Markdown)");
      await body.fill("送った本文");
      const save = d.getByRole("button", { name: /^保存/ }).first();
      await twice(() => save.click({ force: true, timeout: 1000 }), () => body.fill("送った本文に書き足した"));
      await until.enabled(d.getByRole("button", { name: "保存", exact: true }));
      await until.value(body, "送った本文に書き足した");
      const shown = JSON.parse(await s.env.p3(["show", `${ids.b}/T001`, "--brief", "--json"])) as { item: { body: string } };
      expect(shown.item.body.trim()).toBe("送った本文");
    });
    await step("成果物を足す・外す（外しても書きかけは残る。本文の書き足しも残る）", async () => {
      const input = d.getByLabel("リポジトリごとの成果物", { exact: true }).and(page.locator("input"));
      await input.fill("https://example.com/pr/1");
      const add = d.getByRole("button", { name: "足す", exact: true });
      await twice(() => add.click({ force: true, timeout: 1000 }));
      const remove = d.getByRole("button", { name: /成果物「https:\/\/example.com\/pr\/1」を外す/ });
      await until.enabled(remove);
      await until.value(input, "");
      await input.fill("書きかけ");
      await twice(() => remove.click({ force: true, timeout: 1000 }));
      await until.count(remove, 0);
      await until.value(input, "書きかけ");
      await until.value(d.getByLabel("本文 (Markdown)"), "送った本文に書き足した");
    });
    await step("作業先", async () => {
      const target = d.getByLabel("作業先（すぐ保存）");
      const values = await target.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
      const other = values.find((v) => v !== "" && v !== undefined)!;
      const now = await target.inputValue();
      await twice(() => target.selectOption(values.find((v) => v !== now) ?? other, { timeout: 1000 }), () => until.disabled(target));
      await until.enabled(target);
      expect(await target.inputValue()).not.toBe(now);
    });
    await step("証拠のファイル。失敗したら入力が残ってやり直せる", async () => {
      const file = join(s.env.root, "ok.txt");
      writeFileSync(file, "通った\n");
      await d.getByLabel("証拠のファイルを選ぶ").setInputFiles(file);
      await d.getByLabel("説明（任意）").fill("実行の記録");
      const held = await hold(page, /\/tasks\/T001\/files$/, "POST");
      const put = d.getByRole("button", { name: /^置(く|いています)/ });
      await put.click();
      const r = await held.take();
      await until.disabled(d.getByLabel("説明（任意）"));
      await put.click({ force: true });
      expect(held.sent()).toBe(1);
      await json(r, { error: "置けない" }, 500);
      await until.visible(d.getByText(/置けませんでした: 置けない/));
      await until.value(d.getByLabel("説明（任意）"), "実行の記録");
      await held.end();
      await put.click();
      await until.visible(d.getByRole("list", { name: "証拠のファイル" }).getByText("ok.txt"));
      await until.value(d.getByLabel("説明（任意）"), "");
      await until.value(d.getByLabel("本文 (Markdown)"), "送った本文に書き足した");
    });
  });

  it("ボード: Tab で届くカードを Enter・Space で開け、ドラッグを途中でやめると表示が戻り、列に放せば移る", async () => {
    const { page, step } = s;
    const card = page.locator("article").filter({ hasText: "申請の保存" });
    const entry = page.getByRole("button", { name: "T002 申請の保存 の詳細を開く" });
    await step("キーボードで開く（ページは送られない）", async () => {
      await page.goto(`/requests/${ids.a}/board`);
      await until.visible(card);
      await page.getByRole("checkbox", { name: "停止中のみ" }).focus();
      for (let i = 0; i < 6 && !(await entry.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press("Tab");
      expect(await entry.evaluate((e) => e === document.activeElement)).toBe(true);
      expect(await card.evaluate((e) => getComputedStyle(e).boxShadow)).not.toBe(await page.locator("article").filter({ hasText: "申請の画面" }).evaluate((e) => getComputedStyle(e).boxShadow));
      for (const key of ["Enter", "Space"]) {
        const before = await page.evaluate(() => history.length);
        await entry.focus();
        await page.keyboard.press(key);
        await until.value(drawer(page).getByLabel("題", { exact: true }), "申請の保存");
        expect((await page.evaluate(() => history.length)) - before).toBeLessThanOrEqual(1);
        expect(await page.getByTestId("request-content").evaluate((e) => e.scrollTop)).toBe(0);
        await close(page).click();
        await until.count(drawer(page), 0);
      }
      await card.click();
      await until.visible(drawer(page));
      await close(page).click();
    });
    await step("列の外で放す・中断すると半透明が戻り、状態は変わらない", async () => {
      const faded = () => card.evaluate((e) => e.classList.contains("opacity-50"));
      const from = (await card.boundingBox())!;
      const grab = async () => {
        await page.mouse.move(from.x + from.width - 20, from.y + from.height - 8);
        await page.mouse.down();
        await page.mouse.move(from.x + from.width - 60, from.y + from.height - 8, { steps: 4 });
        await expect.poll(faded, { timeout: 15_000 }).toBe(true);
      };
      await grab();
      await page.mouse.move(5, 5, { steps: 4 });
      await page.mouse.up();
      await expect.poll(faded, { timeout: 15_000 }).toBe(false);
      await grab();
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect.poll(faded, { timeout: 15_000 }).toBe(false);
      await until.visible(page.locator("section").filter({ has: page.getByText("未着手", { exact: true }) }).locator("article").filter({ hasText: "申請の保存" }));
    });
    await step("列に放すと移る", async () => {
      const doing = page.locator("section").filter({ has: page.locator("header").getByText("作業中", { exact: true }) });
      await card.dragTo(doing);
      await until.visible(doing.locator("article").filter({ hasText: "申請の保存" }));
    });
    await step("追加の画面は、ボタンからも URL からも何度でも開け、閉じるとボタンへ戻り、URL に残らない", async () => {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      const add = page.getByRole("button", { name: "＋ タスクを追加" });
      const dialog = page.getByRole("dialog", { name: /タスクを追加/ });
      for (const way of ["ボタン", "URL", "ボタン", "URL"]) {
        if (way === "URL") await page.evaluate((u) => history.pushState(null, "", u), `/requests/${ids.a}/board?add=1`);
        else await add.click();
        await until.visible(dialog);
        await expect.poll(() => new URL(page.url()).search, { timeout: 15_000 }).toBe("");
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await expect.poll(() => add.evaluate((e) => e === document.activeElement), { timeout: 15_000 }).toBe(true);
      }
      expect(errors).toEqual([]);
    });
    await reloadData(page);
  });
});

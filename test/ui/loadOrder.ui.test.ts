// 読み直しの順番（useLatestLoad を使う画面）: 応答が入れ替わって届いても、古い内容・古いエラーに戻らず、取れたら取得のエラーだけが消える。
// 応答は route で止めて順番を決める
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";

const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
/** 一致する取得を止めて溜める。take で次の1件が届くのを待つ */
async function hold(page: Page, url: RegExp) {
  const held: Route[] = [];
  const handler = (r: Route) => (r.request().method() === "GET" ? void held.push(r) : r.fallback());
  await page.route(url, handler);
  return {
    take: async () => {
      await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
      return held.shift()!;
    },
    end: () => page.unroute(url, handler),
  };
}
/** 応答が画面に届いて描かれるまで */
const arrived = async (page: Page, r: Route, body: unknown, status = 200) => {
  const done = page.waitForEvent("requestfinished", (q) => q === r.request());
  await json(r, body, status);
  await done;
  await page.waitForFunction(() => new Promise((ok) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => ok(true))), 30)));
};

describe.skipIf(!inject("chromium").available)("読み直しの順番（画面）", () => {
  let s: Scenario;
  let id = "";
  beforeAll(async () => {
    s = await openScenario("読み直しの順番", {
      prepare: async (env) => {
        id = (JSON.parse(await env.p3(["request", "new", "読み直す要望", "--json"])) as { id: string }).id;
        for (const [i, t] of ["一つ目", "二つ目"].entries()) {
          await env.p3(["new", t, "--req", id]);
          await env.p3(["archive", `T00${i + 1}`, "--req", id]);
        }
        await env.p3(["milestone", "add", "1.0.0", "--title", "一"]);
        await env.p3(["milestone", "add", "2.0.0", "--title", "二"]);
        await env.p3(["milestone", "purpose", "1.0.0", "--body", "読み直しを確かめる"]);
      },
    });
  });
  afterAll(async () => {
    await s?.close();
  });
  const get = async <T>(path: string) => (await (await fetch(`${s.serve.url}/api${path}`)).json()) as T;

  it("アーカイブ: 一覧と詳細は、古い応答で戻らず、古い失敗で読み込み中が終わらず、取れたら警告が消える", async () => {
    const { page, step } = s;
    const dialog = page.getByRole("dialog", { name: /アーカイブしたタスク/ });
    type Task = { id: string; title: string };
    const list = await get<{ tasks: Task[] }>(`/requests/${id}/archived-tasks`);
    const one = await get<{ task: Task }>(`/requests/${id}/archived-tasks/T001`);
    const two = await get<{ task: Task }>(`/requests/${id}/archived-tasks/T002`);
    const named = (r: { task: Task }, title: string) => ({ ...r, task: { ...r.task, title } });
    await step("一覧", async () => {
      const held = await hold(page, /\/archived-tasks$/);
      await page.goto(`/requests/${id}/archive`);
      const first = await held.take();
      await reloadData(page);
      const second = await held.take();
      await arrived(page, first, { error: "古い失敗" }, 500);
      expect(await page.getByText(/古い失敗/).count()).toBe(0);
      await arrived(page, second, { error: "新しい失敗" }, 500);
      await until.visible(page.getByText(/アーカイブの一覧を読み込めませんでした: 新しい失敗/));
      await page.getByRole("button", { name: "もう一度読み込む" }).click();
      await arrived(page, await held.take(), list);
      await until.visible(page.getByText("一つ目"));
      expect(await page.getByText(/新しい失敗/).count()).toBe(0);
      await held.end();
    });
    await step("詳細: はじめの取得の間の読み直しも使い、古い失敗では読み込み中のまま", async () => {
      const held = await hold(page, /\/archived-tasks\/T001$/);
      await page.getByText("一つ目").click();
      const first = await held.take();
      await until.visible(dialog.getByText("読み込み中…"));
      await page.evaluate(() => (document.querySelector('button[title^="データのフォルダを読み直して"]') as HTMLButtonElement).click());
      const second = await held.take();
      await arrived(page, first, { error: "古い失敗" }, 500);
      expect([await dialog.getByText(/古い失敗/).count(), await dialog.getByText("読み込み中…").count()]).toEqual([0, 1]);
      await arrived(page, second, named(one, "新しい一つ目"));
      await until.visible(dialog.getByRole("heading", { name: "新しい一つ目" }));
      await held.end();
    });
    await step("別のタスクへ移ると、前の内容も、遅れて届いた前の応答も出ない", async () => {
      const [h1, h2] = [await hold(page, /\/archived-tasks\/T001$/), await hold(page, /\/archived-tasks\/T002$/)];
      await page.evaluate(() => (document.querySelector('button[title^="データのフォルダを読み直して"]') as HTMLButtonElement).click());
      const old = await h1.take();
      await page.evaluate((u) => history.pushState(null, "", u), `/requests/${id}/archive?archived=T002`);
      const next = await h2.take();
      await until.visible(dialog.getByText("読み込み中…"));
      await arrived(page, old, named(one, "遅い一つ目"));
      expect(await dialog.getByText(/一つ目/).count()).toBe(0);
      await arrived(page, next, two);
      await until.visible(dialog.getByRole("heading", { name: "二つ目" }));
      await h1.end();
      await h2.end();
    });
  });

  it("品質基準: 保存の前に始まった取得が後から届いても保存した内容が残り、取得のエラーが消えても保存の失敗は残る", async () => {
    const { page, step } = s;
    const save = page.getByRole("button", { name: "品質基準を保存" });
    const url = /\/api\/quality$/;
    const before = await get<unknown>("/quality");
    await step("保存と取得の順番", async () => {
      await page.goto("/settings?tab=quality");
      await page.getByRole("button", { name: "基準を足す" }).click();
      await page.getByLabel("新しい基準 1 の文").fill("保存した基準");
      const held = await hold(page, url);
      await reloadData(page);
      const old = await held.take();
      await save.click();
      await until.visible(page.getByText("品質基準を保存しました"));
      await arrived(page, old, before);
      const list = page.getByRole("list", { name: "保存済みの品質基準" });
      await until.visible(list.getByText("保存した基準"));
      // 捨てた取得の代わりに取り直す
      await (await held.take()).continue();
      await held.end();
      await until.visible(list.getByText("保存した基準"));
    });
    await step("保存の失敗は、取得のエラーが出て消えても残る。入力も残る", async () => {
      await page.getByRole("button", { name: "品質基準を編集" }).click();
      await page.getByLabel("Q1 の文").fill("書きかけ");
      const refuse = (r: Route) => (r.request().method() === "GET" ? r.fallback() : json(r, { error: "書けません" }, 500));
      await page.route(url, refuse);
      await save.click();
      await until.visible(page.getByText(/書けません/));
      const fail = (r: Route) => json(r, { error: "読めません" }, 500);
      await page.route(url, fail);
      await reloadData(page);
      await until.visible(page.getByText("品質基準を読み込めませんでした: 読めません"));
      await page.unroute(url, fail);
      await reloadData(page);
      await until.count(page.getByText("品質基準を読み込めませんでした: 読めません"), 0);
      expect(await page.getByText(/書けません/).count()).toBe(1);
      await until.value(page.getByLabel("Q1 の文"), "書きかけ");
      await page.unroute(url, refuse);
      page.once("dialog", (d) => void d.accept());
      await page.getByRole("button", { name: "元に戻す" }).click();
      await until.visible(page.getByRole("list", { name: "保存済みの品質基準" }).getByText("保存した基準"));
    });
  });

  it("リリースノート: レビューの履歴は一覧と別に取り、古い応答で戻らない。編集中の取り直しは入力を残し、取得のエラーが消えても保存の失敗は残る", async () => {
    const { page, step } = s;
    const reviewed = /\/api\/milestone-reviews$/;
    // 登録に無いマイルストーンのレビューの履歴
    const orphan = page.getByRole("tabpanel", { name: "レビュー" }).getByRole("link", { name: /未登録/ });
    await step("レビューの履歴のあるマイルストーン", async () => {
      const held = await hold(page, reviewed);
      await page.goto("/release-notes?tab=review");
      const first = await held.take();
      await reloadData(page);
      const second = await held.take();
      await arrived(page, second, { milestones: ["261224-zzzzz"] });
      await until.visible(orphan);
      await arrived(page, first, { milestones: [] });
      expect(await orphan.count()).toBe(1);
      // 取れなくても前の分のままで、一覧の失敗にはしない
      await reloadData(page);
      await arrived(page, await held.take(), { error: "読めません" }, 500);
      expect([await orphan.count(), await page.getByText(/読めません/).count()]).toEqual([1, 0]);
      await held.end();
    });
    await step("本文", async () => {
      await page.goto("/release-notes?tab=notes&m=1.0.0");
      const body = page.locator("#rn-body");
      await body.fill("書きかけの本文");
      const url = /\/api\/release-notes\/1\.0\.0$/;
      const refuse = (r: Route) => (r.request().method() === "GET" ? r.fallback() : json(r, { error: "書けません" }, 500));
      await page.route(url, refuse);
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(page.getByText("保存できませんでした: 書けません"));
      const held = await hold(page, url);
      await reloadData(page);
      const first = await held.take();
      await reloadData(page);
      const second = await held.take();
      await arrived(page, second, { error: "読めません" }, 500);
      await until.visible(page.getByText(/取り直せませんでした（表示は前の内容のまま）: 読めません/));
      await arrived(page, first, { error: "古い失敗" }, 500);
      expect(await page.getByText(/古い失敗/).count()).toBe(0);
      await held.end();
      await reloadData(page);
      await until.count(page.getByText(/取り直せませんでした/), 0);
      expect(await page.getByText("保存できませんでした: 書けません").count()).toBe(1);
      await until.value(body, "書きかけの本文");
      await page.unroute(url, refuse);
    });
    await step("版を切り替えると、その版の本文になる", async () => {
      await page.evaluate(() => history.pushState(null, "", "/release-notes?tab=notes&m=2.0.0"));
      await until.visible(page.getByRole("heading", { level: 2, name: /^二/ }));
      await until.value(page.locator("#rn-body"), "");
    });
  });

  it("レビュー: 一覧は最後の取得だけを使い、評価する内容だけ読めなくても履歴を出し、画面を離れると進み具合を取りにいかない", async () => {
    const { page, step } = s;
    const panel = page.getByRole("tabpanel", { name: "レビュー" });
    const LIST = /\/api\/milestones\/1\.0\.0\/reviews$/;
    const run = { id: "MR-20261225-000000-aaaa", status: "running", startedAt: "2026-12-25T00:00:00.000Z", log: [{ at: "2026-12-25T00:00:00.000Z", kind: "info", text: "調べています" }] };
    const running = { items: [{ state: "ok", run, units: [], inputHash: "x" }] };
    await step("一覧の順番と、失敗からの復帰", async () => {
      const held = await hold(page, LIST);
      await page.goto("/release-notes?tab=review&m=1.0.0");
      const first = await held.take();
      await reloadData(page);
      const second = await held.take();
      await arrived(page, second, { error: "読めません" }, 500);
      await until.visible(panel.getByText("読み込めませんでした: 読めません"));
      await arrived(page, first, { items: [] });
      expect(await panel.getByText("読み込めませんでした: 読めません").count()).toBe(1);
      await panel.getByRole("button", { name: "もう一度読み込む" }).click();
      await arrived(page, await held.take(), { items: [] });
      await until.visible(panel.getByText("読み直しを確かめる"));
      expect(await panel.getByText(/読み込めませんでした/).count()).toBe(0);
      await held.end();
    });
    await step("評価する内容だけ読めない。離れたら取りにいかない", async () => {
      let asked = 0;
      await page.route(LIST, (r) => json(r, running));
      await page.route(/\/api\/milestones\/1\.0\.0\/reviews\/MR-[^/]+$/, (r) => (asked++, json(r, { run, owner: { state: "alive" } })));
      await page.route(/\/api\/milestones\/1\.0\.0\/review-preview$/, (r) => json(r, { error: "読めません" }, 500));
      await reloadData(page);
      await until.visible(panel.getByRole("list", { name: "進み具合" }).getByText("調べています"));
      await until.visible(panel.getByText(/このマイルストーンは project.yaml にありません/));
      await expect.poll(() => asked, { timeout: 15_000 }).toBeGreaterThan(1);
      await page.evaluate(() => history.pushState(null, "", "/release-notes?tab=milestones"));
      await until.count(panel, 0);
      const left = asked;
      await new Promise((r) => setTimeout(r, 2500));
      expect(asked).toBe(left);
    });
  });
});

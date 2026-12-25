// 定期の取得と、入れ替わって届く応答: マイルストーンレビュー（実行中の進み具合・別の記録を読みながら・終わりの検出・隠れたとき）、
// リリースノートの生成（開始の応答より先に終わる・取消の連打と失敗）、ChatGPT の接続（空のタブ・待機中の読み直し・エラーの消え方）
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

async function prepare(env: UiEnv) {
  await env.p3(["milestone", "add", "v1", "--title", "最初のリリース"]);
  await env.p3(["milestone", "purpose", "v1", "--body", "申請の手間を減らす"]);
  const id = (JSON.parse(await env.p3(["request", "new", "申請の検索", "--milestone", "v1", "--json"])) as { id: string }).id;
  await env.p3(["new", "検索の索引を作る", "--req", id]);
  await env.p3(["move", "T001", "done", "--req", id, "--record", "申請を題で検索できるようにした"]);
  await env.p3(["request", "set", id, "status=resolved"]);
}
const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
/** 隠れた・見えた（ヘッドレスのタブは隠れないので、値を差し替えて知らせる） */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

describe.skipIf(!inject("chromium").available)("定期の取得と応答の順番", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("定期の取得", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("レビュー: 実行中の詳細は一巡に1件。前の記録と進み具合を同時に読め、隠れている間は止まり、終わったら読み直しも終わる", async () => {
    const { step } = s;
    const page = await s.open({ width: 1280 });
    const panel = page.getByRole("tabpanel", { name: "レビュー" });
    await page.goto("/release-notes?tab=review&m=v1");
    await panel.getByRole("button", { name: "レビューを実行" }).click();
    await until.visible(panel.getByRole("list", { name: "レビューの履歴" }).getByText("成功").or(panel.getByRole("list", { name: "レビューの履歴" }).getByText("完了")).first());
    const listUrl = /\/api\/milestones\/v1\/reviews$/;
    const listed = (await (await fetch(`${s.serve.url}/api/milestones/v1/reviews`)).json()) as { items: { state: string; run: { id: string; startedAt: string } }[] };
    const done = listed.items[0];
    const detail = (await (await fetch(`${s.serve.url}/api/milestones/v1/reviews/${done.run.id}`)).json()) as { run: { log: unknown[] } };
    // 実行中の run を1件足して見せる（応答はテストが決める）
    const RUN = `${done.run.id}-live`;
    let status = "running";
    let line = "調べ始めた";
    const calls: number[] = [];
    let holding: Route[] | null = null;
    const live = (text: string, st = status) => ({ ...detail, run: { ...detail.run, id: RUN, status: st, log: [{ at: "2026-12-24T00:00:00.000Z", kind: "info", text }] }, owner: { state: "alive" } });
    await page.route(listUrl, (r) => (r.request().method() === "GET" ? json(r, { items: [{ ...done, run: { ...done.run, id: RUN, status, startedAt: "2099-01-01T00:00:00.000Z" } }, ...listed.items] }) : r.fallback()));
    await page.route(`**/api/milestones/v1/reviews/${RUN}`, (r) => {
      calls.push(Date.now());
      return holding ? void holding.push(r) : json(r, live(line));
    });
    const progress = panel.getByRole("list", { name: "進み具合" });
    await step("実行中を表示しても、最初の取得は1件", async () => {
      await page.clock.install();
      await page.goto(`/release-notes?tab=review&m=v1&run=${RUN}`);
      await until.text(progress, "調べ始めた");
      expect(calls).toHaveLength(1);
      line = "2巡目";
      await page.clock.runFor(1600);
      await until.text(progress, "2巡目");
      expect(calls).toHaveLength(2);
    });
    await step("別の記録を表示していても、その結果と進み具合を同時に読める", async () => {
      await panel.getByRole("button", { name: "最後の成功結果に戻る" }).click();
      await until.visible(panel.getByRole("heading", { name: /最後の成功結果/ }));
      line = "3巡目";
      await page.clock.runFor(1600);
      await until.text(progress, "3巡目");
      expect(await panel.getByText("Loading…").count()).toBe(0);
    });
    await step("隠れている間は取りにいかず、見えたらすぐ最新にする", async () => {
      await setHidden(page, true);
      await page.clock.runFor(100);
      const before = calls.length;
      line = "見えたあと";
      await page.clock.runFor(10_000);
      expect(calls).toHaveLength(before);
      await setHidden(page, false);
      await until.text(progress, "見えたあと");
    });
    await step("前の取得が遅れて届いても、新しい進み具合を戻さない", async () => {
      holding = [];
      await page.clock.runFor(1600);
      await expect.poll(() => holding!.length, { timeout: 15_000 }).toBe(1);
      const old = holding[0];
      holding = null;
      line = "新しい進み";
      await page.getByRole("button", { name: "再読み込み", exact: true }).click();
      await until.text(progress, "新しい進み");
      await json(old, { error: "古い失敗" }, 500);
      await page.clock.runFor(50);
      await until.text(progress, "新しい進み");
      expect(await panel.getByText("古い失敗").count()).toBe(0);
    });
    await step("終わりの知らせが届かなくても、読み直しで気づいて終え、その後は取りにいかない", async () => {
      status = "failed";
      await page.clock.runFor(1600);
      await until.visible(panel.getByRole("heading", { name: /最新の実行: 失敗/ }));
      const before = calls.length;
      await page.clock.runFor(10_000);
      expect(calls).toHaveLength(before);
    });
  });

  it("生成: 開始の応答が終わりより後に届いても結果が残る。取消は1件だけ送り、失敗は知らせてやり直せる", async () => {
    const { step } = s;
    const page = await s.open({ width: 1280 });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const body = page.locator("#rn-body");
    const take = page.getByRole("button", { name: "生成の結果を編集欄へ反映" });
    let first!: { id: string; startedAt: string; status: string };
    await step("開始の応答を止めている間に終わる", async () => {
      await page.goto("/release-notes?tab=notes&m=v1");
      await body.fill("手で書いた本文");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      await page.route("**/api/release-notes/v1/generate", async (r) => {
        const res = await r.fetch();
        first = (await res.json()) as typeof first;
        await gate;
        await json(r, { ...first, status: "running", items: undefined, markdown: undefined });
      });
      await page.getByRole("button", { name: "機能の要約を生成" }).click();
      await until.visible(take);
      release();
      await until.visible(page.getByRole("button", { name: "生成し直す" }));
      await until.enabled(page.getByRole("button", { name: "生成し直す" }));
      expect(await page.getByText("生成しています…", { exact: false }).count()).toBe(0);
      await until.value(body, "手で書いた本文");
      await page.unroute("**/api/release-notes/v1/generate");
    });
    await step("取消の連打は1件だけ送り、失敗したら知らせてもう一度押せる", async () => {
      const running = { ...first, id: `${first.id}-2`, startedAt: "2099-01-01T00:00:00.000Z", status: "running" };
      let state = running;
      const held: Route[] = [];
      let sent = 0;
      await page.route("**/api/release-notes/v1/generate", (r) => json(r, running));
      await page.route(`**/api/release-generations/${running.id}`, (r) => json(r, state));
      await page.route(`**/api/release-generations/${running.id}/cancel`, (r) => void (sent++, held.push(r)));
      await page.getByRole("button", { name: "生成し直す" }).click();
      const cancel = page.getByRole("button", { name: "生成を取り消す" });
      await cancel.click();
      await until.disabled(cancel);
      await cancel.click({ force: true });
      await cancel.click({ force: true });
      expect(sent).toBe(1);
      await json(held.shift()!, { error: "届きません" }, 500);
      await until.visible(page.getByText("取り消せませんでした: 届きません"));
      // 受け付けられなかった（もう終わっていた）なら、取り消したと言わず、終わった状態にする
      await cancel.click();
      state = { ...first, id: running.id, startedAt: running.startedAt, status: "completed" };
      await expect.poll(() => held.length, { timeout: 15_000 }).toBe(1);
      await json(held.shift()!, { cancelled: false });
      await until.visible(page.getByText(/取り消しませんでした。生成はもう終わっています/));
      await until.visible(page.getByRole("button", { name: "生成し直す" }));
      expect(await page.getByText("取り消しました。", { exact: true }).count()).toBe(0);
      expect(sent).toBe(2);
      await until.value(body, "手で書いた本文");
      expect(errors).toEqual([]);
    });
  });

  it("ChatGPT の接続: 始められなければ空のタブを閉じて理由を残し、移る前に元の画面への参照を切る。待機中は3秒ごとに読み直す", async () => {
    const { step } = s;
    const page = await s.open({ width: 1280 });
    const off = { connected: false, planAllowed: false };
    const waiting = () => ({ ...off, pending: { url: "https://auth.example/start", redirectUri: "http://127.0.0.1:1455/auth/callback", expiresAt: "2099-01-01T00:00:00.000Z" } });
    let state: unknown = off;
    let fail = false;
    let loads = 0;
    let login: (r: Route) => Promise<void> = (r) => json(r, { error: "待ち受けられません" }, 500);
    await page.route("**/api/chatgpt", (r) => (loads++, fail ? json(r, { error: "状態を読めません" }, 500) : json(r, state)));
    await page.route("**/api/chatgpt/login", (r) => login(r));
    await page.route("**/api/chatgpt/cancel", (r) => json(r, {}));
    // 開いたタブの代わりを記録する
    await page.addInitScript(() => {
      const w = window as unknown as { log: unknown[]; blockPopup?: boolean };
      w.log = [];
      window.open = (url, target, features) => {
        w.log.push(["open", url, target, features]);
        if (w.blockPopup) return null;
        const tab = { opener: window as unknown, location: { set href(u: string) { w.log.push(["href", u, tab.opener === null]); } }, close: () => void w.log.push(["close"]) };
        return tab as unknown as Window;
      };
    });
    const log = () => page.evaluate(() => (window as unknown as { log: unknown[] }).log);
    const button = page.getByRole("button", { name: /ChatGPT/ }).first();
    await page.clock.install();
    await page.goto("/settings?tab=personal");

    await step("始められなければ、空のタブを閉じ、状態を取り直せても理由が残る", async () => {
      await button.click();
      await until.visible(page.getByText("待ち受けられません"));
      await until.enabled(button);
      expect(await log()).toEqual([["open", "", "_blank", undefined], ["close"]]);
    });
    await step("始められたら、参照を切ってから移る", async () => {
      login = (r) => ((state = waiting()), json(r, { url: "https://auth.example/start", redirectUri: "", expiresAt: "" }));
      await button.click();
      await until.visible(page.getByRole("link", { name: "ここを開いてください" }));
      expect((await log()).slice(2)).toEqual([["open", "", "_blank", undefined], ["href", "https://auth.example/start", true]]);
    });
    await step("待機中は3秒ごと（毎回別の内容でも作り直さない）。取れない間だけエラーを出す", async () => {
      await page.clock.runFor(100);
      const before = loads;
      for (let i = 0; i < 6; i++) await page.clock.runFor(1500);
      await expect.poll(() => loads - before, { timeout: 15_000 }).toBe(3);
      fail = true;
      await page.clock.runFor(3000);
      await until.visible(page.getByText(/状態を読めません/));
      fail = false;
      await page.clock.runFor(3000);
      await until.count(page.getByText(/状態を読めません/), 0);
    });
    await step("待機が終わったら読み直しも止まる", async () => {
      state = off;
      await page.getByRole("button", { name: "取り消す", exact: true }).click();
      await until.visible(button);
      const before = loads;
      await page.clock.runFor(10_000);
      expect(loads).toBe(before);
    });
    await step("タブを開けないときは、参照を渡さずに開き直し、待機の画面からも開ける", async () => {
      await page.evaluate(() => ((window as unknown as { blockPopup: boolean }).blockPopup = true));
      await button.click();
      await until.visible(page.getByRole("link", { name: "ここを開いてください" }));
      expect((await log()).at(-1)).toEqual(["open", "https://auth.example/start", "_blank", "noopener,noreferrer"]);
      expect(await page.getByRole("link", { name: "ここを開いてください" }).getAttribute("href")).toBe("https://auth.example/start");
    });
  });
});

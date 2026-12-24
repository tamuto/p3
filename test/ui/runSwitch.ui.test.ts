// 要望の画面で Preflight の run を切り替えたとき・取得が入れ替わって届いたとき: 確認事項の入力と未保存の印は run と質問ごと、
// run の詳細は選んでいる run の最後の取得だけ、分割案の問題は最後の確認だけを使う。応答は route で止めて順番を決める
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const ids = { clarify: "", split: "" };
const runs: Record<"a" | "b" | "s1" | "s2", string> = { a: "", b: "", s1: "", s2: "" };
type Run = { id: string; status: string; error?: string; assessment: { summary: string; clarifications: { id: string }[] } };

async function prepare(env: UiEnv) {
  const request = async (title: string, body: string) => (JSON.parse(await env.p3(["request", "new", title, "--body", "-", "--json"], body)) as { id: string }).id;
  const preflight = async (id: string) => (JSON.parse(await env.p3(["preflight", id, "--engine", "mock", "--json"])) as { id: string }).id;
  ids.clarify = await request("締め日を決める", "短い\n");
  runs.a = await preflight(ids.clarify);
  runs.b = await preflight(ids.clarify);
  ids.split = await request("分割する要望", Array.from({ length: 6 }, (_, i) => `- 項目${i + 1}`).join("\n"));
  runs.s1 = await preflight(ids.split);
  runs.s2 = await preflight(ids.split);
}

/** 一致する GET を止めて溜める。take で次の1件が届くのを待つ */
async function hold(page: Page, url: string) {
  const held: Route[] = [];
  await page.route(url, (r) => (r.request().method() === "GET" ? void held.push(r) : r.fallback()));
  const take = async () => {
    await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
    return held.shift()!;
  };
  return { take, waiting: () => held.length, release: () => page.unroute(url) };
}
/** 届いた応答が画面に出るまで（描画を2回） */
const frames = (page: Page) => page.evaluate(() => new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 50)));
const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

describe.skipIf(!inject("chromium").available)("run の切り替えと取得の順番", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("run の切り替え", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });
  const card = (page: Page, q = "Q1") => page.getByTestId(`clarification-${q}`);
  const runUrl = (id: string, run: string) => `**/api/requests/${id}/preflight/${run}`;
  const pick = (page: Page) => page.locator("select").filter({ has: page.locator(`option[value^="PF-"]`) });
  const read = async (id: string, run: string) => (await (await fetch(`${s.serve.url}/api/requests/${id}/preflight/${run}`)).json()) as Run;

  it("確認事項の入力は run ごとで、保存は表示中の run の質問に対して送る。描き直しても入力は残る", async () => {
    const { page, step } = s;
    await step("新しい run の Q1 に書きかけ、読み直しても残る", async () => {
      await page.goto(`/requests/${ids.clarify}?run=${runs.b}`);
      await card(page).getByRole("button", { name: "回答する" }).click();
      await card(page).getByLabel("回答", { exact: true }).fill("新しい run の答え");
      await reloadData(page);
      await until.visible(page.getByText("未保存の回答があります", { exact: true }));
      await until.value(card(page).getByLabel("回答", { exact: true }), "新しい run の答え");
      await until.disabled(page.getByRole("button", { name: /もう一度 Preflight/ }));
    });
    await step("古い run に切り替えると、入力も未保存の印も持ち越さない", async () => {
      await pick(page).selectOption(runs.a);
      await until.visible(card(page).getByText(`${runs.a}/Q1`));
      await until.visible(card(page).getByRole("button", { name: "回答する" }));
      expect(await card(page).getByLabel("回答", { exact: true }).count()).toBe(0);
      await until.enabled(page.getByRole("button", { name: /もう一度 Preflight/ }));
    });
    await step("古い run で答えると、その run の ID と入力だけを送る", async () => {
      await card(page).getByRole("button", { name: "回答する" }).click();
      await card(page).getByLabel("回答", { exact: true }).fill("古い run の答え");
      const sent = page.waitForRequest((r) => r.method() !== "GET" && /answer|clarif/.test(r.url()));
      await card(page).getByRole("button", { name: "回答を要望に保存" }).click();
      expect((await sent).postDataJSON()).toMatchObject({ run: runs.a, question: "Q1", answer: "古い run の答え" });
      await until.visible(card(page).getByText("古い run の答え"));
    });
  });

  it("未保存の質問が消えたら、その質問の印だけが外れる", async () => {
    const { page, step } = s;
    const full = await read(ids.clarify, runs.b);
    const start = page.getByRole("button", { name: /もう一度 Preflight/ });
    let shown = ["Q1", "Q2"];
    await page.route(runUrl(ids.clarify, runs.b), (r) =>
      json(r, { ...full, assessment: { ...full.assessment, clarifications: shown.map((id) => ({ ...full.assessment.clarifications[0], id })) } }),
    );
    await step("2つの質問に書きかける", async () => {
      await page.goto(`/requests/${ids.clarify}?run=${runs.b}`);
      for (const q of shown) {
        await card(page, q).getByRole("button", { name: "回答する" }).click();
        await card(page, q).getByLabel("回答", { exact: true }).fill(`${q} の答え`);
      }
      await until.disabled(start);
    });
    await step("1つが消えても、残りが未保存なので止まったまま", async () => {
      shown = ["Q2"];
      await reloadData(page);
      await card(page, "Q1").waitFor({ state: "detached" });
      await until.value(card(page, "Q2").getByLabel("回答", { exact: true }), "Q2 の答え");
      await until.disabled(start);
    });
    await step("最後の1つが消えたら始められる", async () => {
      shown = [];
      await reloadData(page);
      await card(page, "Q2").waitFor({ state: "detached" });
      await until.enabled(start);
      expect(await page.getByText("未保存の回答があります", { exact: true }).count()).toBe(0);
      await page.unroute(runUrl(ids.clarify, runs.b));
    });
  });

  it("切り替える前の run の取り直しが後から届いても、選んだ run の詳細が残る。同じ run では最後の取得を使う", async () => {
    const { page, step } = s;
    const [a, b] = [await read(ids.clarify, runs.a), await read(ids.clarify, runs.b)];
    const named = (r: Run, summary: string): Run => ({ ...r, assessment: { ...r.assessment, summary } });
    let release!: () => void;
    await step("古い run の回答の保存を止めたまま、新しい run へ切り替える", async () => {
      await page.goto(`/requests/${ids.clarify}?run=${runs.a}`);
      await card(page).getByRole("button", { name: /回答を直す|回答する/ }).click();
      await card(page).getByLabel("回答", { exact: true }).fill("切り替える前に送った答え");
      const gate = new Promise<void>((r) => (release = r));
      await page.route(/\/api\/requests\/[^/]+\/(answers?|clarif\w*)/, async (r) => {
        if (r.request().method() !== "GET") await gate;
        await r.continue();
      });
      await card(page).getByRole("button", { name: "回答を要望に保存" }).click();
    });
    const gotA = await hold(page, runUrl(ids.clarify, runs.a));
    const gotB = await hold(page, runUrl(ids.clarify, runs.b));
    await step("新しい run の取得を待っている間に保存が終わっても、新しい run が出る", async () => {
      await pick(page).selectOption(runs.b);
      const first = await gotB.take();
      const saved = page.waitForResponse((r) => r.request().method() !== "GET" && /answer|clarif/.test(r.url()));
      // 保存の後の読み直しが始まってから（要望と、直す前は古い run も取りにいく）、先に新しい run を、後から古い run を届ける
      const reloads = page.waitForRequest((r) => r.method() === "GET" && new URL(r.url()).pathname === `/api/requests/${ids.clarify}`);
      release();
      await Promise.all([saved, reloads]);
      await frames(page);
      await json(first, named(b, "新しい run の評価"));
      await until.visible(page.getByText("新しい run の評価"));
      // 保存の後の読み直しで、古い run を取りにいかない。前に始まっていた分が届いても変わらない
      while (gotA.waiting()) await json(await gotA.take(), named(a, "古い run の評価"));
      while (gotB.waiting()) await json(await gotB.take(), named(b, "新しい run の評価"));
      await frames(page);
      expect(await page.getByText("古い run の評価").count()).toBe(0);
      expect(await page.getByText("新しい run の評価").count()).toBeGreaterThan(0);
    });
    await step("同じ run を2回取り直し、逆の順で届いたら、後から始めたほうが残る", async () => {
      await reloadData(page);
      const one = await gotB.take();
      await reloadData(page);
      const two = await gotB.take();
      await json(two, named(b, "後の取得"));
      await until.visible(page.getByText("後の取得"));
      await json(one, named(b, "前の取得"));
      await frames(page);
      expect(await page.getByText("後の取得").count()).toBeGreaterThan(0);
      expect(await page.getByText("前の取得").count()).toBe(0);
    });
    await gotA.release();
    await gotB.release();
  });
});

// 進捗の表示範囲: 今日への移動・ズームのときの中央の日付・縦横のスクロールの後の行・空の一覧からの復帰・停止中のみの絞り込みと、
// 印から開いた詳細を閉じたときにほかの検索条件が残ること
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { PX_PER_DAY, type Zoom } from "../../packages/tasks/src/web/lib/timeline.ts";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const ids = { parent: "", child: "" };
const FILL = 30;

async function prepare(env: UiEnv) {
  const make = async (...args: string[]) => (JSON.parse(await env.p3(["request", "new", ...args, "--json"])) as { id: string }).id;
  ids.parent = await make("停止の親");
  ids.child = await make("止まる子", "--parent", ids.parent, "--tag", "止まる");
  for (const t of ["済み", "止まった", "残り"]) await env.p3(["new", t, "--req", ids.child]);
  await env.p3(["move", "T001", "done", "--req", ids.child]);
  await env.p3(["move", "T002", "doing", "--req", ids.child]);
  await env.p3(["block", "T002", "--req", ids.child, "--reason", "待ち", "--decision", "決める"]);
  // 画面より長い一覧と、画面より広い期間
  const base = await make("並べる要望");
  const dir = join(env.repo, ".p3", "requests");
  for (let i = 0; i < FILL; i++) {
    const id = `261201-aa${String(i).padStart(3, "0")}`;
    await cp(join(dir, base), join(dir, id), { recursive: true });
    const file = join(dir, id, "request.md");
    const text = (await readFile(file, "utf8")).replaceAll(base, id).replace(/^title: .*$/m, `title: 並べる要望 ${i}`);
    // 期限の早い順に並ぶので、0 が先頭、1 がその次
    const due = ["2024-01-10", "2029-06-30"][i];
    await writeFile(file, due ? text.replace(/^status: (.*)$/m, `status: $1\ndue: ${due}`) : text);
  }
}

/** 画面の中央が今日から何日後か（今日の線は、いつも描く） */
const centerFromToday = (page: Page, zoom: Zoom) =>
  page.getByTestId("schedule").evaluate((el, px) => {
    const line = el.querySelector(".z-\\[2\\]")!.getBoundingClientRect().left + 1;
    const left = el.querySelector(".sticky.left-0")!.getBoundingClientRect().right;
    return ((left + el.getBoundingClientRect().left + el.clientWidth) / 2 - line) / px;
  }, PX_PER_DAY[zoom]);
/** 描いている行（左の一覧と右の予定の ID と上端） */
const rows = (page: Page) =>
  page.getByTestId("schedule").evaluate((el) => {
    const read = (key: "row" | "lane") => [...el.querySelectorAll<HTMLElement>(`[data-${key}]`)].map((e) => `${e.dataset[key]}@${Math.round(e.getBoundingClientRect().top)}`);
    return { left: read("row"), right: read("lane") };
  });

describe.skipIf(!inject("chromium").available)("進捗の表示範囲", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("進捗の表示範囲", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });
  const schedule = () => s.page.getByTestId("schedule");
  const first = () => s.page.getByText("並べる要望 0", { exact: true });
  /** 一番下まで送り、先頭の行が描かれなくなるまで待つ */
  const toBottom = async () => {
    await until.visible(first());
    await schedule().evaluate((el) => (el.scrollTop = el.scrollHeight));
    await until.count(first(), 0);
    const r = await rows(s.page);
    expect(r.left).toEqual(r.right);
    expect(r.left.length).toBeGreaterThan(5);
    expect(r.left.length).toBeLessThan(FILL);
    // 最後の行の下端が、画面の下端にある
    const end = await schedule().evaluate((el) => el.getBoundingClientRect().top + el.clientHeight);
    expect(Math.abs(Number(r.left.at(-1)!.split("@")[1]) + 64 - end)).toBeLessThanOrEqual(1);
  };

  it("今日が見える位置で開き、ズームを変えても中央の日付が変わらず、「今日」で戻る", async () => {
    const { page, step } = s;
    let opened = 0;
    await step("開いたときと「今日」", async () => {
      await page.goto("/");
      await until.visible(schedule());
      await expect.poll(() => schedule().evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
      opened = await centerFromToday(page, "day");
      await schedule().evaluate((el) => (el.scrollLeft += 1500));
      expect(await centerFromToday(page, "day")).toBeCloseTo(opened + 1500 / PX_PER_DAY.day, 0);
      await page.getByRole("button", { name: "今日", exact: true }).click();
      await expect.poll(() => centerFromToday(page, "day")).toBeCloseTo(opened, 0);
    });
    await step("ズーム", async () => {
      await schedule().evaluate((el) => (el.scrollLeft += 6000));
      const at = await centerFromToday(page, "day");
      for (const [label, zoom] of [["週", "week"], ["月", "month"], ["日", "day"]] as const) {
        await page.getByRole("group", { name: "ズーム" }).getByText(label, { exact: true }).click();
        await until.url(page, zoom === "day" ? /\/$/ : new RegExp(`zoom=${zoom}`));
        // 中央の日付（日の単位）で合わせるので、1回につき1日までずれる
        await expect.poll(async () => Math.abs((await centerFromToday(page, zoom)) - at)).toBeLessThan(3.5);
      }
    });
  });

  it("縦に送ると見えている行だけを描き、左右の行がそろう。空の一覧から戻っても、送った先の行を描く", async () => {
    const { page, step } = s;
    await step("縦のスクロール", async () => {
      await page.goto("/");
      await toBottom();
      expect((await rows(page)).left.some((x) => x.startsWith("261201-aa000@"))).toBe(false);
    });
    await step("空の一覧から戻る", async () => {
      await page.getByRole("link", { name: "確認待ち（対応済）", exact: true }).click();
      await until.visible(page.getByText("該当する要望はありません。"));
      await page.getByRole("link", { name: "未完了", exact: true }).click();
      // 前に送った位置で戻ることがあるので、先頭まで送ってから確かめる（監視が張り直されていないと描き直さない）
      await until.visible(page.locator("[data-row]").first());
      await schedule().evaluate((el) => (el.scrollTop = 0));
      await toBottom();
    });
  });

  it("停止中のみ: 親は文脈として出て、完了率は絞る前のまま。印から詳細を開いて閉じても、ほかの検索条件は変わらない", async () => {
    const { page, step } = s;
    const row = (id: string) => page.locator(`[data-row="${id}"]`);
    await step("絞り込みと畳む操作", async () => {
      await page.goto(`/?tags=${encodeURIComponent('["止まる"]')}&zoom=week`);
      await page.getByLabel("停止中のみ").check();
      await until.visible(page.getByText("停止中 1 件・1 要望"));
      await until.visible(row(ids.parent).getByText("文脈"));
      await until.visible(row(ids.parent).getByText("配下 1/3"));
      await until.count(page.locator("[data-row]"), 2);
      await page.getByRole("button", { name: "停止の親 の子を畳む" }).click();
      await until.count(row(ids.child), 0);
      await page.getByRole("button", { name: "停止の親 の子を開く" }).click();
      await until.visible(row(ids.child));
    });
    await step("詳細の開閉", async () => {
      const before = new URL(page.url()).searchParams;
      await page.getByRole("button", { name: "T002 停止中" }).click();
      await until.visible(page.locator("aside").getByLabel("題", { exact: true }));
      const opened = new URL(page.url()).searchParams;
      expect(opened.get("task")).toBe(`${ids.child}/T002`);
      opened.delete("task");
      expect(Object.fromEntries(opened)).toEqual(Object.fromEntries(before));
      await page.locator("aside").getByRole("button", { name: "✕" }).click();
      await until.count(page.locator("aside"), 0);
      expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual(Object.fromEntries(before));
    });
  });
});

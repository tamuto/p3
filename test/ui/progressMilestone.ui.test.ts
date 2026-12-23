// 進捗の要望の行に、入っているマイルストーンの版をタイトルの下に小さく（14px）出す。行の高さ（64px）は変えず、右の予定と上下をそろえる。
// 親・子・深い子・絞り込みで文脈として出す親のどれも自分のマイルストーンを出し、改版は再読み込みで新しい版に、登録に無い p3 の ID は
// 「未登録のマイルストーン」に、以前の形式の値はそのまま出す。入っていない要望には版の行を付けず、狭い画面のタイトルは今までどおり2行まで。
// 版のある行はタイトルと版を各1行で切り、全文はヒントで見る。タイトルからも版からも同じ要望の詳細が開き、開閉の印は詳細に移らない。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { box, fontProblems, pageOverflow, type Box } from "./layout.ts";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const LONG_VERSION = "2.0.0-very-long-version-name-for-the-overflow-check-of-the-progress-rows";
const LONG_TITLE = "とても長い題の要望で、狭い画面でもタイトルが版の行と重ならないことを確かめるための文".repeat(2);
const ids = { root: "", c1: "", c2: "", c3: "", c4: "", c5: "", none: "", longNone: "", unregistered: "", legacy: "", long: "" };

/** 全部の行が見える高さ（見えている行だけを描くので） */
const TALL = 2000;

async function prepare(env: UiEnv) {
  const make = async (title: string, ...args: string[]) => (JSON.parse(await env.p3(["request", "new", title, ...args, "--json"])) as { id: string }).id;
  await env.p3(["milestone", "add", "1.1.0", "--title", "機能改善"]);
  await env.p3(["milestone", "add", LONG_VERSION, "--title", "長い版"]);
  ids.root = await make("親の要望", "--milestone", "1.1.0");
  ids.c1 = await make("子の要望", "--parent", ids.root, "--milestone", LONG_VERSION, "--tag", "child-only");
  ids.c2 = await make("孫の要望", "--parent", ids.c1, "--milestone", "1.1.0");
  ids.c3 = await make("曾孫の要望", "--parent", ids.c2);
  ids.c4 = await make("玄孫の要望", "--parent", ids.c3);
  // 子は親のマイルストーンを写して作られるので、無所属の子は外す
  for (const id of [ids.c3, ids.c4]) await env.p3(["request", "set", id, "milestone="]);
  ids.c5 = await make("深い子の要望", "--parent", ids.c4, "--milestone", "1.1.0");
  ids.none = await make("マイルストーンの無い要望");
  ids.longNone = await make(`無所属の${LONG_TITLE}`);
  ids.long = await make(`所属の${LONG_TITLE}`, "--milestone", LONG_VERSION);
  // 登録に無い参照を直接編集で作る（p3 が振った ID の形・以前の形式の版）
  ids.unregistered = await make("消えたマイルストーンの要望");
  ids.legacy = await make("以前の形式の要望");
  for (const [id, ref] of [
    [ids.unregistered, "261201-abcde"],
    [ids.legacy, "0.9.0"],
  ]) {
    const file = join(env.repo, ".p3", "requests", id, "request.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("status: draft", `status: draft\nmilestone: ${ref}`));
  }
  // 縦に送れるだけの行
  for (let i = 0; i < 12; i++) await make(`埋める要望 ${i + 1}`);
}

const row = (page: Page, id: string) => page.locator(`[data-row="${id}"]`);
const milestoneOf = (page: Page, id: string) => row(page, id).getByTestId("request-milestone");
const inside = (inner: Box, outer: Box) => inner.top >= outer.top - 0.5 && inner.bottom <= outer.bottom + 0.5 && inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
const overlap = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

/** 行が 64px で、タイトル・版・状態の印が行の中に収まり互いに重ならない */
async function rowProblems(page: Page, id: string): Promise<string[]> {
  const r = row(page, id);
  const cell = await box(r);
  const problems: string[] = [];
  if (Math.abs(cell.height - 64) > 0.5) problems.push(`${id} の行の高さが ${cell.height}`);
  const parts: [string, Locator][] = [
    ["タイトル", r.locator("span.font-medium")],
    ["状態", r.locator("a > span").first()],
  ];
  if (await milestoneOf(page, id).count()) parts.push(["版", milestoneOf(page, id)]);
  const boxes: [string, Box][] = [];
  for (const [name, l] of parts) {
    const b = await box(l);
    if (!inside(b, cell)) problems.push(`${id} の${name}が行からはみ出す`);
    boxes.push([name, b]);
  }
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) if (overlap(boxes[i][1], boxes[j][1])) problems.push(`${id} の${boxes[i][0]}と${boxes[j][0]}が重なる`);
  return problems;
}

describe.skipIf(!inject("chromium").available)("進捗の要望の行のマイルストーン", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("進捗のマイルストーン", { prepare, viewport: { width: 1280, height: TALL } });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("親・子・深い子のタイトルの下に自分の版を 14px で1行出す。未所属には付けず、登録に無い参照は共通の表示", async () => {
    const { page, step } = s;
    await step("版の表示", async () => {
      await page.goto("/");
      await until.visible(milestoneOf(page, ids.root));
      for (const [id, want] of [
        [ids.root, "1.1.0"],
        [ids.c1, LONG_VERSION],
        [ids.c2, "1.1.0"],
        [ids.c5, "1.1.0"],
        [ids.unregistered, "未登録のマイルストーン"],
        [ids.legacy, "0.9.0"],
      ])
        expect(await milestoneOf(page, id).innerText(), id).toBe(want);
      for (const id of [ids.c3, ids.c4, ids.none, ids.longNone]) expect(await milestoneOf(page, id).count(), id).toBe(0);
    });
    await step("14px・1行・タイトルの直下", async () => {
      const ms = milestoneOf(page, ids.c1);
      const style = await ms.evaluate((el) => ({ size: getComputedStyle(el).fontSize, line: getComputedStyle(el).lineHeight, white: getComputedStyle(el).whiteSpace }));
      expect(style.size).toBe("14px");
      expect(style.white).toBe("nowrap");
      const title = await box(row(page, ids.c1).locator("span.font-medium"));
      const b = await box(ms);
      expect(b.height).toBeLessThanOrEqual(parseFloat(style.line) + 0.5);
      expect(b.top).toBeGreaterThanOrEqual(title.bottom - 0.5);
      expect(await fontProblems(page.getByTestId("schedule"))).toEqual([]);
    });
  });

  it("ヒントでタイトル全文・要望 ID・版の全文を見る。タイトルと版のどちらからも同じ詳細が開き、開閉の印は移らない", async () => {
    const { page, step } = s;
    await step("ヒント", async () => {
      await page.goto("/");
      await milestoneOf(page, ids.long).hover();
      const tip = page.getByRole("tooltip");
      await until.visible(tip);
      const text = await tip.innerText();
      expect(text).toContain(`所属の${LONG_TITLE}`);
      expect(text).toContain(ids.long);
      expect(text).toContain(`マイルストーン ${LONG_VERSION}`);
    });
    await step("版から詳細へ", async () => {
      await milestoneOf(page, ids.c2).click();
      await until.url(page, new RegExp(`/requests/${ids.c2}$`));
    });
    await step("タイトルから詳細へ", async () => {
      await page.goto("/");
      await row(page, ids.c2).locator("span.font-medium").click();
      await until.url(page, new RegExp(`/requests/${ids.c2}$`));
    });
    await step("開閉の印は詳細に移らない", async () => {
      await page.goto("/");
      await row(page, ids.root).getByRole("button", { name: /の子を畳む/ }).click();
      await until.count(row(page, ids.c1), 0);
      expect(new URL(page.url()).pathname).toBe("/");
      await row(page, ids.root).getByRole("button", { name: /の子を開く/ }).click();
      await until.visible(row(page, ids.c1));
    });
  });

  it("絞り込みで文脈として出す親も自分の版を出す", async () => {
    const { page, step } = s;
    await step("タグで子だけ", async () => {
      await page.goto(`/?tags=${encodeURIComponent(JSON.stringify(["child-only"]))}`);
      await until.visible(row(page, ids.root).getByText("文脈"));
      expect(await milestoneOf(page, ids.root).innerText()).toBe("1.1.0");
      expect(await milestoneOf(page, ids.c1).innerText()).toBe(LONG_VERSION);
    });
  });

  for (const width of [1280, 375]) {
    it(`幅 ${width} で各行が 64px に収まり、長い版・タイトルが重ならず、送った後も右の予定と上下がそろう`, async () => {
      const page = await s.open({ width, height: TALL });
      await s.step(
        `幅 ${width}`,
        async () => {
          await page.goto("/");
          await until.visible(milestoneOf(page, ids.root));
          expect(await pageOverflow(page)).toEqual([]);
          for (const id of [ids.root, ids.c1, ids.c5, ids.long, ids.longNone, ids.none]) expect(await rowProblems(page, id), id).toEqual([]);
          const lineH = async (id: string) => parseFloat(await row(page, id).locator("span.font-medium").evaluate((el) => getComputedStyle(el).lineHeight));
          if (width === 375) {
            // 版のある行はタイトル1行、無い行は今までどおり2行まで
            expect((await box(row(page, ids.long).locator("span.font-medium"))).height).toBeLessThanOrEqual((await lineH(ids.long)) + 0.5);
            const twoLines = (await box(row(page, ids.longNone).locator("span.font-medium"))).height;
            expect(twoLines).toBeGreaterThan((await lineH(ids.longNone)) * 1.5);
            expect(twoLines).toBeLessThanOrEqual((await lineH(ids.longNone)) * 2 + 0.5);
          }
          // 低い画面で一番下まで送り、見えている行の左と右がそろう
          await page.setViewportSize({ width, height: 500 });
          const schedule = page.getByTestId("schedule");
          await schedule.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
          // 一番下の行（並びの最後）が描かれるまで待つ
          await until.visible(row(page, ids.none));
          // 見えている行ごとに、左の行と右の予定の行の上端・高さの差を同じ瞬間に測る（送り終わるまで待つ）
          const mismatches = () =>
            page.evaluate(() => {
              const out: string[] = [];
              const rows = [...document.querySelectorAll<HTMLElement>("[data-row]")].filter((e) => {
                const r = e.getBoundingClientRect();
                return r.bottom > 0 && r.top < window.innerHeight;
              });
              if (rows.length < 3) out.push(`見えている行が ${rows.length}`);
              for (const e of rows) {
                const id = e.getAttribute("data-row");
                const l = e.getBoundingClientRect();
                const r = document.querySelector(`[data-lane="${id}"]`)?.getBoundingClientRect();
                if (!r || Math.abs(l.top - r.top) > 0.5 || Math.abs(l.height - r.height) > 0.5) out.push(`${id}: 左 ${l.top}/${l.height} 右 ${r?.top}/${r?.height}`);
              }
              return out;
            });
          await expect.poll(mismatches, { timeout: 15_000 }).toEqual([]);
        },
        page,
      );
    });
  }

  it("版を変えて再読み込みすると新しい版を出す", async () => {
    const { page, step } = s;
    await s.env.p3(["milestone", "set", "1.1.0", "--version", "1.3.0"]);
    await step("再読み込み", async () => {
      await page.goto("/");
      await reloadData(page);
      await until.text(milestoneOf(page, ids.root), "1.3.0");
      expect(await milestoneOf(page, ids.c5).innerText()).toBe("1.3.0");
    });
  });
});

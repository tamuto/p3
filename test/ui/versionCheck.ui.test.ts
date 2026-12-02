// 開いたままの古い画面: serve が新しい版になったら、閲覧中も保存を断られたときも、外枠に「p3 が更新されました。再読み込みしてください」と
// ページの再読み込みの操作を出す。保存は送り直さず、入力は残る（tasks の新しい要望・観測の項目の登録）。サーバの版の照合は test/versionCheck.test.ts。
// 新しい版の serve は、応答の版（x-p3-version）を書き換える・要求の版を古くすることで作る。Docker も ChatGPT も使わない。
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

const HEADER = "x-p3-version";
const NOTICE = "p3 が更新されました。再読み込みしてください";

/** この画面からの API の要求の版を古くする（古いタブの画面がそのまま保存を送った状態） */
async function oldTab(page: Page) {
  await page.route("**/api/**", (route) => route.continue({ headers: { ...route.request().headers(), [HEADER]: "0.0.1" } }));
}

describe.skipIf(!inject("chromium").available)("開いたままの古い画面", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("開いたままの古い画面");
  });
  afterAll(async () => {
    await s?.close();
  });

  it("閲覧中に新しい版の応答を受けると案内を出し、ふだんは出さない", async () => {
    const page = await s.open({ width: 1280 });
    await s.step(
      "同じ版では出ない",
      async () => {
        await page.goto("/");
        await until.visible(page.getByRole("link", { name: "進捗" }));
        expect(await page.getByText(NOTICE).count()).toBe(0);
      },
      page,
    );
    await s.step(
      "応答の版が違うと出る",
      async () => {
        await page.route("**/api/**", async (route) => {
          const res = await route.fetch();
          await route.fulfill({ response: res, headers: { ...res.headers(), [HEADER]: "99.0.0" } });
        });
        await page.getByRole("button", { name: "再読み込み", exact: true }).click();
        await until.visible(page.getByText(NOTICE));
        await until.visible(page.getByRole("button", { name: "ページを再読み込み" }));
      },
      page,
    );
  });

  it("古い画面からの保存は断られ、案内を出し、入力を残す（tasks・観測）", async () => {
    const page = await s.open({ width: 1280 });
    await s.step(
      "新しい要望",
      async () => {
        await page.goto("/requests/new");
        await oldTab(page);
        await page.getByLabel("タイトル").fill("古い画面から作る");
        await page.getByRole("button", { name: "作成" }).click();
        await until.visible(page.getByText(NOTICE));
        await until.visible(page.getByText(/ページを再読み込みしてください（この操作は保存していません）/));
        await until.value(page.getByLabel("タイトル"), "古い画面から作る");
        expect(page.url()).toMatch(/\/requests\/new$/);
        expect(JSON.parse(await s.env.p3(["request", "ls", "--json"]))).toEqual([]);
      },
      page,
    );
    const obs = await s.open({ width: 375 });
    await s.step(
      "観測の項目（狭い幅）",
      async () => {
        await obs.goto("/observer/new");
        await oldTab(obs);
        await obs.getByLabel("項目キー").fill("tests.passed");
        await obs.getByLabel("名前").fill("通ったテスト");
        await obs.getByRole("button", { name: "登録する" }).click();
        await until.visible(obs.getByText(NOTICE));
        await until.value(obs.getByLabel("項目キー"), "tests.passed");
        const button = obs.getByRole("button", { name: "ページを再読み込み" });
        const box = (await button.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(375);
      },
      obs,
    );
  });
});

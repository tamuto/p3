// 観測の望ましい向き: 画面から向きを付けて登録・変更でき、再読み込み後も出る。一覧は 成果 → 問題 → 参考 の見出しで分かれ、
// カードと詳細に向きが出る（判定の色や印は付けない）。幅 375・1280 の文字の大きさと見出しは readability の観測の画面で測る。
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

describe.skipIf(!inject("chromium").available)("観測の望ましい向き", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("観測の向き", { prepare: async (env) => void (await env.p3(["observer", "key", "add", "old.item", "--name", "向きの無い項目", "--type", "number"])) });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("画面で向きを付けて登録・変更でき、一覧のまとまりとカード・詳細に出る", async () => {
    const { page, step, env } = s;
    await step("多いほど良いで登録すると詳細に出る", async () => {
      await page.goto("/observer/new");
      await page.getByLabel("項目キー").fill("tests.passed");
      await page.getByLabel("名前").fill("通ったテスト");
      await page.getByLabel("望ましい向き").selectOption({ label: "多いほど良い" });
      await page.getByRole("button", { name: "登録する" }).click();
      await until.visible(page.getByText("多いほど良い（項目の説明で、判定はしません）"));
    });
    await step("一覧は 成果 → 問題 → 参考 の見出しで分かれ、カードに向きが出る", async () => {
      await page.goto("/observer");
      const groups = page.getByRole("heading", { level: 2 });
      await until.count(groups, 3);
      expect(await groups.allInnerTexts()).toEqual(["成果（多いほど良い）", "問題（少ないほど良い）", "参考（向きなし）"]);
      const good = page.getByRole("region", { name: "成果（多いほど良い）" });
      // システムの満たした割合と、登録した項目
      expect(await good.getByRole("link").allInnerTexts()).toEqual(["完了したタスクの受け入れ基準: 満たした割合", "要望の妥当性（タスク化した評価）", "タスク案の採用率", "通ったテスト"]);
      await until.count(good.getByRole("listitem").getByText("多いほど良い", { exact: true }), 4);
      const bad = page.getByRole("region", { name: "問題（少ないほど良い）" });
      await until.visible(bad.getByRole("link", { name: "手戻り" }));
      // 要望の妥当性・採用率・案に無かったタスク（値が無くても説明と単位が読める）
      const rate = good.getByRole("listitem").filter({ has: page.getByRole("link", { name: "タスク案の採用率" }) });
      await until.visible(rate.getByText("値なし（単位 %）"));
      await until.visible(rate.getByText(/作ったタスクの数 ÷ その評価のタスク案の数/));
      const unplanned = bad.getByRole("listitem").filter({ has: page.getByRole("link", { name: "案に無かったタスク" }) });
      await until.visible(unplanned.getByText("値なし（単位 件）"));
      await unplanned.getByRole("link", { name: "案に無かったタスク" }).click();
      await until.url(page, /\/observer\/p3\.request\.unplanned_tasks/);
      await until.visible(page.getByText("少ないほど良い（項目の説明で、判定はしません）"));
      await page.goto("/observer");
      await until.visible(page.getByRole("region", { name: "参考（向きなし）" }).getByRole("link", { name: "向きの無い項目" }));
    });
    await step("値のある項目でも向きだけを変えられ、再読み込み後も出る", async () => {
      await env.p3(["observer", "value", "add", "old.item", "3"]);
      await page.goto("/observer/old.item");
      await page.getByRole("button", { name: "項目を変える" }).click();
      await until.value(page.getByLabel("望ましい向き"), "none");
      await page.getByLabel("望ましい向き").selectOption({ label: "少ないほど良い" });
      await page.getByRole("button", { name: "変える" }).click();
      await until.visible(page.getByText("少ないほど良い（項目の説明で、判定はしません）"));
      await page.reload();
      await until.visible(page.getByText("少ないほど良い（項目の説明で、判定はしません）"));
      await page.goto("/observer");
      await until.visible(page.getByRole("region", { name: "問題（少ないほど良い）" }).getByRole("link", { name: "向きの無い項目" }));
    });
  });
});

// 要望の題の入力（RequestMeta.tsx）: 日本語の変換を確定する Enter では保存せず、通常の Enter と、欄を離れたときに1回保存する
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";

const heading = (page: Page) => page.locator("main h1").first();

describe.skipIf(!inject("chromium").available)("題の入力", () => {
  let s: Scenario;
  let id = "";
  beforeAll(async () => {
    s = await openScenario("題の入力", {
      prepare: async (env) => {
        id = (JSON.parse(await env.p3(["request", "new", "題を変える要望", "--body", "- 一覧を出す", "--json"])) as { id: string }).id;
      },
    });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("変換を確定する Enter では入力を続け、通常の Enter と、欄を離れたときに1回保存する", async () => {
    const { page } = s;
    const patches: string[] = [];
    page.on("request", (r) => void (r.method() !== "GET" && r.url().includes(`/api/requests/${id}`) && patches.push(r.method())));
    const input = page.getByLabel("タイトル", { exact: true });
    await s.step("変換中の Enter では保存しない", async () => {
      await page.goto(`/requests/${id}`);
      await until.text(heading(page), "題を変える要望");
      await input.fill("変換で入れた題");
      await input.dispatchEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true });
      // 保存が始まっていれば、この往復までに要求が出ている
      await page.evaluate(() => fetch("/api/mode").then((r) => r.text()));
      expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await input.inputValue()).toBe("変換で入れた題");
      expect(patches).toEqual([]);
    });
    await s.step("通常の Enter で1回保存する", async () => {
      await input.press("Enter");
      await until.text(heading(page), "変換で入れた題");
      expect(patches).toHaveLength(1);
      await page.reload();
      await until.text(heading(page), "変換で入れた題");
    });
    await s.step("欄を離れたときも保存する", async () => {
      await input.fill("欄を離れて保存した題");
      await page.getByLabel("ステータス").focus();
      await until.text(heading(page), "欄を離れて保存した題");
      expect(patches).toHaveLength(2);
    });
  });
});

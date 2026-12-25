// 設定の「プロジェクトの基本」のブランチ: 基準ブランチとマイルストーンブランチの形を編集・元に戻す・保存でき、空欄で保存すると基準ブランチは未設定、形は stage/{version} に戻ること。
// 使えない形は理由が出て保存されないこと。読み直した設定の反映と同時に入力しても、入力が消えないこと。
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { pageOverflow } from "./layout.ts";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";

describe.skipIf(!inject("chromium").available)("ブランチの設定", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("ブランチの設定");
  });
  afterAll(async () => {
    await s?.close();
  });

  it("編集して元に戻す → 保存 → 再読み込みで残る → 使えない形は理由が出る → 空欄で既定に戻る", async () => {
    const { page, step, env } = s;
    const read = async () => JSON.parse(await env.p3(["config", "--json"])) as { baseBranch: string | null; milestoneBranchPattern: string };
    const base = page.getByLabel(/^基準ブランチ/);
    const pattern = page.getByLabel(/^マイルストーンブランチの名前/);
    const save = page.getByRole("button", { name: "保存", exact: true });

    await step("編集して元に戻す", async () => {
      await page.goto("/settings?tab=project");
      await until.visible(base);
      await until.value(pattern, "stage/{version}");
      await base.fill("develop");
      await pattern.fill("release/{version}");
      await page.getByRole("button", { name: "元に戻す" }).click();
      expect([await base.inputValue(), await pattern.inputValue()]).toEqual(["", "stage/{version}"]);
      expect(await read()).toMatchObject({ baseBranch: null, milestoneBranchPattern: "stage/{version}" });
    });

    await step("保存して、再読み込みと CLI で読める", async () => {
      await base.fill("develop");
      await pattern.fill("release/{version}");
      await save.click();
      await until.visible(page.getByText("保存しました"));
      expect(await read()).toMatchObject({ baseBranch: "develop", milestoneBranchPattern: "release/{version}" });
      await page.reload();
      await until.visible(base);
      expect([await base.inputValue(), await pattern.inputValue()]).toEqual(["develop", "release/{version}"]);
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        expect(await pageOverflow(page), `幅 ${width}`).toEqual([]);
      }
    });

    await step("使えない形は理由を出して保存しない", async () => {
      await pattern.fill("stage/{id}");
      await save.click();
      await until.visible(page.getByText(/\{version\} を含めてください/));
      expect(await read()).toMatchObject({ milestoneBranchPattern: "release/{version}" });
    });

    await step("空欄で保存すると既定に戻り、集約ブランチもその形になる", async () => {
      await env.p3(["milestone", "add", "1.5.0", "--title", "次"]);
      const rid = (JSON.parse(await env.p3(["request", "new", "検索", "--milestone", "1.5.0", "--json"])) as { id: string }).id;
      const branch = async () => (JSON.parse(await env.p3(["request", "show", rid, "--json"])) as { integration: { milestoneBranch: string } }).integration.milestoneBranch;
      expect(await branch()).toBe("release/1.5.0");
      await page.reload();
      await reloadData(page);
      await until.value(pattern, "release/{version}");
      await base.fill("");
      await pattern.fill("");
      await save.click();
      await until.visible(page.getByText("保存しました"));
      await until.value(pattern, "stage/{version}");
      expect(await read()).toMatchObject({ baseBranch: null, milestoneBranchPattern: "stage/{version}" });
      expect(await branch()).toBe("stage/1.5.0");
    });
  });

  it("読み直した設定が入力欄に出る瞬間に入力しても、入力が残って保存される", async () => {
    const { page, step, env } = s;
    const base = page.getByLabel(/^基準ブランチ/);
    for (const n of [1, 2, 3]) {
      await step(`読み直しの反映と同時の入力（${n} 回目）`, async () => {
        await page.goto("/settings?tab=project");
        await until.visible(base);
        await env.p3(["config", "set", `name=p3-${n}`]);
        // 画面のどこかに新しい名前が出たら、その場で入力する（人の入力が重なるのを待たずに作る）
        await base.evaluate((input, name) => {
          const seen = new MutationObserver(() => {
            if (!document.body.textContent.includes(name)) return;
            seen.disconnect();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, `typed-${name}`);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            document.body.dataset.typed = name;
          });
          seen.observe(document.body, { subtree: true, childList: true, characterData: true });
        }, `p3-${n}`);
        await reloadData(page);
        await page.waitForSelector(`body[data-typed="p3-${n}"]`);
        await page.getByRole("button", { name: "保存", exact: true }).click();
        await until.visible(page.getByText("保存しました"));
        expect(JSON.parse(await env.p3(["config", "--json"]))).toMatchObject({ name: `p3-${n}`, baseBranch: `typed-p3-${n}` });
      });
    }
    await step("編集していなければ、読み直した設定が出る", async () => {
      await page.goto("/settings?tab=project");
      await until.value(base, "typed-p3-3");
      await env.p3(["config", "set", "baseBranch=outside"]);
      await reloadData(page);
      await until.value(base, "outside");
    });
  });
});

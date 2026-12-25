// リリースノートの画面で、リリース済みのマイルストーンを「リリース済み（N件）」の閉じた欄にまとめる: マイルストーンのタブ（編集）と、
// リリースノート・レビューのタブの左の一覧。欄の開閉で入力が残ること、編集の間は行が欄を移らず保存して取り込むと移ること、欄の中の行にも
// 削除の制限がかかること、?m= でリリース済みを選ぶと欄が開くこと、指定の無いときの既定の選択、幅 375 / 1280 での収まりを確かめる。
// Docker も ChatGPT も使わない。保存・外の変更・競合などの共通の振る舞いは test/ui/milestoneTab.ui.test.ts
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { pageOverflow } from "./layout.ts";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

/** v3（未リリース）・v2（リリース済み・要望あり）・v1（リリース済み・ノートあり） */
async function prepare(env: UiEnv) {
  await env.p3(["milestone", "add", "v1", "--title", "最初", "--done"]);
  await env.p3(["milestone", "add", "v2", "--title", "次", "--done"]);
  await env.p3(["milestone", "add", "v3", "--title", "今の作業"]);
  await env.p3(["release-notes", "save", "v1", "--body", "最初のノート"]);
  await env.p3(["request", "new", "検索", "--milestone", "v2"]);
}

describe.skipIf(!inject("chromium").available)("リリース済みのマイルストーンの折りたたみ", () => {
  let s: Scenario;
  const panel = (page: Page) => page.getByRole("tabpanel", { name: "マイルストーン" });
  const unreleased = (page: Page) => panel(page).getByRole("list", { name: "マイルストーンの一覧", exact: true });
  const releasedList = (page: Page) => panel(page).getByRole("list", { name: "リリース済みのマイルストーンの一覧" });
  const box = (page: Page) => panel(page).locator("details");
  const ids = (l: ReturnType<typeof unreleased>) => l.getByLabel("版", { exact: true }).evaluateAll((is) => is.map((i) => (i as HTMLInputElement).value));
  const rowIn = (l: ReturnType<typeof unreleased>, id: string) => l.locator("li").filter({ has: l.page().locator(`input[aria-label="版"][value="${id}"]`) });
  const nav = (page: Page) => page.getByRole("navigation", { name: /マイルストーン/ });

  beforeAll(async () => {
    s = await openScenario("リリース済みのマイルストーンの折りたたみ", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("マイルストーンのタブ: リリース済みは閉じた欄にまとまり、開けば同じ行で編集でき、閉じても入力が残る。行は保存して取り込むと欄を移る", async () => {
    const { page, step } = s;
    await step("未リリースだけが見え、リリース済みは閉じた件数つきの欄", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.visible(panel(page).getByText("リリース済み（2件）"));
      expect(await ids(unreleased(page))).toEqual(["v3"]);
      expect(await box(page).evaluate((d) => (d as HTMLDetailsElement).open)).toBe(false);
      expect(await releasedList(page).isVisible()).toBe(false);
    });
    await step("開くと同じ編集の行があり、削除の制限もかかる（版はいつでも変えられる）", async () => {
      await panel(page).getByText("リリース済み（2件）").click();
      expect(await ids(releasedList(page))).toEqual(["v2", "v1"]);
      const v2 = rowIn(releasedList(page), "v2");
      await until.visible(v2.getByText(/要望 1 件が使っているので/));
      expect(await v2.getByLabel("版", { exact: true }).getAttribute("readonly")).toBeNull();
      expect(await v2.getByRole("button", { name: "削除" }).isDisabled()).toBe(true);
      const v1 = rowIn(releasedList(page), "v1");
      await until.visible(v1.getByText(/リリースノートがあるので/));
      expect(await v1.getByRole("button", { name: "削除" }).isDisabled()).toBe(true);
    });
    await step("名前を直して閉じ、開き直しても入力が残る。リリース済みを外しても行は動かない", async () => {
      await rowIn(releasedList(page), "v2").getByLabel("名称").fill("次（直した）");
      await rowIn(releasedList(page), "v2").getByLabel("リリース済み").uncheck();
      await rowIn(unreleased(page), "v3").getByLabel("リリース済み").check();
      await panel(page).getByText("リリース済み（2件）").click();
      expect(await releasedList(page).isVisible()).toBe(false);
      await panel(page).getByText("リリース済み（2件）").click();
      await until.value(rowIn(releasedList(page), "v2").getByLabel("名称"), "次（直した）");
      expect(await ids(unreleased(page))).toEqual(["v3"]);
      expect(await ids(releasedList(page))).toEqual(["v2", "v1"]);
      // 足した行は未リリースの最後
      await panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }).click();
      expect(await ids(unreleased(page))).toEqual(["v3", ""]);
      await unreleased(page).getByLabel("版", { exact: true }).last().fill("v4");
      await unreleased(page).getByLabel("名称").last().fill("その次");
    });
    await step("保存して取り込むと、リリース済みの付け外しが欄に反映される", async () => {
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      await until.visible(panel(page).getByText("リリース済み（2件）"));
      await expect.poll(() => ids(unreleased(page))).toEqual(["v4", "v2"]);
      expect(await ids(releasedList(page))).toEqual(["v3", "v1"]);
      const saved = JSON.parse(await s.env.p3(["milestone", "--json"])) as { version: string; title: string; done?: boolean }[];
      expect(saved.find((m) => m.version === "v2")).toMatchObject({ title: "次（直した）" });
      expect(saved.find((m) => m.version === "v2")?.done).toBeUndefined();
      expect(saved.find((m) => m.version === "v3")?.done).toBe(true);
    });
    // 足した v4 は外す（以降: 未リリース v2、リリース済み v3・v1）
    await s.env.p3(["milestone", "rm", "v4"]);
  });

  it("リリースノート・レビューのタブ: 未リリースを見える側に、リリース済みは閉じた欄。?m= でリリース済みを選ぶと欄が開き、指定が無ければ先頭の未リリースを選ぶ", async () => {
    const { page, step } = s;
    const released = await s.env.p3(["milestone", "--json"]).then((t) => (JSON.parse(t) as { version: string; done?: boolean }[]).filter((m) => m.done).map((m) => m.version));
    expect(released.sort()).toEqual(["v1", "v3"]);
    for (const tab of ["notes", "review"] as const) {
      await step(`${tab}: 既定は先頭の未リリース（v2）で、リリース済みの欄は閉じている`, async () => {
        await page.goto(`/release-notes?tab=${tab}`);
        await until.visible(nav(page).locator('[aria-current="page"]').filter({ hasText: "v2" }));
        await until.visible(nav(page).getByText("リリース済み（2件）"));
        expect(await nav(page).locator("details").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(false);
      });
      await step(`${tab}: ?m= でリリース済み（v1）を指定すると欄が開き、詳細もそのマイルストーン`, async () => {
        await page.goto(`/release-notes?tab=${tab}&m=v1`);
        await until.visible(nav(page).locator('[aria-current="page"]').filter({ hasText: "v1" }));
        expect(await nav(page).locator("details").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
        if (tab === "notes") await until.value(page.locator("#rn-body"), "最初のノート");
      });
      await step(`${tab}: 欄の中のリンクで選び直せ、タブを移っても選んだものが見える`, async () => {
        await nav(page).getByRole("link", { name: /今の作業.*v3/ }).click();
        await until.url(page, /m=v3/);
        await page.getByRole("tab", { name: tab === "notes" ? /^レビュー/ : /^リリースノート/ }).click();
        await until.visible(nav(page).locator('[aria-current="page"]').filter({ hasText: "v3" }));
        expect(await nav(page).locator("details").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
      });
    }
    await step("未リリースが無ければ、最も新しいリリース済み（v3）を選んで欄を開く。幅 375 でもはみ出さない", async () => {
      await s.env.p3(["milestone", "set", "v2", "--done"]);
      await s.pickUp();
      const narrow = await s.open({ width: 375 });
      await narrow.goto("/release-notes?tab=notes");
      await until.visible(nav(narrow).locator('[aria-current="page"]').filter({ hasText: "v3" }));
      expect(await nav(narrow).locator("details").evaluate((d) => (d as HTMLDetailsElement).open)).toBe(true);
      expect(await nav(narrow).getByText("未リリースのマイルストーンはありません。").isVisible()).toBe(true);
      expect(await pageOverflow(narrow)).toEqual([]);
    });
  });
});

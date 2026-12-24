// リリースノートの「マイルストーン」タブ: 0 件からの追加・編集・削除・リリース済みの付け外しと保存、使用中・ノートありの ID の保護、
// タブの往復で両方の書きかけが残ること、外での変更の知らせ、設定（プロジェクトの基本）とマイルストーンが互いを巻き戻さないこと、
// 旧 URL（?m=）と不正な ?tab=、project.yaml に無いノート、目的・予定機能の編集と外の変更での保存の拒否、幅 1280 / 375 での収まりを確かめる。Docker も ChatGPT も使わない。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { inViewport, pageOverflow } from "./layout.ts";
import { openScenario, UI_TIMEOUT, until, type Scenario } from "./scenario.ts";

interface Ms {
  id: string;
  title: string;
  due?: string;
  done?: boolean;
}

describe.skipIf(!inject("chromium").available)("リリースノートのマイルストーンのタブ", () => {
  let s: Scenario;
  /** マイルストーンの一覧。人が見る版を id として比べる（中の ID は p3 が振るので見ない） */
  const milestones = async () =>
    (JSON.parse(await s.env.p3(["milestone", "--json"])) as (Ms & { version: string })[]).map(({ id: _id, version, ...m }) => ({ id: version, ...m })) as Ms[];
  const projectYaml = () => join(s.env.repo, ".p3", "project.yaml");
  const panel = (page: Page) => page.getByRole("tabpanel", { name: "マイルストーン" });
  const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name}(?!レビュー)`) });
  const idInputs = (page: Page) => panel(page).getByLabel("版", { exact: true });
  const shownIds = (page: Page) => idInputs(page).evaluateAll((is) => is.map((i) => (i as HTMLInputElement).value));
  /** 「リリース済み（N件）」の欄（取り込んだときにリリース済みだった行。既定で閉じている） */
  const releasedBox = (page: Page) => panel(page).locator("details");
  /** 今その ID が出ている行（ID の入力の値で探す。未リリース → リリース済みの欄の順）。リリース済みの欄の行なら欄を開く */
  const row = async (page: Page, id: string) => {
    const i = (await shownIds(page)).indexOf(id);
    if (i < 0) throw new Error(`行がありません: ${id}`);
    const item = panel(page).locator("li").filter({ has: page.getByLabel("版", { exact: true }) }).nth(i);
    if (!(await item.isVisible())) await releasedBox(page).locator("summary").click();
    return item;
  };
  /** 要素の画面上の四角 */
  const box = async (l: Locator) => (await l.boundingBox())!;
  /** 一覧の見出し（版・名称の文字）が、行の入力欄の列の直上にあり左端がそろうか */
  const underHeading = async (list: Locator, item: Locator) => {
    for (const name of ["版", "名称"]) {
      const heading = list.locator("..").locator("[aria-hidden] > span").filter({ hasText: name });
      expect(await heading.count()).toBe(1);
      const [h, input] = [await box(heading), await box(item.getByLabel(name, { exact: true }))];
      expect(h.y + h.height).toBeLessThanOrEqual(input.y);
      expect(Math.abs(h.x - input.x)).toBeLessThan(1);
      // 行ごとのラベルは出さない
      expect(await item.getByText(`${name}必須`, { exact: true }).isVisible()).toBe(false);
    }
  };
  const reload = (page: Page) => page.getByRole("button", { name: "再読み込み" }).click();

  beforeAll(async () => {
    s = await openScenario("リリースノートのマイルストーンのタブ");
  });
  afterAll(async () => {
    await s?.close();
  });

  it("タブは レビュー・リリースノート・マイルストーン の順で、?tab が無い・不正ならマイルストーンのタブ。0 件のときはノートのタブから管理のタブへ進み、最初の 1 件を足して保存できる", async () => {
    const { page, step } = s;
    await step("タブの順と既定", async () => {
      await page.goto("/release-notes");
      await until.visible(tab(page, "マイルストーン"));
      expect(await page.getByRole("tab").allTextContents()).toEqual([expect.stringMatching(/^レビュー/), expect.stringMatching(/^リリースノート/), expect.stringMatching(/^マイルストーン/)]);
      expect(await tab(page, "マイルストーン").getAttribute("aria-selected")).toBe("true");
      await page.goto("/release-notes?tab=bogus");
      await until.visible(tab(page, "マイルストーン"));
      expect(await tab(page, "マイルストーン").getAttribute("aria-selected")).toBe("true");
    });
    await step("0 件の案内から管理のタブへ", async () => {
      await page.goto("/release-notes?tab=notes");
      expect(await tab(page, "リリースノート").getAttribute("aria-selected")).toBe("true");
      await page.getByRole("link", { name: "「マイルストーン」タブ" }).click();
      await until.url(page, /tab=milestones/);
      expect(await tab(page, "マイルストーン").getAttribute("aria-selected")).toBe("true");
      await until.visible(panel(page).getByText("マイルストーンがありません"));
    });
    await step("追加して保存する", async () => {
      await panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }).click();
      // 足した行の ID に入力の位置が移る
      expect(await idInputs(page).first().evaluate((el) => el === document.activeElement)).toBe(true);
      await page.keyboard.type("v1");
      await panel(page).getByLabel("名称").fill("最初のリリース");
      await panel(page).getByLabel("期限").fill("2026-11-30");
      await until.visible(tab(page, "マイルストーン").getByText("●"));
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect(await milestones()).toEqual([{ id: "v1", title: "最初のリリース", due: "2026-11-30" }]);
      expect(await tab(page, "マイルストーン").getByText("●").count()).toBe(0);
    });
    await step("読み直しても残り、ノートのタブに出る。?m= で開け、タブを移っても選択を保つ", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 1);
      expect(await shownIds(page)).toEqual(["v1"]);
      await page.goto("/release-notes?tab=notes&m=v1");
      expect(await tab(page, "リリースノート").getAttribute("aria-selected")).toBe("true");
      const nav = page.getByRole("navigation", { name: "マイルストーン" });
      await until.visible(nav.locator('[aria-current="page"]').filter({ hasText: "v1" }));
      // キーボードでタブを移る（→ と ←）
      await tab(page, "リリースノート").focus();
      // マイルストーン（既定）は ?tab を付けない
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => new URL(page.url()).searchParams.get("tab")).toBeNull();
      expect(await tab(page, "マイルストーン").getAttribute("aria-selected")).toBe("true");
      expect(new URL(page.url()).searchParams.get("m")).toBe("v1");
      await page.keyboard.press("ArrowLeft");
      await until.url(page, /tab=notes/);
      expect(new URL(page.url()).searchParams.get("m")).toBe("v1");
      // Home・End で端のタブへ移り、フォーカスも移る
      await page.keyboard.press("End");
      await expect.poll(() => tab(page, "マイルストーン").getAttribute("aria-selected")).toBe("true");
      await expect.poll(() => page.evaluate(() => document.activeElement?.textContent ?? "")).toMatch(/^マイルストーン/);
      await page.keyboard.press("Home");
      await expect.poll(() => page.getByRole("tab", { name: /^レビュー/ }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("リリース済みの付け外しは保存で反映し、ノートの本文・要望を変えない。ノートの保存はリリース済みを変えない。タブを往復しても両方の入力が残る", async () => {
    const { page, step } = s;
    const rid = (JSON.parse(await s.env.p3(["request", "new", "検索", "--milestone", "v1", "--json"])) as { id: string }).id;
    await s.pickUp();
    const body = page.locator("#rn-body");
    await step("ノートを書いて保存する", async () => {
      await page.goto("/release-notes?tab=notes&m=v1");
      await body.fill("## 最初のリリース\n");
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(page.getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones())[0].done).toBeUndefined();
    });
    await step("ノートに書きかけ、管理のタブでリリース済みに付けて往復しても、両方の入力が残る", async () => {
      await body.fill("## 最初のリリース\n\n- 書きかけ\n");
      await tab(page, "マイルストーン").click();
      await (await row(page, "v1")).getByLabel("リリース済み").check();
      await until.visible(tab(page, "リリースノート").getByText("●"));
      await until.visible(tab(page, "マイルストーン").getByText("●"));
      await tab(page, "リリースノート").click();
      await until.value(body, "## 最初のリリース\n\n- 書きかけ\n");
      await tab(page, "マイルストーン").click();
      expect(await (await row(page, "v1")).getByLabel("リリース済み").isChecked()).toBe(true);
    });
    await step("保存するとリリース済みになり、ノート・要望は変わらず、書きかけのノートも残る", async () => {
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones())[0].done).toBe(true);
      // 「リリース済み」の欄の行も、ラベルは欄の上
      const releasedRow = await row(page, "v1");
      await underHeading(panel(page).getByRole("list", { name: "リリース済みのマイルストーンの一覧" }), releasedRow);
      expect(await s.env.p3(["release-notes", "export", "v1"])).toBe("## 最初のリリース\n");
      const item = (JSON.parse(await s.env.p3(["request", "show", rid, "--json"])) as { item: { status: string; milestone: string } }).item;
      expect(item).toMatchObject({ status: "draft", milestone: JSON.parse(await s.env.p3(["milestone", "show", "v1", "--json"])).id });
      await tab(page, "リリースノート").click();
      await until.value(body, "## 最初のリリース\n\n- 書きかけ\n");
      // ノートのタブの一覧でも、選んでいるリリース済みは開いた「リリース済み（1件）」の欄に出る
      const nav = page.getByRole("navigation", { name: "マイルストーン" });
      await until.visible(nav.getByText("リリース済み（1件）"));
      await until.visible(nav.locator('[aria-current="page"]').filter({ hasText: "リリース済み" }));
    });
    await step("ノートを保存してもリリース済みは変わらない。外すのも保存で反映する", async () => {
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(page.getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones())[0].done).toBe(true);
      await tab(page, "マイルストーン").click();
      await (await row(page, "v1")).getByLabel("リリース済み").uncheck();
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones())[0].done).toBeUndefined();
      expect(await s.env.p3(["release-notes", "export", "v1"])).toBe("## 最初のリリース\n\n- 書きかけ\n");
    });
  });

  it("版と名称は必須。入力中は知らせず、保存を押すと空の欄の下にだけ理由を出して送らない。直して保存すると読み直しても残る", async () => {
    const { page, step } = s;
    const save = () => panel(page).getByRole("button", { name: "保存", exact: true });
    const reasons = () => panel(page).getByText(/を入力してください/);
    const focused = (l: Locator) => l.evaluate((el) => el === document.activeElement);
    let sent = 0;
    page.on("request", (r) => {
      if (r.method() === "PUT" && r.url().endsWith("/api/project")) sent++;
    });
    await step("消している間・足した直後は、理由も印も出ない", async () => {
      await page.goto("/release-notes?tab=milestones");
      await expect.poll(() => shownIds(page)).toContain("v1");
      expect(await save().isDisabled()).toBe(true);
      const v1 = await row(page, "v1");
      await v1.getByLabel("名称").fill("  ");
      await panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }).click();
      expect(await reasons().count()).toBe(0);
      expect(await panel(page).locator('[aria-invalid="true"]').count()).toBe(0);
      expect(await v1.getByLabel("名称").getAttribute("required")).not.toBeNull();
      expect(await save().isDisabled()).toBe(false);
    });
    await step("保存を押すと、空の欄ごとに1回だけ理由が出て、最初の欄に移り、何も送らない", async () => {
      await save().click();
      await until.count(reasons(), 3);
      expect(await panel(page).locator('[aria-invalid="true"]').count()).toBe(3);
      const name = (await row(page, "v1")).getByLabel("名称");
      expect(await focused(name)).toBe(true);
      expect(await name.getAttribute("aria-describedby")).toBe(await (await row(page, "v1")).getByText("名称を入力してください").getAttribute("id"));
      expect(sent).toBe(0);
    });
    await step("埋めた欄の理由は消え、また空にしても次の保存まで出ない。足した行を消すと理由も消える", async () => {
      const name = (await row(page, "v1")).getByLabel("名称");
      await name.fill("必須の確認");
      await until.count(reasons(), 2);
      await name.fill("");
      expect(await name.getAttribute("aria-invalid")).toBe("false");
      expect(await reasons().count()).toBe(2);
      await panel(page).getByRole("listitem").nth(1).getByRole("button", { name: "削除" }).click();
      await until.count(reasons(), 0);
    });
    await step("元に戻すと理由が残らない", async () => {
      await save().click();
      await until.count(reasons(), 1);
      await panel(page).getByRole("button", { name: "元に戻す" }).click();
      await until.count(reasons(), 0);
      expect(await panel(page).locator('[aria-invalid="true"]').count()).toBe(0);
    });
    await step("閉じたリリース済みの欄に不備があれば、保存で開いてその欄に移る", async () => {
      await (await row(page, "v1")).getByLabel("リリース済み").check();
      await save().click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      await page.reload();
      await expect.poll(() => shownIds(page)).toContain("v1");
      await (await row(page, "v1")).getByLabel("名称").fill("");
      await releasedBox(page).locator("summary").click();
      await expect.poll(() => releasedBox(page).getAttribute("open")).toBeNull();
      sent = 0;
      await save().click();
      await expect.poll(() => releasedBox(page).getAttribute("open")).not.toBeNull();
      await expect.poll(() => focused(releasedBox(page).getByLabel("名称"))).toBe(true);
      expect(sent).toBe(0);
      await releasedBox(page).getByLabel("名称").fill("必須の確認");
      await releasedBox(page).getByRole("checkbox", { name: "リリース済み" }).uncheck();
      await save().click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
    });
    await step("足した行も両方を入れて保存すると、読み直しても残る", async () => {
      await panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }).click();
      await panel(page).getByLabel("名称").last().fill("足した行");
      await save().click();
      await until.count(reasons(), 1);
      expect(await focused(idInputs(page).last())).toBe(true);
      await page.keyboard.type("v9");
      await until.count(reasons(), 0);
      await save().click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      await page.reload();
      await expect.poll(() => shownIds(page)).toContain("v9");
      await until.value((await row(page, "v1")).getByLabel("名称"), "必須の確認");
      await until.value((await row(page, "v9")).getByLabel("名称"), "足した行");
    });
    await step("後のシナリオのために、足した行を消して名称を戻す", async () => {
      await (await row(page, "v9")).getByRole("button", { name: "削除" }).click();
      await (await row(page, "v1")).getByLabel("名称").fill("最初のリリース");
      await save().click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
    });
  });

  it("要望・ノートのある行は消せない（理由を出す。版は変えられる）。保存の失敗では入力を残す。消した・変えた版は保存で反映する", async () => {
    const { page, step } = s;
    await s.env.p3(["milestone", "add", "v2", "--title", "次"]);
    await s.env.p3(["milestone", "add", "v3", "--title", "その次"]);
    await s.env.p3(["milestone", "add", "v0", "--title", "ノートだけ"]);
    await s.env.p3(["release-notes", "save", "v0", "--body", "ノートだけのマイルストーン"]);
    const rid = (JSON.parse(await s.env.p3(["request", "new", "通知", "--milestone", "v2", "--json"])) as { id: string }).id;
    await s.pickUp();
    await step("要望・ノートのある行は削除できず、理由が出る。版は書き換えられる", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 4);
      expect(await shownIds(page)).toEqual(["v3", "v2", "v1", "v0"]);
      const v2 = await row(page, "v2");
      await until.visible(v2.getByText(/要望 1 件が使っているので/));
      expect(await v2.getByLabel("版", { exact: true }).getAttribute("readonly")).toBeNull();
      expect(await v2.getByRole("button", { name: "削除" }).isDisabled()).toBe(true);
      const v0 = await row(page, "v0");
      await until.visible(v0.getByText(/リリースノートがあるので/));
      expect(await v0.getByLabel("版", { exact: true }).getAttribute("readonly")).toBeNull();
      expect(await v0.getByRole("button", { name: "削除" }).isDisabled()).toBe(true);
      expect(await (await row(page, "v3")).getByRole("button", { name: "削除" }).isDisabled()).toBe(false);
    });
    await step("重複する版・不正な日付は保存を拒まれ、入力が残る", async () => {
      await (await row(page, "v3")).getByLabel("版", { exact: true }).fill("v2");
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("alert").filter({ hasText: /同じ版のマイルストーンが既にあります: v2/ }));
      expect(await shownIds(page)).toEqual(["v2", "v2", "v1", "v0"]);
      await idInputs(page).first().fill("v4");
      await page.route("**/api/project", (route) =>
        // 日付の欄からは不正な値を入れられないので、送る本文の期限だけを差し替える
        route.request().method() === "PUT"
          ? route.continue({ postData: JSON.stringify({ milestones: (route.request().postDataJSON() as { milestones: Ms[] }).milestones.map((m, i) => (i ? m : { ...m, due: "2026/11/30" })) }) })
          : route.continue(),
      );
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("alert").filter({ hasText: /due/ }));
      await page.unroute("**/api/project");
      expect(await shownIds(page)).toEqual(["v4", "v2", "v1", "v0"]);
      expect((await milestones()).map((m) => m.id)).toEqual(["v3", "v2", "v1", "v0"]);
    });
    await step("使っている ID を外から外すと、サーバの規則で拒まれ理由が出る", async () => {
      // 画面の印より後に要望が付いた（画面は古い）: 消そうとするとサーバが止める
      await panel(page).getByRole("button", { name: "元に戻す" }).click();
      await (await row(page, "v3")).getByRole("button", { name: "削除" }).click();
      await s.env.p3(["request", "set", rid, "milestone=v3"]);
      await reload(page);
      // 読み直しても書きかけ（v3 を消した）は残る
      await until.visible(panel(page).getByText(/要望 1 件が使っているので/).first());
      expect(await shownIds(page)).toEqual(["v2", "v1", "v0"]);
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("alert").filter({ hasText: /使用中のマイルストーンは消せません: v3/ }));
      await s.env.p3(["request", "set", rid, "milestone=v2"]);
      await reload(page);
    });
    await step("使っていない行は消せる（保存で反映）", async () => {
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones()).map((m) => m.id)).toEqual(["v2", "v1", "v0"]);
    });
  });

  it("編集中に外で変わったら入力を残して知らせ、読み直せる。設定の基本とマイルストーンの保存は互いを巻き戻さない", async () => {
    const { page, step } = s;
    await step("編集中に CLI で足されると知らせ、入力は残る。読み直すと最新になる", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 3);
      await (await row(page, "v2")).getByLabel("名称").fill("書きかけの名前");
      await s.env.p3(["milestone", "add", "v5", "--title", "外で足した"]);
      await reload(page);
      await until.visible(panel(page).getByText(/編集中にマイルストーンが他で変わりました/));
      expect(await shownIds(page)).toEqual(["v2", "v1", "v0"]);
      await until.value((await row(page, "v2")).getByLabel("名称"), "書きかけの名前");
      await panel(page).getByRole("button", { name: "入力を捨てて最新を読み直す" }).click();
      await until.count(idInputs(page), 4);
      expect(await shownIds(page)).toEqual(["v5", "v2", "v1", "v0"]);
    });
    await step("設定の基本を編集中に外でマイルストーンが変わっても、基本の保存で巻き戻らない", async () => {
      await page.goto("/settings?tab=project");
      await page.getByLabel("プロジェクト名").fill("新しい名前");
      await s.env.p3(["milestone", "add", "v6", "--title", "外で足した2"]);
      await reload(page);
      // マイルストーンの変更は基本の「他で変わった」に数えない
      expect(await page.getByText(/編集中に設定が他で変わりました/).count()).toBe(0);
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(page.getByText("保存しました"));
      expect((await milestones()).map((m) => m.id)).toContain("v6");
      expect(readFileSync(projectYaml(), "utf8")).toContain("name: 新しい名前");
    });
    await step("マイルストーンを編集中に外で基本が変わっても、マイルストーンの保存で巻き戻らない", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 5);
      await (await row(page, "v6")).getByLabel("名称").fill("直した名前");
      await s.env.p3(["config", "set", "name=外の名前"]);
      await reload(page);
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect((await milestones()).find((m) => m.id === "v6")?.title).toBe("直した名前");
      expect(readFileSync(projectYaml(), "utf8")).toContain("name: 外の名前");
    });
  });

  it("project.yaml に無いノートは、管理のタブでは定義として出さずに知らせ、ノートのタブで読める", async () => {
    const { page, step } = s;
    await s.env.p3(["release-notes", "save", "v5", "--body", "孤立したノート"]);
    const id = JSON.parse(await s.env.p3(["milestone", "show", "v5", "--json"])).id as string;
    // project.yaml を直接編集して v5 を消す（ノートは残る）。p3 が振った ID は人に見せない
    const yaml = readFileSync(projectYaml(), "utf8");
    writeFileSync(projectYaml(), yaml.replace(new RegExp(` {2}- id: ${id}\n(?: {4}.*\n)*`), ""));
    await step("管理のタブ", async () => {
      await page.goto("/release-notes?tab=milestones");
      await reload(page);
      await until.visible(panel(page).getByText(/project\.yaml に無いマイルストーンのノート: 未登録のマイルストーン/));
      // お知らせ（ノートの一覧）と行（プロジェクトの設定）は別々に届くので、行も待つ
      await expect.poll(() => shownIds(page), { timeout: UI_TIMEOUT }).not.toContain("v5");
      expect(await page.getByText(id).count()).toBe(0);
    });
    await step("ノートのタブ（一覧から開ける。改版の前の版 v5 では開かない）", async () => {
      await page.goto("/release-notes?tab=notes");
      const nav = page.getByRole("navigation", { name: "マイルストーン" });
      await nav.getByRole("link", { name: /未登録のマイルストーン/ }).click();
      await until.visible(page.getByText("⚠ project.yaml にありません"));
      await until.value(page.locator("#rn-body"), "孤立したノート");
      expect(await page.getByText(id).count()).toBe(0);
    });
  });

  it("目的と予定機能を開いて直し、保存・読み直し・元に戻す。外で変わったら保存を断って入力を残す。タブを往復しても残る", async () => {
    const { page, step } = s;
    const goalsOf = async () => (await milestones()).find((m) => m.id === "v1") as Ms & { purpose?: string; goals?: { id: string; text: string }[] };
    const open = async () => {
      const r = await row(page, "v1");
      await r.getByRole("button", { name: /目的・予定機能/ }).click();
      return r;
    };
    await step("開いて目的と予定機能を書き、保存する", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 4);
      const r = await open();
      expect(await r.getByRole("button", { name: /目的・予定機能/ }).getAttribute("aria-expanded")).toBe("true");
      await r.getByLabel("目的").fill("在庫の確認を速くする\n店舗の負担を減らす");
      await r.getByRole("button", { name: "＋ 予定機能を追加" }).click();
      // 足した予定機能の入力に移る
      expect(await r.getByLabel("予定機能 G1", { exact: true }).evaluate((el) => el === document.activeElement)).toBe(true);
      await page.keyboard.type("在庫の一覧");
      await r.getByRole("button", { name: "＋ 予定機能を追加" }).click();
      await r.getByLabel("予定機能 G2", { exact: true }).fill("通知");
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("status").filter({ hasText: "保存しました" }));
      expect(await goalsOf()).toMatchObject({ purpose: "在庫の確認を速くする\n店舗の負担を減らす", goals: [{ id: "G1", text: "在庫の一覧" }, { id: "G2", text: "通知" }] });
    });
    await step("読み直しても残る。閉じた行に件数が出る。消して足しても ID を使い回さない。元に戻すで保存した内容に戻る", async () => {
      await page.goto("/release-notes?tab=milestones");
      await until.count(idInputs(page), 4);
      await until.visible((await row(page, "v1")).getByText("目的あり · 予定機能 2 件"));
      const r = await open();
      await until.value(r.getByLabel("目的"), "在庫の確認を速くする\n店舗の負担を減らす");
      await r.getByRole("button", { name: "予定機能 G2 を削除" }).click();
      await r.getByRole("button", { name: "＋ 予定機能を追加" }).click();
      await until.visible(r.getByLabel("予定機能 G3", { exact: true }));
      expect(await r.getByLabel("予定機能 G2", { exact: true }).count()).toBe(0);
      await panel(page).getByRole("button", { name: "元に戻す" }).click();
      await until.value(r.getByLabel("予定機能 G2", { exact: true }), "通知");
      expect(await r.getByLabel("予定機能 G3", { exact: true }).count()).toBe(0);
    });
    await step("書きかけのままタブを往復しても残る", async () => {
      const r = await row(page, "v1");
      await r.getByLabel("目的").fill("書きかけの目的");
      await tab(page, "リリースノート").click();
      await tab(page, "マイルストーン").click();
      await until.value((await row(page, "v1")).getByLabel("目的"), "書きかけの目的");
    });
    await step("外で予定機能が変わると知らせ、保存は断られて入力が残る。外の変更は上書きしない", async () => {
      await s.env.p3(["milestone", "goal", "add", "v1", "外で足した"]);
      await reload(page);
      await until.visible(panel(page).getByText(/編集中にマイルストーンが他で変わりました/));
      await panel(page).getByRole("button", { name: "保存", exact: true }).click();
      await until.visible(panel(page).getByRole("alert").filter({ hasText: /他で変わりました/ }));
      await until.value((await row(page, "v1")).getByLabel("目的"), "書きかけの目的");
      const now = await goalsOf();
      expect(now.purpose).toBe("在庫の確認を速くする\n店舗の負担を減らす");
      expect(now.goals?.map((g) => g.text)).toEqual(["在庫の一覧", "通知", "外で足した"]);
      await panel(page).getByRole("button", { name: "入力を捨てて最新を読み直す" }).click();
      await until.visible((await row(page, "v1")).getByText("目的あり · 予定機能 3 件"));
    });
  });

  for (const width of [1280, 375]) {
    it(`幅 ${width} で、管理のタブの主な操作に届き、ページが横にはみ出さない`, async () => {
      const page = await s.open({ width, height: 800 });
      await s.step(
        `幅 ${width}`,
        async () => {
          await page.goto("/release-notes?tab=milestones");
          await until.count(idInputs(page), 4);
          // 理由の出る行（長い文が折り返す）も含めて測る
          expect(await pageOverflow(page)).toEqual([]);
          const first = panel(page).getByRole("listitem").first();
          await first.scrollIntoViewIfNeeded();
          // 版と名称の見出しは、広い幅では一覧に1回、狭い幅では行ごとに欄の上。長い名称でも隣と重ならない
          await panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }).click();
          await until.count(idInputs(page), 5);
          const list = panel(page).getByRole("list", { name: "マイルストーンの一覧" });
          await panel(page).getByRole("listitem").last().getByLabel("名称").fill("とても長い名称".repeat(20));
          for (const item of [first, panel(page).getByRole("listitem").last()]) {
            const [version, title] = [await box(item.getByLabel("版", { exact: true })), await box(item.getByLabel("名称"))];
            expect(version.y).toBe(title.y);
            expect(version.x + version.width).toBeLessThanOrEqual(title.x);
            if (width === 1280) await underHeading(list, item);
            else {
              for (const [name, input] of [["版", version], ["名称", title]] as const) {
                const label = await box(item.getByText(`${name}必須`, { exact: true }));
                expect(label.y + label.height).toBeLessThanOrEqual(input.y);
                expect(Math.abs(label.x - input.x)).toBeLessThan(1);
              }
            }
          }
          expect(await pageOverflow(page)).toEqual([]);
          await panel(page).getByRole("button", { name: "元に戻す" }).click();
          await until.count(idInputs(page), 4);
          await first.scrollIntoViewIfNeeded();
          for (const [l, what] of [
            [first.getByLabel("版", { exact: true }), "ID"],
            [first.getByLabel("リリース済み"), "リリース済み"],
            [first.getByRole("button", { name: "削除" }), "削除"],
          ] as const)
            expect(await inViewport(page, l, what)).toEqual([]);
          const save = panel(page).getByRole("button", { name: "保存", exact: true });
          await save.scrollIntoViewIfNeeded();
          expect(await inViewport(page, save, "保存")).toEqual([]);
          expect(await inViewport(page, panel(page).getByRole("button", { name: "＋ マイルストーンを追加" }), "追加")).toEqual([]);
        },
        page,
      );
      await page.context().close();
    });
  }
});

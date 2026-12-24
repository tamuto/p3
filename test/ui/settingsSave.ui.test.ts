// 設定の保存と読み直しの重なり: 保存の直後に古い値へ戻らない・読み直しの前の次の入力や送信中の書き足しが残る・連打で二重に送らない・
// 参照先は共有の定義とこのマシンのパスを別々に守る・取得のエラーは取れたら消え、操作の失敗は残る。応答は route で止めて順番を決める
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page, Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, reloadData, until, type Scenario } from "./scenario.ts";

const json = (r: Route, body: unknown, status = 200) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
/** 一致する要求を止めて溜める */
async function hold(page: Page, url: string | RegExp, method: string) {
  const held: Route[] = [];
  let sent = 0;
  const handler = (r: Route) => (r.request().method() === method ? void (sent++, held.push(r)) : r.fallback());
  await page.route(url, handler);
  return {
    sent: () => sent,
    take: async () => {
      await expect.poll(() => held.length, { timeout: 15_000 }).toBeGreaterThan(0);
      return held.shift()!;
    },
    /** 溜めた分を通して、止めるのをやめる */
    end: async () => {
      await page.unroute(url, handler);
      await Promise.all(held.splice(0).map((r) => r.continue().catch(() => undefined)));
    },
  };
}
const force = { force: true, timeout: 1000 } as const;

describe.skipIf(!inject("chromium").available)("設定の保存と読み直し", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("設定の保存と読み直し", {
      prepare: async (env) => {
        for (const d of ["docs", "docs2", "docs3"]) mkdirSync(join(env.root, d));
        await env.p3(["repo", "add", "docs", join(env.root, "docs"), "role=文書"]);
        await env.p3(["repo", "add", "infra", "role=基盤"]);
      },
    });
  });
  afterAll(async () => {
    await s?.close();
  });
  const config = async () => JSON.parse(await s.env.p3(["config", "--json"])) as { name: string; description: string; baseBranch: string | null };

  it("基本: 保存の直後に旧値へ戻らず、読み直しの前の次の入力と送信中の書き足しが残り、連打しても1件だけ送る", async () => {
    const { page, step } = s;
    const name = page.getByLabel("プロジェクト名");
    const base = page.getByLabel(/^基準ブランチ/);
    const save = page.getByRole("button", { name: /^保存(中…)?$/ });
    const undo = page.getByRole("button", { name: "元に戻す" });
    await page.goto("/settings?tab=project");
    await until.visible(name);
    const old = await name.inputValue();

    await step("保存の応答の後、読み直しが届くまでも保存した値のまま", async () => {
      // 入力欄に出た値を全部覚える（一瞬だけ戻るのも見つける）
      await name.evaluate((el) => {
        const w = window as unknown as { seen: string[] };
        w.seen = [];
        const look = () => {
          const v = (el as HTMLInputElement).value;
          if (w.seen.at(-1) !== v) w.seen.push(v);
          requestAnimationFrame(look);
        };
        look();
      });
      const project = await hold(page, /\/api\/project$/, "GET");
      await name.fill("保存した名前");
      await save.click();
      await until.visible(page.getByText("保存しました", { exact: true }));
      await project.take().then((r) => r.continue());
      await project.end();
      await expect.poll(async () => (await config()).name).toBe("保存した名前");
      await page.waitForFunction(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true)))));
      const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
      expect(seen.slice(seen.indexOf("保存した名前"))).toEqual(["保存した名前"]);
      expect(seen[0]).toBe(old);
    });
    await step("読み直しの前に次を書き始めても消えず、「元に戻す」は保存した値に戻す", async () => {
      const project = await hold(page, /\/api\/project$/, "GET");
      await name.fill("二回目");
      await save.click();
      await until.visible(page.getByText("保存しました", { exact: true }));
      await name.fill("書きかけ");
      await undo.click();
      await until.value(name, "二回目");
      await name.fill("書きかけ");
      await project.end();
      await until.text(page.locator("body"), /二回目/);
      await until.value(name, "書きかけ");
      expect(await page.getByText(/編集中に設定が他で変わりました/).count()).toBe(0);
      await undo.click();
      await until.value(name, "二回目");
    });
    await step("送っている間の連打は1件。書き足した分は未保存で残る", async () => {
      const put = await hold(page, /\/api\/project$/, "PUT");
      await name.fill("三回目");
      await save.click();
      const r = await put.take();
      await save.click(force).catch(() => undefined);
      await base.fill("develop");
      await save.click(force).catch(() => undefined);
      expect(put.sent()).toBe(1);
      await r.continue();
      await until.visible(page.getByText(/保存中に変えた分は、まだ保存していません/));
      await put.end();
      await until.value(base, "develop");
      expect(await config()).toMatchObject({ name: "三回目", baseBranch: null });
      await save.click();
      await until.visible(page.getByText("保存しました", { exact: true }));
      await expect.poll(config).toMatchObject({ name: "三回目", baseBranch: "develop" });
    });
    await step("失敗したら入力と印が残り、タブを往復してもやり直せる。ほかのタブの印は残る", async () => {
      const tab = (label: string) => page.getByRole("tab", { name: new RegExp(`^${label}`) });
      const plain = await tab("プロジェクトの基本").innerText();
      await tab("参照先").click();
      const repos = await tab("参照先").innerText();
      await page.locator("fieldset").filter({ hasText: "参照先を足す" }).getByLabel(/^名前/).fill("書きかけの参照先");
      await expect.poll(() => tab("参照先").innerText()).not.toBe(repos);
      await tab("プロジェクトの基本").click();
      const put = await hold(page, /\/api\/project$/, "PUT");
      await name.fill("四回目");
      await save.click();
      await json(await put.take(), { error: "書けません" }, 500);
      await put.end();
      await until.visible(page.getByText(/書けません/));
      await tab("個人").click();
      expect(await tab("プロジェクトの基本").innerText()).not.toBe(plain);
      await tab("プロジェクトの基本").click();
      await until.value(name, "四回目");
      await save.click();
      await until.visible(page.getByText("保存しました", { exact: true }));
      await expect.poll(() => tab("プロジェクトの基本").innerText()).toBe(plain);
      expect(await tab("参照先").innerText()).not.toBe(repos);
    });
    await step("編集していなければ、外での変更に追従する", async () => {
      await s.env.p3(["config", "set", "name=外の名前"]);
      await reloadData(page);
      await until.value(name, "外の名前");
    });
  });

  it("参照先: 共有の定義とパスを別々に守り、連打で二重に送らず、失敗は残り、取得のエラーは取れたら消える", async () => {
    const { page, step, env } = s;
    const card = (name: string) => page.locator("li").filter({ has: page.getByText(`/workspace/${name}`, { exact: true }) });
    const role = (name: string) => card(name).getByLabel("役割", { exact: true }).first();
    const path = (name: string) => card(name).getByLabel(/^このマシンのパス/);
    const button = (name: string, label: string) => card(name).getByRole("button", { name: label, exact: true });
    const list = async () => JSON.parse(await env.p3(["repo", "ls", "--json"])) as unknown;
    const mark = page.getByRole("tab", { name: /^参照先/ });
    /** 別の画面で docs のパスを変える（個人設定はサーバが覚えているので、CLI で変えても動いているサーバには出ない） */
    const other = await s.open({ width: 1280 });
    const otherScreen = async (to: string) => {
      await other.goto("/settings?tab=repos");
      const li = other.locator("li").filter({ has: other.getByText("/workspace/docs", { exact: true }) });
      await li.getByLabel(/^このマシンのパス/).fill(to);
      const done = other.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/repos/docs/path"));
      await li.getByRole("button", { name: "登録", exact: true }).click();
      expect((await done).status()).toBe(200);
    };
    page.on("dialog", (d) => void d.accept());
    await page.goto("/settings?tab=repos");
    await until.value(role("docs"), "文書");
    const clean = await mark.innerText();
    const [d1, d2, d3] = ["docs", "docs2", "docs3"].map((d) => join(env.root, d));

    await step("パスの編集中に外で役割とパスが変わる: 書きかけのパスは残り、役割は最新", async () => {
      await path("docs").fill(`${d2}-書きかけ`);
      // パスを先に変える（新しい役割が出たら、変わったパスも届いている）
      await otherScreen(d3);
      await env.p3(["repo", "set", "docs", "role=外で変えた役割"]);
      await reloadData(page);
      await until.value(role("docs"), "外で変えた役割");
      await until.value(path("docs"), `${d2}-書きかけ`);
      expect(await mark.innerText()).not.toBe(clean);
    });
    await step("役割の編集中は役割が残り、編集していないパスは最新", async () => {
      await path("docs").fill(d3);
      await role("docs").fill("書きかけの役割");
      await env.p3(["repo", "set", "docs", "role=もう一度外で"]);
      await otherScreen(d1);
      await reloadData(page);
      await until.value(path("docs"), d1);
      await until.value(role("docs"), "書きかけの役割");
    });
    await step("別のカードの保存の連打は1件で、ほかのカードの入力は残る。前後の空白は整えて保存され、印が残らない", async () => {
      const patch = await hold(page, /\/api\/repos\/infra$/, "PATCH");
      await role("infra").fill("  基盤の定義  ");
      await button("infra", "保存").click();
      const r = await patch.take();
      await button("infra", "保存").click(force).catch(() => undefined);
      expect(patch.sent()).toBe(1);
      await r.continue();
      await patch.end();
      await until.enabled(button("infra", "消す…"));
      await until.count(card("infra").getByText("未保存の変更があります"), 0);
      await until.value(role("docs"), "書きかけの役割");
      await button("docs", "保存").click();
      await expect.poll(() => mark.innerText()).toBe(clean);
    });
    await step("パスの登録・外すの連打は1件。登録した値になり、外すと空になる", async () => {
      const put = await hold(page, /\/api\/repos\/docs\/path$/, "PUT");
      await path("docs").fill(` ${d2} `);
      await button("docs", "登録").click();
      const r = await put.take();
      await button("docs", "登録").click(force).catch(() => undefined);
      expect(put.sent()).toBe(1);
      await r.continue();
      await put.end();
      await until.value(path("docs"), d2);
      await expect.poll(() => mark.innerText()).toBe(clean);
      const del = await hold(page, /\/api\/repos\/docs\/path$/, "DELETE");
      await path("docs").fill(`${d2}/x`);
      await button("docs", "外す").click();
      const x = await del.take();
      await button("docs", "外す").click(force).catch(() => undefined);
      expect(del.sent()).toBe(1);
      await x.continue();
      await del.end();
      await until.value(path("docs"), "");
      await until.count(button("docs", "外す"), 0);
    });
    await step("取得のエラーは取れたら消え、操作の失敗は残ってやり直せる", async () => {
      const patch = await hold(page, /\/api\/repos\/infra$/, "PATCH");
      await role("infra").fill("変えたい役割");
      await button("infra", "保存").click();
      await json(await patch.take(), { error: "書けません" }, 500);
      await patch.end();
      await until.visible(card("infra").getByText("書けません"));
      const fail = (r: Route) => json(r, { error: "読めません" }, 500);
      await page.route(/\/api\/repos$/, fail);
      await reloadData(page);
      await until.visible(page.getByText("参照先を読み込めませんでした: 読めません"));
      await page.unroute(/\/api\/repos$/, fail);
      await reloadData(page);
      await until.count(page.getByText("参照先を読み込めませんでした: 読めません"), 0);
      await until.visible(card("infra").getByText("書けません"));
      await until.value(role("infra"), "変えたい役割");
      await button("infra", "保存").click();
      await until.count(card("infra").getByText("書けません"), 0);
      await until.count(card("infra").getByText("未保存の変更があります"), 0);
    });
    await step("足す・消すの連打は1件。足せたら入力が空になる", async () => {
      const add = page.locator("fieldset").filter({ hasText: "参照先を足す" });
      const post = await hold(page, /\/api\/repos$/, "POST");
      await add.getByLabel(/^名前/).fill("lib");
      await add.getByLabel("役割").fill("ライブラリ");
      const put = add.getByRole("button", { name: "足す", exact: true });
      await put.click();
      const r = await post.take();
      await put.click(force).catch(() => undefined);
      expect(post.sent()).toBe(1);
      await json(r, { error: "足せません" }, 500);
      await post.end();
      await until.visible(add.getByText("足せません"));
      await until.value(add.getByLabel(/^名前/), "lib");
      await put.click();
      await until.visible(card("lib"));
      await until.value(add.getByLabel(/^名前/), "");
      await until.value(add.getByLabel("役割"), "");
      const del = await hold(page, /\/api\/repos\/lib$/, "DELETE");
      await button("lib", "消す…").click();
      await button("lib", "消す").click();
      const x = await del.take();
      await button("lib", "消す").click(force).catch(() => undefined);
      expect(del.sent()).toBe(1);
      await x.continue();
      await del.end();
      await until.count(card("lib"), 0);
      expect(JSON.stringify(await list())).not.toContain('"lib"');
    });
  });
});

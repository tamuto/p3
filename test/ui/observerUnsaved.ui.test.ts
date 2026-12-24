// 観測の画面とプロジェクトの切り替え: 項目・値の入力中は確かめ、残れば入力が残り、破棄すれば送らずに移る。送っている保存は、全部の結果が
// 決まるまで元の画面で待つ。はじめの状態・元に戻した入力・保存や取消の後は確かめない
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Route } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const P3_BIN = fileURLToPath(new URL("../p3.mjs", import.meta.url));

async function prepare(env: UiEnv) {
  const other = join(env.root, "second");
  await mkdir(other, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: other, env: env.env });
  execFileSync("node", [P3_BIN, "init", "--yes", "--project", "second", "--description", "2つ目"], { cwd: other, env: env.env });
}

describe.skipIf(!inject("chromium").available)("観測の画面とプロジェクトの切り替え", () => {
  let s: Scenario;
  /** 画面が送った変更（メソッドとパス） */
  const sent: string[] = [];
  beforeAll(async () => {
    s = await openScenario("観測とプロジェクトの切り替え", { prepare, serveArgs: ["--all-projects"] });
    const made = await fetch(`${s.serve.url}/api/projects`).then((r) => r.json() as Promise<{ projects: { name: string; generation: string }[] }>);
    const generation = made.projects.find((p) => p.name === "uitest")!.generation;
    const post = (path: string, body: unknown) =>
      fetch(`${s.serve.url}/api/projects/uitest/observer${path}`, { method: "POST", headers: { "content-type": "application/json", "x-p3-project-generation": generation }, body: JSON.stringify(body) });
    const key = await post("/keys", { key: "cost.total", name: "費用", type: "number" });
    if (!key.ok) throw new Error(`観測の項目を作れません: ${await key.text()}`);
    s.page.on("request", (r) => {
      if (r.method() !== "GET" && r.url().includes("/api/")) sent.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
  });
  afterAll(async () => {
    await s?.close();
  });
  beforeEach(() => void (sent.length = 0));
  const switcher = () => s.page.getByLabel("プロジェクト", { exact: true });
  const dialog = () => s.page.getByRole("dialog", { name: "保存していない入力があります" });
  const value = () => s.page.getByLabel(/^値（/);
  const openKey = () => s.page.goto("/projects/uitest/observer/cost.total");
  const VALUES = "/api/projects/uitest/observer/keys/cost.total/values";
  /** 切り替えようとして、確かめが出て、残る */
  const asked = async () => {
    await until.idle(s.page);
    await switcher().selectOption("second");
    await until.visible(dialog());
    await dialog().getByRole("button", { name: "このプロジェクトに残る" }).click();
    await dialog().waitFor({ state: "hidden" });
    await until.value(switcher(), "uitest");
  };
  /** 確かめずに切り替わる */
  const movesAtOnce = async () => {
    await until.idle(s.page);
    await switcher().selectOption("second");
    await until.url(s.page, /\/projects\/second\/$/);
    expect(await dialog().count()).toBe(0);
  };

  it("値の入力中は確かめる。残れば選択と入力が残り、破棄すれば送らずに移る。元に戻せば確かめない", async () => {
    const { page, step } = s;
    await step("残る・破棄する", async () => {
      await openKey();
      await value().fill("12");
      await page.getByLabel("メモ（任意）").fill("書きかけのメモ");
      await asked();
      await until.value(value(), "12");
      await until.value(page.getByLabel("メモ（任意）"), "書きかけのメモ");
      await until.idle(s.page);
      await switcher().selectOption("second");
      await dialog().getByRole("button", { name: "入力を破棄して切り替える" }).click();
      await until.url(page, /\/projects\/second\/$/);
      expect(sent).toEqual([]);
    });
    await step("版で絞った画面の、はじめの入力と、元に戻した入力", async () => {
      await page.goto("/projects/uitest/observer/cost.total?m=1.0.0");
      await until.value(page.getByLabel(/^マイルストーン（任意/), "1.0.0");
      await page.getByLabel(/^マイルストーン（任意/).fill("");
      await asked();
      await page.getByLabel(/^マイルストーン（任意/).fill("1.0.0");
      await movesAtOnce();
    });
  });

  it("項目の作成と変更も、変えたときと保存に失敗したときに確かめ、取消・保存の後は確かめない。値の入力が残っていれば確かめる", async () => {
    const { page, step } = s;
    await step("作成", async () => {
      await page.goto("/projects/uitest/observer/new");
      await page.getByLabel("項目キー").fill("bad key");
      await page.getByLabel("名前").fill("名前");
      await page.getByRole("button", { name: "登録する" }).click();
      await until.visible(page.getByRole("alert").first());
      await asked();
      await page.getByLabel("項目キー").fill("made.key");
      await page.getByRole("button", { name: "登録する" }).click();
      await until.url(page, /\/observer\/made\.key$/);
      await until.visible(value());
      await movesAtOnce();
    });
    await step("変更と値の入力が両方あるとき、片方を取り消しても、もう片方が残っていれば確かめる", async () => {
      sent.length = 0;
      await openKey();
      await page.getByRole("button", { name: "項目を変える" }).click();
      await page.getByLabel("名前").fill("費用の合計");
      await value().fill("3");
      await asked();
      await page.getByRole("button", { name: "やめる" }).click();
      await asked();
      await value().fill("");
      await page.getByRole("button", { name: "項目を変える" }).click();
      await page.getByLabel("望ましい向き").selectOption({ index: 1 });
      await asked();
      await page.getByRole("button", { name: "変える", exact: true }).click();
      await until.visible(page.getByRole("button", { name: "項目を変える" }));
      expect(sent).toEqual(["PUT /api/projects/uitest/observer/keys/cost.total"]);
      await movesAtOnce();
    });
  });

  it("送っている保存があれば、破棄を選んでも全部の結果が決まるまで待ち、元のプロジェクトにだけ送る。失敗しても待ちは解ける", async () => {
    const { page, step } = s;
    await step("足した値の応答を止めて切り替える", async () => {
      const held: Route[] = [];
      await page.route(`**${VALUES}`, (r) => (r.request().method() === "POST" ? void held.push(r) : r.fallback()));
      await openKey();
      await value().fill("7");
      await page.getByRole("button", { name: "足す", exact: true }).click();
      await expect.poll(() => held.length).toBe(1);
      await until.idle(s.page);
      await switcher().selectOption("second");
      await dialog().getByRole("button", { name: "入力を破棄して切り替える" }).click();
      await until.visible(page.getByRole("status").filter({ hasText: "保存の完了を待っています" }));
      expect([await switcher().isDisabled(), new URL(page.url()).pathname]).toEqual([true, "/projects/uitest/observer/cost.total"]);
      await held[0].continue();
      await until.url(page, /\/projects\/second\/$/);
      expect(sent).toEqual([`POST ${VALUES}`]);
      await page.unroute(`**${VALUES}`);
    });
    await step("足した値は元のプロジェクトにある。保存の失敗の後は、入力が残って確かめる", async () => {
      await openKey();
      await until.visible(page.getByRole("cell", { name: "7", exact: true }));
      await page.route(`**${VALUES}`, (r) => r.fulfill({ status: 500, contentType: "application/json", body: '{"error":"書けません"}' }));
      await value().fill("8");
      await page.getByRole("button", { name: "足す", exact: true }).click();
      await until.visible(page.getByText("書けません"));
      await asked();
      await until.value(value(), "8");
      await page.unroute(`**${VALUES}`);
      await page.getByRole("button", { name: "足す", exact: true }).click();
      await until.visible(page.getByRole("cell", { name: "8", exact: true }));
      await movesAtOnce();
    });
  });
});

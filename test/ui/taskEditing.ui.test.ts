// タスク詳細の未保存の扱い: 通常の欄・受け入れ基準・停止理由のどれかが未保存なら、プロジェクトを切り替える前に確かめる。基準の行の
// 追加・並べ替え・削除と空の行、自分の保存の後の版、外で消えたときに入力が残ること、別のタスクに編集が残らないこと
import { mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const P3_BIN = fileURLToPath(new URL("../p3.mjs", import.meta.url));
let id = "";

async function prepare(env: UiEnv) {
  const other = join(env.root, "second");
  await mkdir(other, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: other, env: env.env });
  execFileSync("node", [P3_BIN, "init", "--yes", "--project", "second", "--description", "2つ目"], { cwd: other, env: env.env });
  id = (JSON.parse(await env.p3(["request", "new", "詳細の編集", "--json"])) as { id: string }).id;
  for (const t of ["一つ目", "二つ目", "消えるもの"]) await env.p3(["new", t, "--req", id, "--criterion", "はじめの基準", "--criterion", "次の基準"]);
  await env.p3(["move", "T001", "doing", "--req", id]);
}

describe.skipIf(!inject("chromium").available)("タスク詳細の未保存の扱い", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("タスク詳細の未保存の扱い", { prepare, serveArgs: ["--all-projects"] });
  });
  afterAll(async () => {
    await s?.close();
  });
  const drawer = () => s.page.locator("aside");
  const open = (task: string) => s.page.goto(`/projects/uitest/requests/${id}/board?task=${task}`);
  /** 切り替えようとして、確かめが出たら残る */
  const staysOnSwitch = async () => {
    const dialog = s.page.getByRole("dialog", { name: "保存していない入力があります" });
    await s.page.getByLabel("プロジェクト", { exact: true }).selectOption("second");
    await until.visible(dialog);
    await dialog.getByRole("button", { name: "このプロジェクトに残る" }).click();
    await dialog.waitFor({ state: "hidden" });
  };

  it("通常の欄・基準・停止理由のどれが未保存でも切り替える前に確かめ、全部解消すると確かめずに切り替わる", async () => {
    const { page, step } = s;
    await step("通常の欄", async () => {
      await open("T001");
      await drawer().getByLabel("本文 (Markdown)").fill("書きかけ");
      await staysOnSwitch();
      await until.value(drawer().getByLabel("本文 (Markdown)"), "書きかけ");
      await drawer().getByRole("button", { name: "破棄" }).click();
      await until.value(drawer().getByLabel("本文 (Markdown)"), "");
    });
    await step("基準: 足す・並べ替える・消す。空の行は保存できない", async () => {
      await drawer().getByRole("button", { name: "基準を編集" }).click();
      const save = drawer().getByRole("button", { name: "基準を保存" });
      await until.disabled(save);
      await drawer().getByRole("button", { name: "項目を追加" }).click();
      await until.visible(drawer().getByText("空の項目があります。文を書くか削除してください"));
      await until.disabled(save);
      await staysOnSwitch();
      await drawer().getByLabel("受け入れ基準 新しい項目 3").fill("足した基準");
      await drawer().getByRole("button", { name: "新しい項目 3 を上へ" }).click();
      await drawer().getByRole("button", { name: "A1 を削除" }).click();
      await save.click();
      await until.visible(drawer().getByRole("listitem", { name: "受け入れ基準 A3" }).getByText("足した基準"));
      expect(await drawer().getByRole("listitem", { name: /^受け入れ基準/ }).evaluateAll((l) => l.map((x) => x.getAttribute("aria-label")))).toEqual(["受け入れ基準 A3", "受け入れ基準 A2"]);
    });
    await step("停止理由", async () => {
      await drawer().getByRole("button", { name: "停止理由を付ける" }).click();
      await drawer().getByLabel(/止まっている理由/).fill("待ち");
      await staysOnSwitch();
      await drawer().getByRole("region", { name: "停止理由" }).getByRole("button", { name: "取消" }).click();
    });
    await step("全部解消", async () => {
      await page.getByLabel("プロジェクト", { exact: true }).selectOption("second");
      await until.url(page, /\/projects\/second\/$/);
    });
  });

  it("別のタスクへ移ると、基準と証拠の編集は残らない", async () => {
    const { page, step } = s;
    await step("証拠を書きかけて移る", async () => {
      await open("T001");
      await drawer().getByRole("button", { name: "A2 の証拠を登録" }).click();
      await drawer().getByLabel(/証拠（必須）/).fill("書きかけの証拠");
      await page.evaluate((u) => history.pushState(null, "", u), `/projects/uitest/requests/${id}/board?task=T002`);
      await until.value(drawer().getByLabel("題", { exact: true }), "二つ目");
      await until.enabled(drawer().getByRole("button", { name: "A2 の証拠を登録" }));
      expect(await drawer().getByLabel(/証拠（必須）/).count()).toBe(0);
    });
  });
});

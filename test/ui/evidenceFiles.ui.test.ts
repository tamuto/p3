// タスクの証拠のファイル: タスクの詳細の「証拠のファイル」で、一覧（画像の縮小表示・基準・説明）・キーボードでの拡大と閉じる・
// 足す（基準と説明は任意）・だめなファイルの理由・外す。保存しても編集中の本文の入力は残る。基準を消した後も付けたときの基準を出し、
// アーカイブしたタスクの詳細からも原本を確かめられる（足す・外すは無い）。幅 375 でもはみ出さない。状態は CLI で用意する
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { pageOverflow } from "./layout.ts";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const ids = { req: "" };

async function prepare(env: UiEnv) {
  const j = async (args: string[], input?: string) => JSON.parse(await env.p3([...args, "--json"], input)) as { id: string };
  ids.req = (await j(["request", "new", "経費の申請を見直す", "--body", "-"], "申請の画面を見直す。\n")).id;
  const req = ["--req", ids.req];
  await env.p3(["new", "一覧を直す", ...req, "--criterion", "幅 375 で一覧が読める", "--criterion", "消す基準"]);
  await env.p3(["new", "アーカイブする", ...req]);
  const dir = await mkdtemp(join(tmpdir(), "p3-ui-files-"));
  await writeFile(join(dir, "一覧.png"), PNG);
  await writeFile(join(dir, "run.log"), "ok\n");
  await env.p3(["evidence-file", "T001", ...req, "add", join(dir, "一覧.png"), "--criterion", "A2", "--description", "幅 375 の一覧"]);
  await env.p3(["criteria", "T001", ...req, "rm", "A2"]);
  await env.p3(["evidence-file", "T002", ...req, "add", join(dir, "run.log")]);
  await env.p3(["archive", "T002", ...req]);
}

describe.skipIf(!inject("chromium").available)("タスクの証拠のファイル", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("証拠のファイル", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("一覧・拡大・足す・理由・外す。本文の入力は残り、アーカイブの詳細からも読める", async () => {
    const { page, step } = s;
    const drawer = page.locator("aside");
    const files = drawer.getByRole("list", { name: "証拠のファイル" });
    page.on("dialog", (d) => void d.accept());

    await step("詳細に一覧が出る（画像・付けたときの基準・今は無い基準の知らせ・説明）", async () => {
      await page.goto(`/requests/${ids.req}/board`);
      await page.locator("section article").filter({ hasText: "T001" }).click();
      await until.visible(drawer.getByRole("heading", { name: "証拠のファイル 1" }));
      await until.visible(files.getByText("一覧.png"));
      await until.visible(files.getByText("消す基準"));
      await until.visible(files.getByText("（この基準は今はありません）"));
      await until.visible(files.getByText("幅 375 の一覧"));
      await until.visible(files.getByRole("img", { name: "幅 375 の一覧" }));
    });

    await step("キーボードで拡大し、Esc で拡大だけを閉じる", async () => {
      await files.getByRole("button", { name: "拡大", exact: true }).focus();
      await page.keyboard.press("Enter");
      const zoom = page.getByRole("dialog", { name: "幅 375 の一覧" });
      await until.visible(zoom);
      await page.keyboard.press("Escape");
      await expect.poll(() => zoom.isVisible()).toBe(false);
      await until.visible(drawer.getByRole("heading", { name: "証拠のファイル 1" }));
    });

    await step("本文を書きかけのまま、だめなファイルは理由を出し、よいファイルは基準と説明つきで足せる", async () => {
      const body = drawer.getByLabel("本文 (Markdown)");
      await body.fill("書きかけの本文");
      const picker = drawer.getByLabel("証拠のファイルを選ぶ");
      await picker.setInputFiles({ name: "a.exe", mimeType: "application/octet-stream", buffer: Buffer.from("x") });
      await drawer.getByRole("button", { name: "置く" }).click();
      await until.visible(drawer.getByText(/置けませんでした: 置けるのは PNG \/ JPEG \/ xlsx \/ テキスト/));
      await picker.setInputFiles({ name: "test.log", mimeType: "text/plain", buffer: Buffer.from("pass\n") });
      await drawer.getByLabel("受け入れ基準（任意）").selectOption("A1");
      await drawer.getByLabel("説明（任意）").fill("テストの結果");
      await drawer.getByRole("button", { name: "置く" }).click();
      await until.visible(drawer.getByRole("heading", { name: "証拠のファイル 2" }));
      await until.visible(files.getByText("テストの結果"));
      await until.visible(files.getByText("幅 375 で一覧が読める"));
      await until.value(body, "書きかけの本文");
      const href = await files.getByRole("listitem").filter({ hasText: "test.log" }).getByRole("link", { name: "原本" }).getAttribute("href");
      expect(href).toMatch(/\/tasks\/T001\/files\/E-/);
    });

    await step("外す", async () => {
      await files.getByRole("listitem").filter({ hasText: "test.log" }).getByRole("button", { name: "外す" }).click();
      await until.visible(drawer.getByRole("heading", { name: "証拠のファイル 1" }));
      await until.value(drawer.getByLabel("本文 (Markdown)"), "書きかけの本文");
    });

    await step("幅 375 でもはみ出さない", async () => {
      const narrow = await s.open({ width: 375, height: 800 });
      await narrow.goto(`/requests/${ids.req}/board`);
      await narrow.locator("section article").filter({ hasText: "T001" }).click();
      await until.visible(narrow.locator("aside").getByRole("list", { name: "証拠のファイル" }));
      expect(await pageOverflow(narrow)).toEqual([]);
    });

    await step("アーカイブしたタスクの詳細に一覧と原本が出て、足す・外すは無い", async () => {
      await page.goto(`/requests/${ids.req}/archive?archived=T002`);
      const dialog = page.getByRole("dialog", { name: /アーカイブしたタスク/ });
      await until.visible(dialog.getByText("run.log"));
      expect(await dialog.getByRole("link", { name: "原本" }).getAttribute("href")).toMatch(/\/archived-tasks\/T002\/files\/E-/);
      expect(await dialog.getByRole("button", { name: "外す" }).count()).toBe(0);
      expect(await dialog.getByRole("button", { name: "置く" }).count()).toBe(0);
    });
  });
});

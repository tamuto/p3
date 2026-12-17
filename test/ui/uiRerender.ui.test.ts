// 画面イメージの描き直し（261218-77q28）: 描画に失敗して要確認になった run の画面資料の欄から描き直す。失敗したら理由を出してもう一度
// 押せ、描けたら手で読み直さなくても画像・判定・確認事項が変わり、ボタンが消える。描き直せない run にはボタンを出さない。
// 描画は偽の docker（test/fixtures/fake-render-docker.mjs）で、振る舞いはファイル（mode）で切り替える。状態は CLI で用意する
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { stringifyFrontmatter } from "../../packages/tasks/src/core/store/frontmatter.ts";
import { openScenario, until, type Scenario } from "./scenario.ts";
import type { UiEnv } from "./env.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/fake-render-docker.mjs", import.meta.url));
const ids = { rid: "", run: "", ready: "" };
let modeFile = "";

/** 手元の評価の成果物（go の評価・案1つ・描画の要る原稿1つ） */
function writeResult(runDir: string) {
  writeFileSync(
    join(runDir, "assessment.json"),
    JSON.stringify({ summary: "一覧の画面", verdict: "go", validity: { score: 80, reasons: ["r"] }, feasibility: { score: 70, reasons: ["f"] }, risks: [], questions: [], areas: ["src"] }),
  );
  mkdirSync(join(runDir, "drafts"), { recursive: true });
  writeFileSync(join(runDir, "drafts", "D1.md"), stringifyFrontmatter({ include: true, key: "D1", title: "一覧の画面", repo: null, areas: ["src"], dependsOn: [] }, "作業内容"));
  mkdirSync(join(runDir, "ui", "src"), { recursive: true });
  writeFileSync(join(runDir, "ui", "src", "U1.html"), "<p>一覧</p>");
  writeFileSync(join(runDir, "ui", "index.json"), JSON.stringify({ needed: true, targets: ["D1"], items: [{ id: "U1", html: "src/U1.html", title: "一覧の画面", drafts: ["D1"], viewport: 1280, assumptions: [] }] }));
}

async function prepare(env: UiEnv) {
  // PATH の先頭に偽の docker を置き、パスはそのまま使う（コンテナの中でもマウントを調べない）
  const bin = join(env.root, "bin");
  mkdirSync(bin, { recursive: true });
  modeFile = join(env.root, "render-mode");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\nmode=$(cat "${modeFile}" 2>/dev/null || echo ok)\nif [ "$mode" = slow ]; then sleep 2; mode=ok; fi\nFAKE_DOCKER_MODE=$mode exec node "${FIXTURE}" "$@"\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  env.env.PATH = `${bin}:${env.env.PATH ?? ""}`;
  env.env.P3_HOST_PATHS = "direct";
  writeFileSync(modeFile, "fail");

  ids.rid = (JSON.parse(await env.p3(["request", "new", "一覧の画面", "--body", "一覧の画面を作る", "--json"])) as { id: string }).id;
  const p = JSON.parse(await env.p3(["preflight", ids.rid, "--prepare", "--json"])) as { run: string; runDir: string };
  ids.run = p.run;
  writeResult(p.runDir);
  await env.p3(["preflight", ids.rid, "--complete", "--run", p.run, "--json"]);
  // 画面資料が足りている run（ボタンを出さない）
  const other = (JSON.parse(await env.p3(["request", "new", "足りている", "--body", "- 足りている\n", "--json"])) as { id: string }).id;
  await env.p3(["preflight", other, "--engine", "mock", "--json"]);
  ids.ready = other;
}

describe.skipIf(!inject("chromium").available)("画面イメージの描き直し", () => {
  let s: Scenario;
  beforeAll(async () => {
    s = await openScenario("画面イメージの描き直し", { prepare });
  });
  afterAll(async () => {
    await s?.close();
  });

  it("描けなければ理由を出してもう一度押せ、描けたら判定と画像が変わってボタンが消える", async () => {
    const { page, step } = s;
    const button = page.getByRole("button", { name: "画面イメージを描き直す" });
    // 画面資料の欄（ログにも同じ文が残るので、欄の中で確かめる）
    const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "画面資料" }) });
    const adjusted = panel.getByText("必要な画面イメージが足りないので、判定を go から clarify にしました");
    await step("描画に失敗した run には要確認とボタンを出す", async () => {
      await page.goto(`/requests/${ids.rid}`);
      await until.visible(adjusted);
      await until.visible(panel.getByText("描けなかった U1 を、評価をやり直さずに描き直します"));
      await until.enabled(button);
    });
    await step("また描けなければ理由を出し、ボタンは残る", async () => {
      await button.click();
      await until.visible(page.getByRole("status").filter({ hasText: "描けなかった画面イメージがあります: U1" }));
      await until.enabled(button);
      await until.visible(adjusted);
    });
    await step("描いている間は押せず、描けたら手で読み直さなくても判定・画像が変わり、ボタンが消える", async () => {
      writeFileSync(modeFile, "slow");
      await button.click();
      await until.disabled(page.getByRole("button", { name: "描き直しています…" }));
      await until.visible(page.getByRole("status").filter({ hasText: "U1 を描き直しました。判定を go に戻しました" }));
      await until.count(button, 0);
      await until.count(adjusted, 0);
      await until.visible(panel.getByRole("img", { name: "一覧の画面" }));
      await until.visible(page.getByText("GO — 着手可能"));
    });
    const run = JSON.parse(await s.env.p3(["drafts", ids.rid, "--json"])) as { id: string; assessment: { verdict: string } };
    expect(run).toMatchObject({ id: ids.run, assessment: { verdict: "go" } });
  });

  it("画面資料が足りている run にはボタンを出さない", async () => {
    const { page, step } = s;
    await step("足りている run", async () => {
      await page.goto(`/requests/${ids.ready}`);
      await until.visible(page.getByRole("heading", { name: "画面資料" }));
      expect(await page.getByRole("button", { name: "画面イメージを描き直す" }).count()).toBe(0);
    });
  });
});

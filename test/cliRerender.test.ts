// p3 preflight --rerender を別のプロセスで動かして確かめる（Docker は呼べないようにして、描けない結果を毎回同じにする）。
// 描けたときの判定の戻し方は uiRerender.test.ts（描画を差し替えたサービス）で確かめる
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stringifyFrontmatter } from "../packages/tasks/src/core/store/frontmatter.ts";
import { gitInit, tempDir } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));

function p3(cwd: string, configHome: string, args: string[]) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_")));
  // Codex・Docker を呼べないようにする（描画は失敗する）
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...base, XDG_CONFIG_HOME: configHome, PATH: "/nonexistent", P3_ACTOR: "human:test" } });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}

/** 手元の評価の成果物（go の評価・案1つ・描画の要る原稿1つ） */
function writeResult(runDir: string) {
  writeFileSync(
    join(runDir, "assessment.json"),
    JSON.stringify({ summary: "通知の画面", verdict: "go", validity: { score: 80, reasons: ["r"] }, feasibility: { score: 70, reasons: ["f"] }, risks: [], questions: [], areas: ["src"] }),
  );
  mkdirSync(join(runDir, "drafts"), { recursive: true });
  writeFileSync(join(runDir, "drafts", "D1.md"), stringifyFrontmatter({ include: true, key: "D1", title: "通知の画面", repo: "main", areas: ["src"], dependsOn: [] }, "作業内容"));
  mkdirSync(join(runDir, "ui", "src"), { recursive: true });
  writeFileSync(join(runDir, "ui", "src", "U1.html"), "<p>通知</p>");
  writeFileSync(join(runDir, "ui", "index.json"), JSON.stringify({ needed: true, targets: ["D1"], items: [{ id: "U1", html: "src/U1.html", title: "通知の画面", drafts: ["D1"], viewport: 1280, assumptions: [] }] }));
}

describe("p3 preflight --rerender", () => {
  it("描けなかった画面イメージを描き直し、結果（描けた・描けなかった理由・判定）を出す。描き直せない run・ほかの指定とは一緒に使えない", () => {
    const root = tempDir("p3-rerender-");
    gitInit(root);
    const configHome = tempDir("p3-config-");
    expect(p3(root, configHome, ["init", "--yes", "--description", "在庫", "--dir", ".p3", "--repo-name", "main"]).code).toBe(0);
    const rid = p3(root, configHome, ["request", "new", "通知", "--body", "通知を送る画面", "--json"]).json().id as string;

    // run が無い
    const none = p3(root, configHome, ["preflight", rid, "--rerender", "--json"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("Preflight の run がありません");

    const p = p3(root, configHome, ["preflight", rid, "--prepare", "--json"]).json();
    writeResult(p.runDir);
    const done = p3(root, configHome, ["preflight", rid, "--complete", "--run", p.run, "--json"]);
    expect(done.code, done.err).toBe(0);
    expect(done.json()).toMatchObject({ assessment: { verdict: "clarify" }, ui: { status: "missing", verdictAdjusted: { from: "go", to: "clarify" } } });

    // ほかの指定とは一緒に使えない（何も変えない）
    for (const bad of [["--engine", "mock"], ["--note", "x"], ["--note-only"], ["--prepare"], ["--complete"], ["--cancel"], ["--acknowledge-stopped"]]) {
      const r = p3(root, configHome, ["preflight", rid, "--rerender", ...bad, "--json"]);
      expect(r.code, bad.join(" ")).toBe(1);
      expect(r.err, bad.join(" ")).toContain("--rerender は描き直しだけなので");
    }
    const before = readFileSync(join(p.runDir, "run.json"), "utf8");
    expect(p3(root, configHome, ["notes", rid, "--json"]).json().notes).toEqual([]);

    // 描けない（Docker が無い）: clarify のまま、描けなかった理由を返す
    const json = p3(root, configHome, ["preflight", rid, "--rerender", "--json"]);
    expect(json.code, json.err).toBe(0);
    const r = json.json();
    expect(r).toMatchObject({ id: p.run, rerender: { rendered: [], verdict: "clarify", restored: false }, assessment: { verdict: "clarify" }, inputMatch: { status: "same" } });
    expect(r.rerender.failed).toEqual([{ id: "U1", error: expect.any(String) }]);
    expect(r.assessment.questions.filter((q: string) => q.startsWith("画面イメージが足りません"))).toHaveLength(1);
    expect(r.log.map((l: { text: string }) => l.text).join("\n")).toContain("画面イメージの描き直しを始めます（human:test）: U1");
    expect(readFileSync(join(p.runDir, "run.json"), "utf8")).not.toBe(before);

    const text = p3(root, configHome, ["preflight", rid, "--rerender", "--run", p.run]);
    expect(text.code, text.err).toBe(0);
    expect(text.out).toContain(`${p.run} の画面イメージを描き直しました: 描けた 0 枚`);
    expect(text.out).toContain("描けなかった U1:");
    expect(text.out).toContain("判定: clarify");

    // タスク化した run は描き直せない（理由・終了コード 1）
    expect(p3(root, configHome, ["accept", rid, "--json"]).code).toBe(0);
    const closed = p3(root, configHome, ["preflight", rid, "--rerender", "--json"]);
    expect(closed.code).toBe(1);
    expect(closed.err).toContain("描き直せません:");
    expect(closed.err).toContain("タスク化");
  });
});

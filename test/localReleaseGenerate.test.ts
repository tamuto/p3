// 手元のエージェントのリリースノートの要約（release-notes generate --prepare → result.json → --complete / --cancel）: 固定する材料の項目、
// 材料が無い・上限を超えるときの拒否、Codex と同じ確かめ（壊れた JSON・上限・出典）と同じ run でのやり直し、警告と材料の変更（hash は準備のときの値）、
// 保存したノートを変えないこと、マイルストーンのレビューとの開始の排他、認証の無い別プロセスの CLI と既存の save --based-on を確かめる。
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCAL_INSTRUCTIONS_FILE, LocalResultError, LocalRunError } from "../packages/tasks/src/core/localRun.ts";
import { GenerationRejected, LOCAL_SUMMARY_RESULT, SUMMARY_OUTPUT_LIMITS, type Summarizer } from "../packages/tasks/src/features/releaseNotes/core/generate.ts";
import { prepareGeneration, releaseMaterial, saveReleaseNote, startGeneration } from "../packages/tasks/src/features/releaseNotes/core/service.ts";
import { ReviewRejected } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { gitInit, makeRepo, newRequest, newTask, openTestProject, tempDir } from "./helpers.ts";

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));

/** 呼ばれたら失敗する頼む先（手元の経路はモデルを呼ばない） */
const forbidden: Summarizer = {
  ask: async () => {
    throw new Error("Codex を呼びました");
  },
};

async function setup() {
  const repo = await makeRepo({ milestones: [{ id: "v1", version: "v1", title: "最初のリリース", purpose: "検索を速くする" }, { id: "v2", version: "v2", title: "次" }] });
  const ctx = await openTestProject(repo.dataDir, undefined, { summarizer: forbidden });
  const a = await newRequest(ctx, { title: "検索", status: "done", milestone: "v1", body: "要望の本文: 社外秘のメモ" });
  await newTask(ctx, a.id, { title: "索引を作る", status: "done", record: "検索の索引を足した。応答が速くなった", body: "タスクの本文: 作業の手順" });
  const c = await newRequest(ctx, { title: "途中", status: "active", milestone: "v1" });
  await newTask(ctx, c.id, { title: "まだ", status: "doing", record: "途中の記録" });
  return { ...repo, ctx, a: a.id };
}

const summary = (items: unknown[]) => JSON.stringify({ items });

describe("手元のエージェントのリリースノートの要約", () => {
  it("準備は Codex と同じ項目だけを固定して待ち、確かめに通らなければ同じ run で直して、案と準備のときの hash を受け取れる。保存はしない", async () => {
    const { ctx, a } = await setup();
    const material = await releaseMaterial(ctx, "v1");
    const p = await prepareGeneration(ctx, "v1", "ai:claude");
    expect(p.run).toMatchObject({ engine: "local", status: "running", materialHash: material.hash, startedBy: "ai:claude" });
    expect(p.outputs).toEqual([`${p.runDir}/${LOCAL_SUMMARY_RESULT}`]);
    expect(p.instructions).toBe(`${p.runDir}/${LOCAL_INSTRUCTIONS_FILE}`);
    expect(p.next.complete).toBe(`p3 release-notes generate v1 --complete --run ${p.run.id}`);
    const text = readFileSync(p.instructions, "utf8");
    expect(text).toContain("# P3 のリリースノートの要約の指示（v1）");
    expect(text).toContain("検索の索引を足した");
    expect(text).toContain(`結果は ${p.outputs[0]} に、次の形の JSON だけを書いてください`);
    // 要望・タスクの本文、未完了の要望の記録は渡さない
    for (const s of ["社外秘のメモ", "作業の手順", "途中の記録"]) expect(text).not.toContain(s);
    const input = JSON.parse(readFileSync(`${p.runDir}/input.json`, "utf8"));
    expect(input).toEqual({ milestone: { id: "v1", title: "最初のリリース" }, sources: [{ request: a, title: "検索", tasks: [{ id: "T001", title: "索引を作る", record: "検索の索引を足した。応答が速くなった" }] }], hash: material.hash });

    const fails = async (body: string | undefined, re: RegExp) => {
      if (body !== undefined) writeFileSync(p.outputs[0], body);
      const err = await ctx.releaseGenerator.complete("v1", p.run.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LocalResultError);
      expect((err as LocalResultError).problems.join("\n")).toMatch(re);
    };
    await fails(undefined, /result\.json がありません/);
    await fails("{ 壊れた", /JSON として読めません/);
    await fails(summary([{ text: "x".repeat(SUMMARY_OUTPUT_LIMITS.itemChars + 1), sources: [a] }]), /長すぎます/);
    await fails(summary([{ text: "検索が速くなった", sources: ["261231-zzzzz"] }]), /出典が材料にありません/);

    writeFileSync(p.outputs[0], summary([{ text: "検索が速くなった（ /home/me/x を参照）", sources: [`${a}/T001`] }]));
    const r = await ctx.releaseGenerator.complete("v1", p.run.id);
    expect(r).toMatchObject({ already: false, run: { status: "completed" }, result: { markdown: "## 最初のリリース\n\n- 検索が速くなった（ /home/me/x を参照）", materialChanged: false } });
    expect(r.result.warnings.map((w) => w.code)).toEqual(["suspicious_content"]);
    expect((await ctx.releaseGenerator.complete("v1", p.run.id)).already).toBe(true);
    // 保存したノートは無いまま。案は既存の save --based-on で保存する
    expect(await ctx.ws.releaseNotes.ids()).toEqual([]);
    const saved = await saveReleaseNote(ctx, "v1", { body: r.result.markdown, basedOn: r.run.materialHash });
    expect(saved.warnings).toEqual([]);
  });

  it("材料が無い・上限を超えるときは待つ run を作らずに断る", async () => {
    const { ctx, a } = await setup();
    await expect(prepareGeneration(ctx, "v2")).rejects.toMatchObject({ code: "no_material" });
    await newTask(ctx, a, { title: "大きい", status: "done", record: "x".repeat(130_000) });
    await expect(prepareGeneration(ctx, "v1")).rejects.toMatchObject({ code: "too_large" });
    expect(await ctx.ws.releaseGenerations.milestones()).toEqual([]);
  });

  it("準備の後で材料が変わったら警告を付け、案の hash は準備のときの値のまま。取り消しても取り込んでもノートは変えない", async () => {
    const { ctx, a } = await setup();
    await saveReleaseNote(ctx, "v1", { body: "保存した本文" });
    const before = await ctx.ws.releaseNotes.read("v1");
    const p = await prepareGeneration(ctx, "v1");
    await newTask(ctx, a, { title: "追加", status: "done", record: "あとで足した" });
    writeFileSync(p.outputs[0], summary([{ text: "検索が速くなった", sources: [a] }]));
    const r = await ctx.releaseGenerator.complete("v1", p.run.id);
    expect(r.result.materialChanged).toBe(true);
    expect(r.result.warnings.map((w) => w.code)).toEqual(["material_changed"]);
    expect(r.run.materialHash).toBe(p.run.materialHash);
    expect(r.run.materialHash).not.toBe((await releaseMaterial(ctx, "v1")).hash);

    const q = await prepareGeneration(ctx, "v1");
    const c = await ctx.releaseGenerator.cancelLocal("v1", q.run.id);
    expect(c.run.status).toBe("cancelled");
    writeFileSync(q.outputs[0], summary([{ text: "検索が速くなった", sources: [a] }]));
    await expect(ctx.releaseGenerator.complete("v1", q.run.id)).rejects.toThrow(LocalRunError);
    expect(await ctx.ws.releaseNotes.read("v1")).toEqual(before);
  });

  it("同じマイルストーンでレビューか要約が手元のエージェントを待っていれば、CLI・serve のどちらからも始めずに案内を返す。別のマイルストーンは始められる", async () => {
    const { ctx } = await setup();
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await apiRoutes(ctx).request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const g = await prepareGeneration(ctx, "v1");
    for (const start of [() => startGeneration(ctx, "v1"), () => prepareGeneration(ctx, "v1")]) {
      const err = (await start().catch((e: unknown) => e)) as GenerationRejected;
      expect(err).toBeInstanceOf(GenerationRejected);
      expect(err.message).toContain(`p3 release-notes generate v1 --complete --run ${g.run.id}`);
    }
    for (const start of [() => ctx.milestoneReview.start("v1"), () => ctx.milestoneReview.prepare("v1")]) {
      const err = (await start().catch((e: unknown) => e)) as ReviewRejected;
      expect(err).toBeInstanceOf(ReviewRejected);
      expect(err.message).toContain(`p3 release-notes generate v1 --cancel --run ${g.run.id}`);
    }
    const viaApi = await call("POST", "/milestones/v1/reviews", {});
    expect(viaApi.status).toBe(409);
    expect(viaApi.body.error).toContain(g.run.id);
    await ctx.releaseGenerator.cancelLocal("v1", g.run.id);

    const r = await ctx.milestoneReview.prepare("v1");
    const err = (await prepareGeneration(ctx, "v1").catch((e: unknown) => e)) as GenerationRejected;
    expect(err.code).toBe("running");
    expect(err.message).toContain(`p3 milestone review v1 --complete --run ${r.run.id}`);
    expect((await call("POST", "/release-notes/v1/generate", {})).status).toBe(409);
    // 別のマイルストーンは独立（材料が無いので no_material で断られる＝待ちでは止まらない）
    await expect(prepareGeneration(ctx, "v2")).rejects.toMatchObject({ code: "no_material" });
  });

  it("Codex にサインインしていない別プロセスの CLI で準備と取り込みができ、本文は stdout・保存のコマンドは stderr に出て、save --based-on で保存できる", () => {
    const root = tempDir("p3-local-notes-");
    gitInit(root);
    const configHome = tempDir("p3-config-");
    const p3 = (args: string[]) => {
      const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_")));
      const r = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: "utf8", env: { ...base, XDG_CONFIG_HOME: configHome, PATH: "/nonexistent", P3_ACTOR: "ai:claude" } });
      return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
    };
    expect(p3(["init", "--yes", "--description", "在庫", "--dir", ".p3", "--repo-name", "main"]).code).toBe(0);
    expect(p3(["milestone", "add", "v1", "--title", "最初"]).code).toBe(0);
    const rid = p3(["request", "new", "検索", "--milestone", "v1", "--json"]).json().id as string;
    expect(p3(["add", "索引", "--req", rid]).code).toBe(0);
    for (const bad of [["--prepare", "--cancel"], ["--prepare", "--engine", "codex"], ["--complete"], ["--run", "RG-x"]]) {
      expect(p3(["release-notes", "generate", "v1", ...bad, "--json"]).code, bad.join(" ")).toBe(1);
    }
    expect(p3(["move", "T001", "doing", "--req", rid]).code).toBe(0);
    const recorded = spawnSync(process.execPath, [BIN, "move", "T001", "done", "--req", rid, "--record", "-"], {
      cwd: root,
      input: "検索の索引を足した",
      encoding: "utf8",
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: configHome, PATH: "/nonexistent", P3_ACTOR: "ai:claude" },
    });
    expect(recorded.status, recorded.stderr).toBe(0);
    expect(p3(["request", "set", rid, "status=resolved"]).code).toBe(0);

    const prep = p3(["release-notes", "generate", "v1", "--prepare", "--json"]);
    expect(prep.code, prep.err).toBe(0);
    const p = prep.json();
    expect(p).toMatchObject({ version: "v1", status: "running", engine: "local" });
    writeFileSync(p.outputs[0], "x");
    expect(p3(["release-notes", "generate", "v1", "--complete", "--run", p.run, "--json"]).json()).toMatchObject({ code: "invalid_result", run: p.run });

    writeFileSync(p.outputs[0], summary([{ text: "検索が速くなった", sources: [rid] }]));
    const text = p3(["release-notes", "generate", "v1", "--complete", "--run", p.run]);
    expect(text.code, text.err).toBe(0);
    expect(text.out.trim()).toBe("## 最初\n\n- 検索が速くなった");
    expect(text.err).toMatch(/保存するときは本文を確かめてから: p3 release-notes save v1 --file <本文\.md> --based-on [0-9a-f]{64}/);
    const json = p3(["release-notes", "generate", "v1", "--complete", "--run", p.run, "--json"]).json();
    expect(json).toMatchObject({ already: true, markdown: "## 最初\n\n- 検索が速くなった", materialChanged: false });
    expect(json.materialHash).toMatch(/^[0-9a-f]{64}$/);
    expect(p3(["release-notes", "show", "v1", "--json"]).json().note).toBeNull();
    writeFileSync(`${root}/draft.md`, json.markdown);
    const saved = p3(["release-notes", "save", "v1", "--file", "draft.md", "--based-on", json.materialHash, "--json"]);
    expect(saved.code, saved.err).toBe(0);
    expect(saved.json().warnings).toEqual([]);
  });
});

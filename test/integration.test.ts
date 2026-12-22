// 要望の成果を集めるブランチ（request show の JSON の integration）: マイルストーンあり・なし・形が無い、版の変更、登録に無いマイルストーン、
// 作業先が複数・未割当、既存の branches・workstreams が変わらないこと。通常と短い出力で同じ値になること。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { p3 } from "./cliHelpers.ts";
import { makeProject, MAIN_REF, newRequest, newTask } from "./helpers.ts";
import { formatIntegration, integrationOf } from "../packages/tasks/src/core/workTargets.ts";
import type { ProjectConfig } from "../packages/tasks/src/shared/types.ts";

const M = { id: "261218-8xptx", version: "1.5.0", title: "次期" };
const repos = ["app", "infra", "docs"].map((name) => ({ ...MAIN_REF, name }));
const workstreams = { app: { branch: "req/a" }, infra: { branch: "req/b" } };
/** app と infra を作業先にするタスクを1つずつ足す */
const useBoth = async (ctx: Awaited<ReturnType<typeof makeProject>>["ctx"], request: string) => {
  for (const repo of ["app", "infra"]) await newTask(ctx, request, { title: repo, repo });
};
const project = (patch: Partial<ProjectConfig> = {}) => makeProject({ repos, milestones: [M], ...patch });

describe("集約ブランチ", () => {
  it("マイルストーンあり: 版と ID を入れた同じ名前が、どの作業先でも集約ブランチになる。版を変えると今の版になる", async () => {
    const { ctx } = await project({ baseBranch: "develop", milestoneBranchPattern: "stage/{version}-{id}" });
    const r = await newRequest(ctx, { title: "a", milestone: M.id, workstreams });
    await useBoth(ctx, r.id);
    const name = "stage/1.5.0-261218-8xptx";
    expect(integrationOf(ctx.ws, r)).toEqual({ baseBranch: "develop", milestone: { id: M.id, version: "1.5.0" }, milestoneBranch: name, branches: { app: name, infra: name }, unassigned: [] });
    await ctx.ws.saveProject({ milestones: [{ ...M, version: "1.6.0" }] });
    expect(integrationOf(ctx.ws, r)).toMatchObject({ milestone: { id: M.id, version: "1.6.0" }, milestoneBranch: "stage/1.6.0-261218-8xptx" });
  });

  it("マイルストーンなし: 作業先ごとの要望ブランチが集約ブランチ。割り当ての無い作業先は unassigned に分け、名前を作らない", async () => {
    const { ctx } = await project({ milestoneBranchPattern: "stage/{version}" });
    const r = await newRequest(ctx, { title: "a", workstreams });
    await useBoth(ctx, r.id);
    await newTask(ctx, r.id, { title: "文書", repo: "docs" });
    await newTask(ctx, r.id, { title: "調査", repo: null });
    const v = integrationOf(ctx.ws, r);
    expect(v).toEqual({ baseBranch: null, milestone: null, milestoneBranch: null, branches: { app: "req/a", infra: "req/b" }, unassigned: ["docs"] });
    expect(formatIntegration(v).join("\n")).toMatch(/リモートの既定のブランチ[\s\S]*app: req\/a、infra: req\/b/);
  });

  it("マイルストーンがあるのに決まらない（形が無い・登録に無い・ブランチ名に使えない）: null と理由。要望ブランチで代えない", async () => {
    const { ctx } = await project();
    const r = await newRequest(ctx, { title: "a", milestone: M.id, workstreams });
    await useBoth(ctx, r.id);
    expect(integrationOf(ctx.ws, r)).toMatchObject({ milestone: { id: M.id, version: "1.5.0" }, milestoneBranch: null, branches: { app: null, infra: null }, reason: expect.stringContaining("milestoneBranchPattern") });
    await ctx.ws.saveProject({ milestoneBranchPattern: "stage/{version}" });
    const gone = await newRequest(ctx, { title: "b", milestone: "261218-zzzzz", workstreams });
    await useBoth(ctx, gone.id);
    expect(integrationOf(ctx.ws, gone)).toMatchObject({ milestone: { id: "261218-zzzzz", version: null }, milestoneBranch: null, branches: { app: null }, reason: expect.stringContaining("登録にありません") });
    await ctx.ws.saveProject({ milestones: [{ ...M, version: "1..5" }] });
    expect(integrationOf(ctx.ws, r)).toMatchObject({ milestoneBranch: null, branches: { app: null }, reason: expect.stringContaining("ブランチ名に使えません") });
  });

  it("project.yaml に直接書いた使えない形: null と理由になり、無関係な設定は保存できる。展開した名前が HEAD でも決めない", async () => {
    const { root, ctx } = await project({ milestoneBranchPattern: "stage/{version}" });
    const r = await newRequest(ctx, { title: "a", milestone: M.id, workstreams });
    await useBoth(ctx, r.id);
    const file = join(ctx.ws.dataDir, "project.yaml");
    const good = readFileSync(file, "utf8");
    for (const [pattern, reason] of [["stage/shared", "{version} か {id}"], ["stage/{version}-{slug}", "{slug} は使えません"], ["a b/{id}", "ブランチ名に使えません"]] as const) {
      writeFileSync(file, good.replace("stage/{version}", pattern));
      expect(readFileSync(file, "utf8")).toContain(pattern);
      const v = p3(root, ["show", r.id, "--json"]).json().integration;
      expect(v, pattern).toMatchObject({ milestoneBranch: null, branches: { app: null, infra: null }, reason: expect.stringContaining(reason) });
      expect(p3(root, ["request", "show", r.id, "--brief", "--json"]).json().integration).toEqual(v);
      expect(p3(root, ["config", "set", "description=ほかの設定"]).code).toBe(0);
      expect(readFileSync(file, "utf8")).toContain(pattern);
    }
    writeFileSync(file, good.replace("stage/{version}", '"{version}"').replace("1.5.0", "HEAD"));
    expect(p3(root, ["show", r.id, "--json"]).json().integration).toMatchObject({ milestoneBranch: null, branches: { app: null }, reason: expect.stringContaining("「HEAD」") });
  });

  it("今のタスクの作業先だけを返す: 状態は問わず、重ねず、作業先を変えたら前の作業先は消える。割り当ての履歴は残る", async () => {
    const { root, ctx } = await project();
    const r = await newRequest(ctx, { title: "a", workstreams });
    expect(integrationOf(ctx.ws, r)).toMatchObject({ branches: {}, unassigned: [] });
    for (const status of ["todo", "doing", "done"] as const) await newTask(ctx, r.id, { title: status, repo: "app", status });
    expect(integrationOf(ctx.ws, r).branches).toEqual({ app: "req/a" });
    const only = await newRequest(ctx, { title: "b", workstreams });
    const t = await newTask(ctx, only.id, { title: "x", repo: "app" });
    expect(p3(root, ["set", t.id, "repo=infra", "--req", only.id]).code).toBe(0);
    const v = p3(root, ["show", only.id, "--json"]).json();
    expect(v.integration.branches).toEqual({ infra: "req/b" });
    expect(v.workstreams).toEqual(workstreams);
    expect(p3(root, ["request", "show", only.id, "--brief", "--json"]).json()).toMatchObject({ integration: v.integration, branches: workstreams });
  });

  it("request show の通常と短い JSON で同じ値になり、branches・workstreams は今までどおり", async () => {
    const { root, ctx } = await project({ milestoneBranchPattern: "stage/{version}" });
    const r = await newRequest(ctx, { title: "a", milestone: M.id, workstreams });
    await useBoth(ctx, r.id);
    const full = p3(root, ["show", r.id, "--json"]).json();
    const brief = p3(root, ["request", "show", r.id, "--brief", "--json"]).json();
    expect(full.integration).toEqual(integrationOf(ctx.ws, r));
    expect(full.integration.branches).toEqual({ app: "stage/1.5.0", infra: "stage/1.5.0" });
    expect(brief.integration).toEqual(full.integration);
    expect(full.workstreams).toEqual(workstreams);
    expect(brief.branches).toEqual(workstreams);
    expect(p3(root, ["request", "show", r.id, "--brief"]).out).toContain("集約ブランチ  stage/1.5.0");
  });
});

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { config, repoCommand } from "../packages/tasks/src/features/settings/cli/projectSettings.ts";
import { loadUserConfig, saveUserConfig } from "../packages/tasks/src/core/userConfig.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { UsageError } from "../packages/shared/src/node/usage.ts";
import { makeRepo, openTestProject, tempDir } from "./helpers.ts";

/** 参照先の追加とこのマシンのパス（CLI の p3 repo と設定画面の API で同じ規則）。共有の定義（project.yaml）と個人設定の片方だけを変えない */
let configFile = "";
beforeEach(() => {
  const home = tempDir("p3-config-");
  vi.stubEnv("XDG_CONFIG_HOME", home);
  configFile = join(home, "infodb-p3", "config.yaml");
});

type Entry = "CLI" | "API";
/** registered: 個人設定に登録があるか。name: 入口が決めたプロジェクトの名前（null は決まっていない） */
async function setup(via: Entry, { registered = true, name = "t" }: { registered?: boolean; name?: string | null } = {}) {
  const projectName = name ?? undefined;
  const repo = await makeRepo();
  const ctx = await openTestProject(repo.dataDir);
  ctx.projectName = projectName;
  if (registered) await saveUserConfig({ projects: { t: { dir: repo.dataDir, repos: { main: repo.root } } }, ui: { theme: "system" }, settings: {} });
  const app = apiRoutes(ctx);
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      path,
      { method, headers: { "content-type": "application/json", origin: "http://localhost:4310" }, body: body === undefined ? undefined : JSON.stringify(body) },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    if (!res.ok) throw new Error(`${res.status}: ${((await res.json()) as { error: string }).error}`);
  };
  const cli = (...args: string[]) => repoCommand(ctx.ws, projectName, process.cwd(), args, {});
  const ops =
    via === "CLI"
      ? { add: (name: string, path?: string) => cli("add", name, ...(path ? [path] : [])), path: (name: string, path: string) => cli("path", name, path), clear: (name: string) => repoCommand(ctx.ws, projectName, process.cwd(), ["rm", name], { local: true }) }
      : { add: (name: string, path?: string) => send("POST", "/repos", { name, path }), path: (name: string, path: string) => send("PUT", `/repos/${name}/path`, { path }), clear: (name: string) => send("DELETE", `/repos/${name}/path`) };
  const files = () => [join(repo.dataDir, "project.yaml"), configFile].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : null));
  /** 個人設定に書いた値そのもの（読み込みは絶対パスに直すので、ファイルを見る） */
  const raw = () => (parse(readFileSync(configFile, "utf8")) as { projects: { t: { repos: Record<string, string> } } }).projects.t.repos;
  const running = (name: string) => ctx.ws.refs().find((r) => r.name === name)?.local;
  return { ctx, ops, files, raw, running };
}

describe.each<Entry>(["CLI", "API"])("%s", (via) => {
  it.each([
    ["プロジェクトの名前が決まっていない", { registered: false, name: null }],
    ["個人設定のファイルが無い", { registered: false }],
    ["個人設定にそのプロジェクトが無い", { name: "other" }],
  ] as [string, { registered?: boolean; name?: string | null }][])("パスを付けた追加は、%sなら断り、共有の定義も個人設定も変えない", async (_name, opts) => {
    const { ctx, ops, files } = await setup(via, opts);
    const before = files();
    await expect(ops.add("docs", tempDir("docs-"))).rejects.toThrow(opts.name === null ? "このプロジェクトは個人設定に登録されていません" : /プロジェクト「(t|other)」は個人設定に登録されていません/);
    expect(files()).toEqual(before);
    expect(ctx.ws.project.repos.map((r) => r.name)).toEqual(["main"]);
  });

  it("無いパス・ファイルのパスでは断り、どちらも変えない", async () => {
    const { ops, files } = await setup(via);
    const before = files();
    const file = join(tempDir("docs-"), "a.txt");
    writeFileSync(file, "x");
    await expect(ops.add("docs", "/nonexistent/x")).rejects.toThrow("パスがありません");
    await expect(ops.add("docs", file)).rejects.toThrow("フォルダではありません");
    expect(files()).toEqual(before);
  });

  it("相対パスで足しても変えても、絶対パスで保存し、読み直しても動いている間も同じ場所を指す", async () => {
    const { ops, raw, running } = await setup(via);
    const root = tempDir("docs-");
    const [one, two] = ["one", "two"].map((n) => join(root, n));
    for (const d of [one, two]) mkdirSync(d);
    await ops.add("docs", relative(process.cwd(), one));
    expect([raw().docs, running("docs"), (await loadUserConfig()).projects.t.repos.docs]).toEqual([one, one, one]);
    await ops.path("docs", relative(process.cwd(), two));
    expect([raw().docs, running("docs"), (await loadUserConfig()).projects.t.repos.docs]).toEqual([two, two, two]);
  });

  it("パスを付けない追加は個人設定に登録が無くてもでき、パスを外しても共有の定義は残る", async () => {
    const free = await setup(via, { registered: false, name: null });
    await free.ops.add("docs");
    expect(free.ctx.ws.project.repos.map((r) => r.name)).toEqual(["main", "docs"]);
    expect(existsSync(configFile)).toBe(false);

    const { ctx, ops, raw, running } = await setup(via);
    await ops.add("docs", tempDir("docs-"));
    await ops.clear("docs");
    expect(ctx.ws.project.repos.map((r) => r.name)).toEqual(["main", "docs"]);
    expect([raw().docs, running("docs")]).toEqual([undefined, undefined]);
  });
});

describe("p3 config set", () => {
  it("なくなった preflight.runner は = が無くても案内し、ほかの = の無い指定は使い方の誤り。どれも設定を変えない", async () => {
    const { ctx, files } = await setup("CLI");
    const before = files();
    const fail = (pair: string) => config(ctx.ws, ["set", pair]).then(() => undefined, (e: unknown) => e as Error);
    for (const pair of ["preflight.runner", "preflight.runner=codex"]) {
      const e = await fail(pair);
      expect(e, pair).toBeInstanceOf(UsageError);
      expect(e?.message, pair).toContain("preflight.runner（Preflight の担当）はなくなりました");
    }
    for (const pair of ["name", "preflight.runnerX", "=x"]) {
      const e = await fail(pair);
      expect(e, pair).toBeInstanceOf(UsageError);
      expect(e?.message, pair).toMatch(/^設定できるキー: /);
    }
    expect(files()).toEqual(before);
  });
});

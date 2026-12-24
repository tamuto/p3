import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../packages/app/src/core/projectRegistry.ts";
import { startServer } from "../packages/app/src/server/server.ts";
import { Workspace } from "../packages/tasks/src/core/store/workspace.ts";
import { resolveMachineSettings } from "../packages/tasks/src/core/machineSettings.ts";
import { gitInit, makeRepo, tempDir } from "./helpers.ts";

/** serve の待ち受けの失敗（server.ts の startServer と、入口の CLI の案内） */

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));
const held: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(held.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** 127.0.0.1 の空いたポートを取ったままにする */
async function hold(): Promise<number> {
  const s = createServer();
  held.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}
async function freePort(): Promise<number> {
  const port = await hold();
  await new Promise((r) => held.pop()!.close(r));
  return port;
}

const settings = () => resolveMachineSettings({ settings: {} }, {});
const modes = ["通常", "--all-projects"] as const;
/** startServer の引数（全部のプロジェクトは、登録の無い個人設定で） */
async function options(mode: (typeof modes)[number], port: number) {
  if (mode === "通常") return { dataDir: (await makeRepo()).dataDir, port, host: "127.0.0.1", settings: settings() };
  return { allProjects: true, port, host: "127.0.0.1", settings: settings() };
}
/** 開いたものを閉じる処理（通常は監視を外す、全部のプロジェクトは終わるまで待つ） */
const spyClose = (mode: (typeof modes)[number]) => (mode === "通常" ? vi.spyOn(Workspace.prototype, "close") : vi.spyOn(ProjectRegistry.prototype, "close"));

describe.each(modes)("startServer の待ち受け（%s）", (mode) => {
  it("ポートが使われていれば、開いたものを閉じ終えてから元のエラーで失敗し、起動の表示を出さない", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", tempDir("p3-config-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const close = spyClose(mode);
    const o = await options(mode, await hold());
    await expect(startServer(o)).rejects.toMatchObject({ code: "EADDRINUSE", syscall: "listen" });
    // 呼んだだけでなく、終わるのを待ってから失敗している
    expect(close.mock.settledResults.map((x) => x.type)).toEqual(["fulfilled"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("後始末が失敗しても、待ち受けられなかった理由で失敗する", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", tempDir("p3-config-"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const close = spyClose(mode).mockImplementation(() => {
      throw new Error("閉じられない");
    });
    await expect(startServer(await options(mode, await hold()))).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(error.mock.calls.flat().join("\n")).toContain("閉じられない");
    // 閉じずに残したものを片付ける
    const [left] = close.mock.contexts as (Workspace | ProjectRegistry)[];
    close.mockRestore();
    await left.close();
  });

  it("成功したら、返った直後につながり、止められる", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", tempDir("p3-config-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const port = await freePort();
    const server = await startServer(await options(mode, port));
    expect((await fetch(`http://127.0.0.1:${port}/api/mode`)).status).toBe(200);
    expect(await server.close()).toEqual({ pending: 0 });
    await expect(fetch(`http://127.0.0.1:${port}/api/mode`)).rejects.toThrow("fetch failed");
  });
});

describe("p3 serve の案内", () => {
  /** CLI を動かし、自分で終わるのを待つ。preload: 先に読む JS */
  async function serve(args: string[], port: number, preload?: string) {
    const root = tempDir("p3-listen-");
    gitInit(root);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: join(root, "config"), P3_ACTOR: "human:tester" };
    const run = (a: string[], node: string[] = []) =>
      new Promise<{ code: number | null; out: string; err: string }>((done, fail) => {
        const c = spawn(process.execPath, [...node, BIN, ...a], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
        let [out, err] = ["", ""];
        c.stdout.on("data", (d) => (out += d));
        c.stderr.on("data", (d) => (err += d));
        c.once("error", fail);
        c.once("close", (code) => done({ code, out, err }));
      });
    expect((await run(["init", "--yes", "--dir", ".p3"])).code).toBe(0);
    return run(["serve", ...args, "--host", "127.0.0.1", "--port", String(port)], preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : []);
  }
  const deny = `import net from "node:net"; net.Server.prototype.listen = function () { process.nextTick(() => this.emit("error", Object.assign(new Error("listen EACCES: permission denied"), { code: "EACCES", syscall: "listen" }))); return this; };`;

  it.each([["通常", []], ["--all-projects", ["--all-projects"]]] as [string, string[]][])("%s: 使われているポートと、権限の無いポートで、理由と次の操作を出して 1 で終わる", async (_, args) => {
    const port = await hold();
    const [used, denied] = await Promise.all([serve(args, port), serve(args, 80, deny)]);
    expect(used.code, used.err).toBe(1);
    expect(used.err).toContain(`ポート ${port} は使われている`);
    expect(used.err).toContain("--port <別の番号>");
    expect(denied.code, denied.err).toBe(1);
    expect(denied.err).toContain("ポート 80 で待ち受ける権限が無い");
    expect(denied.err).toContain("--port");
    for (const r of [used, denied]) {
      expect(r.err).not.toMatch(/^\s+at /m);
      // 画面をまだビルドしていないと、そのフォルダが無い知らせが別に出る（pnpm check は単体テストの後にビルドする）
      expect(r.err.trim().split("\n").filter((l) => !l.startsWith("serveStatic: "))).toHaveLength(1);
      expect(r.out).not.toContain("listen ");
    }
  });
});

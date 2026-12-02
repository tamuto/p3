import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveMachineSettings } from "../packages/tasks/src/core/machineSettings.ts";
import { startServer, VERSION_HEADER, type RunningServer } from "../packages/app/src/server/server.ts";
import { appVersion, setAppVersion } from "../packages/shared/src/node/appInfo.ts";
import { VERSION_HEADER as WEB_VERSION_HEADER } from "../packages/shared/src/web/version.ts";
import { tempDir, writeTestProject } from "./helpers.ts";

/**
 * 画面とサーバの版の照合（docs/architecture.md「データの形の版」の最後・server.ts の versionCheck）: 応答の x-p3-version と、
 * 版の違う画面からの変更の拒否（409 client_outdated）。画面の案内は test/ui/versionCheck.ui.test.ts
 */
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close({ timeoutMs: 1000 });
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const a = srv.address();
      srv.close(() => (a && typeof a === "object" ? resolve(a.port) : reject(new Error("ポートを選べません"))));
    });
  });

async function dataDir() {
  const dir = join(tempDir("p3-version-"), ".p3");
  await mkdir(join(dir, "requests"), { recursive: true });
  await writeTestProject(dir, { repos: [] });
  return dir;
}

async function serve(opts: Omit<Parameters<typeof startServer>[0], "port" | "host">) {
  const port = await freePort();
  servers.push(await startServer({ ...opts, port, host: "127.0.0.1" }));
  const base = `http://127.0.0.1:${port}/api`;
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, version: res.headers.get(VERSION_HEADER), body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
}

describe("画面とサーバの版の照合", () => {
  it("画面とサーバは同じヘッダーの名前を使う", () => {
    expect(WEB_VERSION_HEADER).toBe(VERSION_HEADER);
  });

  it("通常の serve: tasks・観測・共通の API の成功とエラーに版を返し、版の違う変更だけを処理の前に断る", async () => {
    const prev = appVersion();
    setAppVersion("1.2.3");
    try {
      const call = await serve({ dataDir: await dataDir() });
      // 成功・エラー・観測・共通
      for (const [method, path] of [["GET", "/mode"], ["GET", "/requests"], ["GET", "/requests/260101-zzzzz"], ["GET", "/observer/status"], ["GET", "/observer/keys"], ["GET", "/nope"]] as const) {
        expect((await call(method, path)).version, path).toBe("1.2.3");
      }
      // 版の違う画面からの変更: 断って何も作らない（観測も）
      const old = { [VERSION_HEADER]: "1.2.2" };
      const refused = await call("POST", "/requests", { title: "古い画面" }, old);
      expect(refused).toMatchObject({ status: 409, version: "1.2.3", body: { code: "client_outdated", version: "1.2.3", error: expect.stringContaining("再読み込み") } });
      expect((await call("POST", "/observer/keys", { key: "x", name: "X", type: "number" }, old)).body.code).toBe("client_outdated");
      expect((await call("GET", "/requests")).body).toEqual([]);
      // 読むだけは版が違っても通す
      expect((await call("GET", "/requests", undefined, old)).status).toBe(200);
      // 同じ版・付けない要求（CLI・AI）は今までどおり
      expect((await call("POST", "/requests", { title: "同じ版" }, { [VERSION_HEADER]: "1.2.3" })).status).toBe(201);
      expect((await call("POST", "/requests", { title: "付けない" })).status).toBe(201);
      expect((await call("GET", "/requests")).body).toHaveLength(2);
    } finally {
      setAppVersion(prev);
    }
  });

  it("プロジェクトを跨ぐ serve: プロジェクトの下にも版を返し、版の照合は登録世代の照合より先に断る", async () => {
    const root = tempDir("p3-version-all-");
    const dir = await dataDir();
    const prevCfg = process.env.XDG_CONFIG_HOME;
    const prev = appVersion();
    process.env.XDG_CONFIG_HOME = join(root, "cfg");
    setAppVersion("2.0.0");
    try {
      await mkdir(join(root, "cfg", "infodb-p3"), { recursive: true });
      await writeFile(join(root, "cfg", "infodb-p3", "config.yaml"), `projects:\n  alpha:\n    dir: ${dir}\n`);
      const call = await serve({ allProjects: true, settings: resolveMachineSettings({ settings: {} }, {}) });
      const listed = await call("GET", "/projects");
      expect(listed.version).toBe("2.0.0");
      const generation = (listed.body.projects as { generation: string }[])[0].generation;
      expect((await call("GET", "/projects/alpha/requests")).version).toBe("2.0.0");
      const refused = await call("POST", "/projects/alpha/requests", { title: "古い画面" }, { [VERSION_HEADER]: "1.9.0", "x-p3-project-generation": generation });
      expect(refused).toMatchObject({ status: 409, body: { code: "client_outdated" } });
      const ok = await call("POST", "/projects/alpha/requests", { title: "新しい画面" }, { [VERSION_HEADER]: "2.0.0", "x-p3-project-generation": generation });
      expect(ok.status).toBe(201);
    } finally {
      process.env.XDG_CONFIG_HOME = prevCfg;
      setAppVersion(prev);
    }
  });
});

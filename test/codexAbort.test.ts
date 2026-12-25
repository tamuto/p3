import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatgptAccount } from "../packages/tasks/src/core/chatgpt.ts";
import { CodexWorkspaceEngine } from "../packages/tasks/src/core/preflight/codexEngine.ts";
import { DOCKER_LIMITS } from "../packages/tasks/src/core/preflight/docker.ts";
import type { PreflightJob } from "../packages/tasks/src/core/preflight/engine.ts";
import { projectConfig, tempDir } from "./helpers.ts";

/** Codex を起こす途中の中断と、ターンの終わり方の判定（codexEngine.ts。Preflight と ask の両方） */

const FAKE = fileURLToPath(new URL("./fixtures/fake-stages.mjs", import.meta.url));
const WAYS = ["preflight", "ask"] as const;
type Way = (typeof WAYS)[number];
const grace = DOCKER_LIMITS.abortGraceMs;
const logs: string[] = [];
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { method?: string; rm?: string; pids?: number[] }) : []);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !(existsSync(`/proc/${pid}/stat`) && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")));
};
const pidsOf = (file: string) => read(file).flatMap((x) => x.pids ?? []);
afterEach(() => {
  vi.restoreAllMocks();
  DOCKER_LIMITS.abortGraceMs = grace;
  for (const pid of logs.splice(0).flatMap(pidsOf)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

function setup(env: Record<string, string> = {}) {
  const dir = tempDir("p3-stages-");
  const file = join(dir, "log.jsonl");
  logs.push(file);
  const docker = join(dir, "docker");
  writeFileSync(docker, `#!/bin/sh\n${Object.entries({ FAKE_LOG: file, ...env }).map(([k, v]) => `${k}='${v}'`).join(" ")} exec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(docker, 0o755);
  const engine = new CodexWorkspaceEngine({ authVolume: "vol", account: chatgptAccount(join(dir, "none.json")), pathMap: [], ensureImage: false, command: () => [docker, "run", "img"] });
  const runDir = join(dir, "requests", "261224-aaaaa", "preflight", "PF-1");
  mkdirSync(runDir, { recursive: true });
  const job = {
    project: projectConfig(),
    request: { id: "261224-aaaaa", version: "261224-aaaaa", title: "t", status: "draft", areas: [], tags: [], rev: 1, createdAt: "", updatedAt: "", body: "b" },
    refs: [],
    dataDir: dir,
    runDir,
  } as unknown as PreflightJob;
  const entries: string[] = [];
  const log = (e: { text: string }) => void entries.push(e.text);
  const start = (way: Way, signal: AbortSignal) => (way === "preflight" ? engine.run(job, log, signal) : engine.ask({ instructions: "i", prompt: "p", label: "要約" }, log, signal));
  const methods = () => read(file).flatMap((x) => x.method ?? []);
  const reached = (m: string) => vi.waitFor(() => expect(methods()).toContain(m), { timeout: 10_000, interval: 10 });
  const removed = () => read(file).filter((x) => x.rm).length;
  return { engine, start, methods, reached, removed, entries, pids: () => pidsOf(file) };
}
const settled = (p: Promise<unknown>) => p.then((value) => ({ value }), (error: Error) => ({ error }));
const STAGES = ["initialize", "account/rateLimits/read", "thread/start", "turn/start"];

describe("起こす途中の中断", () => {
  it("始める前に中断されていれば、app-server を起こさない", async () => {
    for (const way of WAYS) {
      const s = setup();
      expect(await settled(s.start(way, AbortSignal.abort()))).toMatchObject({ error: { message: "中止しました" } });
      expect(s.methods(), way).toEqual([]);
    }
  });

  it("答えを待っている間に中断すると、次の段階へ進まず、中継も子孫も残さず、コンテナを消す", async () => {
    await Promise.all(
      WAYS.flatMap((way) =>
        STAGES.slice(0, 3).map(async (stage, i) => {
          const s = setup({ FAKE_HANG: stage });
          const abort = new AbortController();
          const done = settled(s.start(way, abort.signal));
          await s.reached(stage);
          await vi.waitFor(() => expect(s.pids()).toHaveLength(2), { timeout: 10_000 });
          abort.abort(new Error("cancelled"));
          const r = await Promise.race([done, new Promise((ok) => setTimeout(ok, 12_000, "終わらない"))]);
          expect(r, `${way} ${stage}`).toMatchObject({ error: { message: "中止しました" } });
          expect(s.methods()).toEqual(STAGES.slice(0, i + 1));
          expect(s.pids().map(alive)).toEqual([false, false]);
          expect(s.removed()).toBe(1);
          expect(s.entries.join("\n")).not.toContain("Docker の出力");
        }),
      ),
    );
  });

  it("ある段階の答えと同時に中断しても、次の段階を始めない", async () => {
    for (const way of WAYS) {
      // 使用量を読めた直後・スレッドを立てた直後（ログを出したところ）で中断する
      for (const [text, last] of [["使用量:", "account/rateLimits/read"], ["スレッドを立てました", "thread/start"]] as const) {
        const s = setup();
        const abort = new AbortController();
        const push = s.entries.push.bind(s.entries);
        s.entries.push = (...x: string[]) => {
          if (x[0].startsWith(text)) abort.abort(new Error("cancelled"));
          return push(...x);
        };
        expect(await settled(s.start(way, abort.signal))).toMatchObject({ error: { message: "中止しました" } });
        expect(s.methods().at(-1), `${way} ${text}`).toBe(last);
      }
    }
  });
});

describe("実行中の中断", () => {
  it("turn/interrupt を送って待つ。応じれば中止として終わり、応じなければ猶予の後に子孫ごと止める", async () => {
    expect(grace).toBe(15_000);
    DOCKER_LIMITS.abortGraceMs = 600;
    await Promise.all(
      WAYS.flatMap((way) =>
        [true, false].map(async (answers) => {
          const s = setup({ FAKE_STATUS: "none", ...(answers ? { FAKE_INTERRUPT: "1" } : {}) });
          const abort = new AbortController();
          const done = settled(s.start(way, abort.signal));
          await s.reached("turn/start");
          await vi.waitFor(() => expect(s.pids()).toHaveLength(2), { timeout: 10_000 });
          const t = performance.now();
          abort.abort(new Error("cancelled"));
          const r = await Promise.race([done, new Promise((ok) => setTimeout(ok, 12_000, "終わらない"))]);
          expect(r, `${way} ${answers}`).toMatchObject({ error: { message: "中止しました" } });
          expect(s.methods()).toEqual([...STAGES, "turn/interrupt"]);
          if (!answers) expect(performance.now() - t).toBeGreaterThanOrEqual(590);
          expect(s.entries.some((x) => x.includes("止まらないので打ち切ります"))).toBe(!answers);
          expect(s.pids().map(alive)).toEqual([false, false]);
          expect(s.removed()).toBe(1);
        }),
      ),
    );
  });
});

describe("ターンの終わり方", () => {
  it("completed だけを成功とし、interrupted は中止、ほかの終わり方は失敗にして、完了のログも結果も返さない", async () => {
    for (const way of WAYS) {
      for (const [status, message] of [["completed", undefined], ["interrupted", "中止しました"], ["inProgress", "Codex が終わりませんでした（inProgress）"]] as const) {
        const s = setup({ FAKE_STATUS: status });
        const r = await settled(s.start(way, new AbortController().signal));
        const ok = message === undefined;
        expect("value" in r, `${way} ${status}`).toBe(ok);
        if (!ok) expect(r).toMatchObject({ error: { message } });
        expect(s.entries.some((x) => x.startsWith("完了 ("))).toBe(ok);
      }
    }
  });
});

describe("後片付け", () => {
  it("中継を止められなくても、理由を残してコンテナの削除を試みる。中断の監視と一時フォルダを残さない", async () => {
    for (const way of WAYS) {
      const s = setup();
      const abort = new AbortController();
      const add = vi.spyOn(abort.signal, "addEventListener");
      const remove = vi.spyOn(abort.signal, "removeEventListener");
      const before = readdirSync(tmpdir()).filter((f) => f.startsWith("p3-launch-"));
      expect(await settled(s.start(way, abort.signal))).toHaveProperty("value");
      expect(remove.mock.calls.length).toBeGreaterThanOrEqual(add.mock.calls.length);
      expect(readdirSync(tmpdir()).filter((f) => f.startsWith("p3-launch-") && !before.includes(f))).toEqual([]);

      const b = setup({ FAKE_HANG: "thread/start" });
      const kill = process.kill.bind(process);
      const stop = new AbortController();
      const done = settled(b.start(way, stop.signal));
      await b.reached("thread/start");
      await vi.waitFor(() => expect(b.pids()).toHaveLength(2), { timeout: 10_000 });
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
        if (sig) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        return kill(pid, sig);
      });
      stop.abort(new Error("cancelled"));
      // 止められないので、app-server が自分で終わるのを待つしかない
      await vi.waitFor(() => expect(b.entries.some((x) => x.includes("EPERM"))).toBe(true), { timeout: 10_000 });
      spy.mockRestore();
      for (const pid of b.pids()) process.kill(pid, "SIGKILL");
      expect(await done).toMatchObject({ error: { message: "中止しました" } });
      expect(b.removed()).toBe(1);
    }
  });
});

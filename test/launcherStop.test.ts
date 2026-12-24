import { spawn } from "node:child_process";
import { existsSync, linkSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareLaunch } from "../packages/tasks/src/core/preflight/launch.ts";
import { tempDir } from "./helpers.ts";

/** 中継（launcher.mjs）と起動側（launch.ts）: 診断のファイルの公開の仕方と、子孫まで止めること */

const TREE = fileURLToPath(new URL("./fixtures/stubborn-tree.mjs", import.meta.url));
/** 起こした子と孫の pid を書くファイル（テストが失敗しても残さない） */
const files: string[] = [];
const pidFile = () => files[files.push(join(tempDir(), "pids")) - 1];
const pidsOf = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as number[]) : []);
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of files.splice(0).flatMap(pidsOf)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

/** 動いているか（回収を待つだけのもの（ゾンビ）は終わったとみなす） */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const stat = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : "";
  return !/\) Z /.test(stat);
};
const until = (f: () => unknown) => vi.waitFor(() => expect(f()).toBeTruthy(), { timeout: 10_000, interval: 20 });
const node = (code: string) => [process.execPath, "-e", code];

function run(launch: Awaited<ReturnType<typeof prepareLaunch>>) {
  const [file, ...args] = launch.command;
  const proc = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => proc.once("exit", (code, signal) => r({ code, signal })));
  return { proc, exited, dir: args[1] };
}

describe("診断のファイル", () => {
  it("pid と exit.json は、別のファイルに書き終えてから置く（書きかけは見えない。起動できないときも）", async () => {
    for (const command of [node("process.exit(3)"), node("process.kill(process.pid, 'SIGKILL')"), ["/nonexistent/p3-test"]]) {
      const launch = await prepareLaunch(command);
      const dir = launch.command[2];
      // 名前だけ同じ、前からあるファイル。直接書き込めば、もう一方の名前（old-*）の中身も変わる
      for (const f of ["pid", "exit.json"]) {
        writeFileSync(join(dir, `old-${f}`), "前の中身");
        linkSync(join(dir, `old-${f}`), join(dir, f));
      }
      const { proc, exited } = run(launch);
      await exited;
      for (const f of ["pid", "exit.json"]) {
        expect(readFileSync(join(dir, `old-${f}`), "utf8"), f).toBe("前の中身");
        expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      }
      expect(readFileSync(join(dir, "pid"), "utf8")).toBe(String(proc.pid));
      const exit = command.length === 1 ? { spawnError: "ENOENT" } : command[2].includes("SIGKILL") ? { code: null, signal: "SIGKILL" } : { code: 3, signal: null };
      expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8"))).toEqual(exit);
      expect(readdirSync(dir).filter((f) => f.includes("tmp"))).toEqual([]);
      await launch.cleanup();
      expect(existsSync(dir)).toBe(false);
    }
  });

  it("書きかけの exit.json は読み直し、期限までに読めなければ、例外にせず stderr を返す", async () => {
    const launch = await prepareLaunch(node(""));
    const dir = launch.command[2];
    writeFileSync(join(dir, "stderr"), "docker: 途中の出力");
    writeFileSync(join(dir, "exit.json"), '{"code":');
    setTimeout(() => writeFileSync(join(dir, "exit.json"), '{"code":125,"signal":null}'), 150);
    expect(await launch.result({ waitMs: 3000 })).toMatchObject({ exit: { code: 125, signal: null }, stderr: "docker: 途中の出力" });
    for (const broken of ['{"code":', "null", ""]) {
      writeFileSync(join(dir, "exit.json"), broken);
      const r = await launch.result({ waitMs: 60, stopIfRunning: true });
      expect(r).toMatchObject({ stderr: "docker: 途中の出力" });
      expect(r.exit).toBeUndefined();
    }
    await launch.cleanup();
  });
});

describe("止める", () => {
  it("確かめた直後に自分で終わっていれば（ESRCH）何もせず、止める権限が無い（EPERM）などは知らせる。フォルダはどちらでも消す", async () => {
    const kill = (code: string) =>
      vi.spyOn(process, "kill").mockImplementation((_pid, sig) => {
        if (!sig) return true; // 生きているか（いる）
        throw Object.assign(new Error(`kill ${code}`), { code });
      });
    for (const [code, ok] of [["ESRCH", true], ["EPERM", false]] as const) {
      const launch = await prepareLaunch(node(""));
      const dir = launch.command[2];
      writeFileSync(join(dir, "pid"), "999999");
      const spy = kill(code);
      const outcome = async (p: Promise<unknown>) => p.then(() => "ok", (e: NodeJS.ErrnoException) => e.code);
      expect(await outcome(launch.result({ waitMs: 0, stopIfRunning: true })), code).toBe(ok ? "ok" : code);
      expect(await outcome(launch.cleanup()), code).toBe(ok ? "ok" : code);
      expect(existsSync(dir)).toBe(false);
      spy.mockRestore();
    }
    // 生きているかを確かめる権限が無い: いないことにしない
    const launch = await prepareLaunch(node(""));
    writeFileSync(join(launch.command[2], "pid"), "999999");
    kill("EPERM").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    await expect(launch.cleanup()).rejects.toMatchObject({ code: "EPERM" });
  });

  it("止まれに応じない子と孫も残さない（出力を持ったままでも）。何度頼んでもよく、診断は読める", async () => {
    await Promise.all(
      (["pipe", "detached-io"] as const).map(async (io) => {
        const file = pidFile();
        const launch = await prepareLaunch([process.execPath, TREE, file, "stay", io]);
        const { exited, proc } = run(launch);
        await until(() => existsSync(file));
        const pids = pidsOf(file);
        expect(pids.map(alive)).toEqual([true, true]);
        await Promise.all([launch.stop(), launch.stop()]);
        await exited;
        expect([...pids, proc.pid!].map(alive), io).toEqual([false, false, false]);
        const r = await launch.result({ waitMs: 0 });
        expect(r, io).toMatchObject({ exit: { code: null, signal: "SIGKILL" }, stderr: "tree is ready\n" });
        await launch.cleanup();
      }),
    );
  });

  it("子が先に終わっても、残った孫を止めてから終わる。終わり方は子のもの", async () => {
    await Promise.all(
      (["pipe", "detached-io"] as const).map(async (io) => {
        const file = pidFile();
        const launch = await prepareLaunch([process.execPath, TREE, file, "leave", io]);
        const { exited } = run(launch);
        expect(await Promise.race([exited, new Promise((r) => setTimeout(r, 8000, "終わらない"))]), io).toEqual({ code: 7, signal: null });
        const pids = pidsOf(file);
        expect(pids.map(alive), io).toEqual([false, false]);
        expect((await launch.result({ waitMs: 0 })).exit).toEqual({ code: 7, signal: null });
        await launch.cleanup();
      }),
    );
  });

  it("stdin が閉じても終わらない子は、呼ぶ側が中継を強制で止める前に、子孫ごと止める", async () => {
    const file = pidFile();
    const launch = await prepareLaunch([process.execPath, TREE, file, "stay", "pipe"], { closeMs: 200 });
    const { exited, proc } = run(launch);
    await until(() => existsSync(file));
    proc.stdin.end();
    expect(await Promise.race([exited, new Promise((r) => setTimeout(r, 8000, "終わらない"))])).toEqual({ code: null, signal: "SIGKILL" });
    expect(pidsOf(file).map(alive)).toEqual([false, false]);
    await launch.cleanup();
  });

  it("中継が動き出す前に止める・片付けると、コマンドを起こさない", async () => {
    for (const how of ["stop", "cleanup"] as const) {
      const file = join(tempDir(), "started");
      const launch = await prepareLaunch(node(`require("node:fs").writeFileSync(${JSON.stringify(file)}, "")`));
      await launch[how]();
      const { exited } = run(launch);
      await exited;
      expect(existsSync(file), how).toBe(false);
      await launch.cleanup();
    }
  });
});

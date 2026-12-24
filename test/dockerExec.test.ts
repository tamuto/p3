import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DockerAbortError, DockerCommandError, dockerExec } from "../packages/tasks/src/core/preflight/docker.ts";

/** docker の CLI の停止と、残す stderr（docker.ts の dockerExec）。終了（exit）と出力の終わり（close）の間を作るため、偽のプロセスを使う */

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

class Cli extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly kill = vi.fn<(sig: NodeJS.Signals) => boolean>(() => true);
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
  close() {
    this.emit("close", this.exitCode, this.signalCode);
  }
  signals = () => this.kill.mock.calls.map(([s]) => s);
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function start(o: { timeoutMs?: number; maxBuffer?: number } = {}) {
  const cli = new Cli();
  spawn.mockReturnValue(cli);
  const abort = new AbortController();
  const done = dockerExec("docker", ["x"], { stage: "確認", timeoutMs: 10_000, signal: abort.signal, ...o }).then((value) => ({ value }), (error: Error) => ({ error }));
  return { cli, abort, done };
}

describe("dockerExec の停止", () => {
  it("シグナルで終わった後は、出力の終わりを待つ間に取消・期限が来ても、もう信号を送らない", async () => {
    for (const how of ["abort", "timeout"] as const) {
      const { cli, abort, done } = start();
      cli.exit(null, "SIGKILL");
      if (how === "abort") abort.abort();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(cli.signals(), how).toEqual([]);
      cli.close();
      const r = await done;
      expect(r, how).toMatchObject({ error: expect.any(DockerCommandError) });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("頼んだとおりに止まれば、2秒後の強制停止を残さない（出力の終わりが遅くても送らない）", async () => {
    const late = start();
    late.abort.abort();
    expect(late.cli.signals()).toEqual(["SIGTERM"]);
    late.cli.exit(null, "SIGTERM");
    await vi.advanceTimersByTimeAsync(3000);
    expect(late.cli.signals()).toEqual(["SIGTERM"]);
    late.cli.close();
    expect(await late.done).toMatchObject({ error: { reason: "aborted" } });

    for (const end of ["close", "error"] as const) {
      const { cli, abort, done } = start();
      abort.abort();
      if (end === "close") {
        cli.exit(null, "SIGTERM");
        cli.close();
      } else cli.emit("error", new Error("spawn ENOENT"));
      await done;
      expect(vi.getTimerCount(), end).toBe(0);
    }
  });

  it("止まらない CLI には2秒後に SIGKILL を送り、取消と時間切れを分けて返す", async () => {
    for (const [reason, message] of [["aborted", "確認を中止しました"], ["timeout", "確認が 10 秒で終わらないので止めました"]] as const) {
      const { cli, abort, done } = start();
      if (reason === "aborted") abort.abort();
      else await vi.advanceTimersByTimeAsync(10_000);
      expect(cli.signals()).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1999);
      expect(cli.signals()).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(cli.signals()).toEqual(["SIGTERM", "SIGKILL"]);
      cli.exit(null, "SIGKILL");
      cli.close();
      const r = await done;
      expect(r).toMatchObject({ error: { reason, message } });
      expect((r as { error: unknown }).error).toBeInstanceOf(DockerAbortError);
    }
  });
});

describe("dockerExec の出力", () => {
  it("上限を超えた stderr は末尾を残し、失敗の文と stderr で最後の行が分かる。stdout は先頭から上限まで", async () => {
    const { cli, done } = start({ maxBuffer: 100 });
    for (let i = 0; i < 50; i++) cli.stderr.emit("data", Buffer.from(`#${i} building\n`));
    cli.stderr.emit("data", Buffer.from(`${"x".repeat(300)}\nERROR: `));
    cli.stderr.emit("data", Buffer.from("no space left\n"));
    cli.exit(1);
    cli.close();
    const { error } = (await done) as { error: DockerCommandError };
    expect(error).toBeInstanceOf(DockerCommandError);
    expect(error.message).toBe("確認に失敗しました（終了コード 1）: ERROR: no space left");
    expect(error.stderr.endsWith("ERROR: no space left\n")).toBe(true);
    expect(error.stderr).toHaveLength(100);

    const ok = start({ maxBuffer: 5 });
    for (const s of ["abc", "def", "ghi"]) ok.cli.stdout.emit("data", Buffer.from(s));
    ok.cli.exit(0);
    ok.cli.close();
    expect(await ok.done).toEqual({ value: { stdout: "abcdef", stderr: "" } });
  });
});

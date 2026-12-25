import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** 中継（launcher.mjs）。app-server の stderr と終わり方を残す */
const LAUNCHER = fileURLToPath(new URL("./launcher.mjs", import.meta.url));

/** app-server（docker run）の終わり方 */
export interface LaunchExit {
  /** 起動できなかった（ENOENT など）。終了コードは作らない */
  spawnError?: string;
  code?: number | null;
  signal?: string | null;
}

export interface LaunchResult {
  /** 終わっていない（待っても終わらなかった）なら undefined */
  exit?: LaunchExit;
  /** 子の stderr（上限まで。省略したところは印がある）。伏せる前の生の値 */
  stderr: string;
  /** 応答しないので P3 が止めた */
  stopped?: boolean;
}

/** 止めるように頼んでから、中継が子孫を止めて終わるまで待つ時間（launcher.mjs の GRACE_MS + SETTLE_MS より長く） */
const STOP_MS = 5000;

/** 信号を送る。相手がもう終わっていれば（ESRCH）何もしない。それ以外（EPERM など）は投げる */
function send(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

/**
 * app-server を中継ごしに起こす準備。run ごとに一時フォルダを作り、そこに診断を書かせる。
 * 呼ぶ側は command で起こし、失敗したら result() で診断を読み、最後に cleanup() する（中継が残っていれば止める）。
 * closeMs: stdin が閉じても子が終わらないとき、子孫ごと止めるまで（codex-workspace が中継を強制で止める 30 秒より短く）
 */
export async function prepareLaunch(command: string[], { closeMs = 20_000 }: { closeMs?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "p3-launch-"));
  // 起こしてよい印。止めるときに消す（中継が pid を書く前でも、コマンドを起こさせない）
  await writeFile(join(dir, "go"), "", { mode: 0o600 });
  const read = (name: string) => readFile(join(dir, name), "utf8").catch(() => undefined);
  const number = async (name: string) => Number(await read(name)) || undefined;
  const exited = async (): Promise<LaunchExit | undefined> => {
    // 読めない（書きかけ・壊れている）なら、まだ無いものとする（期限まで読み直す）
    try {
      const v: unknown = JSON.parse((await read("exit.json")) ?? "");
      return typeof v === "object" && v !== null ? v : undefined;
    } catch {
      return undefined;
    }
  };
  const wait = async (ms: number) => {
    const until = Date.now() + ms;
    for (;;) {
      const e = await exited();
      if (e || Date.now() >= until) return e;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const alive = (p: number) => {
    try {
      process.kill(p, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "ESRCH"; // 確かめる権限が無いだけなら、いる
    }
  };
  const halt = async () => {
    // 印を消してから pid を読む。まだ pid が無ければ、中継は印が無いことに気づいて自分で終わる
    await rm(join(dir, "go"), { force: true });
    const p = await number("pid");
    if (!p || (await exited()) || !alive(p)) return;
    send(p, "SIGTERM");
    if ((await wait(STOP_MS)) || !alive(p)) return;
    // 中継が応じない: 子孫を先に止める（中継だけを止めると残る）
    const group = await number("group");
    if (group && process.platform !== "win32") send(-group, "SIGKILL");
    send(p, "SIGKILL");
  };
  let halting: Promise<void> | undefined;
  /** 中継を止める（子孫にも伝わる）。診断は消さない。重ねて頼んでもよい。止められなければ投げる */
  const stop = () => (halting ??= halt().finally(() => (halting = undefined)));

  return {
    command: [process.execPath, LAUNCHER, dir, String(closeMs), "--", ...command],
    stop,
    /**
     * 終わり方と stderr を読む。終わったばかりなら waitMs まで出し切りを待つ。
     * stopIfRunning: まだ動いていれば止めてから読む（初期化に失敗したとき）
     */
    async result({ waitMs = 3000, stopIfRunning = false } = {}): Promise<LaunchResult> {
      let exit = await wait(waitMs);
      let stopped = false;
      if (!exit && stopIfRunning) {
        await stop();
        stopped = true;
        exit = await exited();
      }
      return { exit, stderr: (await read("stderr")) ?? "", stopped };
    },
    /** 中継が残っていれば止め、一時フォルダを消す（止められなければ、消してから投げる） */
    async cleanup() {
      try {
        await stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export type Launch = Awaited<ReturnType<typeof prepareLaunch>>;

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { tempDir } from "./helpers.ts";

const VITEST = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const CONFIG = fileURLToPath(new URL("./fixtures/temp-dirs/vitest.config.ts", import.meta.url));

/** 後片付けを確かめる小さなテスト（片方はわざと失敗する）を、別の vitest で動かす */
async function run(tmp: string, args: string[] = ["run"]) {
  const report = tempDir("p3-case-report-");
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST"))), TMPDIR: tmp, CASE_REPORT: report };
  const child = spawn(process.execPath, [VITEST, ...args, "--config", CONFIG], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise((r) => child.once("exit", r));
  const read = (name: string) => JSON.parse(readFileSync(join(report, `${name}.json`), "utf8")) as { dirs: string[]; alive: boolean; state: string; instance: string };
  return { code, out, read };
}

it("テストの一時のフォルダは使い終わるまで残り、成功でも失敗でも後で消える。並んで動く実行と、前からあるフォルダには触れない", async () => {
  const tmp = tempDir("p3-case-tmp-");
  const old = ["p3-test-state-old", "p3-test-old", "p3-case-shared-old"];
  for (const d of old) mkdirSync(join(tmp, d));
  const runs = await Promise.all([run(tmp), run(tmp)]);
  const states = runs.map((r) => {
    expect(r.out).toMatch(/Tests\s+1 failed \| 2 passed/);
    expect(r.code).toBe(1);
    const [pass, fail] = [r.read("pass"), r.read("fail")];
    // 最後の利用（ファイル自身の後始末）まで残り、その後に消える
    expect([pass.alive, fail.alive]).toEqual([true, true]);
    expect([...pass.dirs, ...fail.dirs].filter((d) => existsSync(d))).toEqual([]);
    // 状態のフォルダは1回の実行の全部のワーカーで同じ
    expect(pass.state.startsWith(join(tmp, "p3-test-state-"))).toBe(true);
    expect([fail.state, fail.instance]).toEqual([pass.state, pass.instance]);
    return pass.state;
  });
  expect(new Set(states).size).toBe(2);
  expect(readdirSync(tmp).filter((d) => d.startsWith("p3-")).sort()).toEqual(old.sort());
});

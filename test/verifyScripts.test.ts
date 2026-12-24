// Docker の検証スクリプト（scripts/verify-docker.mjs・verify-host-paths.mjs）の、外側の準備のパスの対応と、失敗の知らせ方。
// 本物の Docker は使わない（偽の docker を PATH に置き、段の外の失敗は --import で起こす）
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- スクリプトは JavaScript のままで、型の宣言を持たない
import { mapHostPath, movePath } from "../scripts/hostPathMap.mjs";
// @ts-expect-error -- 同上
import { createSteps } from "../scripts/verifySteps.mjs";
import { tempDir } from "./helpers.ts";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

describe("外側の準備のパスの対応", () => {
  it("--work の下の一時の名前を残して --host-work の下に移す（末尾の / とルートでも、区切りが余ったり欠けたりしない）", () => {
    expect(["/w/tmp-a/repo", "/w/tmp-a/data"].map((p) => movePath(p, "/w", "/h"))).toEqual(["/h/tmp-a/repo", "/h/tmp-a/data"]);
    expect(movePath("/w/tmp-a/repo", "/w/", "/h/")).toBe("/h/tmp-a/repo");
    expect(movePath("/tmp-a/repo", "/", "/h")).toBe("/h/tmp-a/repo");
    expect(movePath("/w/tmp-a", "/w", "/")).toBe("/tmp-a");
    expect([movePath("/w", "/w", "/h"), movePath("/w", "/w/", "/h/"), movePath("/", "/", "/h"), movePath("/w", "/w", "/")]).toEqual(["/h", "/h", "/h", "/"]);
    expect(movePath("/w2/a", "/w", "/h")).toBeUndefined();
  });

  it.each(["/w=/x, /w/sub/ = /h=a/", "/w/sub/ = /h=a/, /w=/x"])("P3_CODEX_PATH_MAP（%s）は、並べた順によらず、いちばん長く一致する組を使う", (spec) => {
    expect(mapHostPath("/w/sub/r", spec)).toBe("/h=a/r");
    expect(mapHostPath("/w/sub", spec)).toBe("/h=a");
    expect(mapHostPath("/w/sub2", spec)).toBe("/x/sub2");
    expect(mapHostPath("/other", spec)).toBeUndefined();
  });

  it("ルートの組は、ほかに合うものが無いときだけ使う。同じ長さなら先のもの。対応が無ければ undefined", () => {
    expect(mapHostPath("/a/b", "/=/h, /w=/x")).toBe("/h/a/b");
    expect(mapHostPath("/w/b", "/=/h, /w=/x")).toBe("/x/b");
    expect(mapHostPath("/w/b", "/w=/1, /w/=/2")).toBe("/1/b");
    expect([mapHostPath("/w", undefined), mapHostPath("/w", ""), mapHostPath("/w", "/w")]).toEqual([undefined, undefined, undefined]);
  });
});

describe("段の記録", () => {
  it("全部通れば ok。段の中の失敗は一度だけ、段の外の失敗も記録して ok を倒す", async () => {
    const lines: string[] = [];
    const s = createSteps((t: string) => lines.push(t));
    expect(s.ok()).toBe(false); // 1つも確かめていなければ、通ったことにしない
    await s.step("一", () => "詳しく");
    await s.step("二", async () => {});
    expect(s.ok()).toBe(true);
    const e = new Error("だめ");
    await expect(s.step("三", () => Promise.reject(e))).rejects.toBe(e);
    s.fail("外", e);
    expect(s.results.map((r: { name: string; ok: boolean }) => [r.name, r.ok])).toEqual([["一", true], ["二", true], ["三", false]]);
    s.fail("外", new Error("ポート"));
    expect(s.results.at(-1)).toEqual({ name: "外", ok: false, detail: "ポート" });
    expect(s.ok()).toBe(false);
    expect(lines.join("")).toContain("✗ 外\n  ポート\n");
  });
});

/** 偽の docker を PATH の先頭に置いて、検証スクリプトを動かす */
function run(script: string, args: string[], env: Record<string, string> = {}) {
  const root = tempDir();
  mkdirSync(join(root, "bin"));
  symlinkSync(at("fixtures/fake-verify-docker.mjs"), join(root, "bin", "docker"));
  const work = join(root, "work");
  mkdirSync(work);
  const log = join(root, "docker.log");
  const r = spawnSync(process.execPath, ["--import", at("fixtures/verify-failures.mjs"), at(`../scripts/${script}`), "--no-build", "--work", work, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env, FAKE_DOCKER_LOG: log, PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}` },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [];
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, calls, work, left: readdirSync(work) };
}
type Report = { ok: boolean; work?: string; results: { name: string; ok: boolean; detail?: string }[] };

describe("verify-docker の失敗", () => {
  it("--network-of auto で決められなければ、原因を結果に入れて終了コード 1。作ったフォルダは消す", () => {
    const r = run("verify-docker.mjs", ["--network-of", "auto"], { VERIFY_FAIL: "network" });
    const out = JSON.parse(r.stdout) as Report;
    expect([r.code, out.ok, out.results.length, r.left]).toEqual([1, false, 1, []]);
    expect(out.results[0].detail).toContain("--network-of auto: このマシンはコンテナの中ではない");
    expect(r.calls).toEqual([]);
  });

  it("前の段が通った後に空きポートを取れなければ、原因を結果に入れて終了コード 1。--keep ならフォルダを残す", () => {
    const r = run("verify-docker.mjs", ["--keep"], { VERIFY_FAIL: "port" });
    const out = JSON.parse(r.stdout) as Report;
    expect(out.results.map((x) => x.ok)).toEqual([true, true, false]);
    expect(out.results[2].detail).toContain("listen EMFILE");
    expect([r.code, out.ok, r.left.length]).toEqual([1, false, 1]);
    expect(out.work).toBe(join(r.work, r.left[0]));
  }, 60_000);

  it("段の中の失敗は一度だけ記録し、起こそうとしたコンテナを消す。マウントの元は P3_CODEX_PATH_MAP で変える", () => {
    const r = run("verify-docker.mjs", [], { P3_CODEX_PATH_MAP: "/=/host" });
    const out = JSON.parse(r.stdout) as Report;
    expect(out.results.map((x) => x.ok)).toEqual([true, true, false]);
    expect(out.results[2].detail).toContain("起こせません（模擬）");
    expect([r.code, out.ok, r.left]).toEqual([1, false, []]);
    const started = r.calls.find((c) => c[0] === "run" && c[1] === "-d") ?? [];
    const mount = started[started.indexOf("-v") + 1];
    expect(mount).toMatch(new RegExp(`^/host${r.work}/p3-verify-docker-[^/:]+:${r.work}/`));
    expect(r.calls).toContainEqual(["rm", "-f", started[started.indexOf("--name") + 1]]);
  }, 60_000);

  it("フォルダを消せなくても、元の失敗と結果の JSON を出す", () => {
    const r = run("verify-docker.mjs", ["--network-of", "auto"], { VERIFY_FAIL: "rm", P3_CODEX_PATH_MAP: "" });
    const out = JSON.parse(r.stdout) as Report;
    expect([r.code, out.ok]).toEqual([1, false]);
    expect(out.results.filter((x) => !x.ok).length).toBeGreaterThanOrEqual(2);
    expect(out.results.at(-1)).toMatchObject({ name: expect.stringContaining("後片付け"), detail: "EACCES（模擬）" });
  }, 60_000);
});

it("verify-host-paths は、検証の失敗の後に残ったコンテナを確かめられなくても、元の失敗と通過数を出して終了コード 1", () => {
  const r = run("verify-host-paths.mjs", [], { FAKE_DOCKER_PS: "fail" });
  expect(r.code).toBe(1);
  expect(r.stderr).toMatch(/✗ A\d[\s\S]*確認ができませんでした: [\s\S]*ps に繋がりません（模擬）[\s\S]*\n\d+\/\d+ 通過\n$/);
  expect(r.left).toEqual([]);
}, 60_000);

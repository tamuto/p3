import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initialized, p3 } from "./cliHelpers.ts";

/** --rev の入力の誤り（終了コード 1）と版の競合（3）を分ける。どちらも何も変えない */
const BAD = ["", "abc", "0", "-1", "1.5", "1e0"];

describe("--rev", () => {
  it("要望・タスクの更新: 正の整数でなければ使い方の誤り、古い版は競合。今の版か省略なら変えられる", async () => {
    const { root, rid } = await initialized();
    p3(root, ["new", "A", "--req", rid]);
    expect(p3(root, ["set", "1", "title=B", "--req", rid]).code).toBe(0);
    const file = join(root, ".p3", "requests", rid, "tasks", "T001.md");
    const saved = readFileSync(file, "utf8");
    for (const rev of BAD) {
      const r = p3(root, ["set", "1", "title=C", "--rev", rev, "--req", rid]);
      expect([r.code, r.err], rev).toEqual([1, expect.stringContaining("--rev は 1 以上の整数")]);
    }
    expect(p3(root, ["request", "set", rid, "title=x", "--rev", "abc"]).code).toBe(1);
    expect(p3(root, ["set", "1", "title=C", "--rev", "1", "--req", rid]).code).toBe(3);
    expect(readFileSync(file, "utf8")).toBe(saved);
    expect(p3(root, ["set", "1", "title=C", "--rev", "2", "--req", rid]).code).toBe(0);
    expect(p3(root, ["set", "1", "title=D", "--req", rid]).code).toBe(0);
  });

  it("観測の項目キーの変更・削除: 同じ分け方で、版は省けない", async () => {
    const { root } = await initialized();
    const obs = (...args: string[]) => p3(root, ["observer", "key", ...args]);
    expect(obs("add", "dev.x", "--name", "x", "--type", "number").code).toBe(0);
    expect(obs("set", "dev.x", "--rev", "1", "--name", "y").code).toBe(0);
    const saved = p3(root, ["observer", "show", "dev.x", "--json"]).out;
    for (const rev of BAD) {
      expect([obs("set", "dev.x", "--rev", rev, "--name", "z").code, obs("rm", "dev.x", "--rev", rev).code], rev).toEqual([1, 1]);
    }
    expect([obs("set", "dev.x", "--name", "z").code, obs("rm", "dev.x").code]).toEqual([1, 1]);
    expect([obs("set", "dev.x", "--rev", "1", "--name", "z").code, obs("rm", "dev.x", "--rev", "1").code]).toEqual([3, 3]);
    expect(p3(root, ["observer", "show", "dev.x", "--json"]).out).toBe(saved);
    expect(obs("rm", "dev.x", "--rev", "2").code).toBe(0);
    expect(p3(root, ["observer", "show", "dev.x"]).code).toBe(2);
  });
});

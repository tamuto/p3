// Docker の検証スクリプト（scripts/verify-docker.mjs・verify-host-paths.mjs）の、外側の準備のパスの対応
import { describe, expect, it } from "vitest";
// @ts-expect-error -- スクリプトは JavaScript のままで、型の宣言を持たない
import { mapHostPath, movePath } from "../scripts/hostPathMap.mjs";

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

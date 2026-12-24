import { afterAll, expect, it } from "vitest";
import { existsSync, rmSync } from "node:fs";
import { tempDir } from "../../helpers.ts";
import { report } from "./report.ts";

const shared = tempDir("p3-case-shared-");
afterAll(() => report("pass", { dirs: [shared], alive: existsSync(shared) }));

it("自分で消したものがあってもよい", () => {
  const dir = tempDir();
  rmSync(dir, { recursive: true });
  expect(existsSync(dir)).toBe(false);
});
it("ファイルの先頭で作ったものは、後のテストでも使える", () => {
  expect(existsSync(shared)).toBe(true);
});

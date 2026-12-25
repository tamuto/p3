import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { tempDir } from "../../helpers.ts";
import { report } from "./report.ts";

it("わざと失敗する", () => {
  const dir = tempDir();
  report("fail", { dirs: [dir], alive: existsSync(dir) });
  expect(1).toBe(2);
});

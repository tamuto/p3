// test/tempDirs.test.ts が別の vitest として動かす設定（後片付けの部品は本物と同じものを使う）
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  root: at("."),
  test: { include: ["*.case.ts"], setupFiles: [at("../../tempDirs.ts")], globalSetup: [at("../../stateHome.ts")], maxWorkers: 2 },
});

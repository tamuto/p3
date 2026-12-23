import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "tools/*/test/**/*.test.mjs"],
    // ブラウザの UI テストは vitest.ui.config.ts（pnpm test:ui）
    exclude: [...configDefaults.exclude, "test/ui/**"],
    environment: "node",
    // 作成順を見るテストが、実時計の巻き戻りで失敗しないようにする（子のプロセスにも渡る）
    setupFiles: ["test/steadyClock.mjs"],
    testTimeout: 20_000,
    // Preflight の run の所有者の識別子（core/preflight/owner.ts）を、ホームの ~/.local/state ではなく一時フォルダに作る
    // マウントするパスの決め方（hostPaths.ts）を、テストを動かすマシン（DevContainer かどうか）で変えない（子のプロセスにも渡る）。
    // 自分のコンテナのマウントを使うテストは probe を渡す
    env: { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "p3-test-state-")), P3_HOST_PATHS: "direct" },
  },
});

import { mkdtempSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "tools/*/test/**/*.test.mjs"],
    // ブラウザの UI テストは vitest.ui.config.ts（pnpm test:ui）
    exclude: [...configDefaults.exclude, "test/ui/**"],
    environment: "node",
    // 作成順を見るテストが、実時計の巻き戻りで失敗しないようにする（テストが起こす p3 は test/p3.mjs が読む）
    setupFiles: ["test/steadyClock.mjs"],
    // テストがマシンを占有しないように、並列はコアの半分まで
    maxWorkers: Math.max(1, Math.floor(availableParallelism() / 2)),
    // CLI を何度も起こすテストは、ほかの作業と重なると数倍遅くなる
    testTimeout: 60_000,
    // Preflight の run の所有者の識別子（core/preflight/owner.ts）を、ホームの ~/.local/state ではなく一時フォルダに作る
    // マウントするパスの決め方（hostPaths.ts）を、テストを動かすマシン（DevContainer かどうか）で変えない（子のプロセスにも渡る）。
    // 自分のコンテナのマウントを使うテストは probe を渡す
    env: { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "p3-test-state-")), P3_HOST_PATHS: "direct" },
  },
});

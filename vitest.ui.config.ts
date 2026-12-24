import { defineConfig } from "vitest/config";

// ブラウザで画面を操作する UI テスト（pnpm test:ui。ビルドした画面が要る）。通常の pnpm test とは分ける
export default defineConfig({
  test: {
    include: ["test/ui/**/*.ui.test.ts"],
    environment: "node",
    // 作成順を見るテストが、実時計の巻き戻りで失敗しないようにする（CLI とサーバは test/p3.mjs が読む）
    // CLI とサーバは一時の HOME で動く（test/ui/env.ts）ので、状態のフォルダは要らない
    setupFiles: ["test/steadyClock.mjs", "test/tempDirs.ts"],
    globalSetup: ["test/ui/globalSetup.ts"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // 1つずつ（ブラウザと p3 serve をシナリオごとに起こす）
    fileParallelism: false,
  },
});

// テストが作る一時のフォルダ（helpers.ts の tempDir）の後片付け。vitest の setupFiles で読み、1つのファイルのテストが全部終わった後に消す
// （ファイルの先頭で作って使い回すものもあるので、テストごとには消さない）。成功・失敗のどちらでも消す。自分で作ったものだけを消す
import { rmSync } from "node:fs";
import { afterAll } from "vitest";

/** 作ったフォルダ */
export const made = new Set<string>();

// 先に登録した afterAll ほど後に動く。テストのファイルが自分で閉じる処理の後になる
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  made.clear();
});

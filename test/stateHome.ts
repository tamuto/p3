// Preflight の run の所有者の識別子（core/preflight/owner.ts）を、ホームの ~/.local/state ではなく一時のフォルダに作る（vitest の globalSetup）。
// 1回の実行の全部のワーカーで共有し、全部終わってから消す。設定を読んだだけでは作らない
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup() {
  const before = process.env.XDG_STATE_HOME;
  const dir = mkdtempSync(join(tmpdir(), "p3-test-state-"));
  process.env.XDG_STATE_HOME = dir; // この後に起こすワーカーと、その子に渡る
  return () => {
    if (before === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = before;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };
}

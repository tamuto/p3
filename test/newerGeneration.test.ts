import { expect, it } from "vitest";
import { newerGeneration } from "../packages/tasks/src/features/releaseNotes/web/lib/generation.ts";
import type { ReleaseGeneration } from "../packages/tasks/src/shared/types.ts";

const g = (id: string, startedAt: string, status: ReleaseGeneration["status"]) => ({ id, startedAt, status }) as ReleaseGeneration;

it("終わった生成は、遅れて届いた実行中・前の生成・取れなかった結果で戻らない", () => {
  const done = g("b", "2026-12-24T00:00:02Z", "completed");
  expect(newerGeneration(done, g("b", "2026-12-24T00:00:02Z", "running"))).toBe(done);
  expect(newerGeneration(done, g("a", "2026-12-24T00:00:01Z", "failed"))).toBe(done);
  expect(newerGeneration(done, null)).toBe(done);
});

it("新しい生成と、同じ生成の終わりは取り込む", () => {
  const running = g("b", "2026-12-24T00:00:02Z", "running");
  const done = g("b", "2026-12-24T00:00:02Z", "cancelled");
  const next = g("c", "2026-12-24T00:00:03Z", "running");
  expect(newerGeneration(null, running)).toBe(running);
  expect(newerGeneration(running, done)).toBe(done);
  expect(newerGeneration(done, next)).toBe(next);
  expect(newerGeneration(null, null)).toBeNull();
});

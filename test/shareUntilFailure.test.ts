import { expect, it, vi } from "vitest";
import { shareUntilFailure } from "../packages/app/src/web/lib/shareUntilFailure.ts";

it("動いている間も終わった後も1回の結果を共有する", async () => {
  const run = vi.fn(async () => ({}));
  const once = shareUntilFailure(run);
  const [a, b] = await Promise.all([once(), once()]);
  expect(a).toBe(b);
  expect(await once()).toBe(a);
  expect(run).toHaveBeenCalledTimes(1);
});

it("失敗は待っている全員に届き、覚えておかずに次の呼び出しでやり直す", async () => {
  const run = vi.fn(async () => "ok").mockRejectedValueOnce(new Error("届かない"));
  const once = shareUntilFailure(run);
  expect((await Promise.allSettled([once(), once()])).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(await once()).toBe("ok");
  expect(await once()).toBe("ok");
  expect(run).toHaveBeenCalledTimes(2);
});

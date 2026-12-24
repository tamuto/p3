import { expect, it } from "vitest";
import { waitUntil } from "./waitUntil.ts";

it("合図が来たらその値を返し、来なければ上限で、相手が先に終わればすぐに、何を待っていたかを示して失敗する", async () => {
  let n = 0;
  expect(await waitUntil("合図", () => (++n > 3 ? n : undefined))).toBe(4);
  await expect(waitUntil("合図", () => false, { timeoutMs: 50 })).rejects.toThrow("合図を 0.05 秒待ちましたが、合図が来ません");
  await expect(waitUntil("合図", () => undefined, { failed: () => "終了コード 3" })).rejects.toThrow("合図を待っている間に終わりました: 終了コード 3");
});

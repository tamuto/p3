import { expect, it } from "vitest";
import { createLoads } from "../packages/tasks/src/web/lib/loads.ts";

/** 応答を手で返す取得と、知らされた結果 */
function harness() {
  const loads = createLoads();
  const got: string[] = [];
  const start = (key: string, name: string) => {
    let ok!: (v: string) => void;
    let ng!: (e: Error) => void;
    const answer = new Promise<string>((res, rej) => ((ok = res), (ng = rej)));
    let ended = false;
    const p = loads.run(key, () => answer, { done: (v) => got.push(`${key}:${v}`), fail: (e) => got.push(`${key}!${e.message}`) }).then(() => void (ended = true));
    return { ok: () => ok(name), ng: () => ng(new Error(name)), p, ended: () => ended };
  };
  return { loads, got, start };
}
const settle = () => new Promise((r) => setTimeout(r));

it("同じ対象では最後の取得の成功・失敗だけを知らせ、前の取得を待っている側は最新が終わるまで待つ", async () => {
  const { got, start, loads } = harness();
  const [a, b, c] = [start("x", "1"), start("x", "2"), start("x", "3")];
  a.ok();
  b.ng();
  await settle();
  expect(got).toEqual([]);
  expect([a.ended(), b.ended(), loads.busy("x")]).toEqual([false, false, true]);
  c.ng();
  await Promise.all([a.p, b.p, c.p]);
  expect(got).toEqual(["x!3"]);
  expect(loads.busy("x")).toBe(false);
});

it("別の対象の取得は互いに消さない", async () => {
  const { got, start } = harness();
  const [x, y] = [start("x", "1"), start("y", "1")];
  y.ok();
  x.ok();
  await Promise.all([x.p, y.p]);
  expect(got).toEqual(["y:1", "x:1"]);
});

it("捨てた取得は知らせず、待っている側を止めたままにしない。捨てた後の取得は使う", async () => {
  const { got, start, loads } = harness();
  const [a, other] = [start("x", "1"), start("y", "1")];
  loads.cancel("x");
  expect([loads.busy("x"), loads.busy("y")]).toEqual([false, true]);
  const b = start("x", "2");
  loads.cancel("x");
  a.ok();
  b.ng();
  await Promise.all([a.p, b.p]);
  expect(got).toEqual([]);
  const c = start("x", "3");
  c.ok();
  await c.p;
  loads.cancelAll();
  other.ok();
  await other.p;
  expect(got).toEqual(["x:3"]);
});

it("取得の関数がすぐに例外を投げても、失敗として知らせる", async () => {
  const got: string[] = [];
  await createLoads().run("x", () => { throw new Error("だめ"); }, { done: () => got.push("ok"), fail: (e) => got.push(e.message) });
  expect(got).toEqual(["だめ"]);
});

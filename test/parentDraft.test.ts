import { expect, it } from "vitest";
import { editParent, parentMoved, settleParent } from "../packages/tasks/src/web/lib/parentDraft.ts";

it("選び直しても選び始めたときの親を覚え、今の親に戻すと編集をやめる", () => {
  const a = editParent(null, "P1", "P2");
  expect(a).toEqual({ base: "P1", value: "P2" });
  expect(editParent(a, "P1", "")).toEqual({ base: "P1", value: "" });
  expect(editParent(a, "P1", "P1")).toBeNull();
});

it("外で親が変わると知らせ、下書きは残す。同じ親になれば終える", () => {
  const d = editParent(null, "P1", "");
  expect(parentMoved(d, "P1")).toBe(false);
  expect(settleParent(d, "P3")).toBe(d);
  expect(parentMoved(d, "P3")).toBe(true);
  expect(settleParent(d, "")).toBeNull();
  expect(parentMoved(null, "P3")).toBe(false);
  // 知らせが出た後に選び直しても、変わったことは見え続ける
  expect(parentMoved(editParent(d, "P3", "P2"), "P3")).toBe(true);
});

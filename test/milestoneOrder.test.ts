import { describe, expect, it } from "vitest";
import { compareMilestoneIds, findMilestone, milestoneIdFor, milestoneLabel, milestoneNameProblems, sortMilestones } from "../packages/tasks/src/shared/milestoneOrder.ts";

const ids = (list: { version: string }[]) => list.map((m) => m.version);
const of = (...xs: string[]) => xs.map((id) => ({ id, version: id, title: `t-${id}` }));

describe("マイルストーンの版と ID", () => {
  // 1.0.2 を 1.1.0 に改版したもの・p3 が振った ID のもの・版を書いていない既存のもの
  const list = [
    { id: "1.0.2", version: "1.1.0" },
    { id: "261207-abcde", version: "1.2.0" },
    { id: "v0.9", version: "v0.9" },
  ];

  it("並べるのは版で、ID は見ない", () => {
    expect(sortMilestones(list).map((m) => m.version)).toEqual(["1.2.0", "1.1.0", "v0.9"]);
  });

  it("人の指定は版だけで引く（ID や改版の前の版では当たらない）", () => {
    expect(findMilestone(list, "1.1.0")?.id).toBe("1.0.2");
    expect(findMilestone(list, "1.0.2")).toBeUndefined();
    expect(findMilestone(list, "261207-abcde")).toBeUndefined();
    expect(findMilestone(list, "v0.9")?.id).toBe("v0.9");
  });

  it("記録を読むときは、登録から消えた ID はそのまま。登録の ID だけに当たる指定（改版の前の版）は該当なし", () => {
    expect(milestoneIdFor(list, "1.2.0")).toBe("261207-abcde");
    expect(milestoneIdFor(list, "1.0.2")).toBeUndefined();
    expect(milestoneIdFor(list, "261207-abcde")).toBeUndefined();
    expect(milestoneIdFor(list, "v0.1")).toBe("v0.1");
  });

  it("参照の名前は版。登録に無い p3 の ID は中身を見せない", () => {
    expect(milestoneLabel(list, "1.0.2")).toBe("1.1.0");
    expect(milestoneLabel(list, "261201-zzzzz")).toBe("未登録のマイルストーン");
    expect(milestoneLabel(list, "v0.1")).toBe("v0.1");
  });

  it("版の重複と使えない文字は保存できない", () => {
    expect(milestoneNameProblems(list.map((m) => ({ ...m, title: "題" })))).toEqual([]);
    expect(milestoneNameProblems([...list, { version: "1.1.0" }].map((m) => ({ ...m, title: "題" })))).toEqual(["同じ版のマイルストーンが既にあります: 1.1.0"]);
    expect(milestoneNameProblems([{ version: "1 1", title: "題" }])).toHaveLength(1);
    expect(milestoneNameProblems([{ version: "1.0", title: "  " }])).toEqual(["版 1.0 の名称を入力してください"]);
    expect(milestoneNameProblems([{ version: "", title: "題" }])).toEqual(["名称「題」のマイルストーンの版を入力してください"]);
  });
});

describe("マイルストーンの順（版の降順）", () => {
  it("数字の桁を数として比べ、新しいバージョンを先にする（登録の順によらない）", () => {
    const want = ["0.10.0", "0.9.0", "0.4.0", "0.3.1", "0.3.0"];
    for (const shuffled of [["0.3.0", "0.4.0", "0.10.0", "0.3.1", "0.9.0"], ["0.9.0", "0.3.1", "0.3.0", "0.10.0", "0.4.0"], [...want].reverse()]) {
      expect(ids(sortMilestones(of(...shuffled)))).toEqual(want);
    }
  });

  it("先頭の v / V は比べるときだけ外す", () => {
    expect(ids(sortMilestones(of("v1.9", "v2.0", "V1.10")))).toEqual(["v2.0", "V1.10", "v1.9"]);
    expect(ids(sortMilestones(of("v0.2", "0.10")))).toEqual(["0.10", "v0.2"]);
  });

  it("バージョンでない ID も同じ規則で比べる。比べて同じなら元の ID の文字列で決める", () => {
    expect(ids(sortMilestones(of("release-2", "release-10", "beta", "alpha")))).toEqual(["release-10", "release-2", "beta", "alpha"]);
    // 1.0 と v1.0、01.0 は比べると同じ。元の ID で順を決める（どの順で渡しても同じ）
    const same = ["1.0", "v1.0", "01.0"];
    expect(ids(sortMilestones(of(...same)))).toEqual(ids(sortMilestones(of(...[...same].reverse()))));
    expect(ids(sortMilestones(of(...same)))).toEqual(["v1.0", "1.0", "01.0"]);
    expect(compareMilestoneIds("1.0", "1.0")).toBe(0);
    // 続きがあるほうが新しい
    expect(ids(sortMilestones(of("1.0", "1.0.1")))).toEqual(["1.0.1", "1.0"]);
  });

  it("空の配列は空。元の配列は変えない", () => {
    expect(sortMilestones([])).toEqual([]);
    const list = of("0.1", "0.2");
    const sorted = sortMilestones(list);
    expect(ids(list)).toEqual(["0.1", "0.2"]);
    expect(sorted).not.toBe(list);
    expect(sorted[0]).toBe(list[1]); // 要素はそのまま
  });
});

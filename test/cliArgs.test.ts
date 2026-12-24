import { describe, expect, it } from "vitest";
import { parse } from "../packages/tasks/src/cli/args.ts";

/** CLI の引数の前処理: 値が - で始まるオプション・値を省ける --agents・区切りの --（packages/tasks/src/cli/args.ts の joinValues） */
describe("引数の読み取り", () => {
  it("名前にハイフンがあるオプションも、- で始まる値を1つの値として受け取る", () => {
    const { values, positionals } = parse(["evidence", "T1", "A1", "met", "--basis", "machine", "--check-result", "- ok", "--body", "- 箇条書き", "--repo-output", "- 出力"]);
    expect(values["check-result"]).toBe("- ok");
    expect(values.body).toBe("- 箇条書き");
    expect(values["repo-output"]).toEqual(["- 出力"]);
    expect(positionals).toEqual(["evidence", "T1", "A1", "met"]);
  });

  it("-- の後は書き換えず、元の並びの引数として渡す", () => {
    const after = ["--agents", "x", "--body", "y", "--check-result", "z"];
    const { values, positionals } = parse(["new", "--req", "R1", "--", ...after]);
    expect(positionals).toEqual(["new", ...after]);
    expect(values.req).toBe("R1");
    expect(values).not.toHaveProperty("agents");
    expect(parse(["new", "--", "--agents"]).positionals).toEqual(["new", "--agents"]);
  });

  it("区切りの前の --agents は、値を省けば both、渡せばその値", () => {
    expect(parse(["init", "--agents"]).values.agents).toBe("both");
    expect(parse(["init", "--agents", "--yes"]).values).toMatchObject({ agents: "both", yes: true });
    expect(parse(["init", "--agents", "claude"]).values.agents).toBe("claude");
    expect(parse(["init", "--agents", "--", "x"])).toMatchObject({ values: { agents: "both" }, positionals: ["init", "x"] });
  });

  it("次の -- で始まるオプションを値として取り込まない", () => {
    expect(() => parse(["evidence", "--check-result", "--json"])).toThrow(/check-result/);
    expect(() => parse(["new", "--body", "--json"])).toThrow(/body/);
  });
});

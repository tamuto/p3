import { describe, expect, it } from "vitest";
import { TASKIFIED_VIEW, taskifiedState } from "../packages/tasks/src/web/lib/taskified.ts";

const run = (id: string, status: "running" | "completed" | "failed", extra: object = {}) => ({ id, status, ...extra });

describe("要望がタスク化済みか（見出しの ID とコピーの横）", () => {
  it("タスク案の採用・分割の採用はタスク化済み", () => {
    expect(taskifiedState([run("PF-1", "completed", { materialized: ["T001"] })], [{ id: "T001" }], "PF-1")).toBe("accepted");
    expect(taskifiedState([run("PF-1", "completed", { adoption: { reserved: {}, created: ["C1"], keys: ["C1"], done: true } })], [], "PF-1")).toBe("accepted");
    // 前の run を採用していれば、最新の run の状態によらない
    expect(taskifiedState([run("PF-1", "completed", { materialized: ["T001"] }), run("PF-2", "running")], [{ id: "T001" }], "PF-2")).toBe("accepted");
  });

  it("途中で止まったタスク化・分割は採用の記録として数えない", () => {
    expect(taskifiedState([run("PF-1", "completed", { materialized: ["T001"], materialization: { created: { D1: "T001" }, done: false } })], [], "PF-1")).toBe("waiting");
    expect(taskifiedState([run("PF-1", "completed", { adoption: { reserved: {}, created: [], keys: ["C1"], done: false } })], [], "PF-1")).toBe("waiting");
  });

  it("採用の記録が無くてもタスクがあればタスク化済み（手で作ったタスク）", () => {
    expect(taskifiedState([], [{ id: "T001" }])).toBe("manual");
    expect(TASKIFIED_VIEW.manual.label).toBe("タスク化済み");
  });

  it("採用もタスクも無ければタスク化前。最新の評価が済んでいれば採用待ち", () => {
    expect(taskifiedState([], [])).toBe("none");
    expect(taskifiedState([run("PF-1", "completed")], [], "PF-1")).toBe("waiting");
    expect(taskifiedState([run("PF-1", "completed"), run("PF-2", "running")], [], "PF-2")).toBe("none");
    expect(taskifiedState([run("PF-1", "failed")], [], "PF-1")).toBe("none");
    expect(taskifiedState([run("PF-1", "completed")], [])).toBe("none");
  });
});

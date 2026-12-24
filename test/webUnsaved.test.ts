import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasUnsaved, PROJECT_CHANGED_EVENT, savesInFlight, savesSettled, sendTracked, trackSave, useUnsaved } from "../packages/shared/src/web/unsaved.ts";
import * as api from "../packages/tasks/src/web/lib/api.ts";
import * as tasks from "../packages/tasks/src/web/lib/unsaved.ts";

let notified = 0;
beforeEach(() => {
  notified = 0;
  const window = new EventTarget();
  window.addEventListener(PROJECT_CHANGED_EVENT, () => (notified += 1));
  vi.stubGlobal("window", window);
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const res = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function pending() {
  let ok!: (r: Response) => void;
  let ng!: (e: Error) => void;
  const p = new Promise<Response>((a, b) => ((ok = a), (ng = b)));
  return { p, ok, ng };
}

describe("tasks・observer・app で共有する未保存と保存待ち", () => {
  it("tasks の以前の参照先は、shared と同じものを指す", () => {
    expect([tasks.useUnsaved, tasks.hasUnsaved, tasks.trackSave, tasks.savesInFlight, tasks.savesSettled]).toEqual([useUnsaved, hasUnsaved, trackSave, savesInFlight, savesSettled]);
    expect(api.PROJECT_CHANGED_EVENT).toBe(PROJECT_CHANGED_EVENT);
  });

  it("並行する変更の1つが失敗しても、最後の1つが決まるまで待ち、終わると 0 に戻る。読み取りは数えない", async () => {
    const [read, head, a, b] = [pending(), pending(), pending(), pending()];
    const reads = [sendTracked("GET", read.p, true), sendTracked("HEAD", head.p, true)];
    expect(savesInFlight()).toBe(0);
    await savesSettled();
    const [ra, rb] = [sendTracked("POST", a.p, true), sendTracked("DELETE", b.p, true)];
    expect(savesInFlight()).toBe(2);
    let settled = false;
    const waiting = savesSettled().then(() => (settled = true));
    a.ng(new Error("切れました"));
    await expect(ra).rejects.toThrow("切れました");
    expect([savesInFlight(), settled]).toEqual([1, false]);
    b.ok(res(200));
    await rb;
    await waiting;
    expect(savesInFlight()).toBe(0);
    read.ok(res(200));
    head.ok(res(200));
    await Promise.all(reads);
  });

  it.each([
    [409, "changed", false, 1],
    [404, "changed", true, 1],
    [428, "generation_required", false, 1],
    [404, "unknown", true, 1],
    [404, "unknown", false, 0],
    [409, "rev_conflict", true, 0],
    [409, "client_outdated", true, 0],
    [400, "changed", true, 0],
    [500, "generation_required", true, 0],
  ])("%s の %s（プロジェクトを跨ぐ: %s）では、登録が変わった知らせを %s 回出す。本文は呼び出し元が読める", async (status, code, all, n) => {
    const r = await sendTracked("POST", Promise.resolve(res(status, { code })), all);
    expect(notified).toBe(n);
    expect(await r.json()).toEqual({ code });
  });
});

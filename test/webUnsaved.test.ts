import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixObserverScope } from "../packages/observer/src/web/lib/scope.ts";
import { ObserverApiError, observerApi } from "../packages/observer/src/web/lib/api.ts";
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

describe("観測の API", () => {
  fixObserverScope({ apiBase: "/api/projects/a/observer", headers: { "x-p3-project-generation": "g-1" }, allProjects: true });
  const calls: { url: string; init: RequestInit; answer: ReturnType<typeof pending> }[] = [];
  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      const answer = pending();
      calls.push({ url, init, answer });
      return answer.p;
    });
  });

  it("項目の作成・変更・削除と、値の追加・削除を数え、読み取りは数えない。並行の失敗の後も全部決まれば 0", async () => {
    const reads = [observerApi.keys(), observerApi.key("k")];
    expect(savesInFlight()).toBe(0);
    const changes = [observerApi.createKey({}), observerApi.updateKey("k", {}), observerApi.deleteKey("k", 1), observerApi.addValue("k", {}), observerApi.deleteValue("k", "v")];
    const done = Promise.allSettled(changes);
    expect(savesInFlight()).toBe(5);
    calls[2].answer.ok(res(500, { error: "書けません" }));
    calls[3].answer.ng(new Error("切れました"));
    await Promise.allSettled(changes.slice(0, 2));
    expect(savesInFlight()).toBe(3);
    for (const c of calls) c.answer.ok(res(200));
    await done;
    await Promise.all(reads);
    expect(savesInFlight()).toBe(0);
  });

  it("登録が変わったときだけ知らせ、状態・code・problems と登録世代のヘッダーは今までどおりで、送り直さない", async () => {
    const problems = [{ path: "value", message: "数ではありません" }];
    const conflict = observerApi.addValue("k", {}).catch((e: unknown) => e);
    calls[0].answer.ok(res(409, { error: "版が違います", code: "rev_conflict", problems }));
    const e = await conflict;
    expect(e).toBeInstanceOf(ObserverApiError);
    expect(e).toMatchObject({ message: "版が違います", status: 409, code: "rev_conflict", problems });
    expect(notified).toBe(0);
    const changed = observerApi.addValue("k", {}).catch((x: unknown) => x);
    calls[1].answer.ok(res(409, { error: "登録が変わりました", code: "changed" }));
    expect(await changed).toMatchObject({ status: 409, code: "changed" });
    expect(notified).toBe(1);
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[1].init.headers).get("x-p3-project-generation")).toBe("g-1");
  });
});

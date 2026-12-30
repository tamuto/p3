import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerEvent } from "../packages/tasks/src/shared/types.ts";

/** 変更通知の接続をページで1本だけにする（web/lib/live.ts）。ブラウザでの動きは test/ui/live.ui.test.ts */

// フックを、画面を描かずに動かす: useRef は render をまたいで同じもの、useEffect は初めの1回だけ
const hooks = vi.hoisted(() => ({ refs: [] as { current: unknown }[], at: 0, cleanups: [] as (() => void)[], mounted: false }));
vi.mock("react", () => ({
  useRef: (v: unknown) => (hooks.refs[hooks.at++] ??= { current: v }),
  useEffect: (f: () => () => void) => {
    if (!hooks.mounted) hooks.cleanups.push(f());
  },
}));

class FakeSource {
  static readonly CLOSED = 2;
  static all: FakeSource[] = [];
  readyState = 1;
  onmessage?: (m: { data: string }) => void;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  close() {
    this.readyState = 2;
  }
  send(e: unknown) {
    this.onmessage?.({ data: typeof e === "string" ? e : JSON.stringify(e) });
  }
}
let win = new EventTarget();
const open = () => FakeSource.all.filter((s) => s.readyState !== 2);
const event = (request: string): ServerEvent => ({ type: "changed", kind: "request", request });

type Scope = Parameters<(typeof import("../packages/tasks/src/web/lib/scope.ts"))["fixScope"]>[0];
/** ページを開いたところ（対象と接続はページごと） */
async function page(scope: Scope = { mode: "single" }) {
  vi.resetModules();
  FakeSource.all = [];
  Object.assign(hooks, { refs: [], at: 0, cleanups: [], mounted: false });
  vi.stubGlobal("EventSource", FakeSource);
  win = new EventTarget();
  vi.stubGlobal("window", win);
  (await import("../packages/tasks/src/web/lib/scope.ts")).fixScope(scope);
  return import("../packages/tasks/src/web/lib/live.ts");
}

describe("変更通知の接続", () => {
  beforeEach(() => void vi.restoreAllMocks());

  it("何人で受け取っても1本で、知らせは一度ずつ届く。一部を外しても残りに届き、最後を外すと閉じる", async () => {
    const { subscribeServerEvents: sub } = await page();
    const [a, b] = [vi.fn(), vi.fn()];
    const offA = sub(a);
    const offB = sub(b);
    const offB2 = sub(b); // 同じ関数でも別の登録
    expect(FakeSource.all).toHaveLength(1);
    FakeSource.all[0].send(event("1"));
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 2]);
    offB2();
    offB2(); // 二度外しても、ほかの登録を減らさない
    offA();
    FakeSource.all[0].send(event("2"));
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 3]);
    expect(open()).toHaveLength(1);
    offB();
    expect(open()).toHaveLength(0);
  });

  it("外した後にまた受け取ると開き直す。断られて閉じた接続も、次の登録で開き直す", async () => {
    const { subscribeServerEvents: sub } = await page();
    sub(vi.fn())();
    const a = vi.fn();
    sub(a);
    expect(FakeSource.all).toHaveLength(2);
    FakeSource.all[1].close(); // サーバに断られた
    sub(vi.fn());
    expect(FakeSource.all).toHaveLength(3);
    FakeSource.all[2].send(event("1"));
    expect(a).toHaveBeenCalledTimes(1);
  });

  it("ページを離れたら閉じ、離れている間は開かず、戻ったら1本だけ開き直して届ける。全部外した後は何もしない", async () => {
    const { subscribeServerEvents: sub } = await page();
    const [a, b] = [vi.fn(), vi.fn()];
    const offA = sub(a);
    win.dispatchEvent(new Event("pageshow")); // 初めに開いたときの知らせでは増やさない
    expect(FakeSource.all).toHaveLength(1);
    win.dispatchEvent(new Event("pagehide"));
    expect(open()).toHaveLength(0);
    const offB = sub(b);
    expect(open()).toHaveLength(0);
    win.dispatchEvent(new Event("pageshow"));
    expect(open()).toHaveLength(1);
    open()[0].send(event("1"));
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
    offA();
    offB();
    win.dispatchEvent(new Event("pagehide"));
    win.dispatchEvent(new Event("pageshow"));
    expect(open()).toHaveLength(0);
    sub(a); // 離れている間に外しても、次の登録では開く
    expect(open()).toHaveLength(1);
  });

  it("読めない知らせを捨て、1つの処理の失敗や、配る間の登録の増減で、ほかへの配信を止めない", async () => {
    const { subscribeServerEvents: sub } = await page();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const [removed, added, last] = [vi.fn(), vi.fn(), vi.fn()];
    let offRemoved = () => {};
    sub(() => {
      offRemoved();
      sub(added);
      throw new Error("処理の失敗");
    });
    offRemoved = sub(removed);
    sub(last);
    FakeSource.all[0].send("{ 壊れた");
    expect(last).not.toHaveBeenCalled();
    FakeSource.all[0].send(event("1"));
    expect(last).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
    expect(added).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("フックは、描き直した後は最新の処理だけを呼び、画面から外れると受け取りをやめる", async () => {
    const live = await page();
    const [first, second] = [vi.fn(), vi.fn()];
    function Screen({ onEvent }: { onEvent: (e: ServerEvent) => void }) {
      live.useServerEvents(onEvent);
      return null;
    }
    for (const onEvent of [first, second]) {
      hooks.at = 0;
      Screen({ onEvent });
      hooks.mounted = true;
    }
    FakeSource.all[0].send(event("1"));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    for (const c of hooks.cleanups) c();
    expect(open()).toHaveLength(0);
  });

  it("通常と、プロジェクトを跨ぐ serve で、その画面の API の下につなぐ", async () => {
    (await page()).subscribeServerEvents(vi.fn());
    expect(FakeSource.all[0].url).toBe("/api/events");
    (await page({ mode: "all-projects", project: "my.app", generation: "g" })).subscribeServerEvents(vi.fn());
    expect(FakeSource.all[0].url).toBe("/api/projects/my.app/events");
  });
});

// 画面の読み直しのフック（useLatestLoad）を、StrictMode の中で動かす（開発版の画面が要る）。応答は手で返して順番を決める
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { freePort } from "./env.ts";
import { openScenario, type Scenario } from "./scenario.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/latestLoad.ts", import.meta.url));
type Mounted = Awaited<ReturnType<(typeof import("./fixtures/latestLoad.ts"))["mount"]>>;
declare const probe: Mounted;

describe.skipIf(!inject("chromium").available)("useLatestLoad", () => {
  let s: Scenario;
  let vite: ViteDevServer;
  let page: Page;
  beforeAll(async () => {
    s = await openScenario("画面の読み直しのフック");
    const port = await freePort();
    vite = await createServer({
      configFile: fileURLToPath(new URL("../../vite.config.ts", import.meta.url)),
      logLevel: "error",
      cacheDir: join(s.env.root, "vite-hook"),
      server: { port, strictPort: true, host: "127.0.0.1" },
    });
    await vite.listen();
    page = await s.open({ width: 800 });
    await page.route("**/blank", (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><title>x</title>" }));
    await page.goto(`http://127.0.0.1:${port}/blank`);
    // React の差し替え（開発版の画面が入れるもの）の代わり
    await page.evaluate(`Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (t) => t }); import("/@fs${FIXTURE}").then((m) => { window.mount = m.mount; })`);
  }, 120_000);
  afterAll(async () => {
    await vite?.close();
    await s?.close();
  });
  const mount = (target: string | null) => page.evaluate(async (t) => {
    const w = window as unknown as { mount: (p: object) => Mounted; probe: Mounted };
    w.probe = w.mount({ target: t, tick: 0 });
    await w.probe.draw();
  }, target);

  it("StrictMode で effect が2回動いても後の取得だけを使い、対象か tick が変わったときだけ取り直す", async () => {
    await mount("A");
    const got = await page.evaluate(async () => {
      const out: unknown[] = [probe.pending.length, probe.view.text];
      probe.pending[1].ok("後");
      await probe.settle();
      probe.pending[0].ok("前");
      await probe.settle();
      out.push(probe.view.text, [...probe.log]);
      await probe.draw({ other: 1 });
      await probe.draw({ other: 2 });
      out.push(probe.pending.length);
      await probe.draw({ tick: 1 });
      out.push(probe.pending.length, probe.view.text);
      return out;
    });
    expect(got).toEqual([2, "-/-/loading", "後/-/idle", ["後"], 2, 3, "後/-/loading"]);
  });

  it("古い失敗は出ず、読み込み中も早く終わらない。最新の失敗は前の値を残し、次に取れたら消える。reload は最新の終わりまで待つ", async () => {
    await mount("A");
    const got = await page.evaluate(async () => {
      const out: unknown[] = [];
      const last = () => probe.pending.at(-1)!;
      last().ok("1");
      await probe.settle();
      let ended = false;
      const waiting = probe.reload().then(() => (ended = true));
      const old = last();
      void probe.reload();
      const next = last();
      old.ng("古い失敗");
      await probe.settle();
      out.push(probe.view.text, ended);
      next.ng("新しい失敗");
      await waiting;
      await probe.settle();
      out.push(probe.view.text);
      void probe.reload();
      last().ok("2");
      await probe.settle();
      out.push(probe.view.text);
      return out;
    });
    expect(got).toEqual(["1/-/loading", false, "1/新しい失敗/idle", "2/-/idle"]);
  });

  it("対象を変える・外す・画面を離れて戻ると、前の対象の値も、遅れて届いた応答も出ない", async () => {
    await mount("A");
    const got = await page.evaluate(async () => {
      const out: unknown[] = [];
      probe.pending.at(-1)!.ok("Aの値");
      await probe.settle();
      void probe.reload();
      const a = probe.pending.at(-1)!;
      await probe.draw({ target: "B" });
      const b = probe.pending.at(-1)!;
      out.push(b.name, probe.view.text);
      a.ok("遅いA");
      await probe.settle();
      out.push(probe.view.text);
      await probe.draw({ target: null });
      b.ng("遅いB");
      await probe.settle();
      out.push(probe.view.text, probe.pending.length);
      await probe.reload();
      out.push(probe.pending.length);
      await probe.draw({ target: "C" });
      const c = probe.pending.at(-1)!;
      await probe.remount();
      c.ok("離れる前のC");
      await probe.settle();
      out.push(probe.view.text);
      probe.pending.at(-1)!.ok("戻った後のC");
      await probe.settle();
      out.push(probe.view.text);
      return out;
    });
    const n = got[4] as number;
    expect(got).toEqual(["B", "-/-/loading", "-/-/loading", "-/-/idle", n, n, "-/-/loading", "戻った後のC/-/idle"]);
  });

  it("put は、途中だった取得を捨てて取り直す。途中のものが無ければ取り直さない", async () => {
    await mount("A");
    const got = await page.evaluate(async () => {
      const out: unknown[] = [];
      const old = probe.pending.at(-1)!;
      const n = probe.pending.length;
      probe.put("保存した値");
      await probe.settle();
      old.ok("保存の前の値");
      await probe.settle();
      out.push(probe.view.text, probe.pending.length - n);
      probe.pending.at(-1)!.ok("取り直した値");
      await probe.settle();
      probe.put("もう一度保存した値");
      await probe.settle();
      out.push(probe.view.text, probe.pending.length - n);
      return out;
    });
    expect(got).toEqual(["保存した値/-/loading", 1, "もう一度保存した値/-/idle", 1]);
  });

  it("useLatestLoads: 対象ごとに並んで取れ、同じ対象では最後だけを使い、keep の失敗は前の値を残し、止めたものは出ない", async () => {
    await mount(null);
    const got = await page.evaluate(async () => {
      const out: unknown[] = [];
      const start = (key: string, keep = false) => {
        const result = probe.load(key, keep);
        return { ...probe.pending.at(-1)!, result };
      };
      const [x1, y, x2] = [start("x"), start("y"), start("x")];
      y.ok("y1");
      x2.ok("x2");
      x1.ng("古い失敗");
      out.push(await x2.result, await x1.result ?? "なし");
      await probe.settle();
      out.push(probe.view.many);
      start("x", true).ng("読み直しの失敗");
      await probe.settle();
      out.push(probe.view.many);
      const z = start("y");
      probe.stop("y");
      z.ok("止めた後");
      start("x").ng("選び直しの失敗");
      await probe.settle();
      out.push(probe.view.many);
      return out;
    });
    expect(got).toEqual(["x2", "なし", "x=x2/- y=y1/-", "x=x2/- y=y1/-", "x=-/選び直しの失敗 y=y1/-"]);
  });
});

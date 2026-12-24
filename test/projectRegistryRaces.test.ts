import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectRegistry } from "../packages/app/src/core/projectRegistry.ts";
import { chatgptAccount } from "../packages/tasks/src/core/chatgpt.ts";
import type { P3Context } from "../packages/tasks/src/core/context.ts";
import { fixedSettings, resolveMachineSettings } from "../packages/tasks/src/core/machineSettings.ts";
import { tempDir } from "./helpers.ts";

/** 開いている途中の登録の変更・停止と、終了・通知の失敗（projectRegistry.ts）。開き方を差し替えて、終わる順を決める */

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => void unhandled.push(e);
process.on("unhandledRejection", onUnhandled);
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 0));
  vi.restoreAllMocks();
  const left = unhandled.splice(0);
  if (left.length) throw new Error(`未処理の拒否: ${left.map(String).join(" / ")}`);
});

function fakeContext(over: { settle?: (o?: { cancel?: boolean }) => Promise<void>; emit?: () => void; running?: number; recover?: () => Promise<unknown> } = {}) {
  const job = () => ({ settle: vi.fn<(o?: { cancel?: boolean }) => Promise<void>>(async () => undefined), running: () => 0 });
  const ctx = {
    ws: { watch: vi.fn(), close: vi.fn(), emit: vi.fn(over.emit), setLocalRepo: vi.fn() },
    preflight: { ...job(), settle: vi.fn(over.settle ?? (async () => undefined)), running: () => over.running ?? 0, recover: vi.fn(over.recover ?? (async () => undefined)) },
    releaseGenerator: job(),
    milestoneReview: job(),
  };
  return ctx as unknown as P3Context & typeof ctx;
}
type Fake = ReturnType<typeof fakeContext>;

async function setup(names: string[]) {
  const root = tempDir("p3-race-");
  const config = join(root, "config.yaml");
  const dir = (n: string) => join(root, n);
  for (const n of [...names, "other"]) await mkdir(dir(n));
  const write = (projects: Record<string, string>) => writeFile(config, `projects:\n${Object.entries(projects).map(([n, d]) => `  ${n}:\n    dir: ${d}\n`).join("")}`);
  const all = Object.fromEntries(names.map((n) => [n, dir(n)]));
  await write(all);
  const opening: { name: string; done: (ctx: Fake) => void; fail: (e: Error) => void }[] = [];
  const registry = new ProjectRegistry({
    settings: fixedSettings(resolveMachineSettings({ settings: {} }, {})),
    chatgpt: chatgptAccount(join(root, "chatgpt.json")),
    configPath: config,
    open: (_dir, o) => new Promise<P3Context>((done, fail) => opening.push({ name: o!.projectName!, done, fail })),
  });
  await registry.refresh();
  const refresh = async (projects: Record<string, string>) => (await write(projects), registry.refresh());
  const opened = async (name: string, ctx = fakeContext()) => {
    const p = registry.open(name);
    opening.at(-1)!.done(ctx);
    expect(await p).toBe(ctx);
    return ctx;
  };
  return { registry, opening, refresh, all, dir, opened };
}
const outcome = (p: Promise<unknown>) => p.then(() => "開けた", (e: { code?: string; message: string }) => e.code ?? e.message);
const generation = (r: ProjectRegistry, name: string) => r.list().projects.find((p) => p.name === name)!.generation;

describe("開いている途中の変更", () => {
  it("重複・停止・削除・差し替えが決まったら、監視も回復も始めず、渡さずに閉じる", async () => {
    const cases = {
      重複: ["duplicate", (s) => s.refresh({ ...s.all, alias: s.dir("alpha") })],
      停止: ["unavailable", async (s) => void s.registry.close({ timeoutMs: 50 })],
      削除: ["changed", (s) => s.refresh({})],
      差し替え: ["changed", (s) => s.refresh({ alpha: s.dir("other") })],
    } satisfies Record<string, [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>;
    for (const [what, [code, change]] of Object.entries(cases)) {
      const s = await setup(["alpha"]);
      const waiting = [outcome(s.registry.open("alpha")), outcome(s.registry.open("alpha"))];
      await change(s);
      const ctx = fakeContext();
      s.opening[0].done(ctx);
      expect(await Promise.all(waiting), what).toEqual([code, code]);
      await vi.waitFor(() => expect(ctx.ws.close, what).toHaveBeenCalled());
      expect(ctx.ws.watch, what).not.toHaveBeenCalled();
      expect(ctx.preflight.recover, what).not.toHaveBeenCalled();
      await s.registry.close();
    }
  });

  it("途中で重複して解消しても、前の世代で待っていた人には渡さない。新しい世代は開け、前の失敗にも影響されない", async () => {
    for (const end of ["成功", "失敗"]) {
      const s = await setup(["alpha"]);
      const before = generation(s.registry, "alpha");
      const old = outcome(s.registry.open("alpha", before));
      await s.refresh({ ...s.all, alias: s.dir("alpha") });
      await s.refresh(s.all);
      const now = generation(s.registry, "alpha");
      expect(now).not.toBe(before);
      const next = s.registry.open("alpha", now);
      expect(s.opening).toHaveLength(2);
      const [stale, fresh] = [fakeContext(), fakeContext()];
      if (end === "成功") s.opening[0].done(stale);
      else s.opening[0].fail(new Error("前の失敗"));
      expect(await old).toBe(end === "成功" ? "changed" : "unavailable");
      expect(stale.ws.watch).not.toHaveBeenCalled();
      s.opening[1].done(fresh);
      expect(await next).toBe(fresh);
      expect(fresh.ws.watch).toHaveBeenCalledTimes(1);
      expect(fresh.ws.close).not.toHaveBeenCalled();
      expect(s.registry.list().projects[0]).toMatchObject({ state: "ok", open: true });
      await s.registry.close();
    }
  });

  it("開き方が同期の例外を投げても、理由を残して次に開き直せる", async () => {
    const s = await setup(["alpha"]);
    const { opts } = s.registry as unknown as { opts: { open: unknown } };
    const open = opts.open;
    opts.open = () => {
      throw new Error("同期の失敗");
    };
    expect(await outcome(s.registry.open("alpha"))).toBe("unavailable");
    expect(s.registry.list().projects[0]).toMatchObject({ state: "error", error: "同期の失敗", open: false });
    opts.open = open;
    await s.opened("alpha");
    await s.registry.close();
  });

  it("同時の要求は1回にまとめ、監視と回復を1回だけ始める。回復の失敗では開けなくならない", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = await setup(["alpha"]);
    const ps = [s.registry.open("alpha"), s.registry.open("alpha")];
    const ctx = fakeContext({ recover: () => { throw new Error("回復の失敗"); } });
    s.opening[0].done(ctx);
    expect(await Promise.all(ps)).toEqual([ctx, ctx]);
    expect(await s.registry.open("alpha")).toBe(ctx);
    expect(s.opening).toHaveLength(1);
    expect(ctx.ws.watch).toHaveBeenCalledTimes(1);
    expect(ctx.preflight.recover).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(log.mock.calls.flat().join("\n")).toContain("回復の失敗"));
    await s.registry.close();
  });
});

describe("終わりと通知の失敗", () => {
  it("1つの終了待ちが失敗しても、残りを取り消して待ち、監視を外す。登録から外したときは取り消さずに待つ", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = await setup(["alpha", "beta", "gamma"]);
    const bad = () => fakeContext({ settle: () => Promise.reject(new Error("終わりの失敗")) });
    const [alpha, beta, gamma] = [await s.opened("alpha", bad()), await s.opened("beta"), await s.opened("gamma", bad())];
    const { gamma: _, ...rest } = s.all;
    await s.refresh(rest);
    await vi.waitFor(() => expect(gamma.ws.close).toHaveBeenCalled());
    for (const job of [gamma.preflight, gamma.releaseGenerator, gamma.milestoneReview]) expect(job.settle.mock.calls).toEqual([[undefined]]);
    expect(await s.registry.close()).toEqual({ pending: 0 });
    for (const ctx of [alpha, beta]) {
      for (const job of [ctx.preflight, ctx.releaseGenerator, ctx.milestoneReview]) expect(job.settle).toHaveBeenCalledWith({ cancel: true });
      expect(ctx.ws.close).toHaveBeenCalled();
    }
  });

  it("終わらない実行・開き終わらない登録があっても、期限で返り、動いている数を知らせて監視を外す", async () => {
    const s = await setup(["alpha", "beta"]);
    const ctx = await s.opened("alpha", fakeContext({ settle: () => new Promise(() => undefined), running: 2 }));
    const late = outcome(s.registry.open("beta"));
    const t = performance.now();
    expect(await s.registry.close({ timeoutMs: 60 })).toEqual({ pending: 2 });
    expect(performance.now() - t).toBeLessThan(5000);
    expect(ctx.ws.close).toHaveBeenCalled();
    const beta = fakeContext();
    s.opening.at(-1)!.done(beta);
    expect(await late).toBe("unavailable");
    expect(beta.ws.watch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(beta.ws.close).toHaveBeenCalled());
  });

  it("知らせる先の1つが失敗しても、後の画面とプロジェクトに届く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = await setup(["alpha", "beta"]);
    const fail = () => {
      throw new Error("通知の失敗");
    };
    const [alpha, beta] = [await s.opened("alpha", fakeContext({ emit: fail })), await s.opened("beta")];
    const heard: string[] = [];
    s.registry.on(fail);
    s.registry.on((kind) => heard.push(kind));
    s.registry.notify("user");
    expect(heard).toEqual(["user"]);
    await vi.waitFor(() => expect(beta.ws.emit).toHaveBeenCalledWith({ type: "changed", kind: "user" }));
    expect(alpha.ws.emit).toHaveBeenCalled();
    // 一覧の読み直しも、知らせる先の失敗で失敗しない
    const { beta: _, ...rest } = s.all;
    expect((await s.refresh(rest)).projects).toHaveLength(1);
    expect(heard).toEqual(["user", "projects"]);
    await s.registry.close();
  });
});

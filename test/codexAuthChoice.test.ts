import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENAI_ENDPOINTS } from "@infodb/chatgpt-plan";
import { chatgptAccount } from "../packages/tasks/src/core/chatgpt.ts";
import { CodexUnavailableError, CodexWorkspaceEngine, type CodexWorkspaceConfig } from "../packages/tasks/src/core/preflight/codexEngine.ts";
import { tempDir, writeConnection } from "./helpers.ts";

/** 選ばれた認証だけを確かめ、旧来の認証の併記（authVolume と authFile）を断る（codexEngine.ts の status と、頼む前の確かめ） */

afterEach(() => void vi.unstubAllEnvs());

/** 偽の docker（vol だけがある）。受け取った引数を残す */
function fakeDocker() {
  const dir = tempDir("p3-auth-");
  const calls = join(dir, "calls");
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$1 $2" = "volume inspect" ] && [ "$3" != "vol" ] && exit 1\necho 2026-12-24\n`);
  chmodSync(join(dir, "docker"), 0o755);
  vi.stubEnv("PATH", `${dir}${delimiter}${process.env.PATH}`);
  return () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
}

async function account(connected: boolean) {
  const file = join(tempDir(), "chatgpt.json");
  if (connected) {
    const tokens = { accessToken: "at", refreshToken: "rt", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), scopes: ["openid", "offline_access", "chatgpt.tokens.use.direct"], savedAt: "" };
    await writeConnection(file, { hostId: "h", clientId: "c", account: { sub: "u", email: "a@example.com" }, tokens });
  }
  return chatgptAccount(file, { endpoints: OPENAI_ENDPOINTS, fetch: async () => new Response("{}", { status: 500 }), now: Date.now });
}

type Auth = Pick<CodexWorkspaceConfig, "authVolume" | "authFile" | "forceLegacy">;
async function setup(connected: boolean, auth: Auth) {
  const launched: string[] = [];
  const command: CodexWorkspaceConfig["command"] = (m) => {
    launched.push(m.auth);
    return ["/nonexistent/p3-test"];
  };
  const current = { auth };
  const load = async () => ({ ...current.auth, pathMap: [], ensureImage: false, command });
  const engine = new CodexWorkspaceEngine({ load, account: await account(connected) });
  const ask = () => engine.ask({ instructions: "i", prompt: "p", label: "要約" }, () => undefined, new AbortController().signal).then(() => undefined, (e: Error) => e);
  return { engine, launched, ask, current };
}
const BOTH = { authVolume: "vol", authFile: "/home/me/auth.json" };
const refusal = (text: string) => {
  for (const s of ["codex.authVolume", "codex.authFile", "どちらか片方だけ"]) expect(text).toContain(s);
};

describe("Codex の認証の確かめ", () => {
  it("ChatGPT が選ばれたら、旧来の設定（無いボリューム・併記）を確かめずに使える", async () => {
    for (const auth of [{ authVolume: "無い" }, BOTH]) {
      const calls = fakeDocker();
      const s = await setup(true, auth);
      // 手元の状態の表示には、接続中のアカウントを出す（伏せるのは実行のログとエラーだけ）
      expect(await s.engine.status()).toMatchObject({ ok: true, auth: "chatgpt", account: "a@example.com", detail: expect.stringContaining("ChatGPT プラン（a@example.com）") });
      expect(calls().filter((c) => c.startsWith("volume"))).toEqual([]);
      await s.ask();
      expect(s.launched).toEqual(["chatgpt"]);
    }
  });

  it("旧来の認証は片方だけなら使え、無いボリュームは状態で分かる", async () => {
    for (const [auth, by] of [[{ authVolume: "vol" }, "ボリューム vol"], [{ authFile: "/home/me/auth.json" }, "/home/me/auth.json"]] as const) {
      const calls = fakeDocker();
      const s = await setup(false, auth);
      expect(await s.engine.status()).toMatchObject({ ok: true, auth: "legacy", detail: expect.stringContaining(`旧来の認証 ${by}`) });
      expect(calls().filter((c) => c.startsWith("volume"))).toEqual("authVolume" in auth ? ["volume inspect vol"] : []);
      await s.ask();
      expect(s.launched).toEqual(["legacy"]);
    }
    fakeDocker();
    expect(await (await setup(false, { authVolume: "無い" })).engine.status()).toMatchObject({ ok: false, detail: expect.stringContaining("認証情報のボリューム 無い がありません") });
  });

  it("旧来の認証が選ばれて両方が指定されていれば、状態でも実行でも、Docker を動かさずに断る（明示でも、未接続の代わりでも）", async () => {
    for (const [connected, auth] of [[true, { ...BOTH, forceLegacy: true }], [false, BOTH]] as const) {
      const calls = fakeDocker();
      const s = await setup(connected, auth);
      const status = await s.engine.status();
      expect(status).toMatchObject({ ok: false, auth: "legacy" });
      refusal(status.detail);
      const e = await s.ask();
      expect(e).toBeInstanceOf(CodexUnavailableError);
      refusal(e!.message);
      expect(s.launched).toEqual([]);
      expect(calls()).toEqual([]);
    }
  });

  it("設定を直せば、起動し直さなくても状態が変わる", async () => {
    fakeDocker();
    const s = await setup(false, BOTH);
    expect((await s.engine.status()).ok).toBe(false);
    s.current.auth = { authVolume: "vol" };
    expect((await s.engine.status()).ok).toBe(true);
    s.current.auth = BOTH;
    expect((await s.engine.status()).ok).toBe(false);
  });
});

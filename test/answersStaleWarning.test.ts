import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { saveClarifyAnswer, updateRequest } from "../packages/tasks/src/core/requestOps.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { makeRepo, newRequest, openTestProject, tempDir } from "./helpers.ts";

/**
 * 要望のタイトル・本文の書き換えで、確認事項への回答を新たに Preflight に渡さなくなったら、保存の応答で知らせる。要望 261212-h19x1
 */

async function setup() {
  const repo = await makeRepo();
  const ctx = await openTestProject(repo.dataDir, { mock: new MockEngine({ delay: 0 }) });
  const req = await newRequest(ctx, { title: "請求", status: "draft", body: "短い" });
  const rid = req.id;
  const preflight = async () => {
    const { id } = await ctx.preflight.start(rid, { engine: "mock", actor: "human:a" });
    return (await ctx.preflight.wait(rid, id))!;
  };
  /** 評価して、確認事項に全部回答する（回答した組の鍵を返す） */
  const answered = async () => {
    const run = await preflight();
    const qs = run.assessment!.clarifications!;
    for (const q of qs) await saveClarifyAnswer(ctx, rid, run.id, q, { answer: `${q.id} は A にする` });
    return { run, keys: qs.map((q) => `${run.id}/${q.id}`) };
  };
  return { ...repo, ctx, rid, preflight, answered };
}

const staleWarnings = (r: { warnings?: { code: string; message: string }[] }) => (r.warnings ?? []).filter((w) => w.code === "answers_stale");

const BIN = fileURLToPath(new URL("../packages/p3/bin/p3.mjs", import.meta.url));
function p3(dataDir: string, args: string[], input?: string) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: tempDir("p3-config-"), P3_ACTOR: "ai:test" };
  const r = spawnSync(process.execPath, [BIN, "--dir", dataDir, ...args], { encoding: "utf8", env, input, cwd: dataDir });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("回答を渡さなくなったことの警告", () => {
  it("CLI: 回答した後に request set --body・title= で書き換えると、人向けの出力と --json の warnings に件数・<run>/Q・理由・次にすることが出る", async () => {
    const { dataDir, rid, answered } = await setup();
    const { run, keys } = await answered();
    expect(keys.length).toBeGreaterThan(0);

    const set = p3(dataDir, ["request", "set", rid, "--body", "-", "--json"], "書き直した本文");
    expect(set.code, set.err).toBe(0);
    const [w] = staleWarnings(JSON.parse(set.out));
    expect(w).toMatchObject({ code: "answers_stale", target: rid, answers: keys });
    const msg = w.message;
    expect(msg).toContain(`回答 ${keys.length} 件`);
    for (const k of keys) expect(msg).toContain(k);
    expect(msg).toContain(`${run.id} の評価のあとで要望の本文が書き換えられました`);
    expect(msg).toContain("回答で決めたことは本文に書いてください");
    expect(msg).toContain("同じ確認事項に回答し直しても渡りません");
    expect(msg).not.toContain("は A にする");
    expect(set.err).toContain(`警告: ${msg}`);

    // 本文を戻すとまた渡すので、タイトルの書き換えで同じ警告が出る
    expect(p3(dataDir, ["request", "set", rid, "--body", "短い"]).code).toBe(0);
    const title = p3(dataDir, ["request", "set", rid, "title=請求を直す"]);
    expect(title.code, title.err).toBe(0);
    expect(title.err).toContain(`回答 ${keys.length} 件`);
    expect(title.err).toContain("タイトルが書き換えられました");
  });

  it("複数の評価の回答が混ざっていても、新たに渡さなくなった組だけを1度ずつ数え、回答の記録は残る", async () => {
    const { ctx, rid, answered } = await setup();
    const first = await answered();
    // 最初の評価への回答は、ここで渡さなくなる
    expect(staleWarnings(await updateRequest(ctx, rid, { body: "二つ目の本文" }))[0]).toMatchObject({ answers: first.keys });
    const second = await answered();
    const r = await updateRequest(ctx, rid, { body: "三つ目の本文", title: "請求を直す" });
    const ws = staleWarnings(r);
    expect(ws).toHaveLength(1);
    expect(ws[0]).toMatchObject({ answers: second.keys });
    expect(ws[0].message).toContain(`回答 ${second.keys.length} 件`);
    expect(ctx.ws.requests.require(rid).clarifyAnswers).toHaveLength(first.keys.length + second.keys.length);
  });

  it("回答が無い・前から渡していない回答だけ・同じ内容の保存・状態やタグだけの変更では知らせない", async () => {
    const { ctx, rid, preflight, answered } = await setup();
    await preflight();
    expect(staleWarnings(await updateRequest(ctx, rid, { body: "回答の無いまま直す" }))).toEqual([]);
    await answered();
    expect(staleWarnings(await updateRequest(ctx, rid, { body: "回答の無いまま直す" }))).toEqual([]);
    expect(staleWarnings(await updateRequest(ctx, rid, { tags: ["x"] }))).toEqual([]);
    expect(staleWarnings(await updateRequest(ctx, rid, { status: "reviewed" }))).toEqual([]);
    // 渡さなくなった後に、もう一度書き換える
    expect(staleWarnings(await updateRequest(ctx, rid, { body: "書き直した" }))).toHaveLength(1);
    expect(staleWarnings(await updateRequest(ctx, rid, { body: "もう一度書き直した" }))).toEqual([]);
  });

  it("API: PATCH /requests/:id の本文・タイトルの更新で同じ warnings を返し、祖先の警告と一緒でも両方残る", async () => {
    const { ctx, rid, answered } = await setup();
    const app = apiRoutes(ctx);
    const patch = async (body: unknown) => {
      const res = await app.request(`/requests/${rid}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
      return (await res.json()) as { rev: number; warnings?: { code: string; message: string; answers?: string[] }[] };
    };
    const { keys } = await answered();
    const a = await patch({ body: "書き直した本文", rev: ctx.ws.requests.require(rid).rev });
    expect(staleWarnings(a)).toMatchObject([{ answers: keys, message: expect.stringContaining("回答で決めたことは本文に書いてください") }]);

    await patch({ body: "短い", rev: a.rev });
    // 完了済の要望の子にしながらタイトルを変える（祖先の警告も出る）
    const root = await newRequest(ctx, { title: "根", status: "done" });
    const b = await patch({ title: "請求を直す", parent: root.id, rev: ctx.ws.requests.require(rid).rev });
    expect(b.warnings?.map((w) => w.code).sort()).toEqual(["ancestor_done", "answers_stale"]);
  });
});

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { DATA_FORMAT, DataFormatNewerError, readDataFormat } from "../packages/shared/src/node/dataFormat.ts";
import { writeFileAtomic } from "../packages/shared/src/node/fsutil.ts";
import { MetricStore } from "../packages/observer/src/core/metricStore.ts";
import { observerRoutes } from "../packages/observer/src/server/api/routes.ts";
import { archiveRequest, archiveTask, createTask, updateRequest } from "../packages/tasks/src/core/requestOps.ts";
import { Workspace } from "../packages/tasks/src/core/store/workspace.ts";
import { MilestoneReviewService } from "../packages/tasks/src/features/milestoneReview/core/service.ts";
import { MockReviewer } from "../packages/tasks/src/features/milestoneReview/core/mockReviewer.ts";
import { addRepo } from "../packages/tasks/src/features/settings/core/repoAdmin.ts";
import { apiRoutes } from "../packages/tasks/src/server/api/routes.ts";
import { MockEngine } from "../packages/tasks/src/core/preflight/mockEngine.ts";
import { PreflightService } from "../packages/tasks/src/core/preflight/service.ts";
import type { OwnerProbe } from "../packages/tasks/src/core/preflight/owner.ts";
import { initialized, p3 } from "./cliHelpers.ts";
import { makeProject, makeRepo, newRequest, openTestProject, tempDir } from "./helpers.ts";
import { png } from "./imageFixture.ts";

/**
 * データの形の版（project.yaml の dataFormat。docs/architecture.md「データの形の版」）: 記録・新しい形への書き込みの拒否・閲覧
 */

/** データのフォルダの中身（パス → 中身のハッシュ。フォルダは "dir"）。ロック・一時ファイル・run も含めて比べる */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const rel = relative(dir, p);
      if (statSync(p).isDirectory()) {
        out[rel] = "dir";
        walk(p);
      } else out[rel] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

/** 書き込みの材料（要望・タスク・マイルストーン）をそろえてから、データの形を新しくする */
async function futureProject(format = DATA_FORMAT + 1) {
  const p = await makeProject({ milestones: [{ id: "v1", version: "v1", title: "最初", purpose: "試す" }] });
  const req = await newRequest(p.ctx, { title: "要望", status: "active" });
  const { task } = await createTask(p.ctx, req.id, { title: "作業", criteria: ["動く"] }, "ai:test");
  await p.ctx.ws.releaseNotes.create("v1", { title: "t", body: "本文", sources: [] });
  await new MetricStore(p.dataDir).createKey({ key: "x", name: "X", type: "number" }, "human:a");
  const file = join(p.dataDir, "project.yaml");
  await writeFile(file, (await readFile(file, "utf8")).replace(/^dataFormat: \d+$/m, `dataFormat: ${format}`));
  return { ...p, rid: req.id, tid: task.id };
}

describe("データの形の版の記録", () => {
  it("init（project.yaml の作成）で今の dataFormat を書く", async () => {
    const { dataDir } = await makeRepo();
    expect(await readFile(join(dataDir, "project.yaml"), "utf8")).toMatch(new RegExp(`^dataFormat: ${DATA_FORMAT}$`, "m"));
    expect(readDataFormat(dataDir)).toEqual({ recorded: DATA_FORMAT, effective: DATA_FORMAT, writable: true });
  });

  it("版の無い既存のデータは閲覧では変えず、最初の書き込みで他の設定・コメントを残したまま今の版を書く", async () => {
    const { dataDir } = await makeRepo();
    const file = join(dataDir, "project.yaml");
    await writeFile(file, `# 人が書いたコメント\n${(await readFile(file, "utf8")).replace(/^dataFormat: \d+\n/m, "")}`);
    const before = await readFile(file, "utf8");
    expect(readDataFormat(dataDir)).toEqual({ effective: 1, writable: true });
    const ctx = await openTestProject(dataDir);
    await ctx.ws.reloadAll();
    expect(await readFile(file, "utf8")).toBe(before);
    await newRequest(ctx, { title: "要望" });
    const after = await readFile(file, "utf8");
    expect(after).toBe(`${before}dataFormat: ${DATA_FORMAT}\n`);
    expect(after).toContain("# 人が書いたコメント");
  });

  it("読めない値（正の整数でない）・壊れた YAML は 1 と扱い、書き換えない", async () => {
    const { dataDir } = await makeRepo();
    const file = join(dataDir, "project.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace(/^dataFormat: \d+$/m, 'dataFormat: "x"'));
    const before = await readFile(file, "utf8");
    expect(readDataFormat(dataDir)).toEqual({ effective: 1, writable: true, unreadable: true });
    const ctx = await openTestProject(dataDir);
    await newRequest(ctx, { title: "要望" });
    expect(await readFile(file, "utf8")).toBe(before);
  });
});

describe("以前のロックのファイル", () => {
  it("残っていても保存は通り、中身は変えず、新しいロックのファイルも作らない", async () => {
    const { ctx, dataDir, rid, tid } = await futureProject(DATA_FORMAT);
    const old = [`requests/.locks/${rid}.lock`, "requests/.hierarchy.lock", `requests/.preflight-${rid}.lock`, ".project.yaml.lock", "observer/metrics/.lock", "release-notes/.v1.lock", "milestone-reviews/.locks/v1.lock"];
    for (const f of old) await writeFileAtomic(join(dataDir, f), "12345");
    const parent = await newRequest(ctx, { title: "親" });
    await ctx.ws.requests.update(rid, { title: "変える" }, { expectedRev: ctx.ws.requests.require(rid).rev });
    await ctx.ws.tasksOf(rid).update(tid, { status: "doing" });
    await updateRequest(ctx, parent.id, { title: "親を直す" });
    await ctx.ws.saveProject({ description: "変える" });
    await ctx.ws.releaseNotes.update("v1", { body: "直す" }, (await ctx.ws.releaseNotes.read("v1")).version);
    await new MetricStore(dataDir).addValue("x", { value: 1 }, "human:a");
    ctx.milestoneReview = new MilestoneReviewService(ctx.ws, { codex: new MockReviewer() });
    await ctx.milestoneReview.start("v1");
    const locks = Object.keys(snapshot(dataDir)).filter((f) => f.endsWith(".lock"));
    expect(locks.sort()).toEqual([...old].sort());
    for (const f of old) expect(await readFile(join(dataDir, f), "utf8"), f).toBe("12345");
  });
});

describe("自分より新しい形のデータ", () => {
  it("要望・タスク・アーカイブ・設定・参照先・品質・添付・メモ・Preflight・リリースノート・レビュー・観測の変更を、何も変えずに断る", async () => {
    const { ctx, dataDir, rid, tid } = await futureProject();
    const before = snapshot(dataDir);
    const refused = async (what: string, op: () => Promise<unknown>) => {
      await expect(op(), what).rejects.toBeInstanceOf(DataFormatNewerError);
      expect(snapshot(dataDir), what).toEqual(before);
    };
    await refused("要望の作成", () => newRequest(ctx, { title: "新しい" }));
    await refused("要望の更新", () => ctx.ws.requests.update(rid, { title: "変える" }));
    await refused("タスクの作成", () => createTask(ctx, rid, { title: "足す" }, "ai:test"));
    await refused("タスクの更新", () => ctx.ws.tasksOf(rid).update(tid, { status: "doing" }));
    await refused("タスクのアーカイブ", () => archiveTask(ctx, rid, tid));
    await refused("要望のアーカイブ", () => archiveRequest(ctx, rid));
    await refused("マイルストーン", () => ctx.ws.updateMilestones((ms) => [...ms, { id: "v2", version: "v2", title: "次" }]));
    await refused("設定", () => ctx.ws.saveProject({ description: "変える" }));
    await refused("品質基準", () => ctx.ws.writeQuality(() => ({ standards: [] })));
    await refused("参照先", () => addRepo(ctx.ws, "docs"));
    await refused("添付", () => ctx.ws.attachments.add(rid, { data: png(), name: "a.png" }));
    await refused("メモ", () => ctx.ws.notes.add(rid, "メモ"));
    await refused("Preflight", () => ctx.preflight.start(rid, { engine: "mock" }));
    await refused("リリースノートの作成", () => ctx.ws.releaseNotes.create("v2", { title: "t", body: "b", sources: [] }));
    await refused("リリースノートの更新", async () => ctx.ws.releaseNotes.update("v1", { body: "直す" }, (await ctx.ws.releaseNotes.read("v1")).version));
    ctx.milestoneReview = new MilestoneReviewService(ctx.ws, { codex: new MockReviewer() });
    await refused("マイルストーンレビュー", () => ctx.milestoneReview.start("v1"));
    const metrics = new MetricStore(dataDir);
    await refused("観測の項目", () => metrics.createKey({ key: "y", name: "Y", type: "number" }, "human:a"));
    await refused("観測の値", () => metrics.addValue("x", { value: 1 }, "human:a"));
    await refused("観測の項目の削除", () => metrics.deleteKey("x", 1));
  });

  it("API は 409 data_format_newer と版・更新の案内を返し、閲覧はできる（tasks・観測）", async () => {
    const { ctx, dataDir, rid, tid } = await futureProject();
    const before = snapshot(dataDir);
    const tasks = apiRoutes(ctx);
    const obs = observerRoutes({ target: { dataDir } });
    const send = (app: { request: typeof tasks.request }, method: string, path: string, body?: unknown) =>
      app.request(path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const [app, method, path, body] of [
      [tasks, "POST", "/requests", { title: "新しい" }],
      [tasks, "PATCH", `/requests/${rid}/tasks/${tid}`, { status: "doing", rev: 1 }],
      [tasks, "PUT", "/project", { description: "変える" }],
      [obs, "POST", "/keys", { key: "y", name: "Y", type: "number" }],
    ] as const) {
      const res = await send(app, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(await res.json()).toMatchObject({ code: "data_format_newer", dataFormat: DATA_FORMAT + 1, supported: DATA_FORMAT, version: expect.any(String), error: expect.stringMatching(/npx @infodb\/p3@latest.*pnpx @infodb\/p3@latest.*Docker/) });
    }
    for (const [app, path] of [[tasks, "/requests"], [tasks, `/requests/${rid}`], [tasks, "/project"], [tasks, "/milestones/v1/reviews"], [obs, "/keys"]] as const) {
      expect((await send(app, "GET", path)).status, path).toBe(200);
    }
    expect(snapshot(dataDir)).toEqual(before);
  });

  it("serve を開いた後に別のプロセスが形を上げても見落とさない。実行中の Preflight の確定も書かない", async () => {
    const { dataDir } = await makeRepo();
    const ctx = await openTestProject(dataDir, { mock: new MockEngine({ delay: 0.5 }) });
    const req = await newRequest(ctx, { title: "要望", status: "draft" });
    const run = await ctx.preflight.start(req.id, { engine: "mock" });
    // 別のプロセス（新しい p3）が形を上げた
    const file = join(dataDir, "project.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace(/^dataFormat: \d+$/m, `dataFormat: ${DATA_FORMAT + 1}`));
    const before = snapshot(dataDir);
    await expect(newRequest(ctx, { title: "次" })).rejects.toBeInstanceOf(DataFormatNewerError);
    // 終わっても結果・run.json・要望の状態を書かず、serve を落とさない
    await ctx.preflight.wait(req.id, run.id);
    expect(ctx.preflight.running()).toBe(0);
    expect(snapshot(dataDir)).toEqual(before);
  });

  it("データのフォルダの外（個人設定など）への書き込みと、ほかの Workspace の閲覧は妨げない", async () => {
    const { dataDir } = await futureProject();
    const other = join(tempDir(), "config.yaml");
    await writeFileAtomic(other, "theme: dark\n");
    expect(await readFile(other, "utf8")).toBe("theme: dark\n");
    const snap = await Workspace.snapshot(dataDir);
    expect(snap.requests.list()).toHaveLength(1);
  });
});

describe("閲覧と起動", () => {
  it("起動のときの Preflight の回復（終わったプロセスの run を中断にする）は、新しい形のデータでは書かない", async () => {
    const { dataDir } = await makeRepo();
    const ws = new Workspace(dataDir);
    await ws.load();
    const dead: OwnerProbe = { self: () => ({ instance: "i", boot: "b", pidNs: "1", pid: 100, start: "5" }), startOf: () => null };
    const service = new PreflightService(ws, { mock: new MockEngine({ delay: 0 }) }, "mock", undefined, { probe: dead });
    const req = await ws.requests.create({ title: "要望", status: "draft" });
    const run = await service.start(req.id, { engine: "mock" });
    await service.wait(req.id, run.id);
    const runFile = join(dataDir, "requests", req.id, "preflight", run.id, "run.json");
    const owner = { instance: "i", boot: "b", pidNs: "1", pid: 200, start: "5" };
    await writeFile(runFile, JSON.stringify({ ...JSON.parse(await readFile(runFile, "utf8")), status: "running", finishedAt: undefined, owner }, null, 2));
    const file = join(dataDir, "project.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace(/^dataFormat: \d+$/m, `dataFormat: ${DATA_FORMAT + 1}`));
    const before = snapshot(dataDir);
    expect(await service.recover({ log: () => undefined })).toEqual({ recovered: [], errors: [] });
    expect(snapshot(dataDir)).toEqual(before);
  });

  it("CLI: 閲覧と個人設定の変更はでき、データの変更は終了コード 1 と更新の案内で断る", async () => {
    const { root, rid } = await initialized();
    const file = join(root, ".p3", "project.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace(/^dataFormat: \d+$/m, `dataFormat: ${DATA_FORMAT + 1}`));
    const before = snapshot(join(root, ".p3"));
    expect(p3(root, ["request", "ls", "--json"]).code).toBe(0);
    expect(p3(root, ["request", "show", rid, "--json"]).code).toBe(0);
    const made = p3(root, ["request", "new", "新しい", "--json"]);
    expect(made.code).toBe(1);
    expect(made.err).toMatch(new RegExp(`データの形 ${DATA_FORMAT + 1}.*npx @infodb/p3@latest`, "s"));
    expect(p3(root, ["request", "set", rid, "title=変える"]).code).toBe(1);
    expect(snapshot(join(root, ".p3"))).toEqual(before);
    // このマシンのパス（個人設定だけ）は変えられる
    const moved = p3(root, ["repo", "path", "app", root]);
    expect(moved.code, moved.err).toBe(0);
  });
});

describe("whoami", () => {
  it("実行中の版とデータの形を出し、欠落・同じ版・新しい版のどれでも読むだけで書かない", async () => {
    const { root } = await initialized();
    const dataDir = join(root, ".p3");
    const file = join(dataDir, "project.yaml");
    const version = JSON.parse(readFileSync(new URL("../packages/p3/package.json", import.meta.url), "utf8")).version as string;
    const yaml = await readFile(file, "utf8");
    const cases = [
      { yaml, json: { recorded: DATA_FORMAT, effective: DATA_FORMAT, writable: true }, text: new RegExp(`データの形 {4}${DATA_FORMAT}（この p3 で書けます）`) },
      { yaml: yaml.replace(/^dataFormat: \d+\n/m, ""), json: { recorded: null, effective: 1, writable: true }, text: /1（記録なし。最初の書き込みで記録します）/ },
      { yaml: yaml.replace(/^dataFormat: \d+$/m, `dataFormat: ${DATA_FORMAT + 1}`), json: { recorded: DATA_FORMAT + 1, effective: DATA_FORMAT + 1, writable: false }, text: /読むだけで、書き込みは断ります[\s\S]*npx @infodb\/p3@latest/ },
    ];
    for (const c of cases) {
      await writeFile(file, c.yaml);
      const before = snapshot(dataDir);
      const who = p3(root, ["whoami", "--json"]);
      expect(who.code, who.err).toBe(0);
      const j = who.json();
      expect(j).toMatchObject({ version, dataFormat: { ...c.json, supported: DATA_FORMAT }, via: expect.any(String), agents: expect.any(Object) });
      const text = p3(root, ["whoami"]);
      expect(text.out).toContain(`p3 の版       ${version}`);
      expect(text.out).toMatch(c.text);
      expect(snapshot(dataDir)).toEqual(before);
    }
    // --version は今までどおりマイルストーンの更新の版の指定（値が要る）
    expect(p3(root, ["--version"]).err).toContain("--version");
  });
});

describe("書き込み口", () => {
  it("データのフォルダに書くコードは node:fs の書き込みを直接使わない（fsutil の dataFs・writeFileAtomic・createExclusive を通す）", () => {
    const root = new URL("../packages/", import.meta.url).pathname;
    // データのフォルダの外にだけ書くもの: 一時フォルダ（launch.ts）・診断のフォルダ（launcher.mjs）・このマシンの状態（owner.ts）・個人設定のフォルダ（userConfig.ts）・判定の本体（fsutil.ts）
    const allowed = ["tasks/src/core/preflight/launch.ts", "tasks/src/core/preflight/launcher.mjs", "tasks/src/core/preflight/owner.ts", "tasks/src/core/userConfig.ts", "shared/src/node/fsutil.ts"];
    const writes = /\b(writeFile|mkdir|rename|rm|unlink|copyFile|appendFile|cp|open|createWriteStream|writeFileSync|mkdirSync|renameSync|rmSync|unlinkSync|appendFileSync|copyFileSync)\b/;
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        const rel = relative(root, p);
        if (statSync(p).isDirectory()) {
          if (name !== "web" && name !== "node_modules" && rel !== "p3/src") walk(p);
        } else if (/\.(ts|mjs)$/.test(name) && !allowed.includes(rel)) {
          for (const m of readFileSync(p, "utf8").matchAll(/import \{([^}]*)\} from "node:fs(?:\/promises)?";/g)) if (writes.test(m[1])) offenders.push(`${rel}: ${m[1].trim()}`);
        }
      }
    };
    for (const pkg of ["tasks/src", "observer/src", "app/src", "shared/src"]) walk(join(root, pkg));
    expect(offenders).toEqual([]);
  });
});

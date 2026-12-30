import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "./helpers.ts";
import { freePort } from "./ui/env.ts";
import { DOCS, links } from "./docLinks.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * npm pack の中身だけで動くか（files の漏れが無いか）を、ネットワーク無しで確かめる。
 * 公開する中身は scripts/build-cli.mjs が組み立てる（ここでは --out で一時のフォルダに出し、チェックアウトの lib・dist/package には触れない）（入口・アプリ・機能（tasks・observer）・shared を同梱した lib/、skills・docs・README・LICENSE、開発だけの項目を外した manifest）。
 * 配布物はソース（src/・packages/）を含まないので、bin はビルドした lib/ を動かす（tsx を使わない）。依存は入口のパッケージ（packages/p3）の node_modules を借りる。
 * 実行時の依存だけでレジストリから入れる確認は scripts/verify-pack.mjs
 */
const BUILD = join(ROOT, "scripts", "build-cli.mjs");
/** 子に渡す環境。テストの時計（NODE_OPTIONS）と手元の P3_* を持ち込まず、配布物だけの動きを見る */
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_OPTIONS" && !k.startsWith("P3_")));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const d = tempDir(prefix);
  dirs.push(d);
  return d;
};

/** 通常のビルドの出力先（無ければ「無い」、あれば中のファイルの大きさと更新時刻） */
const checkout = () =>
  ["packages/p3/build-src", "packages/p3/lib", "dist/package"].map((p) => {
    const dir = join(ROOT, p);
    if (!existsSync(dir)) return [p, "無い"];
    const all = ["", ...(readdirSync(dir, { recursive: true }) as string[]).sort()];
    return [p, all.map((f) => [f, statSync(join(dir, f)).size, statSync(join(dir, f)).mtimeMs])];
  });

describe("配布物を作る場所（scripts/build-cli.mjs）", () => {
  it("--out の値が無ければ、何も消さずに止まる。--require-web は画面が無ければ止まる", () => {
    const before = checkout();
    for (const args of [["--out"], ["--out", ""], ["--out", "--require-web"]]) {
      const r = spawnSync(process.execPath, [BUILD, ...args], { cwd: ROOT, encoding: "utf8", env: CLEAN });
      expect(r.status, args.join(" ")).not.toBe(0);
      expect(r.stderr).toContain("--out には出力先のフォルダが要ります");
    }
    expect(checkout()).toEqual(before);
    if (!existsSync(join(ROOT, "packages", "p3", "dist", "web", "index.html"))) {
      const r = spawnSync(process.execPath, [BUILD, "--out", temp("p3-pack-out-"), "--require-web"], { cwd: ROOT, encoding: "utf8", env: CLEAN });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("画面のビルド（packages/p3/dist/web）がありません");
    }
  }, 60_000);
});

describe("npm pack の中身だけで動く", () => {
  it("別の場所に展開した p3 で init・whoami・Mock の Preflight・serve が動く", async () => {
    const built = temp("p3-pack-out-");
    const work = temp("p3-pack-");
    const before = checkout();
    // 配布物の CLI・serve（lib/）と公開する中身を今のソースから作ってから詰める（pnpm -s check はテストの後に画面をビルドするので、画面は無くてもよい）
    execFileSync(process.execPath, [BUILD, "--out", built], { cwd: ROOT, encoding: "utf8", env: CLEAN });
    expect(checkout(), "チェックアウトの出力先は変えない").toEqual(before);
    expect(readdirSync(built).sort()).toEqual(["lib", "node_modules", "package", "package.json"]);
    const out = execFileSync("npm", ["pack", join(built, "package"), "--json", "--ignore-scripts", "--pack-destination", work], { cwd: built, encoding: "utf8", env: CLEAN });
    const tgz = join(work, JSON.parse(out)[0].filename);
    execFileSync("tar", ["xzf", tgz, "-C", work], { env: CLEAN });
    const generated = readFileSync(join(built, "package", "package.json"), "utf8");
    // ここからは展開したものだけを使う（ビルドの出力が無くても動く）
    rmSync(built, { recursive: true, force: true });
    const pkg = join(work, "package");
    const files: string[] = JSON.parse(out)[0].files.map((f: { path: string }) => f.path);
    // 入口・同梱したアプリ・機能（tasks・observer）・shared の JavaScript と資材が lib/ に入る
    // 道具（tools/）は本体の配布物に入らない（別に公開する）
    expect(files.filter((f) => f.startsWith("tools/") || /gitstats/.test(f))).toEqual([]);
    for (const f of ["bin/p3.mjs", "lib/cli/main.js", "lib/cli/guide.md", "lib/tasks/cli/tasksCli.js", "lib/shared/node/fsutil.js", "lib/app/server/server.js", "lib/tasks/core/preflight/render-image/Dockerfile", "lib/tasks/core/preflight/render-image/render.mjs", "lib/tasks/core/preflight/mock-ui.png", "lib/tasks/core/preflight/mock-ui.html", "lib/tasks/core/preflight/launcher.mjs", "lib/observer/core/status.js", "lib/observer/core/metricStore.js", "lib/observer/shared/metric.js", "lib/observer/cli/observerCli.js", "lib/observer/server/api/routes.js", "lib/observer/shared/status.js"]) {
      expect(files, f).toContain(f);
    }
    // README から辿る文書と、その文書のリンクの先も入る（npm のページから読んでも切れない）
    for (const f of ["package.json", "README.md", "LICENSE", "skills/p3/SKILL.md"]) expect(files).toContain(f);
    for (const doc of DOCS) {
      expect(files).toContain(doc);
      for (const { target } of links(doc)) expect(files, `${doc} → ${target}`).toContain(target);
    }
    // 以前の文書（docs/old）は配らない
    expect(files.filter((f) => f.startsWith("docs/old/"))).toEqual([]);
    // ソース・設定・テスト・開発用のものは入れない（実行はビルド済みの lib/。tsx・esbuild を利用者の環境に入れない）
    const unwanted = files.filter((f) => /^(\.env|\.p3|\.claude\/|\.serena\/|test\/|scripts\/|src\/|packages\/|build-src\/|node_modules\/|tsconfig|vite\.config|vitest\.config|pnpm-)/.test(f) || f.endsWith(".ts"));
    expect(unwanted).toEqual([]);
    // 実行時の import に workspace のパッケージ名が残らない（同梱した先への相対パスに書き換わる）
    const leftover = files.filter((f) => f.endsWith(".js") && /from\s*["']@infodb\/p3-|import\(\s*["']@infodb\/p3-/.test(readFileSync(join(pkg, f), "utf8")));
    expect(leftover).toEqual([]);
    // 公開する manifest は、入口の manifest から開発だけの項目（private・scripts・workspace の参照）だけを外したもの
    const { private: guard, scripts: _scripts, devDependencies: _dev, ...entry } = JSON.parse(readFileSync(join(ROOT, "packages", "p3", "package.json"), "utf8"));
    expect(guard).toBe(true);
    expect(entry).toMatchObject({ name: "@infodb/p3", bin: { p3: "bin/p3.mjs" }, publishConfig: { access: "public" } });
    for (const f of [generated, readFileSync(join(pkg, "package.json"), "utf8")]) {
      expect(JSON.parse(f)).toEqual(entry);
      expect(f).not.toMatch(/workspace:|link:|file:|@infodb\/p3-/);
    }
    symlinkSync(join(ROOT, "packages", "p3", "node_modules"), join(pkg, "node_modules"));

    const repo = temp("p3-pack-repo-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: CLEAN });
    writeFileSync(join(repo, "README.md"), "# sample\n");
    const env = { ...CLEAN, XDG_CONFIG_HOME: temp("p3-pack-config-") };
    const p3 = (args: string[]) => {
      const r = spawnSync(process.execPath, [join(pkg, "bin", "p3.mjs"), ...args], { cwd: repo, encoding: "utf8", env });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };

    // 手順（guide）は配布物に同梱した原本とそのパッケージの版を返す（登録の前でも読める。ソースは使わない）
    const g = JSON.parse(p3(["guide", "--json"]));
    expect(g).toMatchObject({ schemaVersion: 1, entryVersion: 1, cliVersion: JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version });
    expect(g.guide).toBe(readFileSync(join(pkg, "lib", "cli", "guide.md"), "utf8"));
    expect(g.guide).toBe(readFileSync(join(ROOT, "packages", "p3", "src", "cli", "guide.md"), "utf8"));
    p3(["init", "--yes", "--agents", "--project", "sample", "--dir", join(work, "data")]);
    const original = readFileSync(join(ROOT, "packages", "p3", "skills", "p3", "SKILL.md"), "utf8");
    for (const dir of [".claude", ".agents"]) {
      expect(readFileSync(join(repo, dir, "skills", "p3", "SKILL.md"), "utf8")).toBe(original);
    }
    // データはリポジトリの外（init --dir）なので、プロジェクトを使う操作は明示する
    const P = ["--project", "sample"];
    // 選んだ先だけを最新にする（p3 agents）。選ばなかった先は変えない
    const claude = join(repo, ".claude", "skills", "p3", "SKILL.md");
    const codex = join(repo, ".agents", "skills", "p3", "SKILL.md");
    writeFileSync(claude, "# 古い版\n");
    writeFileSync(codex, "# 古い版\n");
    expect(p3([...P, "agents", "claude"])).toContain("保護");
    expect(readFileSync(claude, "utf8")).toBe("# 古い版\n");
    expect(p3([...P, "agents", "claude", "--force"])).toContain("更新");
    expect(readFileSync(claude, "utf8")).toBe(original);
    expect(readFileSync(codex, "utf8")).toBe("# 古い版\n");
    expect(JSON.parse(p3([...P, "whoami", "--json"]))).toMatchObject({ project: "sample" });
    const rid = JSON.parse(p3([...P, "request", "new", "通知", "--body", "- 送信\n- 設定", "--json"])).id;
    expect(JSON.parse(p3([...P, "preflight", rid, "--engine", "mock", "--json"]))).toMatchObject({ status: "completed" });
    // 同梱した観測（observer）の項目キーと値のコマンドも動く（システムの項目は値が無くても一覧に出る）
    expect(JSON.parse(p3([...P, "observer", "list", "--json"])).keys.map((k: { key: string }) => k.key)).toContain("p3.task.rework");

    // serve: API はいつも、画面はビルドしてあれば（pnpm -s check はテストの後にビルドする）
    const port = await freePort();
    const child = spawn(process.execPath, [join(pkg, "bin", "p3.mjs"), ...P, "serve", "--port", String(port), "--host", "127.0.0.1"], { cwd: repo, env });
    try {
      const get = async (path: string) => {
        for (let i = 0; ; i++) {
          try {
            return await fetch(`http://127.0.0.1:${port}${path}`);
          } catch (e) {
            if (i > 50) throw e;
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      };
      expect(JSON.stringify(await (await get("/api/requests")).json())).toContain(rid);
      if (existsSync(join(pkg, "dist", "web", "index.html"))) {
        expect(await (await get("/")).text()).toContain('<div id="root">');
      }
    } finally {
      const exited = child.exitCode === null ? new Promise((r) => child.once("exit", r)) : undefined;
      child.kill();
      await exited;
    }
  }, 60_000);
});

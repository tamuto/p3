// CLI を別のプロセスで動かして確かめる: プロジェクトの決まり方（今いるリポジトリに .p3/ が無いとき・データのフォルダが無いとき）。
// 共通の準備（CLI の呼び出し・テストごとの個人設定・初期化済みのプロジェクト）は cliHelpers.ts
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BIN, CONFIG_HOME, p3, repo, initialized, snapshot } from "./cliHelpers.ts";
import { git, tempDir } from "./helpers.ts";

describe("今いるリポジトリに .p3/ が無いとき", () => {
  /** 登録が1つのプロジェクト（データはリポジトリの外）に、要望を用意する */
  async function single() {
    const app = await repo();
    const data = join(tempDir("p3-assets-"), "app");
    const made = p3(app, ["init", "--yes", "--project", "app", "--dir", data]);
    expect(made.code).toBe(0);
    // 外に置いたので、以後の呼び方に --project を案内する
    expect(made.out).toContain("次に: p3 --project app request new");
    const rid = p3(app, ["--project", "app", "request", "new", "通知", "--json"]).json().id as string;
    return { app, data, rid, nowhere: tempDir() };
  }

  it("参照先のリポジトリ・外のデータのフォルダ・関係の無いフォルダでは、読む・書く・serve のどれも何もせずに止まり、--project を案内する", async () => {
    const { app, data, rid, nowhere } = await single();
    const before = snapshot(data);
    const commands: string[][] = [["whoami"], ["request", "ls"], ["request", "new", "関係ない作業"], ["move", "T001", "doing", "--req", rid], ["observer", "list"], ["serve", "--port", "0"]];
    for (const cwd of [app, data, nowhere]) {
      for (const args of commands) {
        const r = spawnSync(process.execPath, [BIN, ...args], {
          cwd,
          encoding: "utf8",
          timeout: 10_000, // serve が待ち受けを始めたら止める（その場合は失敗になる）
          env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: CONFIG_HOME, P3_PREFLIGHT_ENGINE: "mock" },
        });
        const label = `${cwd}: ${args.join(" ")}`;
        expect(r.status, label).toBe(1);
        expect(r.stderr, label).toContain(".p3/project.yaml がありません。--project で操作するプロジェクトを指定してください");
        expect(r.stderr, label).toContain(`app  ${data}`);
        expect(r.stdout, label).toBe("");
      }
    }
    expect(snapshot(data)).toEqual(before);
    expect(readdirSync(nowhere)).toEqual([]);
  });

  it("明示するか、.p3/ のあるリポジトリ（サブフォルダ・作業ツリー）の中なら決まる", async () => {
    const { data, nowhere } = await single();
    const made = (cwd: string, args: string[], dataDir: string) => {
      const r = p3(cwd, ["request", "new", "書ける", ...args, "--json"]);
      expect(r.code, r.err).toBe(0);
      expect(r.err).toBe("");
      expect(existsSync(join(dataDir, "requests", r.json().id, "request.md"))).toBe(true);
    };
    made(nowhere, ["--project", "app"], data);
    made(nowhere, ["--dir", data], data);
    const { root } = await initialized();
    const dataDir = join(root, ".p3");
    made(root, [], dataDir);
    made(join(root, "docs"), [], dataDir);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "x");
    const wt = join(tempDir("p3-wt-"), "wt");
    git(root, "worktree", "add", "-q", wt, "-b", "topic");
    made(wt, [], dataDir);
    expect(p3(wt, ["whoami", "--json"]).json()).toMatchObject({ via: "cwd" });
  });

  it("登録が無いときは作り方を案内する", () => {
    expect(p3(tempDir(), ["request", "new", "x"], {}, tempDir("p3-config-")).err).toContain("プロジェクトがまだありません");
  });
});

describe("データのフォルダが無い・project.yaml が無い", () => {
  /** 登録したプロジェクト（データはリポジトリの外）と、関係ない場所 */
  async function registered() {
    const app = await repo();
    const data = join(tempDir("p3-assets-"), "app");
    expect(p3(app, ["init", "--yes", "--project", "app", "--dir", data]).code).toBe(0);
    return { app, data, nowhere: tempDir() };
  }
  const cfgOf = () => readFileSync(join(CONFIG_HOME, "infodb-p3", "config.yaml"), "utf8");
  /** 止まったこと（終了コード 1・標準出力は空・案内は標準エラー） */
  const expectStopped = (r: ReturnType<typeof p3>, head: string, label: string) => {
    expect(r.code, `${label}: ${r.err}`).toBe(1);
    expect(r.out, label).toBe("");
    expect(r.err, label).toContain(head);
    expect(r.err).toContain("共有ドライブ");
    expect(r.err).toContain("p3 init --project");
  };
  const commands = (rid?: string): string[][] => [["whoami", "--json"], ["ls", "--json", ...(rid ? ["--req", rid] : [])], ["request", "new", "x", "--json"]];

  it("登録したフォルダが無くなったら、読む・書く・serve のどれも止まり、フォルダを作らない。登録を直せば戻る", async () => {
    const { app, data, nowhere } = await registered();
    const moved = `${data}-moved`;
    renameSync(data, moved);
    const cfg = cfgOf();
    for (const [cwd, extra] of [[app, ["--project", "app"]], [nowhere, ["--project", "app"]]] as const) {
      for (const args of commands()) {
        const r = p3(cwd, [...extra, ...args]);
        expectStopped(r, `データのフォルダがありません: ${data}`, args.join(" "));
        expect(r.err).toContain("p3 project ls");
        expect(r.err).toContain("p3 project rm app → p3 project add app <正しいフォルダ>（rm はデータを消さない）");
      }
    }
    // serve は自分で異常終了する（待ち受けを始めてタイムアウトで止められたのではない）
    const serve = spawnSync(process.execPath, [BIN, "--project", "app", "serve", "--port", "39871"], {
      cwd: app,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("P3_"))), XDG_CONFIG_HOME: CONFIG_HOME },
    });
    expect(serve.signal).toBeNull();
    expect(serve.status).toBe(1);
    expect(serve.stderr).toContain("データのフォルダがありません");
    expect(existsSync(data)).toBe(false);
    expect(cfgOf()).toBe(cfg);

    // 案内どおりに登録を直す（rm はデータを消さない）
    expect(p3(nowhere, ["project", "ls"]).out).toContain(data);
    expect(p3(nowhere, ["project", "rm", "app"]).code).toBe(0);
    expect(existsSync(join(moved, "project.yaml"))).toBe(true);
    expect(p3(nowhere, ["project", "add", "app", moved]).code).toBe(0);
    expect(p3(nowhere, ["--project", "app", "repo", "path", app.split("/").at(-1)!.toLowerCase(), app]).code).toBe(0);
    const r = p3(app, ["--project", "app", "request", "new", "戻った", "--json"]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(moved, "requests", r.json().id, "request.md"))).toBe(true);
  });

  it("フォルダはあるが project.yaml が無いときも止まり、要望を書き足さない（--project・--dir のどちらでも）", async () => {
    const { app, data, nowhere } = await registered();
    const rid = p3(app, ["--project", "app", "request", "new", "前からある", "--json"]).json().id as string;
    rmSync(join(data, "project.yaml"));
    const before = snapshot(data);
    const cfg = cfgOf();
    const yaml = join(data, "project.yaml");
    for (const [cwd, extra] of [[app, ["--project", "app"]], [nowhere, ["--dir", data]]] as const) {
      for (const args of commands(rid)) expectStopped(p3(cwd, [...extra, ...args]), `データのフォルダに project.yaml がありません: ${yaml}`, `${extra.join(" ")} ${args.join(" ")}`);
    }
    // 登録していないフォルダを --dir で指したときは、指し方を案内する
    const other = tempDir("p3-assets-");
    const r = p3(nowhere, ["--dir", other, "request", "new", "x"]);
    expectStopped(r, `データのフォルダに project.yaml がありません: ${join(other, "project.yaml")}`, "--dir 未登録");
    expect(r.err).toContain("--dir で指すときは、project.yaml のあるフォルダを指す");
    expect(readdirSync(other)).toEqual([]);
    expect(snapshot(data)).toEqual(before);
    expect(cfgOf()).toBe(cfg);
  });

  it("project.yaml があれば requests/ が無くても空のプロジェクトとして開ける", async () => {
    const { app, data } = await registered();
    rmSync(join(data, "requests"), { recursive: true });
    const ls = p3(app, ["--project", "app", "request", "ls", "--json"]);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.json()).toEqual([]);
    expect(p3(app, ["--project", "app", "request", "new", "最初", "--json"]).code).toBe(0);
  });
});

describe("参照先として複数のプロジェクトに登録したリポジトリ", () => {
  it("警告も選択も起きず、今いるリポジトリの .p3/ のプロジェクトに決まる。要望はそのデータだけに作る", async () => {
    const a = await repo();
    const b = await repo();
    expect(p3(a, ["init", "--yes", "--project", "pa"]).code).toBe(0);
    expect(p3(b, ["init", "--yes", "--project", "pb"]).code).toBe(0);
    expect(p3(b, ["repo", "add", "a", a, "role=使う側"]).code).toBe(0);
    const who = p3(a, ["whoami", "--json"]);
    expect(who.code, who.err).toBe(0);
    expect(who.err).toBe("");
    expect(who.json()).toMatchObject({ project: "pa", via: "cwd" });
    expect(who.json()).not.toHaveProperty("alsoReferencedBy");
    expect(p3(a, ["whoami"]).out).not.toContain("ほかの登録");
    const bData = join(b, ".p3");
    const before = snapshot(bData);
    const rid = p3(a, ["request", "new", "通知", "--json"]).json().id as string;
    expect(existsSync(join(a, ".p3", "requests", rid))).toBe(true);
    expect(snapshot(bData)).toEqual(before);
  });
});

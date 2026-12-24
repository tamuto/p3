import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 道具（tools/<名前>。docs/development.md「道具（tools/）」）は p3 本体を参照せず、単独で動く。
 *   - packages/ のコードを読まない（相対パスでも @infodb/p3・@infodb/p3-* のパッケージ名でも）。ほかの道具やリポジトリのほかの場所も相対パスで指さない
 *   - manifest の依存に p3 本体と workspace のパッケージを書かない（p3 に書き込むときは外から p3 コマンドを呼ぶ）
 *   - 版は道具ごと（本体の版とそろえる検査 test/package.test.ts の対象にしない）。公開する manifest の形はそろえる
 */
const TOOLS = fileURLToPath(new URL("../tools/", import.meta.url));
const DIRS = readdirSync(TOOLS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : files(p);
    return /\.(ts|tsx|mjs|js|cjs)$/.test(e.name) ? [p] : [];
  });
}

/** import・export ... from・動的 import・副作用の import・require（型だけの import も含む） */
export function specifiers(text: string): string[] {
  const re = /(?:^|\s)(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']|require\s*\(\s*["']([^"']+)["']\s*\)/gm;
  return [...text.matchAll(re)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
}

/** 道具の tarball に入れてよいもの（bin・src・skills の下と、直下の README・LICENSE・manifest）のほかのファイル */
export const unexpected = (files: string[]) => files.filter((f) => !/^(bin|src|skills)\//.test(f) && !["README.md", "LICENSE", "package.json"].includes(f));

/** 子に渡す環境（テストの時計を持ち込まず、道具だけの動きを見る） */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_OPTIONS"));

const isP3Package = (spec: string) => /^@infodb\/p3(-[a-z0-9-]+)?(\/|$)/.test(spec);

function violations(tool: string): string[] {
  const dir = join(TOOLS, tool);
  const out: string[] = [];
  for (const file of files(dir)) {
    const rel = relative(TOOLS, file);
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) {
        if (relative(dir, resolve(dirname(file), spec)).startsWith("..")) out.push(`${rel} → ${spec}（道具の外を相対パスで指さない）`);
      } else if (isP3Package(spec) && !spec.startsWith(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name)) {
        out.push(`${rel} → ${spec}（p3 本体のパッケージを読まない。p3 には外から p3 コマンドで書く）`);
      }
    }
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, range] of Object.entries((pkg[field] ?? {}) as Record<string, string>)) {
      if (isP3Package(name)) out.push(`${tool}/package.json の ${field} に ${name}（p3 本体に依存しない）`);
      if (/^(workspace|link|file|portal):/.test(range)) out.push(`${tool}/package.json の ${field} の ${name}: ${range}（単独で入れられる範囲にする）`);
    }
  }
  return out;
}

describe("道具（tools/）", () => {
  it("道具がある（tools/ の下の全部を検査する）", () => {
    expect(DIRS).toEqual(expect.arrayContaining(["flow", "gitstats"]));
  });

  it.each(DIRS)("%s は p3 本体と道具の外を参照しない", (tool) => {
    expect(violations(tool)).toEqual([]);
  });

  it.each(DIRS)("%s は単独で公開できる manifest（@infodb/p3-<名前>・bin・Node の版）", (tool) => {
    const pkg = JSON.parse(readFileSync(join(TOOLS, tool, "package.json"), "utf8"));
    expect(pkg.name).toBe(`@infodb/p3-${tool}`);
    expect(pkg.private).toBeUndefined();
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.license).toBe("MIT");
    expect(pkg.engines.node).toBe(">=24");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(Object.keys(pkg.bin ?? {})).toEqual([`p3-${tool}`]);
    expect(pkg.scripts).toBeUndefined();
    expect(existsSync(join(TOOLS, tool, "README.md"))).toBe(true);
  });

  it.each(DIRS)("%s の npm の tarball は道具のファイル（bin・src・skills・README・LICENSE）だけで、チェックアウトの外の git のリポジトリで動く", (tool) => {
    const work = mkdtempSync(join(tmpdir(), `p3-tool-pack-${tool}-`));
    try {
      const out = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: join(TOOLS, tool), encoding: "utf8", env });
      const [info] = JSON.parse(out) as { filename: string; files: { path: string }[] }[];
      const files = info.files.map((f) => f.path).sort();
      // 道具が置く資材（AI 向けのスキル）は skills/ に入れてよい
      expect(unexpected(files), "bin/・src/・skills/・README.md・LICENSE・package.json のほか").toEqual([]);
      expect(files).toContain(`bin/p3-${tool}.mjs`);
      const skills = join(TOOLS, tool, "skills");
      if (existsSync(skills)) {
        const all = readdirSync(skills, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(join(TOOLS, tool), join(e.parentPath, e.name)));
        expect(files, "skills/ の資材が全部入る").toEqual(expect.arrayContaining(all));
      }
      execFileSync("tar", ["xzf", join(work, info.filename), "-C", work], { env });
      const pkg = join(work, "package");
      expect(files).toContain("LICENSE");
      expect(readFileSync(join(pkg, "LICENSE"), "utf8")).toBe(readFileSync(join(TOOLS, "..", "LICENSE"), "utf8"));
      // 展開した中身に workspace の参照や p3 本体の読み込みが無い（上の検査と同じ規則）
      for (const f of files.filter((x) => /\.(mjs|js|cjs)$/.test(x))) {
        expect(specifiers(readFileSync(join(pkg, f), "utf8")).filter((x) => isP3Package(x) || (x.startsWith(".") && relative(pkg, resolve(dirname(join(pkg, f)), x)).startsWith(".."))), f).toEqual([]);
      }
      expect(readFileSync(join(pkg, "package.json"), "utf8")).not.toMatch(/workspace:/);
      const repo = join(work, "repo");
      execFileSync("git", ["init", "-q", repo], { env });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo, env });
      const run = execFileSync(process.execPath, [join(pkg, "bin", `p3-${tool}.mjs`), "--help"], { cwd: repo, encoding: "utf8", env });
      expect(run).toContain(`p3-${tool}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("tarball に入れてよいものの一覧は、直下の LICENSE だけを足して通し、ほかのファイルは違反として返す", () => {
    const allowed = ["LICENSE", "README.md", "bin/x.mjs", "package.json", "skills/a/SKILL.md", "src/x.mjs"];
    expect(unexpected(allowed)).toEqual([]);
    const extra = [".env", "test/x.test.mjs", "docs/LICENSE", "LICENSE.md", "binx"];
    expect(unexpected([...allowed, ...extra])).toEqual(extra);
  });

  it("検出のしかた: 相対パスとパッケージ名の両方の参照を見つける", () => {
    const text = [
      'import { a } from "../../packages/shared/src/x.ts";',
      'import type { B } from "@infodb/p3-tasks/core";',
      'export * from "@infodb/p3";',
      'const m = await import("@infodb/p3-observer");',
      'const r = require("../other/x.js");',
    ].join("\n");
    expect(specifiers(text)).toEqual(["../../packages/shared/src/x.ts", "@infodb/p3-tasks/core", "@infodb/p3", "@infodb/p3-observer", "../other/x.js"]);
  });
});

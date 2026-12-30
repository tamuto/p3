// 配布物を作る（pnpm build から呼ぶ。画面は先に vite build で packages/p3/dist/web に出しておく）。利用者の環境では tsx（と esbuild）を使わずに動かすため、
// 入口（packages/p3）・アプリ（app）・機能（tasks・observer）・shared の Node で動く部分を 1 つのパッケージ @infodb/p3 の JavaScript にまとめる
// （入口のほかは公開しない。同梱する）。
//   1. 一時のフォルダ（packages/p3/build-src）に、配布物と同じ並びでソースを集める（画面の web/ を除く）:
//        入口の src/cli → cli、アプリ・機能・shared の src → app/・tasks/・observer/・shared/
//      パッケージ名の import（@infodb/p3-app/... など）は、集めた先への相対パスに書き換える。
//      パッケージを足すときは BUNDLED に足す（同梱の一覧はここだけ。tarball の中身の確認は scripts/verify-pack.mjs と test/pack.test.ts）
//   2. tsc で packages/p3/lib に 1:1 で出す（相対の import の .ts は .js に書き換わる）。.ts 以外の資材（描画のイメージ・Mock の画面・起動の補助・
//      guide.md）は同じ場所に写す。入口の lib/cli は src/cli と同じ深さなので、import.meta.url からの相対の参照
//      （../../package.json・../../dist/web・../../skills）はそのまま効く。tasks の資材はそのファイルと同じフォルダだけを参照する
//   3. 公開する中身を dist/package に組み立てる: packages/p3 の bin・lib・skills・dist/web と、リポジトリのルートの docs・README.md・LICENSE。
//      manifest は packages/p3/package.json から開発だけの項目（private・devDependencies の workspace の参照・scripts）を外したもの
//      （npm pack ./dist/package・npm publish ./dist/package で出す。packages/p3 は private なので、組み立てずに直接は公開できない。docs/publishing.md）
// --out <フォルダ> を付けると、1〜3 の出力（build-src・lib・package）を全部その下に作り、リポジトリの中には書かない（test/pack.test.ts が一時のフォルダで使う）
// 開発（このリポジトリの pnpm p3・テスト）はソースのまま動かす（packages/p3/bin/p3.mjs が src/cli/main.ts の有無で決める）
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "packages", "p3");
const at = process.argv.indexOf("--out");
const given = at < 0 ? undefined : process.argv[at + 1];
// 何かを消す前に確かめる
if (at >= 0 && (!given || given.startsWith("--"))) throw new Error("--out には出力先のフォルダが要ります");
const area = given === undefined ? undefined : resolve(given);
const staging = join(area ?? entry, "build-src");
const out = join(area ?? entry, "lib");
const pack = area ? join(area, "package") : join(root, "dist", "package");

/** 同梱するパッケージ（packages/<名前>。パッケージ名は @infodb/p3-<名前>）。入口が知っているものだけ（探して読み込む仕組みは作らない） */
const BUNDLED = ["app", "tasks", "observer", "shared"];
/** 集める元と先（先は staging からの相対） */
const SOURCES = [[join(entry, "src", "cli"), "cli"], ...BUNDLED.map((p) => [join(root, "packages", p, "src"), p])];
/** パッケージ名 → staging の中の置き場所 */
const NAMES = Object.fromEntries(BUNDLED.map((p) => [`@infodb/p3-${p}`, p]));
const SPEC = new RegExp(`((?:^|\\s)(?:import|export)\\s[^"';]*?from\\s*|import\\s*\\(\\s*|^\\s*import\\s*)(["'])(@infodb/p3-(?:${BUNDLED.join("|")}))/([^"']+)\\2`, "gm");

/** 知らせに出すパス（リポジトリの中なら相対） */
const shown = (path) => (area ? path : relative(root, path));

const walk = (dir) => (existsSync(dir) ? readdirSync(dir) : []).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)).map((f) => join(name, f)) : [name]));
/** 画面（web/。機能の features/<機能>/web/ も）は vite でビルドするので、Node の JavaScript には入れない */
const nodeSide = (f) => !f.split(/[\\/]/).includes("web");

rmSync(staging, { recursive: true, force: true });
rmSync(out, { recursive: true, force: true });
let rewritten = 0;
for (const [from, to] of SOURCES) {
  for (const f of walk(from).filter(nodeSide)) {
    const dest = join(staging, to, f);
    mkdirSync(dirname(dest), { recursive: true });
    if (!/\.(ts|mjs)$/.test(f)) {
      cpSync(join(from, f), dest);
      continue;
    }
    const text = readFileSync(join(from, f), "utf8").replace(SPEC, (_m, head, q, name, sub) => {
      rewritten++;
      const target = join(staging, NAMES[name], sub);
      const rel = relative(dirname(dest), target);
      return `${head}${q}${rel.startsWith(".") ? rel : `./${rel}`}${q}`;
    });
    writeFileSync(dest, text);
  }
}

// リポジトリの外では、上のフォルダに ESM の印と依存が無いので用意する（集めたソースにも公開する中身にも入らない場所）
if (area) {
  writeFileSync(join(area, "package.json"), `${JSON.stringify({ private: true, type: "module" })}\n`);
  const deps = join(area, "node_modules");
  if (!existsSync(deps)) symlinkSync(join(entry, "node_modules"), deps, "dir");
}
// tsc（staging の中だけ。外の依存は packages/p3/node_modules から解く）
const tsconfig = join(staging, "tsconfig.json");
writeFileSync(
  tsconfig,
  JSON.stringify({
    extends: relative(staging, join(root, "tsconfig.build.json")),
    compilerOptions: { rootDir: ".", outDir: relative(staging, out), typeRoots: [relative(staging, join(root, "node_modules", "@types"))] },
    include: ["."],
  }),
);
try {
  execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", tsconfig], { cwd: root, stdio: "inherit" });
} catch {
  process.exitCode = 1;
  throw new Error(`tsc に失敗しました（${shown(staging)} を確かめてください）`);
}
let copied = 0;
for (const f of walk(staging)) {
  if (f.endsWith(".ts") || f === "tsconfig.json") continue;
  mkdirSync(dirname(join(out, f)), { recursive: true });
  cpSync(join(staging, f), join(out, f));
  copied++;
}
rmSync(staging, { recursive: true, force: true });
console.log(`${shown(out)}/: 入口・${BUNDLED.join("・")} の CLI・serve を JavaScript にしました（パッケージ名の import ${rewritten} 件を書き換え、資材 ${copied} 件を写しました）`);

// 公開する中身。画面（packages/p3/dist/web）は vite build で先に作る。--require-web（pnpm build）では無ければ止め、無いまま組み立てるのは
// テスト（test/pack.test.ts。pnpm -s check はテストの後に画面をビルドする）だけ
const web = existsSync(join(entry, "dist", "web", "index.html"));
if (!web && process.argv.includes("--require-web")) throw new Error("画面のビルド（packages/p3/dist/web）がありません。先に vite build を実行してください");
rmSync(pack, { recursive: true, force: true });
mkdirSync(pack, { recursive: true });
const manifest = JSON.parse(readFileSync(join(entry, "package.json"), "utf8"));
const { private: _private, devDependencies: _dev, scripts: _scripts, ...published } = manifest;
writeFileSync(join(pack, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
cpSync(out, join(pack, "lib"), { recursive: true });
for (const p of ["bin", "skills", ...(web ? ["dist/web"] : [])]) cpSync(join(entry, p), join(pack, p), { recursive: true });
for (const p of ["docs", "README.md", "LICENSE"]) cpSync(join(root, p), join(pack, p), { recursive: true, filter: (src) => src !== join(root, "docs", "old") });
console.log(`${shown(pack)}/: 公開する中身を組み立てました（${published.name}@${published.version}${web ? "" : "。画面のビルドなし"}。npm pack ${area ? pack : "./dist/package"}）`);

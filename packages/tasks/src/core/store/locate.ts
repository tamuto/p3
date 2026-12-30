import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import YAML from "yaml";
import { gitRoot } from "@infodb/p3-shared/node/usage.ts";
import type { UserConfig } from "../userConfig.ts";

/** p3 init がデータを置く既定のフォルダ名（リポジトリのルートの直下） */
export const DATA_DIR_NAME = ".p3";

export interface ResolvedProject {
  /** 個人設定に登録したプロジェクト名（登録していないフォルダを --dir で指したときは無い） */
  name?: string;
  dataDir: string;
  /** 個人設定の参照先の名前 → このマシンのパス（Preflight が読む。全部） */
  repos: Record<string, string>;
  /** どうやって決まったか */
  via: "dir" | "project" | "cwd";
}

/** プロジェクトの決まり方の説明（whoami の表） */
export const VIA_LABEL: Record<ResolvedProject["via"], string> = {
  dir: "--dir で指定",
  project: "--project で指定",
  cwd: "今いるリポジトリの .p3/",
};

/** 操作するプロジェクトが決まらない（次に何をすればよいかをメッセージに含める） */
export class ProjectNotResolvedError extends Error {}

/** データのフォルダが無い・project.yaml が無い・読めない（次にすることをメッセージに含める）。ファイルは何も変えていない */
export class DataDirError extends Error {}

/**
 * データのフォルダとその project.yaml があるかを確かめる（プロジェクトを開く前。CLI と serve の共通の入口 openProject から）。
 * 無いのに空のプロジェクトとして続けると、書く操作がフォルダを新しく作って別の場所に書いてしまう（移した・共有ドライブが
 * つながっていない・パスの誤り）。無い（ENOENT）と読めない（権限・入出力）は分けて伝える。フォルダもファイルも作らない。
 * requests/ は無くてよい（作ったばかりのプロジェクト）
 */
export async function checkDataDir(dataDir: string, projectName?: string): Promise<void> {
  const yaml = join(dataDir, "project.yaml");
  const problem = async (): Promise<string | undefined> => {
    const dir = await stat(dataDir).catch((e: NodeJS.ErrnoException) => e);
    if (dir instanceof Error) {
      return dir.code === "ENOENT" ? `データのフォルダがありません: ${dataDir}` : `データのフォルダを読めません: ${dataDir}（${dir.code ?? dir.message}）`;
    }
    if (!dir.isDirectory()) return `データのフォルダがフォルダではありません: ${dataDir}`;
    const file = await stat(yaml).catch((e: NodeJS.ErrnoException) => e);
    if (file instanceof Error) {
      return file.code === "ENOENT" ? `データのフォルダに project.yaml がありません: ${yaml}` : `project.yaml を読めません: ${yaml}（${file.code ?? file.message}）`;
    }
    if (!file.isFile()) return `project.yaml がファイルではありません: ${yaml}`;
    return undefined;
  };
  const head = await problem();
  if (!head) return;
  const name = projectName ?? "<名前>";
  throw new DataDirError(
    [
      head,
      projectName ? `  （個人設定のプロジェクト「${projectName}」の登録先）` : "",
      "  既にあるデータなら: パスの誤り・フォルダの移動・共有ドライブ（同期するフォルダ）がつながっているかを確かめる",
      projectName
        ? `    登録の場所を直すとき: p3 project ls で確かめ、p3 project rm ${name} → p3 project add ${name} <正しいフォルダ>（rm はデータを消さない）`
        : "    --dir で指すときは、project.yaml のあるフォルダを指す",
      `  新しく作るなら: 管理したいリポジトリの中で p3 init --project ${name} --dir <フォルダ>（ほかの人が作ったものに参加するなら p3 join）`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

/**
 * project.yaml を実際に読んで確かめる（checkDataDir は有無だけを見る）。プロジェクトを開かずに書くコマンド（p3 agents）が、
 * ほかのコマンドなら止まる壊れた・読めない定義のまま先へ進まないように、書く前に呼ぶ
 */
export async function checkProjectReadable(dataDir: string): Promise<void> {
  const yaml = join(dataDir, "project.yaml");
  try {
    YAML.parse(await readFile(yaml, "utf8"));
  } catch (e) {
    throw new DataDirError(`project.yaml を読めません: ${yaml}（${(e as Error).message.trim()}）`);
  }
}

/**
 * 操作するプロジェクトを決める（git と同じく、明示か今いるリポジトリだけで決める。環境変数・参照先・登録の数では決めない）。
 *
 *   1. --dir <フォルダ>          データのフォルダを直接指す
 *   2. --project <名前>          個人設定に登録したプロジェクト
 *   3. 今いるリポジトリの .p3/   git のメインの作業ツリー → 今いる場所から上へ辿る（findDataDir）。同じデータのフォルダの登録があれば、その名前と参照先のパス
 *   どれでも決まらなければ止め、--project を案内する
 */
export function resolveProject(o: { cwd: string; dir?: string; project?: string; user: UserConfig }): ResolvedProject {
  const entries = Object.entries(o.user.projects);
  const named = ([name, p]: (typeof entries)[number], via: ResolvedProject["via"]): ResolvedProject => ({ name, dataDir: p.dir, repos: { ...p.repos }, via });
  const byDir = (dataDir: string, via: ResolvedProject["via"]): ResolvedProject => {
    const hit = entries.find(([, p]) => p.dir === dataDir);
    return hit ? named(hit, via) : { dataDir, repos: {}, via };
  };

  if (o.dir) return byDir(resolve(o.cwd, o.dir), "dir");
  if (o.project) {
    const hit = entries.find(([name]) => name === o.project);
    if (!hit) throw new ProjectNotResolvedError(`プロジェクト「${o.project}」は登録されていません。\n${listing(o.user)}`);
    return named(hit, "project");
  }
  const found = findDataDir(o.cwd);
  if (found) return byDir(found, "cwd");

  throw new ProjectNotResolvedError(
    entries.length
      ? `今いる場所（${o.cwd}）のリポジトリには .p3/project.yaml がありません。--project で操作するプロジェクトを指定してください。\n${listing(o.user)}`
      : "プロジェクトがまだありません。管理したいリポジトリの中で次のどちらかを実行してください:\n  新しく作る: p3 init --project <名前>（データはリポジトリのルートの .p3。外に置くなら --dir <フォルダ>）\n  共有されたものに参加する: p3 join --project <名前>（ルートの .p3 に無ければ --dir <データのフォルダ>）",
  );
}

function listing(user: UserConfig): string {
  const entries = Object.entries(user.projects);
  if (!entries.length) return "  （登録済みのプロジェクトはありません。p3 init で作るか、p3 join で参加してください）";
  const w = Math.max(...entries.map(([n]) => n.length));
  return [
    "  登録済みのプロジェクト:",
    ...entries.map(([n, p]) => `    ${n.padEnd(w)}  ${p.dir}`),
    "  → p3 --project <名前> <コマンド>、または .p3/ のあるリポジトリの中で実行してください",
  ].join("\n");
}

/**
 * 今いるリポジトリの .p3/ を探す。
 * 要望ごとの作業ツリーの中で実行しても、git のメインの作業ツリーの .p3/ を使う（各作業ツリーの .p3/ はブランチ時点の写し）。
 */
export function findDataDir(cwd: string): string | undefined {
  const main = mainWorktree(cwd);
  if (main && existsSync(join(main, DATA_DIR_NAME, "project.yaml"))) return join(main, DATA_DIR_NAME);
  const root = projectRootAbove(cwd);
  return root === undefined ? undefined : join(root, DATA_DIR_NAME);
}

/** 今いる場所から上へ辿って、最も近い .p3/project.yaml のあるフォルダ（.p3 の親） */
function projectRootAbove(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, DATA_DIR_NAME, "project.yaml"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * AI 向けの入口（スキル・AGENTS.md の節）を置くルート。操作するプロジェクトとは別に、今いる場所だけで決める
 * （データを外に置いたとき、データのフォルダの側に置かない）: git のメインの作業ツリー → git 管理外なら最も近い .p3 の親。
 * どちらでもなければ undefined（置く先を推測しない）
 */
export const placementRoot = (cwd: string): string | undefined => gitRoot(cwd) ?? projectRootAbove(cwd);

/** git のメインの作業ツリー（要望の作業ツリーの中からでもメインを返す） */
export function mainWorktree(cwd: string): string | undefined {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    // 通常は <main>/.git。bare リポジトリなどはメインの作業ツリーが無いので対象外
    return common.endsWith("/.git") ? dirname(common) : undefined;
  } catch {
    return undefined;
  }
}

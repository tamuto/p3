import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { repoNameProblem, type CodeMapEntry, type RepoRef } from "../../../shared/repos.ts";
import { writeRepoEntry } from "../../../core/store/projectFile.ts";
import type { Workspace } from "../../../core/store/workspace.ts";
import { loadUserConfig, setProjectNode, updateUserConfig, type UserProject } from "../../../core/userConfig.ts";

/**
 * 参照先の登録・変更・削除（CLI の p3 repo と設定画面で共通）。
 *   共有の定義は project.yaml の repos（その1件だけを書く。コメント・ほかの項目は残す）
 *   このマシンのパスは個人設定の projects.<プロジェクト>.repos.<名前>（共有しない）
 */
export class RepoAdminError extends Error {}

/** 共有の定義のうち、変えてよい項目 */
export type RepoPatch = Partial<Pick<RepoRef, "role" | "readFirst" | "writable" | "map">>;

/** repos の1件を書く */
const writeEntry = (ws: Workspace, name: string, entry: RepoRef | null) => writeRepoEntry(join(ws.dataDir, "project.yaml"), name, entry);

function cleanMap(map: CodeMapEntry[]): CodeMapEntry[] {
  return map
    .map((m) => ({ path: m.path.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, ""), role: m.role.trim(), ...(m.entry?.trim() ? { entry: m.entry.trim() } : {}) }))
    .filter((m) => m.path);
}

/** 共有の定義を足す。local を渡すと、このマシンのパスも登録する（登録できないなら、共有の定義も書かずに断る） */
export async function addRepo(ws: Workspace, name: string, patch: RepoPatch = {}, local?: { projectName: string | undefined; path: string }): Promise<RepoRef> {
  const problem = repoNameProblem(name);
  if (problem) throw new RepoAdminError(`参照先の名前: ${problem}`);
  if (ws.project.repos.some((r) => r.name === name)) throw new RepoAdminError(`「${name}」は既にあります`);
  if (local) {
    checkFolder(resolve(local.path));
    registeredProject((await loadUserConfig()).projects, local.projectName);
  }
  const entry: RepoRef = { name, role: patch.role?.trim() ?? "", readFirst: !!patch.readFirst, writable: !!patch.writable, map: cleanMap(patch.map ?? []) };
  await writeEntry(ws, name, entry);
  await ws.refreshProject();
  if (local) await setLocalRepoPath(ws, local.projectName, name, local.path);
  return entry;
}

export async function updateRepo(ws: Workspace, name: string, patch: RepoPatch): Promise<RepoRef> {
  const cur = ws.project.repos.find((r) => r.name === name);
  if (!cur) throw new RepoAdminError(`「${name}」はありません`);
  const next: RepoRef = {
    ...cur,
    ...(patch.role !== undefined ? { role: patch.role.trim() } : {}),
    ...(patch.readFirst !== undefined ? { readFirst: patch.readFirst } : {}),
    ...(patch.writable !== undefined ? { writable: patch.writable } : {}),
    ...(patch.map !== undefined ? { map: cleanMap(patch.map) } : {}),
  };
  await writeEntry(ws, name, next);
  await ws.refreshProject();
  return next;
}

/** 共有の定義を消す（ほかの人の Preflight でも読まなくなる。フォルダは消さない）。このマシンのパスも外す */
export async function removeRepo(ws: Workspace, projectName: string | undefined, name: string) {
  if (!ws.project.repos.some((r) => r.name === name)) throw new RepoAdminError(`「${name}」はありません`);
  await writeEntry(ws, name, null);
  if (projectName) await setLocalRepoPath(ws, projectName, name, null).catch(() => undefined);
  await ws.refreshProject();
}

/** このマシンのパスとして使えるか（フォルダであること。git でなくてよい） */
function checkFolder(path: string) {
  if (!existsSync(path)) throw new RepoAdminError(`パスがありません: ${path}`);
  if (!statSync(path).isDirectory()) throw new RepoAdminError(`フォルダではありません: ${path}`);
}

/** 個人設定に登録してあるプロジェクト（無ければ断る） */
function registeredProject(projects: Record<string, UserProject>, projectName: string | undefined): { projectName: string; project: UserProject } {
  if (!projectName) throw new RepoAdminError("このプロジェクトは個人設定に登録されていません。先に p3 project add <名前> <フォルダ> で登録してください");
  const project = projects[projectName];
  if (!project) throw new RepoAdminError(`プロジェクト「${projectName}」は個人設定に登録されていません`);
  return { projectName, project };
}

/**
 * このマシンのパスを登録する（null で外す）。フォルダであること（git でなくてよい）。共有の定義は変えない。
 * 相対パスは今の作業フォルダから絶対パスにして保存する（後で別の場所から動かしても、同じフォルダを指すように）
 */
export async function setLocalRepoPath(ws: Workspace, projectName: string | undefined, name: string, given: string | null) {
  const path = given === null ? null : resolve(given);
  if (path !== null) {
    if (!ws.project.repos.some((r) => r.name === name)) throw new RepoAdminError(`「${name}」は参照先にありません（先に共有の定義を足してください）`);
    checkFolder(path);
  }
  await updateUserConfig((doc, now) => {
    const { projectName: id, project: prev } = registeredProject(now.projects, projectName);
    const repos = { ...prev.repos };
    if (path === null) delete repos[name];
    else repos[name] = path;
    setProjectNode(doc, id, { dir: prev.dir, repos });
  });
  ws.setLocalRepo(name, path);
}

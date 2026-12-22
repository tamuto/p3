import { execFileSync } from "node:child_process";
import { slugify } from "@infodb/p3-shared/node/fsutil.ts";
import type { Workspace } from "./store/workspace.ts";
import { branchNameProblem, milestoneBranchName, milestonePatternProblem } from "../shared/branchRules.ts";
import type { RepoOutput, Request, Task, Workstream } from "../shared/types.ts";
import { repoTargetProblem, requestWorkstreams } from "../shared/workTarget.ts";

/** 作業先にできない（参照先に無い・参照だけ）。何も変えていない */
export class RepoTargetError extends Error {}

/** 作業先を確かめる（作業先にできなければ RepoTargetError） */
export function checkRepoTarget(ws: Workspace, repo: string | null | undefined) {
  const problem = repoTargetProblem(repo, ws.project);
  if (problem) throw new RepoTargetError(problem);
}

/** 要望のブランチ名（branchPattern。日本語のタイトルは slug にならないので、そのときは区切りごと落とす） */
export function branchName(ws: Workspace, requestId: string, title: string): string {
  const slug = slugify(title);
  return ws.project.branchPattern.replace("{id}", requestId).replace(slug ? "{slug}" : /[-_/]?\{slug\}/, slug);
}

/** フォルダの git の実体（共通の .git のディレクトリ）。git でなければ undefined */
function gitIdentity(path: string): string | undefined {
  try {
    return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

export interface WorkstreamPlan {
  /** 新しく割り当てる（参照先の名前 → ブランチと作業ツリー） */
  add: Record<string, Workstream>;
  /** git でない（書き込めるフォルダ）ので、ブランチを割り当てない */
  noGit: string[];
}

/**
 * 作業先の集まりに要るブランチの割当を決める（ファイルは変えない。git のブランチや作業ツリーも作らない）。
 *   - 既に割り当てたリポジトリは上書きしない
 *   - git でないフォルダはブランチなし（作業先は残る）
 *   - リポジトリの中のサブフォルダは、それを含む git のリポジトリを基準にする。別の名前の参照先が同じ git の実体を指し、
 *     どちらにも割り当てることになるなら、理由を添えて RepoTargetError（同じリポジトリに2本のブランチを作らせない）
 *   - このマシンのパスが無い参照先は確かめられないので、名前どおりに割り当てる（作業の前にパスを登録してもらう）
 */
export function planWorkstreams(ws: Workspace, requestId: string, repos: readonly string[]): WorkstreamPlan {
  const request = ws.requests.require(requestId);
  const existing = requestWorkstreams(request);
  const refs = new Map(ws.refs().map((r) => [r.name, r]));
  const identity = (name: string) => {
    const r = refs.get(name);
    return r?.status === "ok" && r.local ? gitIdentity(r.local) : undefined;
  };
  const plan: WorkstreamPlan = { add: {}, noGit: [] };
  const seen = new Map<string, string>();
  for (const [name] of Object.entries(existing)) {
    const id = identity(name);
    if (id) seen.set(id, name);
  }
  const branch = branchName(ws, requestId, request.title);
  for (const name of new Set(repos)) {
    if (existing[name]) continue;
    const ref = refs.get(name);
    if (ref?.status === "ok" && ref.local) {
      const id = identity(name);
      if (!id) {
        plan.noGit.push(name);
        continue;
      }
      const other = seen.get(id);
      if (other && other !== name) {
        throw new RepoTargetError(
          `作業先「${name}」と「${other}」は同じ git のリポジトリです。1つの要望で同じリポジトリに2本のブランチは割り当てません（作業先をどちらかにそろえてください）`,
        );
      }
      seen.set(id, name);
    }
    plan.add[name] = { branch };
  }
  return plan;
}

/** 割当を要望に書く（足すだけ。既存は消さない） */
export function workstreamPatch(ws: Workspace, requestId: string, plan: WorkstreamPlan): { workstreams?: Record<string, Workstream> } {
  const request = ws.requests.require(requestId);
  return Object.keys(plan.add).length ? { workstreams: { ...request.workstreams, ...plan.add } } : {};
}

/** 作業先を足したタスク（手で足した・作業先を変えた）に要る割当を書く */
export async function ensureWorkstreams(ws: Workspace, requestId: string, repos: (string | null | undefined)[], actor?: string) {
  const names = repos.filter((r): r is string => !!r);
  if (!names.length) return;
  const patch = workstreamPatch(ws, requestId, planWorkstreams(ws, requestId, names));
  if (Object.keys(patch).length) await ws.requests.update(requestId, patch, { actor });
}

/** タスクの作業先と、そのリポジトリのブランチ（CLI・画面に出す）。作業先なしは repo: null */
export function taskWork(ws: Workspace, t: Task): { repo: string | null; branch?: string; registered?: boolean } {
  const repo = t.repo ?? null;
  if (!repo) return { repo: null };
  const w = requestWorkstreams(ws.requests.require(t.request))[repo];
  const ref = ws.refs().find((r) => r.name === repo);
  return { repo, ...(w ? { branch: w.branch } : {}), registered: ref?.status === "ok" };
}

/** 要望の成果をどのブランチに集めるか（request show の JSON の integration。判定はここだけでする） */
export interface Integration {
  /** 基準ブランチの上書き。null なら、リポジトリごとのリモートの既定のブランチ（p3 は git に聞かない） */
  baseBranch: string | null;
  /** 要望のマイルストーン（ID と今の版。登録から消えていれば version は null）。無ければ null */
  milestone: { id: string; version: string | null } | null;
  /** マイルストーンブランチ。マイルストーンが無い・決まらないなら null */
  milestoneBranch: string | null;
  /** 参照先の名前 → 集約ブランチ（決まらなければ null）。今のタスク（状態は問わない）の作業先のうち、ブランチを割り当てたものだけ */
  branches: Record<string, string | null>;
  /** タスクの作業先のうち、ブランチの割り当てが無いもの（git でないフォルダか、まだ割り当てていない） */
  unassigned: string[];
  /** マイルストーンがあるのに集約ブランチが決まらない理由 */
  reason?: string;
}

/**
 * 集約ブランチ: マイルストーンがあればマイルストーンブランチ（どの作業先でも同じ名前）、無ければ作業先ごとの要望ブランチ。
 * マイルストーンがあるのに決まらないときは、基準ブランチや要望ブランチで代えずに null と理由を返す
 */
export function integrationOf(ws: Workspace, r: Request): Integration {
  const { baseBranch, milestoneBranchPattern: pattern, milestones } = ws.project;
  const streams = requestWorkstreams(r);
  // 割り当ては作業先を変えても残るので、集約先は今のタスクの作業先から選ぶ
  const used = new Set(ws.tasksOf(r.id).list().flatMap((t) => (t.repo ? [t.repo] : [])));
  const unassigned = [...used].filter((name) => !streams[name]);
  const to = (branch: (w: Workstream) => string | null) => Object.fromEntries(Object.entries(streams).flatMap(([name, w]) => (used.has(name) ? [[name, branch(w)]] : [])));
  if (!r.milestone) return { baseBranch, milestone: null, milestoneBranch: null, branches: to((w) => w.branch), unassigned };

  const m = milestones.find((x) => x.id === r.milestone);
  const name = m && pattern ? milestoneBranchName(pattern, m) : undefined;
  const reason = !m
    ? "要望のマイルストーンが登録にありません（p3 milestone ls で確かめ、p3 request set <要望ID> milestone=<版> で付け直す）"
    : name === undefined
      ? "マイルストーンブランチの形が決まっていません（p3 config set milestoneBranchPattern=<形>。{version} は版、{id} は ID）"
      : (milestonePatternProblem(pattern!) ?? branchNameProblem(name));
  const milestoneBranch = reason ? null : name!;
  return { baseBranch, milestone: { id: r.milestone, version: m?.version ?? null }, milestoneBranch, branches: to(() => milestoneBranch), unassigned, ...(reason ? { reason } : {}) };
}

/** 集約ブランチの行（request show の表の出力） */
export function formatIntegration(v: Integration): string[] {
  const names = Object.entries(v.branches);
  const target = v.reason ? `（決まりません）${v.reason}` : (v.milestoneBranch ?? (names.map(([n, b]) => `${n}: ${b}`).join("、") || "（ブランチを割り当てた作業先のタスクがありません）"));
  return [`  基準ブランチ  ${v.baseBranch ?? "（リポジトリごとのリモートの既定のブランチ）"}`, `  集約ブランチ  ${target}`];
}

/** CLI の --repo の値: none / 空 → null（作業先なし）、それ以外は名前 */
export const repoArg = (v: string | undefined): string | null | undefined => (v === undefined ? undefined : v === "" || v === "none" ? null : v);

/** --repo-output <名前>=<値> を読む（作業先にできる参照先だけ） */
export function parseRepoOutput(ws: Workspace, raw: string): RepoOutput {
  const eq = raw.indexOf("=");
  if (eq < 1 || !raw.slice(eq + 1).trim()) throw new RepoTargetError(`--repo-output は <参照先の名前>=<成果物> で: ${raw}`);
  const repo = raw.slice(0, eq).trim();
  checkRepoTarget(ws, repo);
  return { repo, output: raw.slice(eq + 1).trim() };
}

/** 成果物を足す（同じ組は重ねない） */
export const addRepoOutputs = (cur: readonly RepoOutput[], add: readonly RepoOutput[]): RepoOutput[] =>
  [...cur, ...add].filter((o, i, all) => all.findIndex((x) => x.repo === o.repo && x.output === o.output) === i);

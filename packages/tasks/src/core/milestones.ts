import { readFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import type { MilestoneNames } from "@infodb/p3-observer/shared/status.ts";
import { findMilestone, milestoneIdFor, milestoneLabel } from "../shared/milestoneOrder.ts";
import type { Milestone } from "../shared/types.ts";
import { normalizeProject } from "./store/normalize.ts";
import type { Workspace } from "./store/workspace.ts";

/**
 * 人が指した版とマイルストーンの ID の引き直し（CLI・API・画面の入口で使う）。保存・集計・内部のイベントは ID のまま扱う。
 * 規則は shared/milestoneOrder.ts（版だけで引く。改版の前の版では当たらない）
 */

/** 指した版のマイルストーンが無い（改版の前の版も含む）。何も書いていない */
export class UnknownMilestoneError extends Error {
  readonly code = "unknown_milestone";
  constructor(readonly version: string) {
    super(`マイルストーンがありません: ${version}（版は p3 milestone ls で確かめてください）`);
  }
}

/** 書くときの ID: 登録にある版だけ */
export function milestoneIdOf(ws: Workspace, version: string): string {
  const m = findMilestone(ws.project.milestones, version);
  if (!m) throw new UnknownMilestoneError(version);
  return m.id;
}

/** 記録を読むときの ID: 登録から消えたマイルストーンの記録も読める */
export function milestoneRecordId(ws: Workspace, version: string): string {
  const id = milestoneIdFor(ws.project.milestones, version);
  if (!id) throw new UnknownMilestoneError(version);
  return id;
}

/** ID の人向けの名前（版） */
export function milestoneName(ws: Workspace, id: string): string {
  return milestoneLabel(ws.project.milestones, id);
}

/** 観測（observer）に渡す引き直し。その時の project.yaml の並びで引く */
export function milestoneNames(ws: Workspace): MilestoneNames {
  return namesOf(() => ws.project.milestones);
}

/** tasks のデータを開かずに、データのフォルダの project.yaml のマイルストーンだけを読んで作る（p3 observer の CLI） */
export async function milestoneNamesAt(dataDir: string): Promise<MilestoneNames> {
  const text = await readFile(join(dataDir, "project.yaml"), "utf8").catch(() => "");
  const list = normalizeProject((YAML.parse(text) ?? {}) as Record<string, unknown>).milestones;
  return namesOf(() => list);
}

function namesOf(list: () => readonly Milestone[]): MilestoneNames {
  return { read: (v) => milestoneIdFor(list(), v), write: (v) => findMilestone(list(), v)?.id, label: (id) => milestoneLabel(list(), id) };
}

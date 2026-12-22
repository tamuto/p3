import type { ProjectConfig } from "./types.ts";

/**
 * ブランチの設定（project.yaml）の規則。CLI・API・画面のどこから保存しても同じものを当てる。
 *   - baseBranch: 基準ブランチの上書き。null なら、リポジトリごとのリモートの既定のブランチ（p3 は git に聞かない）
 *   - milestoneBranchPattern: マイルストーンブランチの名前の形。{version}（版。必須）と {id}（ID）を置き換える。無い・空なら既定の形
 */

export const DEFAULT_MILESTONE_BRANCH_PATTERN = "stage/{version}";

/** 使う形: 無い・null・空（空白だけ）なら既定の形。読むときと、保存するときの両方で当てる */
export const milestonePatternOf = (value: string | null | undefined): string => value?.trim() || DEFAULT_MILESTONE_BRANCH_PATTERN;

/** git のブランチ名として使えない理由（git check-ref-format の規則。使えれば undefined） */
export function branchNameProblem(name: string): string | undefined {
  // oxlint-disable-next-line no-control-regex -- 制御文字は git のブランチ名に使えない
  const bad = !name || name === "@" || name === "HEAD" || /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$/.test(name) || name.split("/").some((p) => p.startsWith(".") || p.endsWith(".lock"));
  return bad ? `「${name}」は git のブランチ名に使えません` : undefined;
}

/** マイルストーンブランチの名前（形の {version} と {id} を全部置き換える） */
export const milestoneBranchName = (pattern: string, m: { id: string; version: string }): string => pattern.replaceAll("{version}", m.version).replaceAll("{id}", m.id);

/** マイルストーンブランチの名前の形として使えない理由（使えれば undefined）。保存するときと、project.yaml から読んで使うときの両方で当てる */
export function milestonePatternProblem(pattern: string): string | undefined {
  // ブランチ名は人が指す版から作る（ID は p3 の中の識別子）
  if (!pattern.includes("{version}")) return "milestoneBranchPattern には {version} を含めてください";
  const sample = milestoneBranchName(pattern, { id: "x", version: "x" });
  const rest = /\{[^}]*\}/.exec(sample)?.[0];
  const problem = rest ? `${rest} は使えません（使えるのは {version} と {id}）` : branchNameProblem(sample);
  return problem && `milestoneBranchPattern: ${problem}`;
}

/** 保存できない値 */
export function branchRuleProblems(p: Pick<ProjectConfig, "baseBranch" | "milestoneBranchPattern">): string[] {
  const base = p.baseBranch === null ? undefined : branchNameProblem(p.baseBranch);
  const pattern = milestonePatternProblem(p.milestoneBranchPattern);
  return [...(base ? [`baseBranch: ${base}`] : []), ...(pattern ? [pattern] : [])];
}

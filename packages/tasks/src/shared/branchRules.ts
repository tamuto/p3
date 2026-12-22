import type { ProjectConfig } from "./types.ts";

/**
 * ブランチの設定（project.yaml）の規則。CLI・API・画面のどこから保存しても同じものを当てる。
 *   - baseBranch: 基準ブランチの上書き。null なら、リポジトリごとのリモートの既定のブランチ（p3 は git に聞かない）
 *   - milestoneBranchPattern: マイルストーンブランチの名前の形。{version}（版）と {id}（ID）を置き換える。null なら決めない
 */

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
  // どちらも無い形は、全部のマイルストーンが同じブランチになる
  if (!/\{(version|id)\}/.test(pattern)) return "milestoneBranchPattern には {version} か {id} を含めてください";
  const sample = milestoneBranchName(pattern, { id: "x", version: "x" });
  const rest = /\{[^}]*\}/.exec(sample)?.[0];
  const problem = rest ? `${rest} は使えません（使えるのは {version} と {id}）` : branchNameProblem(sample);
  return problem && `milestoneBranchPattern: ${problem}`;
}

/** 保存できない値 */
export function branchRuleProblems(p: Pick<ProjectConfig, "baseBranch" | "milestoneBranchPattern">): string[] {
  const base = p.baseBranch === null ? undefined : branchNameProblem(p.baseBranch);
  const pattern = p.milestoneBranchPattern === null ? undefined : milestonePatternProblem(p.milestoneBranchPattern);
  return [...(base ? [`baseBranch: ${base}`] : []), ...(pattern ? [pattern] : [])];
}

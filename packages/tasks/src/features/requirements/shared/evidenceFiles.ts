import { ATTACHMENT_FILE_LIMITS, FILE_FORMATS, type EvidenceFile, type FileFormat, type Task } from "../../../shared/types.ts";
import { CRITERION_ID_RE } from "./acceptance.ts";

/**
 * タスクの証拠のファイルの一覧の規則（読む・足す・外す）。原本の保存と形式の確かめは core/store/evidenceFiles.ts。
 * 一覧はタスクの frontmatter（evidenceFiles）に持ち、タスクのロックの中で今の値に当てる（件数と合計・基準の写しをそこで決める）
 */

export const EVIDENCE_FILE_KEYS = ["evidenceFiles"] as const;
export const EVIDENCE_FILE_ID = /^E-\d{8}-\d{6}-[0-9a-f]{4}$/;

/** 入力が規則に合わない（何も書いていない）。CLI は使い方の誤り、API は 400 */
export class EvidenceFileError extends Error {
  readonly code = "evidence_file_invalid";
}

/** 足す（原本は置いた後。基準の文はここで今の基準から写す）・外す */
export type EvidenceFileOp = { op: "add"; file: Omit<EvidenceFile, "criterionText"> } | { op: "rm"; id: string };

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const iso = (v: unknown): string | undefined => (v instanceof Date ? v.toISOString() : str(v));

/** frontmatter の値を読む。読めない項目は除いて problems に理由を足す（ファイルは書き換えない） */
export function readEvidenceFiles(d: Record<string, unknown>): Pick<Task, "evidenceFiles" | "evidenceFileProblems"> {
  const v = d.evidenceFiles;
  if (v === undefined || v === null) return {};
  if (!Array.isArray(v)) return { evidenceFiles: [], evidenceFileProblems: ["evidenceFiles が並びになっていません"] };
  const files: EvidenceFile[] = [];
  const problems: string[] = [];
  for (const [i, raw] of (v as unknown[]).entries()) {
    const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const id = str(o.id) ?? "";
    const at = `証拠のファイル ${i + 1} 件目${id ? `（${id}）` : ""}`;
    const bytes = Number(o.bytes);
    if (!EVIDENCE_FILE_ID.test(id)) problems.push(`${at} の id が読めません`);
    else if (files.some((f) => f.id === id)) problems.push(`証拠のファイルの id が重複しています: ${id}`);
    else if (!str(o.name)) problems.push(`${at} の name が空です`);
    else if (typeof o.format !== "string" || !(o.format in FILE_FORMATS)) problems.push(`${at} の format が読めません`);
    else if (!Number.isInteger(bytes) || bytes < 0) problems.push(`${at} の bytes が読めません`);
    else if (o.criterionId !== undefined && !CRITERION_ID_RE.test(String(o.criterionId))) problems.push(`${at} の criterionId が読めません`);
    else if (!iso(o.createdAt)) problems.push(`${at} の createdAt が読めません`);
    else {
      const w = Number(o.width);
      const h = Number(o.height);
      files.push({
        id,
        name: str(o.name)!,
        format: o.format as FileFormat,
        bytes,
        ...(str(o.description) ? { description: str(o.description) } : {}),
        ...(o.criterionId !== undefined ? { criterionId: String(o.criterionId), criterionText: str(o.criterionText) ?? "" } : {}),
        ...(Number.isInteger(w) && w > 0 && Number.isInteger(h) && h > 0 ? { width: w, height: h } : {}),
        createdAt: iso(o.createdAt)!,
        ...(str(o.createdBy) ? { createdBy: str(o.createdBy) } : {}),
      });
    }
  }
  return { evidenceFiles: files, ...(problems.length ? { evidenceFileProblems: problems } : {}) };
}

/**
 * 今のタスクに操作を当てた一覧（空なら undefined。frontmatter から項目を消す）。規則に合わなければ EvidenceFileError で、何も変えない:
 * 一覧が壊れている・基準 ID が今の基準に無い・件数か合計が上限を超える・外すファイルが無い
 */
export function applyEvidenceFileOps(task: Pick<Task, "ref" | "evidenceFiles" | "evidenceFileProblems" | "acceptanceCriteria">, ops: readonly EvidenceFileOp[]): EvidenceFile[] | undefined {
  if (task.evidenceFileProblems?.length) {
    throw new EvidenceFileError(`${task.ref} の証拠のファイルの一覧（evidenceFiles）が読めないため変えられません。タスクのファイルを直してください: ${task.evidenceFileProblems.join(" / ")}`);
  }
  let list = [...(task.evidenceFiles ?? [])];
  for (const op of ops) {
    if (op.op === "rm") {
      if (!list.some((f) => f.id === op.id)) throw new EvidenceFileError(`${task.ref} に証拠のファイル ${op.id} はありません`);
      list = list.filter((f) => f.id !== op.id);
      continue;
    }
    const { criterionId, ...file } = op.file;
    let criterion: Pick<EvidenceFile, "criterionId" | "criterionText"> = {};
    if (criterionId !== undefined) {
      const c = task.acceptanceCriteria?.find((x) => x.id === criterionId);
      if (!c) throw new EvidenceFileError(`${task.ref} に受け入れ基準 ${criterionId} はありません（${(task.acceptanceCriteria ?? []).map((x) => x.id).join(", ") || "基準なし"}）`);
      criterion = { criterionId, criterionText: c.text };
    }
    list.push({ ...file, ...criterion });
  }
  if (list.length > ATTACHMENT_FILE_LIMITS.count) throw new EvidenceFileError(`証拠のファイルは1つのタスクに ${ATTACHMENT_FILE_LIMITS.count} 件までです`);
  if (list.reduce((n, f) => n + f.bytes, 0) > ATTACHMENT_FILE_LIMITS.totalBytes) throw new EvidenceFileError(`証拠のファイルの合計が上限（${ATTACHMENT_FILE_LIMITS.totalBytes} バイト）を超えます`);
  return list.length ? list : undefined;
}

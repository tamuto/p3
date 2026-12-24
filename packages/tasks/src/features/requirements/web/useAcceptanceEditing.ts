import { useEffect, useState } from "react";
import type { Task } from "../../../shared/types.ts";
import { api, failureOf } from "../../../web/lib/api.ts";
import { type AcceptanceCriterion, type AcceptanceEvidence, type AcceptanceOp, type AcceptanceResult, acceptanceStatus, basisMismatch, criteriaEditOps } from "../shared/acceptance.ts";
import { type BasisInput, basisInputOf, basisKey, basisMissing, basisOfInput } from "./basisInput.ts";
import { type CriterionRow, rowsEqual, rowsInvalid, rowsOf } from "./CriteriaRows.tsx";

type Editing =
  | { kind: "criteria"; baseRev: number; base: AcceptanceCriterion[]; rows: CriterionRow[] }
  | {
      kind: "evidence";
      id: string;
      baseRev: number;
      baseResult: AcceptanceResult | "";
      baseText: string;
      baseBasis: BasisInput;
      result: AcceptanceResult | "";
      text: string;
      basis: BasisInput;
    };

const basisTouched = (e: Extract<Editing, { kind: "evidence" }>) => basisKey(e.basis) !== basisKey(e.baseBasis) || e.result !== e.baseResult;
const editingDirty = (e: Editing | null) =>
  !!e && (e.kind === "criteria" ? !rowsEqual(e.rows, rowsOf(e.base)) : e.result !== e.baseResult || e.text !== e.baseText || basisKey(e.basis) !== basisKey(e.baseBasis));

/** 受け入れ基準と証拠の編集の状態: 編集は1つずつ。編集を始めたときの rev で保存し、競合しても入力を残す */
export function useAcceptanceEditing({ task, disabled, onSaved, onDirty }: { task: Task; disabled: boolean; onSaved: () => void; onDirty: (dirty: boolean) => void }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirty = editingDirty(editing);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  // 別のタスクに切り替わったら編集をやめる
  useEffect(() => {
    setEditing(null);
    setError(null);
    setConflict(false);
  }, [task.request, task.id]);

  const acc = acceptanceStatus(task);
  const locked = disabled || !!acc?.problems.length;
  // 保存できない入力（空の基準・本文の無い「満たした」・触れた根拠の欄の不足。根拠の無い証拠の本文だけは直せる）
  const invalid =
    !!editing &&
    (editing.kind === "criteria" ? rowsInvalid(editing.rows) : (editing.result === "met" && !editing.text.trim()) || (editing.result !== "" && basisTouched(editing) && !!basisMissing(editing.basis)));
  const external = !!editing && editing.baseRev !== task.rev;

  const start = (e: Editing) => {
    setEditing(e);
    setError(null);
    setConflict(false);
  };
  const cancel = () => {
    setEditing(null);
    setError(null);
    setConflict(false);
  };
  /** 他で変わった後、入力を残したまま今の内容に合わせる（基準の編集は今の基準と比べ直す） */
  const rebase = () => {
    setEditing((e) => e && (e.kind === "criteria" ? { ...e, baseRev: task.rev, base: task.acceptanceCriteria ?? [] } : { ...e, baseRev: task.rev }));
    setConflict(false);
    setError(null);
  };

  async function send(ops: AcceptanceOp[], baseRev: number) {
    if (!ops.length) return cancel();
    setBusy(true);
    try {
      await api.patchTask(`${task.request}/${task.id}`, { acceptance: ops, rev: baseRev });
      cancel();
      onSaved();
    } catch (e) {
      if (failureOf(e) === "rev_conflict") {
        setConflict(true);
        setError("保存する前に他で更新されました。入力は残してあります。最新の内容を確かめてから「最新に合わせる」で保存し直せます");
      } else setError(`保存できませんでした: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!editing) return;
    if (editing.kind === "criteria") {
      if (rowsInvalid(editing.rows)) return setError("空の項目があります。文を書くか削除してください");
      return send(criteriaEditOps({ ...task, acceptanceCriteria: editing.base }, editing.rows), editing.baseRev);
    }
    if (editing.result === "") return send([{ op: "unrecord", id: editing.id }], editing.baseRev);
    // 根拠に触れていなければ送らない（古い証拠を開いて本文だけ直しても、根拠を足したことにしない。サーバが前の根拠を引き継ぐ）
    const touched = basisTouched(editing);
    const basis = basisOfInput(editing.basis);
    if (touched && basisMismatch(editing.result, basis)) return setError(basisMismatch(editing.result, basis)!);
    return send([{ op: "record", id: editing.id, result: editing.result, evidence: editing.text, ...(touched ? { basis } : {}) }], editing.baseRev);
  }

  const editCriteria = () => start({ kind: "criteria", baseRev: task.rev, base: task.acceptanceCriteria ?? [], rows: rowsOf(task.acceptanceCriteria) });
  const editEvidence = (id: string, e?: AcceptanceEvidence) =>
    start({
      kind: "evidence",
      id,
      baseRev: task.rev,
      baseResult: e?.result ?? "",
      baseText: e?.evidence ?? "",
      baseBasis: basisInputOf(e),
      result: e?.result ?? "met",
      text: e?.evidence ?? "",
      basis: basisInputOf(e),
    });

  return { editing, setEditing, error, conflict, busy, dirty, acc, locked, invalid, external, cancel, rebase, send, save, editCriteria, editEvidence };
}

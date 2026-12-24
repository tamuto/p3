import { Empty, Alert, Button, Field, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import type { Task } from "../../../shared/types.ts";
import { ACCEPTANCE_RESULT_LABEL, ACCEPTANCE_RESULTS, type AcceptanceResult, acceptanceStatus } from "../shared/acceptance.ts";
import { BasisEditor } from "./BasisEditor.tsx";
import { kindForResult } from "./basisInput.ts";
import { CriteriaRowsEditor } from "./CriteriaRows.tsx";
import { CriterionItem, metSummary, Problems, shortfallSummary } from "./EvidenceView.tsx";
import { useAcceptanceEditing } from "./useAcceptanceEditing.ts";

export { CriteriaRowsEditor, type CriterionRow, rowsEqual, rowsInvalid, rowsOf } from "./CriteriaRows.tsx";
export { metSummary, shortfallSummary } from "./EvidenceView.tsx";

/**
 * 受け入れ基準と証拠の部品（shared/acceptance.ts の規則を使う）。
 *   - CriteriaRowsEditor: 基準の並びの編集（追加・文の変更・削除・並べ替え）。タスク案・タスクの追加・タスク詳細で使う
 *   - AcceptanceView: 基準と証拠・不足を読むだけ（アーカイブの詳細）
 *   - AcceptancePanel: タスク詳細の基準と証拠（読む・基準を直す・証拠を残す）。保存は編集を始めたときの rev で送る
 */

/** 基準と証拠・不足を読むだけ（アーカイブの詳細） */
export function AcceptanceView({ task }: { task: Task }) {
  const acc = acceptanceStatus(task);
  if (!acc) return <Empty plain>受け入れ基準なし</Empty>;
  return (
    <div className="space-y-2">
      <p className="text-base text-fg-4">証拠は作業した側の申告です（{metSummary(acc)}）</p>
      <Problems acc={acc} />
      <ul className="space-y-2">
        {acc.items.map((i) => (
          <CriterionItem key={i.id} {...i} staleFrom={i.state === "stale" ? i.evidence?.criterionText : undefined} />
        ))}
        {acc.orphans.map((e) => (
          <CriterionItem key={`orphan-${e.criterionId}`} id={e.criterionId} text={`（基準は消されています）${e.criterionText}`} state={e.result} evidence={e} />
        ))}
      </ul>
      {acc.shortfalls.length > 0 && <Alert tone="warn" live="off">{shortfallSummary(acc)}</Alert>}
    </div>
  );
}

/**
 * タスク詳細の受け入れ基準と証拠。基準の編集と証拠の編集はどちらか1つずつ（保存・取消）。保存は編集を始めたときの rev で送り、
 * 他で変わっていれば入力を残したまま知らせる（「最新に合わせる」で今の rev から保存し直せる）。取り直しで入力は消さない
 */
export function AcceptancePanel({
  task,
  disabled,
  onSaved,
  onDirty,
}: {
  task: Task;
  disabled: boolean;
  /** 保存した */
  onSaved: () => void;
  onDirty: (dirty: boolean) => void;
}) {
  const { editing, setEditing, error, conflict, busy, dirty, acc, locked, invalid, external, cancel, rebase, send, save, editCriteria, editEvidence } = useAcceptanceEditing({ task, disabled, onSaved, onDirty });

  const notice = editing && (
    <>
      {external && !conflict && <Alert tone="warn" live="status">編集中に他で更新されました（rev {task.rev}）。このまま保存すると競合になります。</Alert>}
      {error && (
        <Alert className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 break-words">{error}</span>
          {conflict && (
            <Button className="text-base" onClick={rebase}>
              最新に合わせる
            </Button>
          )}
        </Alert>
      )}
    </>
  );

  const actions = (label: string) => (
    <div className="flex flex-wrap gap-2">
      <Button variant="primary" disabled={busy || !dirty || conflict || invalid} onClick={() => void save()}>
        {busy ? "保存中…" : label}
      </Button>
      <Button disabled={busy} onClick={cancel}>
        取消
      </Button>
    </div>
  );

  if (editing?.kind === "criteria") {
    return (
      <div className="space-y-3">
        <p className="text-base text-fg-4">基準の文を変えると、その基準の証拠は「再確認が必要」になります。</p>
        <CriteriaRowsEditor rows={editing.rows} disabled={busy} idPrefix={`task-${task.id}`} onChange={(rows) => setEditing({ ...editing, rows })} />
        {notice}
        {actions("基準を保存")}
      </div>
    );
  }

  const evidenceEditor = (id: string) =>
    editing?.kind === "evidence" && editing.id === id ? (
      <div className="space-y-2 rounded-md bg-surface p-2 ring-1 ring-line">
        <Field label="作業した側の結果">
          <select
            className={inputCls}
            value={editing.result}
            disabled={busy}
            onChange={(e) => {
              const result = e.target.value as AcceptanceResult | "";
              setEditing({ ...editing, result, basis: { ...editing.basis, kind: kindForResult(result, editing.basis.kind) } });
            }}
          >
            {ACCEPTANCE_RESULTS.map((r) => (
              <option key={r} value={r}>
                {ACCEPTANCE_RESULT_LABEL[r]}
              </option>
            ))}
            {editing.baseResult !== "" && <option value="">証拠を消す</option>}
          </select>
        </Field>
        {editing.result !== "" && (
          <Field
            label={editing.result === "met" ? "証拠（必須）" : "証拠・満たせなかった／確かめていない理由"}
            hint="実行したコマンドと結果・確かめた内容・成果物の場所を書きます。確かめていなければそう書きます"
          >
            <textarea rows={4} className={`${inputCls} font-mono`} value={editing.text} disabled={busy} onChange={(e) => setEditing({ ...editing, text: e.target.value })} />
          </Field>
        )}
        {editing.result === "met" && !editing.text.trim() && <Alert live="off">満たしたときは証拠を書いてください</Alert>}
        {editing.result !== "" && <BasisEditor value={editing.basis} result={editing.result} disabled={busy} idPrefix={`basis-${task.id}-${id}`} onChange={(basis) => setEditing({ ...editing, basis })} />}
        {notice}
        {actions(editing.result === "" ? "証拠を消す" : "証拠を保存")}
      </div>
    ) : null;

  return (
    <div className="space-y-3">
      {acc ? (
        <p className="text-base text-fg-4">証拠と根拠は作業した側の申告です。人は要望を完了済にするときに内容を確かめます（{metSummary(acc)}）</p>
      ) : (
        <Empty plain>受け入れ基準なし</Empty>
      )}
      {acc && <Problems acc={acc} />}
      {acc && (
        <ul className="space-y-2">
          {acc.items.map((i) => (
            <CriterionItem key={i.id} {...i} staleFrom={i.state === "stale" ? i.evidence?.criterionText : undefined}>
              {evidenceEditor(i.id) ?? (
                <Button className="text-base" disabled={locked || !!editing} aria-label={`${i.id} の証拠を${i.evidence ? "編集" : "登録"}`} onClick={() => editEvidence(i.id, i.evidence)}>
                  {i.evidence ? "証拠を編集" : "証拠を登録"}
                </Button>
              )}
            </CriterionItem>
          ))}
          {acc.orphans.map((e) => (
            <CriterionItem key={`orphan-${e.criterionId}`} id={e.criterionId} text={`（基準は消されています）${e.criterionText}`} state={e.result} evidence={e}>
              <Button className="text-base" disabled={locked || !!editing} aria-label={`${e.criterionId} の証拠を消す`} onClick={() => void send([{ op: "unrecord", id: e.criterionId }], task.rev)}>
                証拠を消す
              </Button>
            </CriterionItem>
          ))}
        </ul>
      )}
      {!editing && error && <Alert live="off">{error}</Alert>}
      <Button className="text-base" disabled={locked || !!editing} onClick={editCriteria}>
        {task.acceptanceCriteria?.length ? "基準を編集" : "基準を足す"}
      </Button>
    </div>
  );
}

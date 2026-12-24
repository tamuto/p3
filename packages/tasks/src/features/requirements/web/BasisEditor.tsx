import { Alert, Field, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import { type AcceptanceResult, BASIS_LIMITS, EVIDENCE_BASIS_HINT, EVIDENCE_BASIS_KINDS, EVIDENCE_BASIS_LABEL, type EvidenceBasisKind } from "../shared/acceptance.ts";
import { type BasisInput, basisMissing } from "./basisInput.ts";

/**
 * 根拠の入力。種類は結果に合うものだけを選べる（未検証は未確認だけ、満たした・満たせなかったは読んで確認・検査結果あり）。
 * 検査結果ありは作業した側が記録した結果で、P3 は実行しない。AI のレビューはここからは動かさない
 */
export function BasisEditor({ value, result, disabled, idPrefix, onChange }: { value: BasisInput; result: AcceptanceResult; disabled: boolean; idPrefix: string; onChange: (b: BasisInput) => void }) {
  const kinds = EVIDENCE_BASIS_KINDS.filter((k) => (result === "unverified" ? k === "unverified" : k !== "unverified"));
  const set = (patch: Partial<BasisInput>) => onChange({ ...value, ...patch });
  const missing = basisMissing(value);
  const text = (key: "reference" | "command" | "result" | "target", label: string, hint: string, rows = 1) => (
    <Field label={label} hint={hint}>
      {rows > 1 ? (
        <textarea id={`${idPrefix}-${key}`} rows={rows} maxLength={BASIS_LIMITS[key]} className={`${inputCls} font-mono`} value={value[key]} disabled={disabled} onChange={(e) => set({ [key]: e.target.value })} />
      ) : (
        <input id={`${idPrefix}-${key}`} maxLength={BASIS_LIMITS[key]} className={`${inputCls} font-mono`} value={value[key]} disabled={disabled} onChange={(e) => set({ [key]: e.target.value })} />
      )}
    </Field>
  );
  return (
    <div className="space-y-2">
      <Field label="根拠の種類" hint={EVIDENCE_BASIS_HINT[value.kind]}>
        <select className={inputCls} value={value.kind} disabled={disabled || kinds.length < 2} onChange={(e) => set({ kind: e.target.value as EvidenceBasisKind })}>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {EVIDENCE_BASIS_LABEL[k]}
            </option>
          ))}
        </select>
      </Field>
      {value.kind === "read" && text("reference", "読んだもの（必須）", "読んだコード・資料・画面と、確かめた内容", 2)}
      {value.kind === "machine" && (
        <>
          {text("command", "検査のコマンド（必須）", "実行したコマンド")}
          {text("result", "検査の結果（必須）", "終了コードと結果。失敗もそのまま書きます", 2)}
          {text("target", "対象（必須）", "参照先とコミット（例: app:3f2a1c0）。未コミットならそう書きます")}
        </>
      )}
      {missing && <Alert live="off">{missing}</Alert>}
    </div>
  );
}

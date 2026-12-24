import { useEffect, useRef, useState } from "react";
import { Alert, Button, cx, Empty, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import type { AcceptanceCriterion } from "../shared/acceptance.ts";

/** 編集中の1行。id の無い行は新しい基準（保存するとサーバが振る） */
export interface CriterionRow {
  key: string;
  id?: string;
  text: string;
}

let rowSeq = 0;
const newRowKey = () => `new-${++rowSeq}`;

export const rowsOf = (c: readonly AcceptanceCriterion[] | undefined): CriterionRow[] => (c ?? []).map((x) => ({ key: x.id, id: x.id, text: x.text }));
export const rowsEqual = (a: readonly CriterionRow[], b: readonly CriterionRow[]) =>
  JSON.stringify(a.map((r) => [r.id ?? null, r.text])) === JSON.stringify(b.map((r) => [r.id ?? null, r.text]));
/** 空の行があるか（保存できない） */
export const rowsInvalid = (rows: readonly CriterionRow[]) => rows.some((r) => !r.text.trim());

/** 基準の並びの編集。キーボードで追加・移動・削除できる（足した行の欄へフォーカスを移す） */
export function CriteriaRowsEditor({ rows, onChange, disabled, idPrefix = "criterion" }: { rows: CriterionRow[]; onChange: (rows: CriterionRow[]) => void; disabled?: boolean; idPrefix?: string }) {
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLTextAreaElement>());
  useEffect(() => {
    if (focusKey) refs.current.get(focusKey)?.focus();
  }, [focusKey]);
  const name = (r: CriterionRow, i: number) => r.id ?? `新しい項目 ${i + 1}`;
  const move = (i: number, d: -1 | 1) => {
    const next = [...rows];
    [next[i], next[i + d]] = [next[i + d], next[i]];
    onChange(next);
    setFocusKey(next[i + d].key);
  };
  return (
    <div className="space-y-3">
      {rows.length === 0 && <Empty plain>受け入れ基準なし</Empty>}
      <ol className="space-y-3">
        {rows.map((r, i) => (
          <li key={r.key} className="space-y-1">
            <label htmlFor={`${idPrefix}-${r.key}`} className="font-mono text-sm text-fg-4">
              {r.id ?? "新規"}
            </label>
            <textarea
              id={`${idPrefix}-${r.key}`}
              ref={(el) => {
                if (el) refs.current.set(r.key, el);
                else refs.current.delete(r.key);
              }}
              rows={2}
              aria-label={`受け入れ基準 ${name(r, i)}`}
              className={cx(inputCls, !r.text.trim() && "ring-danger-solid")}
              value={r.text}
              disabled={disabled}
              onChange={(e) => onChange(rows.map((x) => (x.key === r.key ? { ...x, text: e.target.value } : x)))}
            />
            <div className="flex flex-wrap gap-2">
              <Button className="text-base" disabled={disabled || i === 0} aria-label={`${name(r, i)} を上へ`} onClick={() => move(i, -1)}>
                上へ
              </Button>
              <Button className="text-base" disabled={disabled || i === rows.length - 1} aria-label={`${name(r, i)} を下へ`} onClick={() => move(i, 1)}>
                下へ
              </Button>
              <Button
                type="button"
                className="text-base"
                disabled={disabled}
                aria-label={`${name(r, i)} を削除`}
                onClick={() => {
                  onChange(rows.filter((x) => x.key !== r.key));
                  setFocusKey(rows[i + 1]?.key ?? rows[i - 1]?.key ?? null);
                }}
              >
                削除
              </Button>
            </div>
          </li>
        ))}
      </ol>
      <Button
        type="button"
        className="text-base"
        disabled={disabled}
        onClick={() => {
          const key = newRowKey();
          onChange([...rows, { key, text: "" }]);
          setFocusKey(key);
        }}
      >
        項目を追加
      </Button>
      {rowsInvalid(rows) && <Alert live="off">空の項目があります。文を書くか削除してください</Alert>}
    </div>
  );
}

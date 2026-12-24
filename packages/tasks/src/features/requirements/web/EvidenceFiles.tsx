import { useRef, useState } from "react";
import { acceptOf, ATTACHMENT_FILE_LIMITS, EVIDENCE_FILE_FORMAT_LIST, FILE_FORMATS, formatBytes, type EvidenceFile, type Task } from "../../../shared/types.ts";
import { api } from "../../../web/lib/api.ts";
import { apiBase } from "../../../web/lib/scope.ts";
import { fmtTime } from "../../../web/lib/format.ts";
import { Empty, Alert, Badge, Button, buttonCls, FilePicker, ImageZoom, inputCls, PlainButton } from "@infodb/p3-shared/web/ui.tsx";

/**
 * タスクの証拠のファイル（スクリーンショット・ログ・PDF など。規則は shared/evidenceFiles.ts）。一覧・原本の取り出し・画像の拡大、
 * readOnly でなければ足す・外す。入力は失敗しても残す（選び直さずに再試行できる）。保存はすぐ（タスクの本文の下書きには触らない）
 */
export function EvidenceFilesPanel({ task, readOnly, disabled, onSaved }: { task: Task; readOnly?: boolean; disabled?: boolean; onSaved?: () => void | Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [criterionId, setCriterionId] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState<EvidenceFile | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [rid, tid] = task.ref.split("/");
  const url = (f: EvidenceFile) => `${apiBase()}/requests/${encodeURIComponent(rid)}/${readOnly ? "archived-tasks" : "tasks"}/${encodeURIComponent(tid)}/files/${encodeURIComponent(f.id)}`;
  const items = task.evidenceFiles ?? [];
  const criteria = task.acceptanceCriteria ?? [];
  const L = ATTACHMENT_FILE_LIMITS;

  async function run(key: string, fn: () => Promise<unknown>, fail: string, hint = "") {
    setBusy(key);
    setError(null);
    try {
      await fn();
      void onSaved?.();
      return true;
    } catch (e) {
      setError(`${fail}: ${(e as Error).message}${hint}`);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function add() {
    if (!file) return;
    if (await run("add", () => api.addTaskFile(task.ref, { file, description, criterionId }), "置けませんでした", "（入力は残しています。直してもう一度押してください）")) {
      setFile(null);
      setDescription("");
      if (picker.current) picker.current.value = "";
    }
  }

  /** 付けたときの基準と今の基準の違い */
  const criterionNote = (f: EvidenceFile) => {
    const now = criteria.find((c) => c.id === f.criterionId);
    return !now ? "（この基準は今はありません）" : now.text !== f.criterionText ? "（基準の文は付けた後に変わっています）" : "";
  };

  return (
    <div className="space-y-3">
      {!readOnly && (
        <p className="text-base text-fg-3">
          スクリーンショット・ログ・テスト結果・PDF などを置けます。完了の後も足せます（状態は変わりません）。PNG / JPEG / xlsx / テキスト（.txt .log .json .csv .md）/ PDF、
          {L.count} 件・合計 {formatBytes(L.totalBytes)} まで
        </p>
      )}
      {items.length ? (
        <ul className="divide-y divide-line-soft" aria-label="証拠のファイル">
          {items.map((f) => {
            const image = f.format === "png" || f.format === "jpeg";
            return (
              <li key={f.id} className="flex flex-wrap items-start gap-3 py-2">
                {image && (
                  <PlainButton className="h-20 w-28 shrink-0 overflow-hidden rounded bg-page ring-1 ring-line" onClick={() => setZoom(f)} aria-label={`${f.name} を拡大`}>
                    <img src={url(f)} alt={f.description ?? f.name} loading="lazy" className="h-full w-full object-contain" />
                  </PlainButton>
                )}
                {/* 狭い幅では操作を次の行へ送り、名前と説明の幅を残す */}
                <div className="min-w-48 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge>{FILE_FORMATS[f.format]}</Badge>
                    <span className="min-w-0 break-all font-medium">{f.name}</span>
                  </div>
                  {f.criterionId && (
                    <p className="break-words text-base">
                      <span className="font-mono">{f.criterionId}</span> {f.criterionText}
                      <span className="text-warn">{criterionNote(f)}</span>
                    </p>
                  )}
                  {f.description && <p className="break-words text-base text-fg-2">{f.description}</p>}
                  <p data-aux className="text-sm text-fg-4">{[formatBytes(f.bytes), fmtTime(f.createdAt), f.createdBy].filter(Boolean).join(" · ")}</p>
                </div>
                <span className="flex flex-wrap gap-2">
                  {image && <Button onClick={() => setZoom(f)}>拡大</Button>}
                  <a href={url(f)} className={buttonCls("secondary")} {...(image ? { target: "_blank", rel: "noreferrer" } : { download: f.name })}>
                    原本
                  </a>
                  {!readOnly && (
                    <Button
                      variant="secondary"
                      disabled={disabled || busy !== null}
                      onClick={() => window.confirm(`${f.name} を外しますか？（原本も消えます）`) && void run(f.id, () => api.removeTaskFile(task.ref, f.id), "外せませんでした")}
                    >
                      外す
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <Empty plain>{readOnly ? "ありません" : "まだありません"}</Empty>
      )}
      {task.evidenceFileProblems?.map((p) => (
        <Alert key={p} live="off">読めない一覧: {p}（タスクのファイルを直すまで足す・外すはできません）</Alert>
      ))}
      {!readOnly && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex w-full min-w-0 flex-col gap-1 text-base sm:w-auto">
            <span className="text-fg-4">ファイル</span>
            <FilePicker inputRef={picker} accept={acceptOf(EVIDENCE_FILE_FORMAT_LIST)} aria-label="証拠のファイルを選ぶ" disabled={busy === "add"} chosen={file?.name ?? ""} onChange={(e) => (setFile(e.target.files?.[0] ?? null), setError(null))} />
          </div>
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-base sm:max-w-xs">
            <span className="text-fg-4">受け入れ基準（任意）</span>
            <select className={inputCls} value={criterionId} disabled={busy === "add"} onChange={(e) => setCriterionId(e.target.value)}>
              <option value="">基準なし</option>
              {criteria.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id} {c.text.length > 40 ? `${c.text.slice(0, 40)}…` : c.text}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-base sm:max-w-xs">
            <span className="text-fg-4">説明（任意）</span>
            <input className={inputCls} value={description} disabled={busy === "add"} placeholder="例: 幅 375 の一覧" onChange={(e) => setDescription(e.target.value)} />
          </label>
          <Button variant="primary" disabled={!file || disabled || busy !== null} onClick={() => void add()}>
            {busy === "add" ? "置いています…" : "置く"}
          </Button>
        </div>
      )}
      {error && <Alert>{error}</Alert>}
      <ImageZoom image={zoom && { src: url(zoom), title: zoom.description ?? zoom.name }} onClose={() => setZoom(null)} aside={zoom?.criterionId && <Badge>{zoom.criterionId}</Badge>} />
    </div>
  );
}

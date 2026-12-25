import { useEffect, useRef, useState } from "react";
import type { Attachment } from "../../shared/types.ts";
import { api, type AttachmentList } from "../lib/api.ts";
import { latestOnly, STALE } from "../lib/latest.ts";
import { useServerEvents } from "../lib/live.ts";
import {
  ATTACH_ACCEPT,
  attachmentUrl,
  emptyAttachForm,
  formatBytes,
  formatLabel,
  setUnsentAttachments,
  submitAttach,
  unsentAttachments,
  type AttachForm,
  type checkPending,
  type PendingAttach,
} from "../lib/uiMaterials.ts";
import { Alert, Badge, Button, buttonCls, FilePicker, inputCls, Section } from "@infodb/p3-shared/web/ui.tsx";

/**
 * 要望の添付（次の Preflight に渡すもの）。画像・xlsx を足し・外し・原本を取る。
 * 入力は失敗しても残す（選び直さずに再試行できる）。ほかの欄（メモ・タスク案）の入力には触らない
 */
export function AttachmentsPanel({ requestId, tick }: { requestId: string; tick: number }) {
  const [list, setList] = useState<AttachmentList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<AttachForm>(emptyAttachForm);
  const [removing, setRemoving] = useState<string | null>(null);
  /** 作成時に添付できなかったもの */
  const [unsent, setUnsent] = useState<PendingAttach[]>(() => unsentAttachments(requestId));
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set());
  const fileInput = useRef<HTMLInputElement>(null);
  /** 保管先の今の一覧に当てる（付け直しの間に「やめる」を押した分を、画面の古い一覧で書き戻さない） */
  const updateUnsent = (change: (items: PendingAttach[]) => PendingAttach[]) => {
    const next = change(unsentAttachments(requestId));
    setUnsentAttachments(requestId, next);
    setUnsent(next);
  };
  const dropUnsent = (key: string) => updateUnsent((items) => items.filter((x) => x.key !== key));
  const latest = useRef(latestOnly());

  async function retry(p: PendingAttach) {
    setRetrying((s) => new Set(s).add(p.key));
    try {
      await api.addAttachment(requestId, { file: p.file, description: p.description, source: p.source });
      dropUnsent(p.key);
      reload();
    } catch (e) {
      updateUnsent((items) => items.map((x) => (x.key === p.key ? { ...x, error: (e as Error).message } : x)));
    } finally {
      setRetrying((s) => new Set([...s].filter((k) => k !== p.key)));
    }
  }

  const reload = () =>
    void latest.current.run(() => api.attachments(requestId)).then(
      (l) => l !== STALE && (setList(l), setLoadError(null)),
      (e: Error) => setLoadError(`添付の一覧を取れません: ${e.message}`),
    );
  useEffect(reload, [requestId, tick]);
  useServerEvents((e) => {
    if (e.type === "changed" && e.kind === "attachment" && e.request === requestId) reload();
  });

  async function send() {
    setForm((f) => ({ ...f, busy: true, error: null }));
    const next = await submitAttach(form, (f) => api.addAttachment(requestId, f));
    setForm(next);
    if (!next.error) {
      if (fileInput.current) fileInput.current.value = "";
      reload();
    }
  }

  async function remove(a: Attachment) {
    if (!window.confirm(`${a.name} を外しますか？（実行済みの Preflight に固定した資料は残ります）`)) return;
    setRemoving(a.id);
    try {
      await api.removeAttachment(requestId, a.id);
      reload();
    } catch (e) {
      setLoadError(`外せませんでした: ${(e as Error).message}`);
    } finally {
      setRemoving(null);
    }
  }

  const items = list?.items ?? [];
  return (
    <Section title={`添付（次の Preflight に渡す）${items.length ? ` ${items.length}` : ""}`}>
      <div className="space-y-3 rounded-lg bg-surface p-4 ring-1 ring-line">
        <p className="text-base text-fg-3">
          Preflight を始めるときに、その時点の添付を run に固定して Codex に渡します。実行済みの run の資料は変わりません。
          今の画面が要るときは、撮った画像を添付してください。PNG / JPEG / xlsx{list ? `（${list.limits.count} 件・合計 ${formatBytes(list.limits.totalBytes)} まで）` : ""}
        </p>
        {items.length > 0 && (
          <ul className="divide-y divide-line-soft">
            {items.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2 py-2">
                <Badge>{formatLabel(a)}</Badge>
                <span className="min-w-0 break-all font-medium">{a.name}</span>
                <span className="min-w-0 break-words text-base text-fg-4">
                  {[a.description, a.source && `出典: ${a.source}`, formatBytes(a.bytes), a.createdBy].filter(Boolean).join(" · ")}
                </span>
                <span className="ml-auto flex gap-2">
                  <a href={attachmentUrl(requestId, a.id)} className={buttonCls("secondary")} {...(a.format === "xlsx" ? { download: a.name } : { target: "_blank", rel: "noreferrer" })}>
                    原本
                  </a>
                  <Button variant="secondary" disabled={removing === a.id} onClick={() => void remove(a)}>
                    外す
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {unsent.length > 0 && (
          <Alert box tone="warn" className="space-y-2">
            <p className="font-medium">作成時に添付できなかったファイルがあります（要望は作成済みです）</p>
            <ul className="space-y-1.5">
              {unsent.map((p) => (
                <li key={p.key} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-all font-medium">{p.file.name}</span>
                  <span className="min-w-0 flex-1 break-words">{p.error?.replace(`${p.file.name}: `, "")}</span>
                  <span className="flex gap-2">
                    <Button disabled={retrying.has(p.key)} onClick={() => void retry(p)}>
                      {retrying.has(p.key) ? "添付中…" : "付け直す"}
                    </Button>
                    <Button variant="cancel" disabled={retrying.has(p.key)} onClick={() => dropUnsent(p.key)}>
                      やめる
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
            <p>この一覧はページを再読み込みすると消えます。そのときは下の欄から選び直してください</p>
          </Alert>
        )}
        {list?.invalid.map((i) => (
          <Alert key={i.id} live="off">読めない添付: {i.id}（{i.error}）</Alert>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex w-full min-w-0 flex-col gap-1 text-base sm:w-auto">
            <span className="text-fg-4">ファイル</span>
            <FilePicker
              inputRef={fileInput}
              accept={ATTACH_ACCEPT}
              aria-label="添付するファイルを選ぶ"
              disabled={form.busy}
              chosen={form.file?.name ?? ""}
              onChange={(e) => setForm((f) => ({ ...f, file: e.target.files?.[0] ?? null, error: null }))}
            />
          </div>
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-base sm:max-w-xs">
            <span className="text-fg-4">説明</span>
            <input className={inputCls} value={form.description} disabled={form.busy} placeholder="例: 今の一覧画面" onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
          </label>
          <label className="flex min-w-40 flex-1 flex-col gap-1 text-base sm:max-w-xs">
            <span className="text-fg-4">出典</span>
            <input className={inputCls} value={form.source} disabled={form.busy} placeholder="例: 本番の画面" onChange={(e) => setForm((f) => ({ ...f, source: e.target.value }))} />
          </label>
          <Button variant="primary" disabled={!form.file || form.busy} onClick={() => void send()}>
            {form.busy ? "添付中…" : "添付する"}
          </Button>
        </div>
        {form.error && <Alert>添付できませんでした: {form.error}（入力は残しています。直してもう一度押してください）</Alert>}
        {loadError && <Alert live="off">{loadError}</Alert>}
      </div>
    </Section>
  );
}

/**
 * 新しい要望の作成と同時に添付するファイル（作成の前に形式・大きさ・件数を知らせる。中身はサーバで確かめる）
 */
export function NewAttachments({
  items,
  onChange,
  check,
  disabled,
}: {
  items: PendingAttach[];
  onChange: (items: PendingAttach[]) => void;
  check: ReturnType<typeof checkPending>;
  disabled: boolean;
}) {
  const seq = useRef(0);
  const update = (key: string, patch: Partial<PendingAttach>) => onChange(items.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-base font-medium text-fg-2">添付（任意。PNG / JPEG / xlsx。今の画面のスクリーンショットや仕様書など。Preflight に渡します）</legend>
      {items.length > 0 && (
        <ul className="divide-y divide-line-soft rounded-lg bg-surface px-3 ring-1 ring-line">
          {items.map((p, i) => (
            <li key={p.key} className="space-y-2 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 break-all font-medium">{p.file.name}</span>
                <span className="text-base text-fg-4">{formatBytes(p.file.size)}</span>
                <Button variant="secondary" className="ml-auto" onClick={() => onChange(items.filter((x) => x.key !== p.key))}>
                  外す
                </Button>
              </div>
              {check.items[i] && <Alert live="off">{check.items[i]}</Alert>}
              <div className="flex flex-wrap gap-2">
                <input className={`${inputCls} min-w-0 flex-1`} aria-label={`${p.file.name} の説明`} placeholder="説明（例: 今の一覧画面）" value={p.description} onChange={(e) => update(p.key, { description: e.target.value })} />
                <input className={`${inputCls} min-w-0 flex-1`} aria-label={`${p.file.name} の出典`} placeholder="出典（例: 本番の画面）" value={p.source} onChange={(e) => update(p.key, { source: e.target.value })} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {check.total && <Alert live="off">{check.total}</Alert>}
      <FilePicker
        label={items.length ? "ファイルを追加" : "ファイルを選ぶ（複数可）"}
        multiple
        accept={ATTACH_ACCEPT}
        aria-label="添付するファイルを選ぶ"
        onChange={(e) => {
          const picked = [...(e.target.files ?? [])].map((file) => ({ key: `f${++seq.current}`, file, description: "", source: "" }));
          onChange([...items, ...picked]);
          e.target.value = "";
        }}
      />
    </fieldset>
  );
}

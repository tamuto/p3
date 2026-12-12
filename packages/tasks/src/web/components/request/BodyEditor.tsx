import { useState, type Dispatch, type SetStateAction } from "react";
import { type Request } from "../../../shared/types.ts";
import { Heading, Alert, Badge, Button, inputCls } from "@infodb/p3-shared/web/ui.tsx";
import { api, ApiError, failureOf } from "../../lib/api.ts";
import { warningText } from "../../lib/warnings.ts";
import { discardDraft, draftOf, editDraft, isDirty, sameBody, type Draft } from "../../lib/draft.ts";
import { bodySaveErrorText, excerpt } from "../../lib/requestEdit.ts";
import { NEW_REQUEST_HINT } from "../../../shared/preflightClosed.ts";
import { ExternalChange } from "./ExternalChange.tsx";

/** 要望の本文の表示と編集 */

/**
 * 要望の本文。「本文を編集」で入力欄にし、「本文を保存」で保存する（ぼかしただけでは保存しない）。どの状態でも編集でき、空にもできる。
 * 保存は編集を始めたときの rev で行い、外で変わっていれば競合として入力を残す。評価のあとで変えると、その評価からはタスク化できない
 */
export function BodyEditor({
  request,
  draft,
  setDraft,
  editing,
  setEditing,
  gone,
  running,
  hasRuns,
  closed,
  onSaved,
  onConflict,
}: {
  /** タスク化した後で再評価しない理由（あれば再評価の案内の代わりに新しい要望を案内する） */
  closed?: string;
  request: Request;
  draft: Draft<string>;
  setDraft: Dispatch<SetStateAction<Draft<string>>>;
  editing: boolean;
  setEditing: (v: boolean) => void;
  gone: boolean;
  running: boolean;
  hasRuns: boolean;
  onSaved: () => void;
  onConflict: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; warn?: boolean; text: string } | null>(null);
  const dirty = isDirty(draft, sameBody);
  const id = `request-body-${request.id}`;

  function open() {
    // 編集を始めるときは今の本文から
    setDraft((d) => (isDirty(d, sameBody) ? d : draftOf(request.body, request.rev)));
    setMessage(null);
    setEditing(true);
  }

  function cancel() {
    setDraft((d) => discardDraft(d));
    setMessage(null);
    setEditing(false);
  }

  async function save() {
    if (busy) return;
    if (gone) return setMessage({ error: true, text: bodySaveErrorText(new ApiError(404, "", null)) });
    if (!dirty) return cancel();
    setBusy(true);
    setMessage(null);
    try {
      const saved = await api.patchRequest(request.id, { body: draft.value, rev: draft.baseRev });
      setDraft(draftOf(saved.body, saved.rev));
      setEditing(false);
      // 回答を Preflight に渡さなくなった（answers_stale）などの警告は、保存できたときだけ添える
      const warning = warningText(saved);
      const text = closed
        ? `本文を保存しました。${closed}（${NEW_REQUEST_HINT}）`
        : hasRuns
          ? "本文を保存しました。今の内容で評価するには「もう一度 Preflight」を実行してください（既存のタスク・成果物・ステータスはそのまま残ります）"
          : "本文を保存しました。次の Preflight でこの内容を評価します";
      setMessage({ error: false, warn: !!warning, text: warning ? `${text}
${warning}` : text });
      onSaved();
    } catch (e) {
      setMessage({ error: true, text: bodySaveErrorText(e) });
      if (failureOf(e) === "rev_conflict") onConflict();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3 rounded-lg bg-surface p-4 ring-1 ring-line">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {editing ? (
          <label htmlFor={id} className="font-semibold">
            要望の本文
          </label>
        ) : (
          <Heading level={2}>要望の本文</Heading>
        )}
        {editing ? dirty && <Badge tone="amber">未保存</Badge> : <Button onClick={open}>本文を編集</Button>}
      </div>
      {editing ? (
        <>
          <textarea
            id={id}
            rows={8}
            className={inputCls}
            value={draft.value}
            readOnly={busy}
            onChange={(e) => setDraft((d) => editDraft(d, e.target.value))}
            onKeyDown={(e) => e.key === "Escape" && !dirty && cancel()}
          />
          <ExternalChange label="本文" draft={draft} eq={sameBody} show={(v) => excerpt(v)} onDiscard={() => (setDraft((d) => discardDraft(d)), setMessage(null))} />
          <ul className="list-disc space-y-0.5 pl-5 text-base text-fg-3">
            {closed ? (
              <li>
                {closed}。本文の修正は要望の記録として残ります。{NEW_REQUEST_HINT}。
              </li>
            ) : (
              <>
                <li>保存すると、この内容が次の Preflight の評価対象になります。</li>
                {running && <li>実行中の評価には、始めたときの内容が使われます。</li>}
                {hasRuns && <li>保存しても既存のタスク・成果物・ステータスは残ります。評価のあとで変えると、その評価からはタスク化できません（もう一度 Preflight）。</li>}
                {hasRuns && <li>再評価では保存済みのメモも渡します。</li>}
              </>
            )}
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" disabled={busy || gone} onClick={() => void save()}>
              {busy ? "保存中…" : "本文を保存"}
            </Button>
            <Button disabled={busy} onClick={cancel}>
              キャンセル
            </Button>
          </div>
        </>
      ) : (
        <p className="break-words whitespace-pre-wrap">{request.body.trim() ? request.body : <span className="text-fg-4">（本文なし）</span>}</p>
      )}
      {message && (
        <Alert tone={message.error ? "danger" : message.warn ? "warn" : "ok"} live={message.error ? "alert" : "status"}>
          {message.text}
        </Alert>
      )}
    </div>
  );
}


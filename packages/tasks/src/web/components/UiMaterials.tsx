import { useState } from "react";
import { FILE_FORMATS, type PreflightRun, type UiMaterial } from "../../shared/types.ts";
import { api, type RunInfo } from "../lib/api.ts";
import {
  draftAnchor,
  fixedAttachmentUrl,
  formatBytes,
  KIND_TONE,
  kindLabel,
  materialUrl,
  sortMaterials,
  uiStatusView,
} from "../lib/uiMaterials.ts";
import { Alert, Badge, Button, buttonCls, Empty, ImageZoom, PlainButton, Section } from "@infodb/p3-shared/web/ui.tsx";

/**
 * 画面資料（その run の ui/）。提案・現状（添付）・仕様書から を分けて見せ、対象のタスク案へ移れる。
 * 画像は 要望 / run / 資料 ID の URL で取る（その run に固定したものだけ）。
 * 描き直せる run（run.rerender.ok。描画に失敗した画面イメージがある）には「画面イメージを描き直す」を出す。終わったら onRerendered で
 * 描き直した run を渡し（判定・確認事項も変わる）、失敗しても onRerendered() で読み直す
 */
export function UiMaterialsPanel({ requestId, run, onRerendered }: { requestId: string; run: RunInfo; onRerendered?: (run?: RunInfo) => void }) {
  const view = uiStatusView(run);
  const items = sortMaterials(run.ui?.items ?? []);
  const [open, setOpen] = useState<UiMaterial | null>(null);
  const show = (m: UiMaterial) => setOpen(m);
  return (
    <Section title="画面資料" aside={<Badge tone={view.tone}>{view.label}</Badge>}>
      <div className="space-y-3">
        {view.message && <p className="break-words text-base text-fg-3">{view.message}</p>}
        {run.ui?.verdictAdjusted && <Alert tone="warn" live="off" box>必要な画面イメージが足りないので、判定を go から clarify にしました</Alert>}
        {onRerendered && <Rerender requestId={requestId} run={run} onDone={onRerendered} />}
        {items.length > 0 ? (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((m) => (
              <li key={m.id} className="flex min-w-0 flex-col overflow-hidden rounded-lg bg-surface ring-1 ring-line">
                <PlainButton className="block h-44 w-full overflow-hidden border-b border-line bg-page" onClick={() => show(m)} aria-label={`${m.title} を拡大`}>
                  <img src={materialUrl(requestId, run.id, m.id)} alt={m.title} loading="lazy" className="h-full w-full object-contain object-top" />
                </PlainButton>
                <div className="flex flex-1 flex-col gap-1.5 p-3 text-base">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={KIND_TONE[m.kind]}>{kindLabel(m.kind)}</Badge>
                    <span className="min-w-0 break-words font-medium">{m.title}</span>
                  </div>
                  <p className="text-fg-4">
                    {m.drafts.length > 0 && (
                      <>
                        対象{" "}
                        {m.drafts.map((k) => (
                          <a key={k} href={`#${draftAnchor(k)}`} className="mr-1 font-mono text-accent underline">
                            {k}
                          </a>
                        ))}
                        ·{" "}
                      </>
                    )}
                    {m.viewport ? `幅 ${m.viewport} · ` : ""}
                    {m.width}x{m.height} · {formatBytes(m.bytes)}
                  </p>
                  {m.source && <p className="break-words text-fg-4">出典: {m.source}</p>}
                  {m.assumptions.length > 0 && <p className="break-words text-fg-4">前提: {m.assumptions.join(" / ")}</p>}
                  {m.rendered && (
                    <Alert tone="warn" live="off">
                      P3 が原稿から描いた画像です（Codex は画像を見ていません。読めるかを確かめてください）
                      {m.rendered.clipped ? "。縦に長いので上から切っています" : ""}
                    </Alert>
                  )}
                  {m.kind === "proposal" && <p className="text-fg-4">提案のイメージです（今の画面ではありません）</p>}
                  <div className="mt-auto flex flex-wrap gap-2 pt-1">
                    <Button onClick={() => show(m)}>拡大</Button>
                    <a href={materialUrl(requestId, run.id, m.id)} target="_blank" rel="noreferrer" className={buttonCls("secondary")}>
                      画像を開く
                    </a>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          run.ui && run.ui.status !== "generating" && <Empty>画像はありません</Empty>
        )}
        {run.ui && run.ui.problems.length > 0 && (
          <details className="text-base">
            <summary className="cursor-pointer text-fg-4">取り込めなかった資料 {run.ui.problems.length} 件</summary>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 break-words text-fg-3">
              {run.ui.problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </details>
        )}
        <FixedAttachments requestId={requestId} run={run} />
      </div>
      <ImageZoom
        image={open && { src: materialUrl(requestId, run.id, open.id), title: open.title }}
        onClose={() => setOpen(null)}
        aside={open && <Badge tone={KIND_TONE[open.kind]}>{kindLabel(open.kind)}</Badge>}
      />
    </Section>
  );
}

/** 画面イメージの描き直し（描き直せる run だけ）。描いている間はボタンを押せない。結果（描けなかった理由）を出す */
function Rerender({ requestId, run, onDone }: { requestId: string; run: RunInfo; onDone: (run?: RunInfo) => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "warn" | "info"; text: string } | null>(null);
  const targets = run.rerender?.ok ? run.rerender.targets : [];
  if (!targets.length && !busy && !message) return null;
  const go = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api.rerenderUi(requestId, run.id);
      setMessage(
        r.failed.length
          ? { tone: "warn", text: `描けなかった画面イメージがあります: ${r.failed.map((f) => `${f.id}（${f.error}）`).join(" / ")}` }
          : { tone: "info", text: `${r.rendered.join(", ")} を描き直しました${r.restored ? "。判定を go に戻しました" : ""}` },
      );
      onDone(r.run);
    } catch (e) {
      setMessage({ tone: "warn", text: `描き直せません: ${(e as Error).message}` });
      onDone();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 rounded-md bg-page p-3 text-base">
      {targets.length > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void go()} disabled={busy} aria-busy={busy}>
            {busy ? "描き直しています…" : "画面イメージを描き直す"}
          </Button>
          <span className="text-fg-4">
            {busy ? "描画が終わるまでお待ちください（評価はやり直しません）" : `描けなかった ${targets.join(", ")} を、評価をやり直さずに描き直します`}
          </span>
        </div>
      )}
      {message && (
        <Alert tone={message.tone} live="status">
          {message.text}
        </Alert>
      )}
    </div>
  );
}

/** この run に固定した添付（後で添付を足し・消ししても変わらない） */
function FixedAttachments({ requestId, run }: { requestId: string; run: PreflightRun }) {
  const list = run.attachments ?? [];
  if (!list.length) return null;
  return (
    <div className="space-y-1 rounded-md bg-page p-3 text-base">
      <p className="font-medium">この run に固定した添付（Codex に渡したもの）</p>
      <ul className="space-y-1.5">
        {list.map((a) => {
          const x = a.extract;
          return (
            <li key={a.id} className="break-words">
              <span className="text-fg-4">{FILE_FORMATS[a.format]}</span> {a.name}
              {a.description ? ` — ${a.description}` : ""}{" "}
              <a href={fixedAttachmentUrl(requestId, run.id, a.id)} className="text-accent underline">
                原本
              </a>
              {a.format === "xlsx" && (
                <span className="block text-fg-4">
                  {!x
                    ? "まだ取り出していません"
                    : x.error
                      ? `中身を取り出せませんでした（未読）: ${x.error}`
                      : `シート ${x.sheets}・セル ${x.cells}・画像 ${x.images.length} を取り出しました`}
                  {x?.unknownCells ? ` · 値が保存されていない数式 ${x.unknownCells}（未確認）` : ""}
                  {x?.truncated.length ? ` · 打ち切り: ${x.truncated.join(" / ")}` : ""}
                  {x?.unsupported.length ? ` · 扱っていないもの（未確認）: ${x.unsupported.join(" / ")}` : ""}
                  {x?.text && (
                    <>
                      {" "}
                      <a href={fixedAttachmentUrl(requestId, run.id, a.id, true)} target="_blank" rel="noreferrer" className="text-accent underline">
                        取り出した内容
                      </a>
                    </>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

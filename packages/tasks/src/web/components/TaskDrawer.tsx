import { Alert, Badge, Heading, Button, Empty, Field, Id, inputCls, Loading, PlainButton, Section } from "@infodb/p3-shared/web/ui.tsx";
import { acceptanceStatus } from "../../features/requirements/shared/acceptance.ts";
import { AcceptancePanel, metSummary, shortfallSummary } from "../../features/requirements/web/Acceptance.tsx";
import { EvidenceFilesPanel } from "../../features/requirements/web/EvidenceFiles.tsx";
import { normalizeTaskId } from "../../shared/refs.ts";
import { relationRole, TASK_STATUSES, TASK_STATUS_LABEL, type TaskStatus } from "../../shared/types.ts";
import type { AppCtx } from "../lib/appCtx.ts";
import { fmtTime } from "../lib/format.ts";
import type { RequestData } from "../lib/requestData.tsx";
import { DrawerFrame } from "./DrawerFrame.tsx";
import { DoneMark } from "./Marks.tsx";
import { Outputs } from "./Outputs.tsx";
import { RepoOutputsEditor } from "./task/RepoOutputsEditor.tsx";
import { useTaskDetail } from "./task/useTaskDetail.ts";
import { WorkTarget } from "./task/WorkTarget.tsx";
import { TaskBlockPanel } from "./TaskBlock.tsx";

/**
 * タスク詳細（要望の画面に重ねる）。id は要望の中の ID（T003。T3 / 3 も可）。
 * 関係（依存・置き換え）は Preflight のタスク化が張るもので、ここでは見るだけ。
 * 要望とタスクの組ごとに作り直す（前のタスクの内容・入力・選んだファイルを持ち越さず、前のタスクの遅い保存・取得の結果も当てない）
 */
export function TaskDrawer({ ctx, data, id, onClose }: { ctx: AppCtx; data: RequestData; id: string; onClose: () => void }) {
  const ref = `${data.request.id}/${normalizeTaskId(id) ?? id}`;
  return <TaskDetail key={ref} ctx={ctx} data={data} id={ref} onClose={onClose} />;
}

function TaskDetail({ ctx, data, id, onClose }: { ctx: AppCtx; data: RequestData; id: string; onClose: () => void }) {
  const rid = data.request.id;
  const { task, draft, gone, msg, setMsg, loadError, saving, dirty, onAccDirty, onBlockDirty, load, afterOwnSave, archivedIds, set, discard, save } = useTaskDetail({ ctx, data, id });

  if (!task || !draft)
    return (
      <DrawerFrame title={<span id="task-drawer-title" className="font-mono text-base break-all text-fg-4">{id}</span>} onClose={onClose}>
        {gone ? (
          <Empty className="m-5">このタスクは見つかりません</Empty>
        ) : loadError ? (
          <div className="space-y-2 p-5">
            <Alert>タスクを読み込めませんでした: {loadError}</Alert>
            <Button variant="link" onClick={() => void load()}>
              もう一度読み込む
            </Button>
          </div>
        ) : (
          <div className="p-5"><Loading /></div>
        )}
      </DrawerFrame>
    );
  const fields = draft.value;
  const acc = acceptanceStatus(task);
  // 共有の参照先があるときだけ、作業先とリポジトリごとの成果物を扱う
  const multi = ctx.info.project.repos.length > 0;

  /** 同じ要望のタスクの題 */
  const title = (tid: string) => data.tasks.find((t) => t.id === tid)?.title ?? "";
  // 関係は同じ要望の中だけ: このタスクから（依存先・置き換える古い案）と、このタスクへ（依存元・置き換えた新しい案）
  const relations = [
    ...task.relations.map((r) => ({ key: `out-${r.type}-${r.target}`, role: relationRole(r.type, "out"), target: r.target })),
    ...data.tasks.flatMap((t) =>
      t.relations.filter((r) => r.target === task.id).map((r) => ({ key: `in-${r.type}-${t.id}`, role: relationRole(r.type, "in"), target: t.id })),
    ),
  ];
  const open = (ref: string) => ctx.open(ref);

  return (
    <DrawerFrame
      onClose={onClose}
      title={
        <>
          <Id id={task.id} />
          <span className="text-base text-fg-4">
            rev {task.rev} · {task.updatedBy ?? "?"}
          </span>
        </>
      }
      actions={
        <>
          {dirty && (
            <Button variant="cancel" disabled={saving} onClick={discard}>
              破棄
            </Button>
          )}
          <Button variant="primary" disabled={!dirty || gone || saving} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
        {gone && <Alert box className="rounded-none! px-5!">このタスクは見つかりません（外で削除・アーカイブされました）。保存はしません。入力は残っているので、必要なら写してから閉じてください。</Alert>}
        {dirty && draft.external && (
          <Alert tone="warn" live="status" box className="rounded-none! px-5!">編集中に他で更新されました（rev {draft.external.rev}）。このまま保存すると競合になります。入力を捨てて最新にするには「破棄」。</Alert>
        )}
        {loadError && <Alert tone="warn" live="off" box className="rounded-none! px-5!">最新の内容を読み込めませんでした（表示は前の内容のまま）: {loadError}</Alert>}
        {msg && <Alert tone="warn" live="off" box className="rounded-none! px-5!">{msg}</Alert>}
        <div className="flex-1 space-y-6 overflow-y-auto p-5">
          {/* 引き出しの題（h2）は読み上げ用。見た目の題は、その場で直せる入力欄 */}
          <Heading level={2} id="task-drawer-title" className="sr-only">{task.id} {task.title}</Heading>
          <input aria-label="題" className={`${inputCls} text-lg font-semibold`} value={fields.title} onChange={(e) => set("title", e.target.value)} />

          <TaskBlockPanel
            task={task}
            disabled={gone}
            onDirty={onBlockDirty}
            onSaved={() => {
              setMsg(null);
              void afterOwnSave();
              ctx.reload();
            }}
          />

          <div className="grid grid-cols-[1fr_2fr] items-end gap-3">
            <Field label="ステータス">
              <select className={inputCls} value={fields.status} onChange={(e) => set("status", e.target.value as TaskStatus)}>
                {TASK_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {TASK_STATUS_LABEL[s]}
                  </option>
                ))}
              </select>
            </Field>
            <dl className="grid grid-cols-3 gap-2 pb-1.5 text-base" title="ステータスを変えたときに p3 が記録する日時">
              <div>
                <dt className="text-fg-4">作成</dt>
                <dd>{fmtTime(task.createdAt)}</dd>
              </div>
              <div>
                <dt className="text-fg-4">作業中にした</dt>
                <dd>{fmtTime(task.startedAt) || "—"}</dd>
              </div>
              <div>
                <dt className="text-fg-4">完了にした</dt>
                <dd>{fmtTime(task.doneAt) || "—"}</dd>
              </div>
            </dl>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="ラベル (カンマ区切り)">
              <input className={inputCls} value={fields.labels} onChange={(e) => set("labels", e.target.value)} />
            </Field>
            <Field label="影響領域 areas (カンマ区切り)">
              <input className={`${inputCls} font-mono`} value={fields.areas} onChange={(e) => set("areas", e.target.value)} />
            </Field>
          </div>
          {task.doneAt && (
            <Alert tone="ok" live="off" box className="space-y-2 rounded-lg! px-4! py-2.5!">
              <p className="flex flex-wrap items-center gap-3">
                <DoneMark />
                <span className="min-w-0 flex-1">完了（{fmtTime(task.doneAt)}）。人の最終確認は要望を完了済にして行います</span>
              </p>
              {acc ? (
                <p className={acc.shortfalls.length ? "text-base text-warn-strong" : "text-base text-ok-strong"}>
                  受け入れ基準: {metSummary(acc)}。{shortfallSummary(acc)}
                </p>
              ) : (
                <Empty plain>受け入れ基準なし</Empty>
              )}
            </Alert>
          )}
          <Section level={3} title="受け入れ基準と作業した側の証拠">
            <AcceptancePanel
              task={task}
              disabled={gone}
              onDirty={onAccDirty}
              onSaved={() => {
                void afterOwnSave();
                ctx.reload();
              }}
            />
          </Section>

          <Section level={3} title={`証拠のファイル${task.evidenceFiles?.length ? ` ${task.evidenceFiles.length}` : ""}`}>
            <EvidenceFilesPanel task={task} disabled={gone} onSaved={afterOwnSave} />
          </Section>

          {multi && <WorkTarget ctx={ctx} data={data} task={task} disabled={gone} onSaved={afterOwnSave} onError={setMsg} />}
          <Section level={3} title="成果物">
            {task.outputs.length || task.repoOutputs?.length ? (
              // 保存済みのもの（URL はリンク。編集中の内容は下の欄で、保存するとここに出る）
              <Outputs outputs={task.outputs} repoOutputs={task.repoOutputs} />
            ) : (
              <Empty plain>まだありません</Empty>
            )}
            {multi && <RepoOutputsEditor ctx={ctx} task={task} disabled={gone} onSaved={afterOwnSave} onError={setMsg} />}
          </Section>
          <Field label="成果物を編集（1行に1つ。PR / MR の URL・文章・ドキュメントのパスを混ぜてよい。http(s) の URL はリンクになる）">
            <textarea rows={3} className={inputCls} value={fields.outputs} onChange={(e) => set("outputs", e.target.value)} />
          </Field>
          <Field label="本文 (Markdown)">
            <textarea rows={6} className={`${inputCls} font-mono`} value={fields.body} onChange={(e) => set("body", e.target.value)} />
          </Field>
          <Field label="変更の記録 (Markdown。完了したら: 何を変えたか・なぜ・入れた決まり・やめたもの)">
            <textarea
              rows={4}
              className={`${inputCls} font-mono`}
              value={fields.record}
              placeholder={task.status === "done" ? "まだ書かれていません" : "完了にするときに書きます"}
              onChange={(e) => set("record", e.target.value)}
            />
          </Field>

          <Section level={3} title="関係（Preflight のタスク化で張ったもの）">
            {relations.length === 0 ? (
              <Empty>関係はありません</Empty>
            ) : (
              <ul className="space-y-1">
                {relations.map((r) => {
                  const live = data.tasks.some((t) => t.id === r.target);
                  const archived = !live && !!archivedIds?.has(r.target);
                  return (
                    <li key={r.key} className="flex min-w-0 items-center gap-2">
                      <span className="w-14 shrink-0 text-base text-fg-4">{r.role}</span>
                      <Id id={r.target} onClick={() => (archived ? ctx.openArchived(`${rid}/${r.target}`) : open(`${rid}/${r.target}`))} />
                      {live ? (
                        <span className="min-w-0 truncate">{title(r.target)}</span>
                      ) : archived ? (
                        <PlainButton className="min-w-0 truncate text-base text-fg-4 hover:text-accent" onClick={() => ctx.openArchived(`${rid}/${r.target}`)}>
                          <Badge tone="violet">アーカイブ</Badge> 閲覧専用の詳細を開く
                        </PlainButton>
                      ) : (
                        <span className="min-w-0 truncate text-base text-fg-4">{archivedIds ? "（通常のタスクにもアーカイブにも見つかりません）" : "（通常のタスクにありません）"}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          <p className="font-mono text-sm text-fg-4">
            {ctx.info.dataDir}/requests/{rid}/tasks/{task.id}.md
          </p>
        </div>
    </DrawerFrame>
  );
}

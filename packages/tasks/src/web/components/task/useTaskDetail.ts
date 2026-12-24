import { useCallback, useEffect, useRef, useState } from "react";
import type { Task } from "../../../shared/types.ts";
import { api, failureOf } from "../../lib/api.ts";
import type { AppCtx } from "../../lib/appCtx.ts";
import { discardDraft, draftOf, editDraft, isDirty, savedDraft, shallowEqual, syncDraft, type Draft as DraftState } from "../../lib/draft.ts";
import { latestOnly, STALE } from "../../lib/latest.ts";
import type { RequestData } from "../../lib/requestData.tsx";
import { useUnsaved } from "../../lib/unsaved.ts";
import { warningText } from "../../lib/warnings.ts";

type Fields = Pick<Task, "title" | "status" | "body"> & { labels: string; areas: string; outputs: string; record: string };

const toDraft = (t: Task): Fields => ({
  title: t.title,
  status: t.status,
  body: t.body,
  labels: t.labels.join(", "),
  areas: t.areas.join(", "),
  outputs: t.outputs.join("\n"),
  record: t.record ?? "",
});

const split = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

/** タスク詳細の状態: 取得と下書きの照合・保存・未保存の印・アーカイブした関係の相手 */
export function useTaskDetail({ ctx, data, id }: { ctx: AppCtx; data: RequestData; id: string }) {
  const rid = data.request.id;
  const [task, setTask] = useState<Task>();
  // 入力は下書きで持つ（取り直しても編集中は上書きしない。保存は編集を始めたときの rev で。lib/draft.ts）
  const [draft, setDraft] = useState<DraftState<Fields>>();
  /** 外で削除・アーカイブされた（入力は残し、保存しない） */
  const [gone, setGone] = useState(false);
  /** 保存などの操作の知らせ（取り直しでは消さない） */
  const [msg, setMsg] = useState<string | null>(null);
  /** 取得の失敗（取れたら消す） */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const latest = useRef(latestOnly());
  const dirty = !!draft && isDirty(draft, shallowEqual);
  // 受け入れ基準・証拠の編集中（保存していない入力）
  const [accDirty, setAccDirty] = useState(false);
  const onAccDirty = useCallback((d: boolean) => setAccDirty(d), []);
  // 停止の入力中（保存していない入力）
  const [blockDirty, setBlockDirty] = useState(false);
  const onBlockDirty = useCallback((d: boolean) => setBlockDirty(d), []);
  useUnsaved(dirty || accDirty || blockDirty);

  /**
   * 取り直す。own: この画面での入力欄以外の操作（基準・作業先・成果物の保存）の後。入力欄の項目が編集を始めたときのままなら、自分で上げた rev に合わせる
   */
  const load = async (own = false) => {
    try {
      const r = await latest.current.run(() => api.task(id));
      if (r === STALE) return;
      setTask(r.task);
      setGone(false);
      setLoadError(null);
      const server = toDraft(r.task);
      setDraft((d) => {
        if (!d) return draftOf(server, r.task.rev);
        if (own && shallowEqual(d.base, server)) return { ...d, baseRev: r.task.rev, external: null };
        return syncDraft(d, server, r.task.rev, shallowEqual);
      });
    } catch (e) {
      if (failureOf(e) === "not_found") {
        setGone(true);
        setLoadError(null);
      } else setLoadError((e as Error).message);
    }
  };
  /** 入力欄以外の操作（基準・証拠・作業先・成果物・停止）を保存したあと。終わるまで、その操作は次を送らない */
  const afterOwnSave = async () => {
    data.reload();
    await load(true);
  };

  // 開いたとき・外部更新（編集中なら上書きせず知らせる）
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.tick]);

  // 関係の相手が通常のタスクに無ければ、アーカイブにあるかを確かめる（表示だけ。依存の完了扱い・着手の判断には使わない）
  const missingTargets = (task?.relations ?? []).map((r) => r.target).filter((t) => !data.tasks.some((x) => x.id === t));
  const missingKey = missingTargets.join(",");
  const [archivedIds, setArchivedIds] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (!missingKey) return setArchivedIds(null);
    let live = true;
    api.archivedTasks(rid).then(
      (l) => live && setArchivedIds(new Set(l.tasks.map((t) => t.id))),
      () => live && setArchivedIds(null),
    );
    return () => {
      live = false;
    };
  }, [rid, missingKey, ctx.tick]);

  const set = <K extends keyof Fields>(k: K, v: Fields[K]) => setDraft((d) => d && editDraft(d, { ...d.value, [k]: v }));
  /** 入力を捨てて最新にする */
  const discard = () => {
    setDraft((d) => d && discardDraft(d));
    setMsg(null);
    void load();
  };

  async function save() {
    if (gone) return setMsg("このタスクは見つからないので保存しません。入力は残してあります");
    if (!draft) return;
    const fields = draft.value;
    setSaving(true);
    try {
      const res = await api.patchTask(id, {
        ...fields,
        labels: split(fields.labels),
        areas: split(fields.areas),
        outputs: fields.outputs.split("\n").map((x) => x.trim()).filter(Boolean),
        record: fields.record.trim() || null,
        rev: draft.baseRev,
      });
      // 送っている間に書き足した分は残す
      setDraft((d) => d && savedDraft(d, fields, toDraft(res), res.rev));
      // 完了済の祖先の下に未完了ができたときなどは、保存したうえで知らせる
      const w = warningText(res);
      setMsg(w ? `警告: ${w}` : null);
      await load();
      data.reload();
      ctx.reload();
    } catch (e) {
      if (failureOf(e) === "rev_conflict") {
        setMsg("競合: 他で更新されています。入力は残してあります。「破棄」で最新を表示します。");
        void load();
      } else if (failureOf(e) === "not_found") setGone(true);
      else setMsg(`${(e as Error).message}（入力は残してあります）`);
    } finally {
      setSaving(false);
    }
  }

  return { task, draft, gone, msg, setMsg, loadError, saving, dirty, onAccDirty, onBlockDirty, load, afterOwnSave, archivedIds, set, discard, save };
}

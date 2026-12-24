import { useEffect, useState } from "react";
import { api, type ReviewDetailView } from "../../../web/lib/api.ts";
import { useAppData } from "../../../web/lib/appData.tsx";
import { useServerEvents } from "../../../web/lib/live.ts";
import { pollWhileVisible } from "../../../web/lib/preflightWatch.ts";
import { useLatestLoad, useLatestLoads } from "../../../web/lib/useLatestLoad.ts";
import type { ReviewListItem } from "../shared/milestoneReview.ts";

/** レビューの画面の状態: 一覧と実行ごとの詳細の取得、実行中の進み具合の読み直し、開始と取消 */
export function useMilestoneReview({ milestone, id, run, onSelectRun }: { milestone: string; id: string; run?: string; onSelectRun: (run: string | undefined) => void }) {
  const { tick } = useAppData();
  // 評価する内容（preview）だけを読めなくても、履歴と結果は出す
  const {
    value: list,
    error: loadError,
    reload: load,
  } = useLatestLoad(milestone, tick, async () => {
    const [preview, reviews] = await Promise.all([api.reviewPreview(milestone).catch(() => undefined), api.reviews(milestone)]);
    return { preview, items: reviews.items };
  });
  const preview = list?.preview;
  const items = list?.items;
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useServerEvents((e) => {
    if (e.type === "milestone-review" && e.milestone === id) void load();
  });

  const ok = (items ?? []).filter((x): x is Extract<ReviewListItem, { state: "ok" }> => x.state === "ok");
  const newest = ok[0];
  const lastDone = ok.find((x) => x.run.status === "completed");
  const shownId = run ?? lastDone?.run.id;
  const running = newest?.run.status === "running" ? newest : undefined;

  // 出す run の詳細（材料・結果）。run ごとに分け、出さなくなった run の応答は捨てる。
  // poll: 進み具合の読み直し（失敗しても、前に読めた内容を残す）
  const { entries, load: loadEntry, stop } = useLatestLoads<ReviewDetailView>();
  const keyOf = (id: string) => `${milestone}/${id}`;
  const stopDetail = (id: string) => stop(keyOf(id));
  const loadDetail = (id: string, poll = false) => loadEntry(keyOf(id), () => api.review(milestone, id), { keep: poll });
  const detailOf = (id: string): ReviewDetailView | undefined => {
    const e = entries[keyOf(id)];
    return e?.error ? { error: e.error.message } : e?.value;
  };
  // 実行中でない run は、選んだとき・状態が変わったときに1回
  const runningId = running?.run.id;
  // 実行中かは一覧で決まるので、一覧が届くまで待つ
  const still = !items || shownId === runningId ? undefined : shownId;
  useEffect(() => {
    if (!still) return;
    void loadDetail(still);
    return () => stopDetail(still);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [milestone, still, newest?.run.status, tick]);
  // 実行中の run は、見えている間だけ進み具合（ログ）を読み直す。最初の1回も一巡に含める（表示中と同じ run でも二重に取らない）
  useEffect(() => {
    if (!runningId) return;
    const p = pollWhileVisible({
      intervalMs: 1500,
      check: async () => {
        const d = await loadDetail(runningId, true);
        // 終わりの知らせを受け取れていなければ、一覧を読み直して実行中の表示を終える
        if (d && "run" in d && d.run.status !== "running") await load();
      },
    });
    return () => {
      p.stop();
      stopDetail(runningId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [milestone, runningId, tick]);

  async function start() {
    setBusy(true);
    setMsg(null);
    try {
      // 確かめた材料（品質基準を含む）の hash で始める（変わっていれば断られる）
      await api.startReview(milestone, preview?.hash);
      onSelectRun(undefined);
      // 実行中の表示を読み直してから押せるように戻す（開始の操作が再び押せる間を挟まない）
      await load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  async function cancel(id: string, acknowledgeStopped = false) {
    if (acknowledgeStopped && !window.confirm("実行しているプロセスが止まっていることを確かめましたか？ この実行の記録を中断にします（ほかの環境で動いているプロセスを止めるものではありません）")) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api.cancelReview(milestone, id, acknowledgeStopped);
      setMsg({ ok: true, text: r.requested ? "取消を頼みました（実行しているプロセスが止めます）" : acknowledgeStopped ? "中断にしました" : "取り消しました" });
      void load();
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const noUnits = !!preview && !preview.units.length;
  const shown = shownId ? detailOf(shownId) : undefined;
  const shownItem = ok.find((x) => x.run.id === shownId);
  const changed = !!preview && !!shownItem && shownItem.inputHash !== preview.hash;
  const runningDetail = running ? detailOf(running.run.id) : undefined;
  const owner = runningDetail && "run" in runningDetail ? runningDetail.owner : undefined;
  const ownerUnknown = owner?.state === "unknown";

  return { preview, items, loadError, load, msg, busy, ok, newest, lastDone, shownId, running, runningDetail, noUnits, shown, shownItem, changed, owner, ownerUnknown, start, cancel };
}

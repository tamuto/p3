import { useEffect, useRef, useState } from "react";
import { MILESTONE_GOAL_LIMITS, nextGoalId } from "../../../shared/milestoneGoals.ts";
import { compareMilestoneIds, milestoneRequiredProblems } from "../../../shared/milestoneOrder.ts";
import type { Milestone, MilestoneGoal } from "../../../shared/types.ts";
import { api, saveErrorText } from "../../lib/api.ts";
import { useAppCtx } from "../../lib/appCtx.ts";
import { useUnsaved } from "../../lib/unsaved.ts";
import { Empty, Alert, Button, cx, Disclosure, inputCls, PlainButton } from "@infodb/p3-shared/web/ui.tsx";

/** 編集中の1行。orig は取り込んだときの ID（足した行には無く、保存のときにサーバが振る）。使用中・ノートありの判定は orig で見る */
interface Row {
  key: number;
  orig?: string;
  m: Milestone;
}

let nextKey = 0;
const rowsOf = (ms: readonly Milestone[]): Row[] => ms.map((m) => ({ key: nextKey++, orig: m.id, m }));
/** 行の key を版の降順に（shared/milestoneOrder.ts） */
const orderOf = (rows: readonly Row[]): number[] => [...rows].sort((a, b) => compareMilestoneIds(a.m.version, b.m.version)).map((r) => r.key);
/** 取り込んだときにリリース済みだった行の key（「リリース済み」の欄に出す。編集の間は付け外ししても移さない） */
const releasedOf = (rows: readonly Row[]): ReadonlySet<number> => new Set(rows.filter((r) => r.m.done).map((r) => r.key));

/**
 * マイルストーンの追加・変更・削除とリリース済み（リリースノートの「マイルストーン」タブ）。保存は milestones だけを送る
 * （プロジェクトの基本は設定の画面が別に保存する）。人が書くのは版で、ID は見せない（足した行は ID なしで送り、サーバが振る）。
 * 版はいつでも変えられる（参照は ID なので、要望・ノート・レビューは付け替えない）。消す規則はサーバ（requestOps.ts の
 * checkMilestoneRemoval）のもので、画面は要望・ノートのある行の削除を止めて理由を出すだけ。
 *
 *   - 未リリースの行を並べ、取り込んだときにリリース済みだった行は「リリース済み（N件）」の閉じた欄にまとめる（開けば同じ行で編集・削除
 *     できる。閉じても入力は残る）。欄は取り込んだときに決め、編集の間に「リリース済み」を付け外ししても移さない（保存して取り込み直すと移る）
 *   - 行は取り込んだときに版の降順に並べ、編集の間は動かさない（版を書き換えても動かない。足した行は未リリースの最後）。保存する順
 *     （project.yaml）は行の元の順のままで、表示のために並べ替えない。保存して取り込み直すと降順に並べ直す
 *   - 外（CLI・ほかの画面・エディタ）で変わったら、編集中でなければ取り込む。編集中は入力を残して知らせ、読み直しを選べる
 *   - 版と名称は必須。空（空白だけ）の欄がある間は理由を出して保存できない（閉じた欄の行の分も、保存のボタンの下に出る）
 *   - 保存は編集を始めたときの版（milestonesVersion）を付けて送る。その後に外で変わっていればサーバが断り（409）、入力は残す
 *   - 行の「目的・予定機能」を開くと、目的（複数行）と予定している機能・目標を編集できる（リリース済みでも変えられる）。予定機能の
 *     ID（G1, G2, ...）は足したときに振り、並べ替え・文言の変更で振り直さない。保存は全項目を送る（空なら消す）
 *   - 保存してもノートの本文・要望・タスクは変えない
 */
export function MilestoneEditor({
  noteIds,
  reviewIds = new Set(),
  unknownNotes,
  onDirtyChange,
}: {
  noteIds: ReadonlySet<string>;
  /** レビューの履歴のあるマイルストーン（削除はできない） */
  reviewIds?: ReadonlySet<string>;
  unknownNotes: readonly string[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const ctx = useAppCtx();
  const saved = ctx.info.project.milestones;
  const savedVersion = ctx.info.milestonesVersion;
  const [rows, setRows] = useState<Row[]>(() => rowsOf(saved));
  const [order, setOrder] = useState<number[]>(() => orderOf(rows));
  const [released, setReleased] = useState<ReadonlySet<number>>(() => releasedOf(rows));
  /** 編集を始めたときのマイルストーン（編集中に外で変わったかを見る） */
  const [base, setBase] = useState<readonly Milestone[]>(saved);
  /** base の版（保存のときに送る） */
  const [baseVersion, setBaseVersion] = useState(savedVersion);
  /** 目的・予定機能を開いている行の key */
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set());
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const added = useRef<HTMLInputElement | null>(null);
  const focusAdded = useRef(false);

  /** 行を作り直すとき、開いていた行（元の ID で見る）を開いたままにする */
  const keepOpen = (next: readonly Row[]) => {
    const ids = new Set(rows.filter((r) => open.has(r.key)).map((r) => r.orig ?? r.m.id));
    setOpen(new Set(next.filter((r) => ids.has(r.m.id)).map((r) => r.key)));
  };
  const reset = () => {
    const r = rowsOf(saved);
    keepOpen(r);
    setRows(r);
    setOrder(orderOf(r));
    setReleased(releasedOf(r));
    setBase(saved);
    setBaseVersion(savedVersion);
    setDirty(false);
  };
  // 外で変わったら、編集中でなければ取り込む（保存の後もここで降順に並べ直す）
  useEffect(() => {
    if (dirty || JSON.stringify(saved) === JSON.stringify(base)) return;
    const r = rowsOf(saved);
    keepOpen(r);
    setRows(r);
    setOrder(orderOf(r));
    setReleased(releasedOf(r));
    setBase(saved);
    setBaseVersion(savedVersion);
    // keepOpen は今の行と開いている行を読むだけ（取り込みのきっかけにしない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, savedVersion, base, dirty]);
  const changedElsewhere = dirty && JSON.stringify(saved) !== JSON.stringify(base);

  useUnsaved(dirty);
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => {
    if (!focusAdded.current) return;
    focusAdded.current = false;
    added.current?.focus();
  }, [order]);

  const edit = (next: Row[]) => {
    setRows(next);
    setDirty(true);
    setMsg(null);
  };
  const update = (key: number, patch: Partial<Milestone>) => edit(rows.map((r) => (r.key === key ? { ...r, m: { ...r.m, ...patch } } : r)));
  const remove = (key: number) => {
    edit(rows.filter((r) => r.key !== key));
    setOrder(order.filter((k) => k !== key));
  };
  const toggle = (key: number) => setOpen((o) => (o.has(key) ? new Set([...o].filter((k) => k !== key)) : new Set([...o, key])));
  const add = () => {
    const key = nextKey++;
    edit([...rows, { key, m: { id: "", version: "", title: "" } }]);
    setOrder([...order, key]);
    focusAdded.current = true;
  };

  async function save() {
    setBusy(true);
    try {
      // 目的・予定機能も必ず送る（空は消す意味。キーを省くとサーバは今の値を残す）
      await api.saveProject({
        milestones: rows.map(({ orig, m: { id: _id, ...m } }) => ({ ...(orig ? { id: orig } : {}), ...m, purpose: m.purpose ?? "", goals: m.goals ?? [] })),
        milestonesVersion: baseVersion,
      });
      setDirty(false);
      setMsg({ ok: true, text: "保存しました" });
      ctx.reload();
    } catch (e) {
      // 入力は残す（直して保存し直せる）
      setMsg({ ok: false, text: saveErrorText(e) });
    } finally {
      setBusy(false);
    }
  }

  /** そのマイルストーンに入っている要望の数 */
  const inMilestone = (id: string) => ctx.requests.filter((p) => p.request.milestone === id).length;
  /** 消せない理由（要望が使っている・ノートがある・レビューの履歴がある）。版はいつでも変えられる */
  const lockOf = (r: Row): string | null => {
    if (r.orig === undefined) return null;
    const n = inMilestone(r.orig);
    if (n) return `要望 ${n} 件が使っているので、削除はできません（要望のマイルストーンを外してから）`;
    if (noteIds.has(r.orig)) return "リリースノートがあるので、削除はできません";
    if (reviewIds.has(r.orig)) return "レビューの履歴があるので、削除はできません";
    return null;
  };
  const byKey = new Map(rows.map((r) => [r.key, r]));
  /** 版か名称が空で保存できない理由（規則は shared/milestoneOrder.ts。ほかの規則はサーバが断る） */
  const missing = rows.flatMap((r) => milestoneRequiredProblems(r.m));
  const requiredMark = <span className="ml-1 text-base text-danger">必須</span>;
  /** 1行（未リリースとリリース済みの欄で同じ） */
  const rowOf = (key: number) => {
    const r = byKey.get(key);
    if (!r) return null;
    const lock = lockOf(r);
    const count = inMilestone(r.orig ?? r.m.id);
    const problems = milestoneRequiredProblems(r.m);
    return (
      <li key={key} className="flex flex-wrap items-end gap-2 border-b border-line-soft pb-3">
        <label className="flex flex-col">
          <span className="text-base">版{requiredMark}</span>
          <input
            ref={r.orig === undefined && key === order[order.length - 1] ? added : undefined}
            aria-label="版"
            required
            aria-invalid={!r.m.version.trim()}
            className={cx(inputCls, "mt-1 !w-32 font-mono", !r.m.version.trim() && "!border-danger")}
            value={r.m.version}
            placeholder="1.1.0"
            onChange={(e) => update(key, { version: e.target.value })}
          />
        </label>
        <label className="flex min-w-40 flex-1 flex-col">
          <span className="text-base">名称{requiredMark}</span>
          <input
            aria-label="名称"
            required
            aria-invalid={!r.m.title.trim()}
            className={cx(inputCls, "mt-1", !r.m.title.trim() && "!border-danger")}
            value={r.m.title}
            placeholder="名称"
            onChange={(e) => update(key, { title: e.target.value })}
          />
        </label>
        <input aria-label="期限" type="date" className={`${inputCls} !w-44 shrink-0`} value={r.m.due ?? ""} onChange={(e) => update(key, { due: e.target.value || undefined })} />
        <label className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <input type="checkbox" checked={!!r.m.done} onChange={(e) => update(key, { done: e.target.checked || undefined })} />
          リリース済み
        </label>
        <span className="w-16 shrink-0 text-right text-base text-fg-4">要望 {count}</span>
        <Button variant="danger" disabled={!!lock} title={lock ?? undefined} onClick={() => remove(key)}>
          削除
        </Button>
        {lock && <p className="w-full text-base text-fg-4">{lock}</p>}
        {problems.length > 0 && <p className="w-full text-base text-danger">{problems.join(" / ")}</p>}
        <div className="w-full">
          <PlainButton className="text-base text-fg-3 underline-offset-2 hover:underline" aria-expanded={open.has(key)} aria-controls={`ms-goals-${key}`} onClick={() => toggle(key)}>
            {open.has(key) ? "▾" : "▸"} 目的・予定機能
            <span className="ml-2 text-fg-4">{goalSummary(r.m)}</span>
          </PlainButton>
          {open.has(key) && (
            <GoalsEditor
              id={`ms-goals-${key}`}
              m={r.m}
              used={[...(base.find((b) => b.id === r.orig)?.goals ?? []), ...(r.m.goals ?? [])]}
              onChange={(patch) => update(key, patch)}
            />
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="min-w-0 space-y-4">
      <p className="text-fg-4">
        複数の要望をまとめてリリースする単位です。要望の概要でマイルストーンを選ぶと、進捗画面でまとめて表示されます。リリースが終わったら「リリース済み」に
        チェックを付けて保存します（ノートの本文や要望の状態は変わりません）。
      </p>
      {!rows.length && <p className="rounded-md bg-page p-3">マイルストーンがありません。「＋ マイルストーンを追加」で最初の1件を作れます。</p>}
      <ul className="space-y-3" aria-label="マイルストーンの一覧">
        {order.filter((key) => !released.has(key)).map(rowOf)}
      </ul>
      {order.some((key) => released.has(key)) && (
        <Disclosure summary={`リリース済み（${order.filter((key) => released.has(key)).length}件）`}>
          <ul className="space-y-3" aria-label="リリース済みのマイルストーンの一覧">
            {order.filter((key) => released.has(key)).map(rowOf)}
          </ul>
        </Disclosure>
      )}
      <Button onClick={add}>＋ マイルストーンを追加</Button>
      {unknownNotes.length > 0 && <Alert tone="warn" live="off">⚠ project.yaml に無いマイルストーンのノート: {unknownNotes.join(", ")}（「リリースノート」タブで読めます）</Alert>}
      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <Button variant="primary" disabled={!dirty || busy || missing.length > 0} onClick={() => void save()}>
          保存
        </Button>
        <Button variant="cancel" disabled={!dirty || busy} onClick={() => (reset(), setMsg(null))}>
          元に戻す
        </Button>
        {msg && <Alert tone={msg.ok ? "ok" : "danger"} live={msg.ok ? "status" : "alert"}>{msg.ok ? msg.text : `保存できませんでした: ${msg.text}`}</Alert>}
        {dirty && !msg && !changedElsewhere && <span className="text-fg-4">未保存の変更があります</span>}
        {dirty && missing.length > 0 && (
          <Alert tone="danger" live="status" className="w-full">
            保存できません: {missing.join(" / ")}
          </Alert>
        )}
      </div>
      {changedElsewhere && (
        <Alert tone="warn" live="status" box className="flex flex-wrap items-center gap-3 p-3!">
          編集中にマイルストーンが他で変わりました。このまま保存すると断られます（入力は残ります）。必要な入力を控えてから、最新を読み直してください。
          <Button variant="cancel" onClick={() => (reset(), setMsg(null))}>
            入力を捨てて最新を読み直す
          </Button>
        </Alert>
      )}
    </div>
  );
}

/** 閉じた行に出す、目的・予定機能の有無 */
function goalSummary(m: Milestone): string {
  const parts = [m.purpose ? "目的あり" : "目的なし", m.goals?.length ? `予定機能 ${m.goals.length} 件` : "予定機能なし"];
  return parts.join(" · ");
}

/**
 * 1つのマイルストーンの目的と予定している機能・目標の編集。used は ID を振るときに避ける ID（取り込んだときの予定機能と今の予定機能。
 * 消した直後に足しても同じ ID を使わない）
 */
function GoalsEditor({ id, m, used, onChange }: { id: string; m: Milestone; used: readonly MilestoneGoal[]; onChange: (patch: Partial<Milestone>) => void }) {
  const goals = m.goals ?? [];
  const setGoals = (next: MilestoneGoal[]) => onChange({ goals: next });
  const addRef = useRef<HTMLInputElement | null>(null);
  const focusAdded = useRef(false);
  useEffect(() => {
    if (!focusAdded.current) return;
    focusAdded.current = false;
    addRef.current?.focus();
  }, [goals.length]);
  const full = goals.length >= MILESTONE_GOAL_LIMITS.goals;
  return (
    <div id={id} className="mt-2 space-y-3 rounded-md bg-page p-3">
      <label className="block">
        <span className="text-base font-medium">目的</span>
        <textarea
          rows={4}
          className={cx(inputCls, "mt-1")}
          value={m.purpose ?? ""}
          maxLength={MILESTONE_GOAL_LIMITS.purpose}
          placeholder="このマイルストーンで目指すこと・解決したいこと"
          onChange={(e) => onChange({ purpose: e.target.value })}
        />
      </label>
      <div role="group" aria-label="予定している機能・目標">
        <p className="text-base font-medium">予定している機能・目標</p>
        {!goals.length && <Empty plain className="mt-1">まだありません。</Empty>}
        <div className="mt-1 space-y-2">
          {goals.map((g, i) => (
            <div key={g.id} className="flex items-center gap-2">
              <span className="w-10 shrink-0 font-mono text-sm text-fg-4">{g.id}</span>
              <input
                ref={i === goals.length - 1 ? addRef : undefined}
                aria-label={`予定機能 ${g.id}`}
                className={cx(inputCls, "!w-auto min-w-0 flex-1")}
                value={g.text}
                maxLength={MILESTONE_GOAL_LIMITS.goalText}
                onChange={(e) => setGoals(goals.map((x) => (x.id === g.id ? { ...x, text: e.target.value } : x)))}
              />
              <Button variant="danger" aria-label={`予定機能 ${g.id} を削除`} onClick={() => setGoals(goals.filter((x) => x.id !== g.id))}>
                削除
              </Button>
            </div>
          ))}
        </div>
        <Button
          className="mt-2"
          disabled={full}
          title={full ? `予定機能は ${MILESTONE_GOAL_LIMITS.goals} 件までです` : undefined}
          onClick={() => {
            focusAdded.current = true;
            setGoals([...goals, { id: nextGoalId(used), text: "" }]);
          }}
        >
          ＋ 予定機能を追加
        </Button>
      </div>
    </div>
  );
}

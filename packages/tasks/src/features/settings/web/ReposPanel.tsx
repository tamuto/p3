import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeMapEntry } from "../../../shared/repos.ts";
import { api, type RepoInfo } from "../../../web/lib/api.ts";
import { latestOnly, STALE } from "../../../web/lib/latest.ts";
import { Alert, Badge, Button, cx, Field, inputCls, Section } from "@infodb/p3-shared/web/ui.tsx";

const STATUS: Record<RepoInfo["status"], { label: string; tone: "emerald" | "amber" | "rose" }> = {
  ok: { label: "読める", tone: "emerald" },
  unregistered: { label: "このマシンのパスが未登録", tone: "amber" },
  missing: { label: "パスが無い", tone: "rose" },
  notdir: { label: "フォルダでない", tone: "rose" },
};

/**
 * 参照先（Preflight が読むリポジトリ・フォルダ。作業先にできるものはタスクの作業先になる）。
 *   共有の定義（名前・役割・最初に読む・作業先にできる・主なフォルダ）は project.yaml の repos に書く（チームで共有）
 *   このマシンのパスは個人設定に書く（このマシンのローカルの画面からだけ見せ・変える）
 * CLI の p3 repo と同じ操作（server/repoAdmin.ts）。
 */
export function ReposPanel({ tick, onChanged, onDirtyChange }: { tick: number; onChanged: () => void; onDirtyChange?: (dirty: boolean) => void }) {
  const [data, setData] = useState<{ local: boolean; registered: boolean; repos: RepoInfo[] }>();
  // 保存していない入力がある参照先（と「足す」の欄）。設定画面のタブの印に使う
  const [dirtyKeys, setDirtyKeys] = useState<ReadonlySet<string>>(new Set());
  const markDirty = useCallback((key: string, dirty: boolean) => {
    setDirtyKeys((prev) => {
      if (prev.has(key) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const anyDirty = [...dirtyKeys].some((k) => k === ADD_KEY || data?.repos.some((r) => r.name === k));
  useEffect(() => onDirtyChange?.(anyDirty), [anyDirty, onDirtyChange]);
  /** 一覧を取れなかった理由（取れたら消す）。操作の失敗は、操作した欄が持つ */
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(latestOnly());
  const load = () =>
    latest.current.run(() => api.repos()).then(
      (r) => r !== STALE && (setData(r), setError(null)),
      (e: Error) => setError(e.message),
    );
  useEffect(() => {
    void load();
  }, [tick]);

  /** 操作して読み直す。操作の失敗は投げる（呼んだ欄が知らせて、入力を残す） */
  const act: Act = async (f) => {
    await f();
    await load();
    onChanged();
  };

  return (
    <Section title="参照先（リポジトリ・フォルダ）">
      <p className="text-base text-fg-4">
        Preflight が読むリポジトリ・フォルダ。数と名前は自由で、git でなくてもよい。「作業先にできる」ものはタスクの作業先になる。
        名前・役割・主なフォルダはチームで共有し（project.yaml）、このマシンのパスは個人設定に置く（共有しない）。
      </p>
      {error && <Alert>参照先を読み込めませんでした: {error}</Alert>}
      {data && !data.local && <p className="text-base text-fg-4">このマシンのパスは、P3 を動かしているマシンの画面でだけ見られます。</p>}
      {data && data.local && !data.registered && <Alert tone="warn" live="off">このプロジェクトは個人設定に登録されていないので、このマシンのパスは登録できません（p3 project add）。</Alert>}
      <ul className="space-y-3">
        {data?.repos.map((r) => (
          <RepoCard key={r.name} repo={r} local={data.local && data.registered} act={act} onDirty={markDirty} />
        ))}
      </ul>
      {data && <AddRepo local={data.local && data.registered} act={act} onDirty={markDirty} />}
    </Section>
  );
}

type Act = (f: () => Promise<unknown>) => Promise<void>;
type OnDirty = (key: string, dirty: boolean) => void;
const ADD_KEY = "\0add";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** 1つの欄の操作。終わるまで次を送らず、失敗は次の操作まで出しておく */
function useOperation(act: Act) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await act(f);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function RepoCard({ repo, local, act, onDirty }: { repo: RepoInfo; local: boolean; act: Act; onDirty: OnDirty }) {
  const saved = { role: repo.role, readFirst: repo.readFirst, writable: repo.writable, map: repo.map };
  const [draft, setDraft] = useState(saved);
  const [path, setPath] = useState(repo.local ?? "");
  const [confirm, setConfirm] = useState(false);
  const { busy, error, run } = useOperation(act);
  // 取り直したら、共有の定義とこのマシンのパスを別々に見て、編集していない方だけ追従する。
  // 比べる相手は、前に取ったものか、保存・登録に送ったもの（送ったままなら、整えて保存された結果に合わせる）
  const base = useRef({ shared: saved, path: repo.local ?? "" });
  useEffect(() => {
    const next = { shared: { role: repo.role, readFirst: repo.readFirst, writable: repo.writable, map: repo.map }, path: repo.local ?? "" };
    const before = base.current;
    setDraft((d) => (same(d, before.shared) ? next.shared : d));
    setPath((p) => (p === before.path ? next.path : p));
    base.current = next;
  }, [repo]);
  const saveShared = () =>
    run(async () => {
      await api.updateRepo(repo.name, draft);
      base.current = { ...base.current, shared: draft };
    });
  const savePath = () =>
    run(async () => {
      await api.setRepoPath(repo.name, path.trim());
      base.current = { ...base.current, path };
    });
  const removePath = () =>
    run(async () => {
      await api.setRepoPath(repo.name, null);
      base.current = { ...base.current, path: "" };
      setPath((p) => (p === path ? "" : p));
    });
  const dirty = !same(draft, saved);
  const pathEdited = local && path !== (repo.local ?? "");
  useEffect(() => onDirty(repo.name, dirty || pathEdited), [onDirty, repo.name, dirty, pathEdited]);
  useEffect(() => () => onDirty(repo.name, false), [onDirty, repo.name]);
  const setMap = (i: number, patch: Partial<CodeMapEntry>) => setDraft((d) => ({ ...d, map: d.map.map((m, j) => (j === i ? { ...m, ...patch } : m)) }));
  const st = STATUS[repo.status];

  return (
    <li className="space-y-3 rounded-lg bg-surface p-4 ring-1 ring-line">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium break-all">{repo.name}</span>
        <span className="font-mono text-sm text-fg-4">/workspace/{repo.mount}</span>
        <Badge tone={st.tone}>{st.label}</Badge>
        <span className="ml-auto flex gap-2">
          {confirm ? (
            <>
              <span className="text-base text-danger">共有の定義を消します（ほかの人も読まなくなる。フォルダは消さない）</span>
              <Button variant="danger" disabled={busy} onClick={() => void run(() => api.removeRepo(repo.name))}>
                消す
              </Button>
              <Button variant="cancel" onClick={() => setConfirm(false)}>
                やめる
              </Button>
            </>
          ) : (
            <Button variant="danger" onClick={() => setConfirm(true)}>
              消す…
            </Button>
          )}
        </span>
      </div>
      <Field label="役割">
        <input className={inputCls} value={draft.role} placeholder="本体 / ドキュメント / 基盤 / 依存しているライブラリ" onChange={(e) => setDraft({ ...draft, role: e.target.value })} />
      </Field>
      <div className="flex flex-wrap gap-x-6 gap-y-2 text-base">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.readFirst} onChange={(e) => setDraft({ ...draft, readFirst: e.target.checked })} />
          最初に読む
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.writable} onChange={(e) => setDraft({ ...draft, writable: e.target.checked })} />
          作業先にできる
        </label>
      </div>
      <div className="space-y-2">
        <p className="text-base font-medium text-fg-2">
          主なフォルダ <span className="font-normal text-fg-4">— フォルダかファイル。「最初に読む」参照先のものは Preflight が評価の前に読み、ほかは案内。入口は任意（そのフォルダで最初に読むファイル）</span>
        </p>
        {draft.map.length > 0 && (
          <div className="hidden grid-cols-[repeat(3,minmax(0,1fr))_2.5rem] gap-2 text-base text-fg-4 sm:grid" aria-hidden>
            <span>フォルダ</span>
            <span>役割</span>
            <span>入口（任意）</span>
          </div>
        )}
        {draft.map.map((m, i) => (
          // 広い画面ではフォルダ・役割・入口を3等分する。狭い画面では縦に並べる
          <div key={i} className="grid grid-cols-[minmax(0,1fr)_2.5rem] gap-2 sm:grid-cols-[repeat(3,minmax(0,1fr))_2.5rem]">
            <input className={cx(inputCls, "font-mono max-sm:col-span-2")} aria-label="フォルダ" placeholder="src/server" value={m.path} onChange={(e) => setMap(i, { path: e.target.value })} />
            <input className={cx(inputCls, "max-sm:col-span-2")} aria-label="役割" placeholder="API とデータ" value={m.role} onChange={(e) => setMap(i, { role: e.target.value })} />
            <input className={cx(inputCls, "font-mono")} aria-label="入口" placeholder="src/server/app.ts" value={m.entry ?? ""} onChange={(e) => setMap(i, { entry: e.target.value || undefined })} />
            <Button variant="secondary" aria-label={`主なフォルダ ${m.path || "の行"} を外す`} onClick={() => setDraft({ ...draft, map: draft.map.filter((_, j) => j !== i) })}>
              ×
            </Button>
          </div>
        ))}
        <Button variant="secondary" onClick={() => setDraft({ ...draft, map: [...draft.map, { path: "", role: "" }] })}>
          ＋ フォルダを足す
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={!dirty || busy} onClick={() => void saveShared()}>
          保存
        </Button>
        <Button variant="cancel" disabled={!dirty || busy} onClick={() => setDraft(saved)}>
          元に戻す
        </Button>
        {dirty && <span className="text-base text-fg-4">未保存の変更があります</span>}
      </div>
      {local && (
        <div className="flex flex-wrap items-start gap-2 border-t border-line-soft pt-3">
          <div className="min-w-0 flex-1 basis-64">
            <Field label="このマシンのパス" hint="個人設定に置き、共有しない">
              <input className={cx(inputCls, "font-mono")} value={path} placeholder="/home/me/src/..." onChange={(e) => setPath(e.target.value)} />
            </Field>
          </div>
          <Button className="mt-6" disabled={busy || !path.trim() || path === repo.local} onClick={() => void savePath()}>
            登録
          </Button>
          {repo.local && (
            <Button variant="secondary" className="mt-6" disabled={busy} onClick={() => void removePath()}>
              外す
            </Button>
          )}
          {repo.reason && repo.status !== "ok" && <Alert live="off" className="w-full">{repo.reason}</Alert>}
        </div>
      )}
      {error && <Alert>{error}</Alert>}
    </li>
  );
}

function AddRepo({ local, act, onDirty }: { local: boolean; act: Act; onDirty: OnDirty }) {
  const empty = { name: "", role: "", readFirst: false, writable: false, path: "" };
  const [f, setF] = useState(empty);
  const typed = !same(f, empty);
  useEffect(() => onDirty(ADD_KEY, typed), [onDirty, typed]);
  const { busy, error, run } = useOperation(act);
  // 足せたら、一覧の読み直しを待たずに空にする
  const add = () =>
    run(async () => {
      await api.addRepo({ name: f.name.trim(), role: f.role, readFirst: f.readFirst, writable: f.writable, ...(f.path.trim() ? { path: f.path.trim() } : {}) });
      setF(empty);
    });
  return (
    <fieldset disabled={busy} className="space-y-3 rounded-lg border border-dashed border-line-strong p-4">
      <p className="text-base font-medium text-fg-2">参照先を足す</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="名前" hint="空白・コロン・スラッシュは使えない">
          <input className={inputCls} value={f.name} placeholder="docs" onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="役割">
          <input className={inputCls} value={f.role} placeholder="ドキュメント" onChange={(e) => setF({ ...f, role: e.target.value })} />
        </Field>
        {local && (
          <Field label="このマシンのパス" hint="任意。あとで登録してもよい">
            <input className={cx(inputCls, "font-mono")} value={f.path} onChange={(e) => setF({ ...f, path: e.target.value })} />
          </Field>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-base">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={f.readFirst} onChange={(e) => setF({ ...f, readFirst: e.target.checked })} />
          最初に読む
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={f.writable} onChange={(e) => setF({ ...f, writable: e.target.checked })} />
          作業先にできる
        </label>
        <Button
          variant="primary"
          disabled={!f.name.trim()}
          onClick={() => void add()}
        >
          足す
        </Button>
      </div>
      {error && <Alert>{error}</Alert>}
    </fieldset>
  );
}

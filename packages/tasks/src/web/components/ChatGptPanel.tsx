import { useEffect, useState } from "react";
import { api, type ChatGptState } from "../lib/api.ts";
import { CHATGPT_UI, chatgptView, firstNoticeSeen, markFirstNoticeSeen } from "../lib/chatgpt.ts";
import { Heading, Alert, Badge, Button, inputCls, Section } from "@infodb/p3-shared/web/ui.tsx";

/**
 * このマシン・この人の ChatGPT プランの接続（プロジェクトの設定とは別。個人設定の chatgpt.json）。
 * サインインの待ち受けは serve が行う。トークンは画面に来ない。設計: docs/chatgpt-sign-in.md
 */
export function ChatGptPanel({ tick }: { tick: number }) {
  const [s, setS] = useState<ChatGptState>();
  /** 操作の失敗（次の操作まで残す） */
  const [error, setError] = useState<string | null>(null);
  /** 状態を取れなかった（取れたら消す） */
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState("");
  const [notice, setNotice] = useState(false);

  const load = () =>
    api.chatgpt().then(
      (x) => {
        setS(x);
        setLoadError(null);
        if (x.connected && x.planAllowed && !firstNoticeSeen()) setNotice(true);
      },
      (e: Error) => setLoadError(e.message),
    );
  useEffect(() => void load(), [tick]);
  // 待っている間は、変更通知が届かない場合に備えて読み直す
  const pending = Boolean(s?.pending);
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [pending]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function signIn() {
    // ポップアップを止められないよう、クリックの中で先に開いてから URL を入れる
    const win = window.open("", "_blank");
    // 開いた先のページから、この画面を操作させない（移る前に切る）
    if (win) win.opener = null;
    await act(async () => {
      try {
        const r = await api.chatgptLogin();
        if (win) win.location.href = r.url;
        else window.open(r.url, "_blank", "noopener,noreferrer");
      } catch (e) {
        win?.close();
        throw e;
      }
    });
  }

  const view = s ? chatgptView(s) : undefined;
  return (
    <Section title="このマシンの接続（個人）">
      <div className="space-y-3 rounded-lg bg-surface p-5 ring-1 ring-line">
        <div className="flex flex-wrap items-center gap-3">
          <Heading level={3}>{CHATGPT_UI.heading}</Heading>
          {view === "connected" && <Badge tone="emerald">{CHATGPT_UI.active}</Badge>}
        </div>
        <p className="text-fg-3">
          Preflight の Codex を、あなたの ChatGPT プランに含まれる使用量で動かします（P3 の料金ではありません）。接続はこのマシンだけのもので、
          プロジェクトのデータには保存しません。
        </p>

        {notice && (
          <Alert tone="info" live="off" box className="space-y-2 p-3!">
            <p className="font-medium">{CHATGPT_UI.firstTitle}</p>
            <p>Preflight の評価はあなたの ChatGPT プランの使用量を使います。使用量は ChatGPT の設定で確かめられます。</p>
            <Button onClick={() => (markFirstNoticeSeen(), setNotice(false))}>{CHATGPT_UI.gotIt}</Button>
          </Alert>
        )}

        {view === "connected" && (
          <div className="space-y-2">
            <p>
              <span className="font-medium">{s!.email ?? "サインイン済み"}</span>
              <span className="ml-2 text-base text-fg-4">トークンは使うときに更新します</span>
            </p>
            <div className="flex flex-wrap gap-2">
              <a className="text-accent underline" href={CHATGPT_UI.usageUrl} target="_blank" rel="noreferrer">
                {CHATGPT_UI.manageUsage}
              </a>
              <Button disabled={busy} onClick={() => void act(() => api.chatgptLogout())}>
                接続を解除
              </Button>
            </div>
          </div>
        )}

        {view === "no_plan" && <Alert tone="warn" live="off">{s!.email} でサインインしましたが、ChatGPT プランの利用が許可されていません。もう一度サインインして、プランの利用に同意してください。</Alert>}
        {view === "signin_again" && <Alert tone="warn" live="off">接続が切れています。サインインし直してください。</Alert>}

        {(view === "disconnected" || view === "no_plan" || view === "signin_again") && (
          <Button variant="primary" disabled={busy} onClick={() => void signIn()} className="!bg-black !text-white dark:!bg-surface dark:!text-black">
            {CHATGPT_UI.button}
          </Button>
        )}

        {view === "pending" && (
          <div className="space-y-2">
            <p>
              ブラウザで ChatGPT にサインインし、プランの利用に同意してください。開かなければ{" "}
              <a className="text-accent underline" href={s!.pending!.url} target="_blank" rel="noreferrer">
                ここを開いてください
              </a>
              。（{new Date(s!.pending!.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} まで待ちます）
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button disabled={busy} onClick={() => void act(() => api.chatgptCancel())}>
                取り消す
              </Button>
            </div>
            <p className="text-base text-fg-4">
              サインインの後に「接続できません」と表示されたら、そのページのアドレスバーの URL（{s!.pending!.redirectUri}?code=…）を貼ってください:
            </p>
            <div className="flex gap-2">
              <input className={inputCls} value={paste} placeholder="http://127.0.0.1:1455/auth/callback?code=…" onChange={(e) => setPaste(e.target.value)} />
              <Button disabled={busy || !paste.trim()} onClick={() => void act(async () => (await api.chatgptPaste(paste), setPaste("")))}>
                続ける
              </Button>
            </div>
          </div>
        )}

        {s?.lastError && !s.pending && <Alert live="off">直前のサインイン: {s.lastError}</Alert>}
        {error && <Alert live="off">{error}</Alert>}
        {loadError && <Alert live="off">接続の状態を取れませんでした: {loadError}</Alert>}
        {s?.engine && (
          <p className="text-base text-fg-4">
            Preflight: {s.engine.ok ? "●" : "✕"} {s.engine.detail}
          </p>
        )}
        {s?.engine && !s.engine.ok && (
          <p className="text-base text-fg-4">
            Preflight を使えない間も、要望を開いてタスクボードの「＋ タスクを追加」で、Preflight を通さずにタスクを作れます（評価・細分化・根拠の調査・画面イメージは付きません）。
          </p>
        )}
      </div>
    </Section>
  );
}

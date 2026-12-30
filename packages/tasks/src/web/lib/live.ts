import { useEffect, useRef } from "react";
import type { ServerEvent } from "../../shared/types.ts";
import { apiBase } from "./scope.ts";

type Handler = (e: ServerEvent) => void;

/** 知らせを受け取る処理（登録ごとに1つ。同じ関数を2回登録しても別に扱う）と、ページで1本だけの接続 */
const subscribers = new Set<{ handler: Handler }>();
let source: EventSource | undefined;
/** ページを離れている（bfcache に残って、戻るで戻ってくることがある）。この間は接続を開かない */
let left = false;

function deliver(m: MessageEvent<string>) {
  let e: ServerEvent;
  try {
    e = JSON.parse(m.data) as ServerEvent;
  } catch {
    return; // 読めない知らせは捨てる
  }
  // 配る間に外れたものには届けず、足されたものには次から届ける
  const now = [...subscribers];
  for (const s of now) {
    if (!subscribers.has(s)) continue;
    try {
      s.handler(e);
    } catch (err) {
      console.error(err); // 1つの失敗で、ほかへの配信を止めない
    }
  }
}

/** つなぐ。断られて閉じた接続（自動ではつなぎ直さない）は開き直す */
function connect() {
  if (left || (source && source.readyState !== EventSource.CLOSED)) return;
  source = new EventSource(`${apiBase()}/events`);
  source.onmessage = deliver;
}
function disconnect() {
  source?.close();
  source = undefined;
}
const onLeave = () => {
  left = true;
  disconnect();
};
/** 初めに開いたときにも届く（そのときは、つないである）。離れていた間の変更は、画面に戻ったときの読み直し（refresh.ts の onReturn）が取り込む */
const onShow = () => {
  left = false;
  connect();
};

/**
 * サーバからの変更通知を受け取る。外す関数を返す。
 * 接続はページで1本を分け合う: ブラウザが同じサーバに同時に張れる接続は少なく（HTTP/1.1 でふつう6本）、開いたままの通知が
 * 使い切ると、読み込みも保存も待たされる。最初の登録で開き、最後の1つを外したら閉じる。
 * ページを離れるときも閉じる: 閉じないと、bfcache に残ったページの接続が開いたままになり、プロジェクトの切り替え（ページの移動）の
 * たびに増えて使い切る。戻ってきたら開き直す
 */
export function subscribeServerEvents(handler: Handler): () => void {
  const s = { handler };
  if (!subscribers.size) {
    window.addEventListener("pagehide", onLeave);
    window.addEventListener("pageshow", onShow);
  }
  subscribers.add(s);
  connect();
  return () => {
    if (!subscribers.delete(s) || subscribers.size) return;
    window.removeEventListener("pagehide", onLeave);
    window.removeEventListener("pageshow", onShow);
    left = false;
    disconnect();
  };
}

/** サーバからの変更通知 (SSE)。ファイルが直接編集された場合もここに届く */
export function useServerEvents(handler: Handler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribeServerEvents((e) => ref.current(e)), []);
}

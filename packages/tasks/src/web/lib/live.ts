import { useEffect, useRef } from "react";
import type { ServerEvent } from "../../shared/types.ts";
import { apiBase } from "./scope.ts";

type Handler = (e: ServerEvent) => void;

/** 知らせを受け取る処理（登録ごとに1つ。同じ関数を2回登録しても別に扱う）と、ページで1本だけの接続 */
const subscribers = new Set<{ handler: Handler }>();
let source: EventSource | undefined;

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

/**
 * サーバからの変更通知を受け取る。外す関数を返す。
 * 接続はページで1本を分け合う: ブラウザが同じサーバに同時に張れる接続は少なく（HTTP/1.1 でふつう6本）、開いたままの通知が
 * 使い切ると、読み込みも保存も待たされる。最初の登録で開き、最後の1つを外したら閉じる
 */
export function subscribeServerEvents(handler: Handler): () => void {
  const s = { handler };
  subscribers.add(s);
  // 断られて閉じた接続（自動ではつなぎ直さない）は、次の登録で開き直す
  if (!source || source.readyState === EventSource.CLOSED) {
    source = new EventSource(`${apiBase()}/events`);
    source.onmessage = deliver;
  }
  return () => {
    if (!subscribers.delete(s) || subscribers.size) return;
    source?.close();
    source = undefined;
  };
}

/** サーバからの変更通知 (SSE)。ファイルが直接編集された場合もここに届く */
export function useServerEvents(handler: Handler) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => subscribeServerEvents((e) => ref.current(e)), []);
}

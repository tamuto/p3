import { latestOnly, STALE } from "./latest.ts";

/**
 * 対象ごとの取得（useLatestLoad.ts の中身。React に依らない）。同じ対象では最後に始めた取得の結果だけを知らせ、別の対象とは互いに影響しない。
 * run は、後から始めた取得に代わられたら、その終わりまで待つ（呼び出し元は「最新になった」まで待てる）。取得の失敗は fail に知らせ、投げない
 */
export function createLoads() {
  const slots = new Map<string, { latest: ReturnType<typeof latestOnly>; now?: Promise<void> }>();
  const slot = (key: string) => {
    const s = slots.get(key) ?? { latest: latestOnly() };
    slots.set(key, s);
    return s;
  };
  const cancel = (key: string) => {
    const s = slots.get(key);
    s?.latest.cancel();
    if (s) s.now = undefined;
  };
  return {
    run<T>(key: string, fetch: () => Promise<T>, on: { done: (v: T) => void; fail: (e: Error) => void }): Promise<void> {
      const s = slot(key);
      const p: Promise<void> = s.latest.run(fetch).then(
        (v) => {
          if (v === STALE) return s.now;
          s.now = undefined;
          on.done(v);
        },
        (e: Error) => {
          s.now = undefined;
          on.fail(e);
        },
      );
      s.now = p;
      return p;
    },
    /** 取得の途中か */
    busy: (key: string) => !!slots.get(key)?.now,
    /** 途中の取得の結果を捨てる（待っている呼び出し元は、捨てた取得が終わったら戻る） */
    cancel,
    cancelAll: () => [...slots.keys()].forEach(cancel),
  };
}

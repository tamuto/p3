import { useCallback, useEffect, useRef, useState } from "react";
import { createLoads } from "./loads.ts";

/** 読み直しても同じ対象の間は最後に読めた値を残す。error は最後の取得の失敗（次に取れたら消える） */
interface Loaded<T> {
  value?: T;
  error: Error | null;
}

/**
 * 画面に出すものを取り、最後に始めた取得の結果だけを使う。
 *   - 初回・target（対象）が変わったとき・tick が変わったときに取る。reload() はいつでも取り直せ、最新の取得が終わるまで待てる（投げない）
 *   - 対象が変わったら、前の対象の値・エラーはすぐ出さなくなり、遅れて届いても使わない。target が null なら取らない
 *   - 取得のエラーだけを持つ。保存の失敗・下書き・通知の購読は、使う画面が持つ
 *   - onLoad: 取れた値と一緒に変えるもの（下書きの突き合わせなど）。put: 保存の応答などを最新の値にする（途中だった取得は捨てて取り直す）
 */
export function useLatestLoad<T>(target: string | null, tick: unknown, fetch: () => Promise<T>, onLoad?: (v: T) => void) {
  const [loads] = useState(createLoads);
  const [state, setState] = useState<Loaded<T> & { target: string | null; loading: boolean }>({ target, error: null, loading: target !== null });
  // 取り直すきっかけは対象と tick だけ（関数が描画ごとに変わっても取り直さない）
  const now = useRef({ target, fetch, onLoad });
  useEffect(() => {
    now.current = { target, fetch, onLoad };
  });

  const reload = useCallback((): Promise<void> => {
    const { target, fetch } = now.current;
    if (target === null) return Promise.resolve();
    setState((s) => (s.target === target ? { ...s, loading: true } : { target, error: null, loading: true }));
    return loads.run("", fetch, {
      done: (value) => {
        now.current.onLoad?.(value);
        setState({ target, value, error: null, loading: false });
      },
      fail: (error) => setState((s) => ({ ...s, error, loading: false })),
    });
  }, [loads]);
  useEffect(() => {
    void reload();
    return () => loads.cancel("");
  }, [target, tick, reload, loads]);

  const put = useCallback(
    (value: T) => {
      const again = loads.busy("");
      loads.cancel("");
      setState({ target: now.current.target, value, error: null, loading: false });
      if (again) void reload();
    },
    [loads, reload],
  );

  const shown = state.target === target ? state : { value: undefined, error: null, loading: target !== null };
  return { value: shown.value, error: shown.error, loading: shown.loading, reload, put };
}

/**
 * 対象の数が変わる取得（実行ごとの詳細など）。始めるのは画面で、結果は対象（key）ごとに分ける。同じ対象では最後に始めた取得だけを使い、
 * 画面を離れたら全部捨てる。
 *   load: 取れた値を返す（失敗・後の取得に代わられた・捨てたときは undefined）。keep なら、失敗しても前に読めた値を残す（定期の読み直し）
 *   stop: その対象の途中の取得を捨てる
 */
export function useLatestLoads<T>() {
  const [loads] = useState(createLoads);
  const [entries, setEntries] = useState<Readonly<Record<string, Loaded<T>>>>({});
  useEffect(() => () => loads.cancelAll(), [loads]);
  const load = useCallback(
    async (key: string, fetch: () => Promise<T>, opts: { keep?: boolean } = {}): Promise<T | undefined> => {
      let got: T | undefined;
      await loads.run(key, fetch, {
        done: (value) => {
          got = value;
          setEntries((cur) => ({ ...cur, [key]: { value, error: null } }));
        },
        fail: (error) => setEntries((cur) => (opts.keep && cur[key]?.value !== undefined ? cur : { ...cur, [key]: { error } })),
      });
      return got;
    },
    [loads],
  );
  return { entries, load, stop: loads.cancel };
}

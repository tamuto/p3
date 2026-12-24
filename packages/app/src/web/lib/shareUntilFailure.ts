/**
 * 非同期の処理を1回だけ動かし、結果を全員で共有する。失敗したら覚えておかず、次に呼ばれたときにやり直す。
 * 開発時の StrictMode は effect を2回動かすので、ページで一度だけの処理（Boot.tsx の対象の決定）が2回走らないようにするのに使う
 */
export function shareUntilFailure<T>(run: () => Promise<T>): () => Promise<T> {
  let shared: Promise<T> | undefined;
  return () => {
    if (shared) return shared;
    const mine = run();
    shared = mine;
    mine.catch(() => {
      if (shared === mine) shared = undefined;
    });
    return mine;
  };
}

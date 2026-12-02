import { useSyncExternalStore } from "react";

/**
 * 画面とサーバの版の照合（サーバは app の server.ts の versionCheck）。画面はビルドした p3 の版を全部の API の呼び出しに x-p3-version で付け、
 * 応答の版が違えば（serve を新しい版で起動し直した）知らせる。サーバは版の違う画面からの変更を 409 client_outdated で断る
 */
declare const __P3_VERSION__: string | undefined;
/** ビルドした p3 の版（vite.config.ts の define。define の無いところ（単体テストなど）では空で、照合しない） */
export const WEB_VERSION: string = typeof __P3_VERSION__ === "string" ? __P3_VERSION__ : "";
export const VERSION_HEADER = "x-p3-version";

let outdated = false;
const listeners = new Set<() => void>();
const markOutdated = () => {
  if (outdated) return;
  outdated = true;
  for (const l of listeners) l();
};

/** 版を付けて呼ぶ fetch（画面の API の呼び出しは全部これを通す）。応答の版が違う・client_outdated なら知らせる（自動で送り直さない） */
export async function p3Fetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (WEB_VERSION) headers.set(VERSION_HEADER, WEB_VERSION);
  const res = await fetch(input, { ...init, headers });
  const server = res.headers.get(VERSION_HEADER);
  if (WEB_VERSION && server && server !== WEB_VERSION) markOutdated();
  else if (res.status === 409 && ((await res.clone().json().catch(() => ({}))) as { code?: string }).code === "client_outdated") markOutdated();
  return res;
}

/** サーバが新しい版になっていたか（画面の外枠が再読み込みの案内を出す） */
export function useClientOutdated(): boolean {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => outdated,
  );
}

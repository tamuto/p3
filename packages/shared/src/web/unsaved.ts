import { useEffect, useId } from "react";

/**
 * 保存していない入力と、送っている保存（プロジェクトを切り替える前に確かめる）。
 * 入力欄を持つ画面は useUnsaved(dirty) で知らせる。保存（変える API）は各機能の api.ts が sendTracked で送って数える。
 * tasks と observer の画面が同じ1つの状態を使う（切り替える側は app の ProjectSwitcher）
 */
const dirty = new Set<string>();
let saving = 0;
const waiters = new Set<() => void>();

export function useUnsaved(flag: boolean) {
  const id = useId();
  useEffect(() => {
    if (!flag) return;
    dirty.add(id);
    return () => {
      dirty.delete(id);
    };
  }, [id, flag]);
}

export const hasUnsaved = () => dirty.size > 0;

/** 変える API を送っている間 */
export async function trackSave<T>(p: Promise<T>): Promise<T> {
  saving += 1;
  try {
    return await p;
  } finally {
    saving -= 1;
    if (!saving) for (const w of waiters) w();
  }
}

export const savesInFlight = () => saving;

/** 送っている保存が全部終わるまで待つ（結果が決まってから切り替える） */
export function savesSettled(): Promise<void> {
  if (!saving) return Promise.resolve();
  return new Promise((r) => {
    const w = () => {
      waiters.delete(w);
      r();
    };
    waiters.add(w);
  });
}

/** 登録が変わった（プロジェクトを跨ぐ serve で、外した・付け直した・データのフォルダを変えた）。画面は選び直しを案内する */
export const PROJECT_CHANGED_EVENT = "p3:project-changed";

/**
 * API への要求を送る。変える操作は数え（プロジェクトを切り替える前に、結果が決まるまで待つ）、登録が変わったと断られたら知らせる。
 * allProjects: プロジェクトを跨ぐ serve か（通常の serve の unknown は、登録が変わったのではない）。応答の本文は呼び出し元が読める
 */
export async function sendTracked(method: string, req: Promise<Response>, allProjects: boolean): Promise<Response> {
  const res = method === "GET" || method === "HEAD" ? await req : await trackSave(req);
  if (res.status === 409 || res.status === 404 || res.status === 428) {
    const code = ((await res.clone().json().catch(() => ({}))) as { code?: string } | null)?.code;
    if (code === "changed" || (code === "unknown" && allProjects) || code === "generation_required") {
      window.dispatchEvent(new CustomEvent(PROJECT_CHANGED_EVENT));
    }
  }
  return res;
}

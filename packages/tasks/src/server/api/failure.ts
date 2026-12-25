import type { Context } from "hono";
import { z } from "zod";
import { apiError } from "../../core/errorOutcome.ts";
import { InputError } from "../../core/inputError.ts";

/** 応答にするエラーの状態と本文。入力の検証の誤りと core/errorOutcome.ts の表のほかは、分かっていない失敗として 500（ログに出す） */
export function failure(err: unknown) {
  if (err instanceof z.ZodError) return { status: 400 as const, body: { error: "invalid input", issues: err.issues } as Record<string, unknown> };
  const known = apiError(err);
  if (known) return known;
  console.error(err);
  return { status: 500 as const, body: { error: err instanceof Error ? err.message : String(err) } as Record<string, unknown> };
}

/** 各アプリの onError */
export function failed(err: unknown, c: Context) {
  const { status, body } = failure(err);
  return c.json(body, status);
}

/** 要求の本文（JSON）。読めない形は 400。中の処理の SyntaxError と取り違えないよう、ここで分ける */
export async function jsonBody(c: Context): Promise<unknown> {
  return parse(await c.req.text());
}

/** 省ける本文（JSON）。無い・空なら {}。書いてあって読めなければ 400（省いたことにしない） */
export async function optionalJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  return text.trim() ? parse(text) : {};
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new InputError("本文を JSON として読めません");
  }
}

// 偽のプロセスなどの準備ができるのを、固定の時間ではなく合図で待つ（上限つき）

/**
 * probe が値（undefined・false のほか）を返すまで待つ。上限を超えるか、failed が理由を返したら、何を待っていたかを示して失敗する
 */
export async function waitUntil<T>(what: string, probe: () => T | Promise<T>, o: { timeoutMs?: number; failed?: () => string | undefined } = {}): Promise<NonNullable<T>> {
  const timeoutMs = o.timeoutMs ?? 15_000;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== null && v !== false) return v;
    const reason = o.failed?.();
    if (reason !== undefined) throw new Error(`${what}を待っている間に終わりました: ${reason}`);
    if (performance.now() >= deadline) throw new Error(`${what}を ${timeoutMs / 1000} 秒待ちましたが、合図が来ません`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

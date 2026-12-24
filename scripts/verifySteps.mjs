// Docker の検証スクリプト（verify-docker・verify-host-paths）の段の記録。段の外で起きた失敗も、成功の表示に紛れさせない

/** @typedef {{ name: string, ok: boolean, detail?: string }} StepResult */

/** @param {(text: string) => void} [log] */
export function createSteps(log = (text) => void process.stderr.write(text)) {
  /** @type {StepResult[]} */
  const results = [];
  /** 記録した例外（段の中の失敗を、外側で二度数えない） */
  const recorded = new Set();
  /**
   * 失敗を記録する（もう記録した例外なら何もしない）
   * @param {string} name
   * @param {unknown} e
   */
  const fail = (name, e) => {
    if (recorded.has(e)) return;
    recorded.add(e);
    const detail = e instanceof Error ? e.message : String(e);
    results.push({ name, ok: false, detail });
    log(`✗ ${name}\n  ${detail.split("\n").join("\n  ")}\n`);
  };
  /**
   * @param {string} name
   * @param {() => string | void | Promise<string | void>} f
   */
  const step = async (name, f) => {
    log(`… ${name}\n`);
    try {
      const detail = (await f()) ?? undefined;
      results.push({ name, ok: true, detail });
      log(`✓ ${name}${detail ? `  ${detail}` : ""}\n`);
    } catch (e) {
      fail(name, e);
      throw e;
    }
  };
  /** 1つ以上の段があり、全部通ったか */
  const ok = () => results.length > 0 && results.every((r) => r.ok);
  return { results, step, fail, ok };
}

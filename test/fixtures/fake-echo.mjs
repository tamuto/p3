// テスト用の偽 app-server が共有する: FAKE_ECHO の文字列を Codex のイベントに混ぜる（ログとエラーで伏せられるか確かめる）。
// FAKE_ECHO_FAIL があれば、同じ文字列を含むエラーでターンを失敗させて true を返す
export function echo(notify, id) {
  const { FAKE_ECHO: text, FAKE_ECHO_FAIL: fail } = process.env;
  if (!text) return false;
  notify("item/completed", { item: { type: "commandExecution", id: "e1", command: text, exitCode: 1 } });
  notify("item/completed", { item: { type: "agentMessage", id: "e2", text } });
  notify("error", { error: { message: text } });
  if (!fail) return false;
  notify("turn/completed", { turn: { id, status: "failed", error: { message: text } } });
  return true;
}

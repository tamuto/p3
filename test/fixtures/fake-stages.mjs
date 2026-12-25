// テスト用の偽の app-server（docker run の形で呼ばれる）。受け取った要求の名前と自分・孫の pid を FAKE_LOG に書く。
//   FAKE_HANG=<method>   その要求に答えない（SIGTERM・stdin の終わりでも止まらない孫を持つ）
//   FAKE_STATUS=<status> ターンの終わりの状態（既定 completed）。none なら終わりを知らせない
//   FAKE_INTERRUPT=1     turn/interrupt で interrupted にして終わる
// docker rm も受け、FAKE_LOG に rm として書く。
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (x) => appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(x)}\n`);
if (process.argv[2] === "rm") {
  log({ rm: process.argv.at(-1) });
  process.stderr.write("Error response from daemon: No such container\n");
  process.exit(1);
}
const { FAKE_HANG: hang, FAKE_STATUS: status = "completed" } = process.env;
if (hang || status === "none") {
  const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ["ignore", "pipe", "ignore"] });
  child.stdout.once("data", () => log({ pids: [process.pid, child.pid] }));
}
const send = (x) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...x })}\n`);
const completed = (s) => {
  send({ method: "item/completed", params: { item: { type: "agentMessage", text: "結果" } } });
  send({ method: "turn/completed", params: { turn: { id: "t", status: s } } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  log({ method: m.method });
  if (m.method === hang) continue;
  if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "th" }, model: "fake" } });
  else if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "t" } } });
    if (status !== "none") completed(status);
  } else {
    send({ id: m.id, result: {} });
    if (m.method === "turn/interrupt" && process.env.FAKE_INTERRUPT) completed("interrupted");
  }
}
// stdin が閉じたら、孫が残っていても終わる（止まる段階では答えないまま残る）
if (!hang) process.exit(0);

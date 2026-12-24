// テスト用: 止まれと頼んでも止まらない孫を残すコマンド。
//   node stubborn-tree.mjs <pid を書くファイル> <leave|stay> <pipe|detached-io>
//     leave: 孫を残して自分はすぐ終わる（終了コード 7） / stay: 自分も SIGTERM・stdin の終わりでは止まらない
//     pipe:  孫が stdout / stderr を持ったままにする / detached-io: 持たない
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";

const [file, how, io] = process.argv.slice(2);
const ready = `${file}.ready`;
const grandchild = spawn(
  process.execPath,
  ["-e", `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, ""); setInterval(() => {}, 1000)`],
  { stdio: io === "pipe" ? "inherit" : "ignore" },
);
if (how === "stay") process.on("SIGTERM", () => {});
const wait = setInterval(() => {
  if (!existsSync(ready)) return;
  clearInterval(wait);
  writeFileSync(file, JSON.stringify([process.pid, grandchild.pid]));
  process.stderr.write("tree is ready\n");
  if (how === "leave") setTimeout(() => process.exit(7), 50);
  else setInterval(() => {}, 1000);
}, 20);

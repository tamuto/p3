#!/usr/bin/env node
// 検証スクリプト（scripts/verify-*.mjs）用の偽の docker。引数を FAKE_DOCKER_LOG に書き、イメージの約束にだけ答える。
// コンテナを起こす（run -d）と、FAKE_DOCKER_PS=fail のときの ps は失敗する
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\n`);
const all = args.join(" ");
const out = (text) => (process.stdout.write(`${text}\n`), process.exit(0));
const fail = (text) => (process.stderr.write(`${text}\n`), process.exit(1));
if (args[0] === "image") {
  if (all.includes("Entrypoint")) out('["p3"]');
  if (all.includes("Config.Cmd")) out('["serve","--all-projects","--host","0.0.0.0"]');
  out("0.0.0");
}
if (args[0] === "run" && all.includes("--entrypoint sh")) {
  const major = [...readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8").matchAll(/^FROM node:(\d+)-/gm)].at(-1)[1];
  out(all.includes("id -u") ? "0\n/root/.config" : `v${major}.0.0\nDocker version 0\ngit version 0`);
}
if (args[0] === "run") fail("起こせません（模擬）");
if (args[0] === "ps") {
  if (process.env.FAKE_DOCKER_PS === "fail") fail("ps に繋がりません（模擬）");
  out("");
}
if (args[0] === "rm") out(args.at(-1));
fail(`この偽の docker は ${args[0]} に答えません`);

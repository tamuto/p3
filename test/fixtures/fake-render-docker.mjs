#!/usr/bin/env node
// テスト用の描画の docker。呼ばれた引数を FAKE_DOCKER_LOG に1行ずつ書き、FAKE_DOCKER_MODE で振る舞いを変える。
//   ok: /in/jobs.json を読んで /out/<id>.png を書く / partial: 2枚目だけ失敗 / sleep: 終わらない /
//   fail: マウントの失敗 / noreport: 何も出さない / noimage: イメージが無い（build で作る） / buildfail: それも作れない /
//   killhang: kill が返らない / rmfail: 消せない / rmbusy: もう消えるところ（ほかは、消すコンテナはもう無い）。, で並べて組み合わせる
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const modes = (process.env.FAKE_DOCKER_MODE ?? "ok").split(",");
const has = (m) => modes.includes(m);
if (process.env.FAKE_DOCKER_LOG) appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + "\n");

if (args[0] === "version") {
  process.stdout.write("29.0.0\n");
  process.exit(0);
}
const fail = (text, code = 1) => {
  process.stderr.write(`${text}\n`);
  process.exit(code);
};
if (args[0] === "image") process.exit(has("noimage") || has("buildfail") ? 1 : 0);
if (args[0] === "build") {
  if (has("buildfail")) fail(`ERROR: failed to read ${args.at(-1)}Dockerfile: no space left on device`);
  process.exit(0);
}
if (args[0] === "rm") {
  if (has("rmfail")) fail("Error response from daemon: cannot remove container: device busy");
  fail(has("rmbusy") ? `Error response from daemon: removal of container ${args[2]} is already in progress` : `Error response from daemon: No such container: ${args[2]}`);
}
if (args[0] === "kill") {
  if (has("killhang")) await new Promise((r) => setTimeout(r, 60_000));
  process.exit(0);
}
if (args[0] !== "run") process.exit(1);

const mount = (dst) => args.find((a) => a.includes(`dst=${dst}`))?.match(/src=([^,]+)/)?.[1];
// テストではパスの対応で付けた接頭辞（/HOST）を外して、このマシンのパスに戻す
const local = (p) => p.replace(/^\/HOST/, "");
if (has("sleep")) {
  setInterval(() => {}, 1000);
  // 待機に入った合図（FAKE_DOCKER_READY のファイル。FAKE_DOCKER_DELAY ミリ秒だけ遅らせられる）
  setTimeout(() => process.env.FAKE_DOCKER_READY && writeFileSync(process.env.FAKE_DOCKER_READY, ""), Number(process.env.FAKE_DOCKER_DELAY ?? 0));
}
else if (has("fail")) {
  const src = mount("/in");
  fail(`docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: ${src} (${local(src)})\n\nRun 'docker run --help' for more information`, 125);
} else if (has("noreport")) process.exit(0);
else {
  const jobs = JSON.parse(readFileSync(join(local(mount("/in")), "jobs.json"), "utf8"));
  const results = jobs.map((j, i) => {
    if (i === 1 && has("partial")) return { id: j.id, ok: false, error: "page crashed", blocked: [] };
    const png = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(13, 8);
    png.write("IHDR", 12, "latin1");
    png.writeUInt32BE(j.width, 16);
    png.writeUInt32BE(600, 20);
    writeFileSync(join(local(mount("/out")), `${j.id}.png`), png);
    return { id: j.id, ok: true, clipped: false, blocked: ["http://example.com/a.png"] };
  });
  process.stdout.write(JSON.stringify({ results }) + "\n");
}

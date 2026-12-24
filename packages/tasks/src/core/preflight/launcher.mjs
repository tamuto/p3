// app-server（docker run）を起こす小さな中継。@infodb/codex-workspace は app-server の stderr を捨てるので、
// その間に入って stdin / stdout（JSON-RPC）はそのまま通し、stderr と終わり方だけを診断のフォルダに書く。
//
//   node launcher.mjs <診断のフォルダ> <stdin が閉じてから待つミリ秒> -- <コマンド> [引数...]
//
//   <フォルダ>/go       起こしてよい印（P3 が作り、止めるときに消す。無ければコマンドを起こさずに終わる）
//   <フォルダ>/pid      この中継のプロセス ID（P3 が止めるため）
//   <フォルダ>/group    子のプロセスグループ（中継を強制で止める前に、P3 が子孫ごと止めるため）
//   <フォルダ>/stderr   子の stderr（先頭と末尾を残して上限まで。秘密は P3 が読むときに伏せる）
//   <フォルダ>/exit.json { code, signal } か { spawnError }。子が終わって出力を出し切ってから書く
//
// どのファイルも別の名前で書き終えてから置く（読む側に書きかけを見せない）。
// 止めるとき（SIGTERM / SIGINT / SIGHUP・stdin が閉じて待っても終わらない・子だけが先に終わった）は、子のグループ全体に伝え、
// 応じなければ強制で止めてから終わる（docker の CLI やその子を残さない）。
import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, closeMs, sep, file, ...args] = process.argv.slice(2);
if (!dir || !(Number(closeMs) >= 0) || sep !== "--" || !file) {
  process.stderr.write("使い方: launcher.mjs <フォルダ> <ミリ秒> -- <コマンド> [引数...]\n");
  process.exit(2);
}
const write = (name, text) => {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, join(dir, name));
};

/** 頼んでから強制で止めるまで */
const GRACE_MS = 1500;
/** 強制で止めてから、出力が閉じなくても終わるまで */
const SETTLE_MS = 500;

/** 先頭 HEAD バイトと末尾 TAIL バイトを残す（最後の行が一番大事なので末尾を多めに） */
const HEAD = 8 * 1024;
const TAIL = 56 * 1024;
let head = Buffer.alloc(0);
let tail = Buffer.alloc(0);
let dropped = 0;
const keep = (chunk) => {
  if (head.length < HEAD) {
    const take = Math.min(HEAD - head.length, chunk.length);
    head = Buffer.concat([head, chunk.subarray(0, take)]);
    chunk = chunk.subarray(take);
  }
  tail = Buffer.concat([tail, chunk]);
  if (tail.length > TAIL) {
    dropped += tail.length - TAIL;
    tail = tail.subarray(tail.length - TAIL);
  }
};
const flushStderr = () => {
  const mid = dropped ? Buffer.from(`\n…（${dropped} バイトを省略）…\n`) : Buffer.alloc(0);
  write("stderr", Buffer.concat([head, mid, tail]));
};

let child;
/** 子の終わり方 */
let exited;
/** 子の出力を出し切った */
let closed = false;
/** 強制で止めた時刻 */
let forced;
let force;

/** 子のグループへ信号を送る（0 は残っているかを見るだけ）。もう無ければ false */
const group = (sig) => {
  if (!child?.pid) return false;
  try {
    // Windows にはプロセスグループへの信号が無いので、子だけ
    if (process.platform === "win32") return sig === 0 ? !exited : child.kill(sig);
    process.kill(-child.pid, sig);
    return true;
  } catch (e) {
    if (e.code === "ESRCH") return false;
    // 送れなかった。残っているものとして、期限で終わる
    if (sig !== 0) keep(Buffer.from(`\np3 の中継: 子を止められません（${sig}: ${e.code ?? e.message}）\n`));
    return true;
  }
};

const finish = () => {
  flushStderr();
  write("exit.json", JSON.stringify(exited));
  const { code, signal } = exited;
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
    // 自分には効かない信号でも終わる
    setTimeout(() => process.exit(1), 100);
  } else process.exit(code ?? 1);
};
/** 子が終わり、グループに何も残らず、出力も出し切ったら終わる（強制で止めた後は、少し待って終わる） */
let done = false;
const check = () => {
  if (done || !exited) return;
  if (!(closed && !group(0)) && !(forced && Date.now() - forced >= SETTLE_MS)) return;
  done = true;
  finish();
};

const terminate = (sig) => {
  group(sig);
  force ??= setTimeout(() => {
    group("SIGKILL");
    forced = Date.now();
  }, GRACE_MS);
};

// 止める頼みは、pid を見せる前から受けられるようにする
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => terminate(sig));
write("pid", String(process.pid));
// 動き出す前に止められていた（P3 は go を消してから pid を読むので、どちらかが必ず気づく）
if (!existsSync(join(dir, "go"))) process.exit(1);

const spawnFailed = (e) => {
  write("exit.json", JSON.stringify({ spawnError: e.code ?? e.message }));
  process.exit(127);
};
try {
  // 子孫ごと止められるように、子を独立したグループにする
  child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
} catch (e) {
  spawnFailed(e);
}
// 起動できなかった（コマンドが無いなど）
child.once("error", (e) => {
  if (!child.pid) spawnFailed(e);
});
if (child.pid) write("group", String(child.pid));

process.stdin.pipe(child.stdin);
process.stdin.once("end", () => setTimeout(() => terminate("SIGTERM"), Number(closeMs)));
child.stdin.on("error", () => {});
process.stdout.on("error", () => {});
child.stdout.pipe(process.stdout);
child.stderr.on("data", keep);

child.once("exit", (code, signal) => {
  exited = { code, signal };
  // 子だけが先に終わった: 残ったもの（出力を持ったままの孫など）を止める
  terminate("SIGTERM");
  setInterval(check, 50);
});
// close は出力を出し切った後に来る（exit より後）
child.once("close", () => {
  closed = true;
  check();
});

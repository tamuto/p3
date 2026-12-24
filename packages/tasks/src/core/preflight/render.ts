import { execFile } from "node:child_process";
import { dataFs } from "@infodb/p3-shared/node/fsutil.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hidePaths, lastLine as errorLine, mapPath, pathMapHowTo, type PathMapping } from "./diagnose.ts";
import { CONTAINER_LABEL, containerName, DOCKER_LIMITS, DockerAbortError, DockerCommandError, dockerExec, removeContainer, removeLog } from "./docker.ts";
import { PATHS_CHECK, resolveHostPaths, unresolvedMessage, type HostPathProbe } from "./hostPaths.ts";

const exec = promisify(execFile);

/**
 * 画面イメージの描画（自己完結した HTML / CSS → PNG）。
 *
 * P3（ホストのプロセス）が専用のイメージ（render-image/）で docker run する。Codex のコンテナに Docker のソケットは渡さない。
 * 描画のコンテナは、ネットワークなし・認証情報なし・リポジトリなしで、確かめた原稿のコピー（/in。読むだけ）と
 * 出力のフォルダ（/out）だけをマウントする。ルートのファイルシステムは読むだけ、権限（capability）は全部外し、
 * メモリ・CPU・プロセス数・時間に上限を付ける。Chromium の sandbox は使わない（コンテナを囲いにする）。
 *
 * 原稿は描画の前に確かめる（checkHtml）: スクリプト・イベントの属性・javascript: URL・外のファイルや通信を指す参照・
 * iframe / object / embed / link / base / meta refresh は断る。参照に使えるのは data: の画像（PNG / JPEG / GIF / WebP / SVG）・
 * data: のフォント（woff2 / woff / ttf / otf）と、ページの中の #id だけ。描画するときもスクリプトは無効にし、
 * data: 以外の読み込みは止めて記録する（通信を止めるのは唯一の囲いではない）。
 */
export const RENDER_IMAGE_DIR = fileURLToPath(new URL("./render-image/", import.meta.url));

/** 上限 */
export const RENDER_LIMITS = {
  /** 1つの原稿の大きさ */
  htmlBytes: 2 * 1024 * 1024,
  /** 1回の描画の数 */
  pages: 20,
  minWidth: 320,
  maxWidth: 2560,
  maxHeight: 16384,
  /** 1ページあたりの時間（ブラウザの中） */
  pageTimeoutMs: 20_000,
  /** 1回の docker run 全体の時間 = base + ページ数 × perPage */
  baseTimeoutMs: 60_000,
  perPageTimeoutMs: 25_000,
  memory: "1g",
  cpus: "1",
  pids: 256,
} as const;

export class RenderError extends Error {
  constructor(
    message: string,
    readonly step: "check" | "docker" | "image" | "paths" | "run" | "timeout" | "cancel",
  ) {
    super(message);
  }
}

// --- 原稿の確かめ ----------------------------------------------------------

const DATA_OK = /^data:(image\/(png|jpeg|gif|webp|svg\+xml)|font\/(woff2?|ttf|otf)|application\/(font-woff2?|x-font-ttf|x-font-otf))[;,]/i;

/** 参照の値として認めるか（data: の画像・フォント、ページの中の #id） */
function refOk(v: string): boolean {
  const s = v.trim().replace(/^['"]|['"]$/g, "").trim();
  return !s || s.startsWith("#") || DATA_OK.test(s);
}

/**
 * 原稿を確かめる。問題（理由）の一覧を返す（空なら描画してよい）。
 * HTML を完全に解析するのではなく、危ないものを広めに断る（読み込みを止める囲いと、コンテナの囲いがその後ろにある）
 */
export function checkHtml(html: string): string[] {
  const problems: string[] = [];
  const add = (p: string) => problems.includes(p) || problems.push(p);
  if (Buffer.byteLength(html) > RENDER_LIMITS.htmlBytes) add(`原稿が大きすぎます（上限 ${RENDER_LIMITS.htmlBytes} バイト）`);
  // コメントは参照の判定から外す（中身は描画されない）
  const body = html.replace(/<!--[\s\S]*?-->/g, "");
  if (/<\s*script\b/i.test(body)) add("スクリプト（<script>）は使えません");
  for (const tag of ["iframe", "frame", "frameset", "object", "embed", "applet", "link", "base", "portal"]) {
    if (new RegExp(`<\\s*${tag}\\b`, "i").test(body)) add(`<${tag}> は使えません`);
  }
  if (/<\s*meta\b[^>]*http-equiv/i.test(body)) add("<meta http-equiv> は使えません");
  if (/<[^>]*\son[a-z]+\s*=/i.test(body)) add("イベントの属性（onclick など）は使えません");
  if (/javascript\s*:/i.test(body) || /vbscript\s*:/i.test(body)) add("javascript: の URL は使えません");
  // 属性の参照（src / href / srcset / poster / action / formaction / data / background / xlink:href）
  const attr = /\s(?:xlink:)?(src|href|srcset|poster|action|formaction|data|background|manifest|ping|cite|longdesc|lowsrc|dynsrc)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
  for (const m of body.matchAll(attr)) {
    const name = m[1].toLowerCase();
    const value = m[2].replace(/^['"]|['"]$/g, "");
    // srcset は「URL 記述子, URL 記述子」。data: の URL にも , が入るので、空白で分けて記述子（1x・640w）以外を見る
    const values =
      name === "srcset"
        ? value
            .split(/\s+/)
            .map((x) => x.replace(/^,+|,+$/g, ""))
            .filter((x) => x && !/^\d+(\.\d+)?[wx]$/.test(x))
        : [value];
    for (const v of values) if (!refOk(v)) add(`外のファイル・通信を指す参照は使えません: ${name}="${v.slice(0, 80)}"`);
  }
  // CSS の参照（url(...) と @import）
  for (const m of body.matchAll(/url\(\s*("[^"]*"|'[^']*'|[^)]*)\s*\)/gi)) {
    if (!refOk(m[1])) add(`外のファイル・通信を指す参照は使えません: url(${m[1].slice(0, 80)})`);
  }
  if (/@import\b/i.test(body)) add("@import は使えません（CSS は <style> の中に書いてください）");
  if (/image-set\(|expression\(|-moz-binding|behavior\s*:/i.test(body)) add("image-set() / expression() などは使えません");
  return problems;
}

// --- イメージ ----------------------------------------------------------------

/** イメージの資材（render-image/ の中。全部をイメージの名前の hash に入れる） */
export const RENDER_IMAGE_FILES = ["Dockerfile", "fonts-ja.conf", "render.mjs"] as const;

/** イメージの名前（資材の中身から決める。どれかが変われば別の名前になり、作り直す） */
export async function renderImageTag(dir = RENDER_IMAGE_DIR): Promise<string> {
  const h = createHash("sha256");
  for (const f of RENDER_IMAGE_FILES) h.update(await readFile(join(dir, f)));
  return `infodb-p3-render:${h.digest("hex").slice(0, 12)}`;
}

export interface RenderOptions {
  docker?: string;
  /** このマシンのパス → Docker デーモンから見たパス（codex.pathMap） */
  pathMap?: readonly [string, string][];
  /** 使うイメージ（無ければ renderImageTag） */
  image?: string;
  /** マウントするパスの決め方の差し替え（テスト。既定は実際の OS と docker） */
  hostProbe?: HostPathProbe;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  /** 片付け（コンテナ・一時のフォルダ）で残したものを知らせる */
  onCleanup?: (text: string) => void;
}

/** Docker が使えるか（使えなければ RenderError） */
export async function checkDocker(docker = "docker"): Promise<string> {
  try {
    const { stdout } = await exec(docker, ["version", "--format", "{{.Server.Version}}"], { timeout: 15_000 });
    return stdout.trim();
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === "ENOENT") throw new RenderError("docker コマンドが見つかりません。Docker をインストールしてください", "docker");
    const detail = (err.stderr ?? err.message).trim().split("\n").pop();
    throw new RenderError(`Docker デーモンにつながりません（${detail}）。Docker を起動してください`, "docker");
  }
}

/** 描画のイメージが無ければ作る。force なら作り直す。イメージの名前を返す */
export async function ensureRenderImage(opts: RenderOptions & { force?: boolean } = {}): Promise<{ image: string; built: boolean }> {
  const docker = opts.docker ?? "docker";
  const image = opts.image ?? (await renderImageTag());
  await checkDocker(docker);
  if (!opts.force) {
    const has = await exec(docker, ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 15_000 }).then(
      () => true,
      () => false,
    );
    if (has) return { image, built: false };
  }
  opts.onProgress?.(`描画のイメージ ${image} を作ります（初回は数分かかります）`);
  // ビルドのコンテキストは docker の CLI が送るので、パスの対応は要らない
  try {
    await dockerExec(docker, ["build", ...(opts.force ? ["--pull", "--no-cache"] : []), "-t", image, RENDER_IMAGE_DIR], { stage: "描画のイメージのビルド", timeoutMs: 20 * 60_000, signal: opts.signal });
  } catch (e) {
    if (e instanceof DockerAbortError && e.reason === "aborted") throw new RenderError("描画を取り消しました", "cancel");
    const reason = e instanceof DockerCommandError ? lastLine(e.stderr) : (e as Error).message;
    throw new RenderError(`描画のイメージを作れません: ${hidePaths(reason, [mapping("イメージの資材", RENDER_IMAGE_DIR)])}`, "image");
  }
  return { image, built: true };
}

// --- 描画 --------------------------------------------------------------------

export interface RenderJob {
  /** 出力の名前（<id>.png） */
  id: string;
  /** 原稿の中身 */
  html: string;
  /** 画面の幅（px） */
  width: number;
}

export interface RenderResult {
  id: string;
  ok: boolean;
  /** できた PNG（ok のとき。出力のフォルダの中） */
  file?: string;
  error?: string;
  /** 縦に長すぎて上から切った */
  clipped?: boolean;
  /** 止めた読み込み */
  blocked: string[];
}

/** docker run の引数（テストで確かめる） */
export function renderArgs(p: { image: string; name: string; hostIn: string; hostOut: string }): string[] {
  return [
    "run",
    "--rm",
    "--name",
    p.name,
    "--label",
    `${CONTAINER_LABEL}=render`,
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(RENDER_LIMITS.pids),
    "--memory",
    RENDER_LIMITS.memory,
    "--cpus",
    RENDER_LIMITS.cpus,
    "--shm-size",
    "256m",
    "--tmpfs",
    "/tmp:rw,size=256m",
    "-e",
    `P3_RENDER_MAX_HEIGHT=${RENDER_LIMITS.maxHeight}`,
    "-e",
    `P3_RENDER_PAGE_TIMEOUT=${RENDER_LIMITS.pageTimeoutMs}`,
    "--mount",
    `type=bind,src=${p.hostIn},dst=/in,readonly`,
    "--mount",
    `type=bind,src=${p.hostOut},dst=/out`,
    p.image,
  ];
}

/**
 * 原稿を PNG にする。workDir（このマシンのパス。Docker デーモンから見えるところ）の下に一時のフォルダを作り、
 * 終わったら（失敗・時間切れ・取消でも）コンテナを止めて消す。消せなかったものは onCleanup で知らせ、描画の結果・エラーは変えない。
 * エラーの文は共有の記録（run.json・ui/index.json）に残るので、このマシン・ホストのパスは名前に置き換える。できた PNG は outDir に <id>.png で置く。
 * 原稿に問題があるものは描画せずに結果に理由を返す
 */
export async function renderHtml(jobs: RenderJob[], workDir: string, outDir: string, opts: RenderOptions = {}): Promise<RenderResult[]> {
  const docker = opts.docker ?? "docker";
  if (jobs.length > RENDER_LIMITS.pages) throw new RenderError(`一度に描画できるのは ${RENDER_LIMITS.pages} 枚までです`, "check");
  const results = new Map<string, RenderResult>();
  const ok: RenderJob[] = [];
  for (const j of jobs) {
    const problems = [...checkHtml(j.html)];
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(j.id)) problems.push(`名前が使えません: ${j.id}`);
    if (!Number.isInteger(j.width) || j.width < RENDER_LIMITS.minWidth || j.width > RENDER_LIMITS.maxWidth) {
      problems.push(`幅は ${RENDER_LIMITS.minWidth}〜${RENDER_LIMITS.maxWidth} px にしてください: ${j.width}`);
    }
    if (problems.length) results.set(j.id, { id: j.id, ok: false, error: problems.join(" / "), blocked: [] });
    else ok.push(j);
  }
  if (ok.length) {
    const { image } = await ensureRenderImage({ ...opts, docker });
    const tmp = join(workDir, `.render-${randomBytes(4).toString("hex")}`);
    const name = containerName("render");
    // 伏せるパス: 作業先と、手で書いた対応の両側（実際にマウントする in / out は、決まったところで足す）
    const known = [mapping("作業先", workDir), mapping("出力先", outDir), ...(opts.pathMap ?? []).map(([local, host]) => mapping("codex.pathMap の対応", local, host))];
    let started = false;
    try {
      await dataFs.mkdir(join(tmp, "in"), { recursive: true });
      await dataFs.mkdir(join(tmp, "out"), { recursive: true });
      // コンテナの中の利用者（root ではない）が書けるように
      await chmod(join(tmp, "out"), 0o777);
      for (const j of ok) await dataFs.writeFile(join(tmp, "in", `${j.id}.html`), j.html);
      await dataFs.writeFile(join(tmp, "in", "jobs.json"), JSON.stringify(ok.map((j) => ({ id: j.id, file: `${j.id}.html`, width: j.width }))));
      // 実際にマウントする一時の in / out を、描画のコンテナを起こす前に決める（1つでも決まらなければ起こさない）
      let paths: Awaited<ReturnType<typeof resolveHostPaths>>;
      try {
        paths = await resolveHostPaths([join(tmp, "in"), join(tmp, "out")], { pathMap: opts.pathMap ?? [], docker, signal: opts.signal, probe: opts.hostProbe });
      } catch (e) {
        if (e instanceof DockerAbortError) throw new RenderError("描画を取り消しました", "cancel");
        throw e;
      }
      if (!paths.ok) {
        const items = [
          { label: "描画の原稿", result: paths.paths[0] },
          { label: "描画の出力", result: paths.paths[1] },
        ];
        throw new RenderError(unresolvedMessage("描画", items), "paths");
      }
      const [hostIn, hostOut] = paths.paths.map((p) => (p.ok ? p.host : ""));
      known.push(mapping("描画の原稿", join(tmp, "in"), hostIn), mapping("描画の出力", join(tmp, "out"), hostOut));
      // 自動で求めたホスト側の作業先（in の2つ上。ルートなら伏せない）
      known.push(mapping("作業先", workDir, dirname(dirname(hostIn))));
      const args = renderArgs({ image, name, hostIn, hostOut });
      opts.onProgress?.(`${ok.length} 枚を描画します`);
      const timeoutMs = RENDER_LIMITS.baseTimeoutMs + ok.length * RENDER_LIMITS.perPageTimeoutMs;
      started = true;
      const { stdout } = await dockerExec(docker, args, { stage: "描画", timeoutMs, signal: opts.signal }).catch(async (e: unknown) => {
        if (e instanceof DockerCommandError) throw new RenderError(diagnoseRender(hidePaths(e.stderr, known), opts.pathMap ?? [], workDir), "run");
        if (!(e instanceof DockerAbortError)) throw e;
        // CLI を止めてもコンテナは動き続けることがある。止める指示が返らなくても、期限が来たら削除（finally）へ進む
        await dockerExec(docker, ["kill", name], { stage: `コンテナ ${name} の停止`, timeoutMs: DOCKER_LIMITS.killMs }).catch(() => undefined);
        if (e.reason === "aborted") throw new RenderError("描画を取り消しました", "cancel");
        throw new RenderError(`描画が ${Math.round(timeoutMs / 1000)} 秒で終わりませんでした`, "timeout");
      });
      const reported = parseReport(hidePaths(stdout, known));
      await dataFs.mkdir(outDir, { recursive: true });
      for (const j of ok) {
        const r = reported.find((x) => x.id === j.id);
        if (!r?.ok) {
          results.set(j.id, { id: j.id, ok: false, error: r?.error ?? "描画の結果がありません", blocked: r?.blocked ?? [] });
          continue;
        }
        const file = join(outDir, `${j.id}.png`);
        await dataFs.copyFile(join(tmp, "out", `${j.id}.png`), file);
        results.set(j.id, { id: j.id, ok: true, file, clipped: !!r.clipped, blocked: r.blocked ?? [] });
      }
    } catch (e) {
      if (e instanceof RenderError) throw e;
      throw new RenderError(`描画できません: ${hidePaths((e as Error).message, known)}`, "run");
    } finally {
      // 起動を試みたコンテナだけを、名前で消す（正常に終わったときは --rm の削除と重なるので、消せたことは知らせない）
      const removed = started ? await removeContainer(docker, name) : undefined;
      if (removed?.state === "failed") opts.onCleanup?.(hidePaths(removeLog(name, removed)!, known));
      await dataFs.rm(tmp, { recursive: true, force: true }).catch((e: Error) => opts.onCleanup?.(`描画の一時フォルダを消せませんでした: ${hidePaths(e.message, known)}`));
    }
  }
  return jobs.map((j) => results.get(j.id)!);
}

function parseReport(stdout: string): { id: string; ok: boolean; error?: string; clipped?: boolean; blocked?: string[] }[] {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const r = JSON.parse(line);
    return Array.isArray(r.results) ? r.results : [];
  } catch {
    throw new RenderError(`描画の結果が読めません: ${line.slice(0, 200)}`, "run");
  }
}

const lastLine = (s: string) => errorLine(s) ?? "（出力なし）";

/** 伏せるパス（hidePaths に渡す形。末尾の / は除く） */
function mapping(label: string, local: string, host = local): PathMapping {
  const trim = (p: string) => p.replace(/(?<=.)\/+$/, "");
  return { label, local: trim(local), host: trim(host), container: "" };
}

/** docker run の失敗の説明（よくある原因には次にすることを添える） */
export function diagnoseRender(stderr: string, pathMap: readonly [string, string][], workDir?: string): string {
  const last = lastLine(stderr);
  if (/bind source path does not exist|invalid mount config|not a directory|no such file or directory/i.test(stderr)) {
    const m = workDir ? mapPath(pathMap, workDir) : undefined;
    return [
      `描画のコンテナに原稿のフォルダをマウントできません（${last}）。Docker のホストから見たパスが違います（このマシンで ${PATHS_CHECK} で確かめられます）`,
      ...pathMapHowTo(m && { label: "描画", local: workDir!, host: m.host, rule: m.rule, container: "/in" }),
    ].join("\n");
  }
  if (/permission denied/i.test(stderr) && /docker\.sock|daemon/i.test(stderr)) return `Docker を使う権限がありません（${last}）`;
  if (/Unable to find image|pull access denied/i.test(stderr)) return `描画のイメージがありません（${last}）。p3 render --update で作り直してください`;
  return `描画に失敗しました: ${last}`;
}

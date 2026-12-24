import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataFs } from "@infodb/p3-shared/node/fsutil.ts";
import { writeJsonRecord } from "../store/jsonRecord.ts";
import type { PreflightLogEntry } from "../../shared/types.ts";
import { RENDER_LIMITS, RenderError, renderHtml, type RenderJob, type RenderOptions } from "./render.ts";
import { safeRelative, UI_DIR, UI_ID, UI_INDEX } from "./uiMaterials.ts";

export type Renderer = typeof renderHtml;
type Log = (e: Omit<PreflightLogEntry, "at">) => void;

/** 描画の結果（描けた資料 ID と、描けなかった資料 ID・理由） */
export interface RenderSummary {
  rendered: string[];
  failed: { id: string; error: string }[];
}

/** 画像が無く、原稿のある資料（描き直しの対象）の ID。一覧が無い・読めないときは空 */
export async function unrenderedManuscripts(runDir: string): Promise<string[]> {
  const index = await readIndex(join(runDir, UI_DIR));
  return (index?.items ?? []).filter((x) => x.file === undefined && x.html !== undefined).map((x) => String(x.id ?? ""));
}

/** ui/index.json を読む（ui/・一覧がシンボリックリンク・読めない・items が配列でなければ undefined） */
async function readIndex(uiDir: string): Promise<{ index: { items: unknown[] }; items: Record<string, unknown>[] } | undefined> {
  const indexFile = join(uiDir, UI_INDEX);
  let index: { items?: unknown };
  try {
    if ((await lstat(uiDir)).isSymbolicLink() || (await lstat(indexFile)).isSymbolicLink()) return undefined;
    index = JSON.parse(await readFile(indexFile, "utf8"));
  } catch {
    return undefined;
  }
  if (!index || typeof index !== "object" || !Array.isArray(index.items)) return undefined;
  return { index: index as { items: unknown[] }, items: index.items.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") };
}

/** 描き直しの一時の出力（run のフォルダの中。描画のコンテナに渡せる場所にするため） */
const RERENDER_STAGE = ".rerender";

/** ui/ を一時の出力に写す（強制終了で前のものが残っていれば作り直す）。返すフォルダを run のフォルダとして描画と取り込みに渡す */
export async function stageUi(runDir: string): Promise<string> {
  await unstageUi(runDir);
  await dataFs.copyDir(join(runDir, UI_DIR), join(runDir, RERENDER_STAGE, UI_DIR));
  return join(runDir, RERENDER_STAGE);
}

export async function unstageUi(runDir: string): Promise<void> {
  await dataFs.rm(join(runDir, RERENDER_STAGE), { recursive: true, force: true });
}

/** 一時の出力を反映できない理由（描いている間に、ui/・一覧・出力先がふつうのフォルダ・ファイルでなくなった） */
export async function stagedProblem(runDir: string, rendered: readonly string[]): Promise<string | undefined> {
  const uiDir = join(runDir, UI_DIR);
  if (!(await lstat(uiDir).catch(() => undefined))?.isDirectory()) return "ui/ がふつうのフォルダではありません";
  for (const name of stagedFiles(rendered)) {
    const st = await lstat(join(uiDir, name)).catch(() => undefined);
    if (st && !st.isFile()) return `出力先 ${name} がふつうのファイルではありません`;
  }
  return undefined;
}

/** 反映するファイル（画像の後に一覧。一覧が指す画像はいつも在る） */
const stagedFiles = (rendered: readonly string[]) => [...rendered.map((id) => `${id}.png`), UI_INDEX];

/** 一時の出力（描けた画像と一覧）を run に反映してから save を呼ぶ。途中で失敗したら、元のファイルに戻して投げ直す */
export async function applyStaged(runDir: string, rendered: readonly string[], save: () => Promise<void>): Promise<void> {
  const stage = join(runDir, RERENDER_STAGE);
  const undo: (() => Promise<void>)[] = [];
  try {
    await dataFs.mkdir(join(stage, "before"));
    for (const name of stagedFiles(rendered)) {
      const [to, before] = [join(runDir, UI_DIR, name), join(stage, "before", name)];
      const existed = !!(await lstat(to).catch(() => undefined));
      if (existed) await dataFs.copyFile(to, before);
      undo.unshift(() => (existed ? dataFs.rename(before, to) : dataFs.rm(to, { force: true })));
      await dataFs.rename(join(stage, UI_DIR, name), to);
    }
    await save();
  } catch (e) {
    for (const back of undo) await back().catch(() => undefined);
    throw e;
  }
}

/**
 * エンジンが書いた原稿（ui/index.json の items の html）を P3 が PNG にし、一覧に結果を書き足す:
 *   描けた: file（ui/ からの相対）と rendered（P3 が描いた。エンジンは画像を見ていない）
 *   描けない: renderError（理由）。取り込むときに「画像がありません」として不足に数える
 * 既に file があるもの・原稿の無いものは触らない。一覧が無い・読めないときは何もしない（取り込みで理由を残す）。
 * 描画の失敗・取消は例外にしない（評価は残す）。
 * retry: 描き直し（service.ts の rerenderUi）。評価の後の描画で描けたもの（rendered）はそのまま残し、画像の無いものだけを描く。
 * 出力先（<id>.png）がふつうのファイルでない・ほかの資料の画像と重なるときは、その資料を描かない（上書きしない）
 */
export async function renderManuscripts(runDir: string, opts: RenderOptions & { log: Log; render?: Renderer; settingsError?: string; retry?: boolean }): Promise<RenderSummary> {
  const summary: RenderSummary = { rendered: [], failed: [] };
  const uiDir = join(runDir, UI_DIR);
  const indexFile = join(uiDir, UI_INDEX);
  const read = await readIndex(uiDir);
  if (!read) return summary;
  const { index, items } = read;
  // 「P3 が描いた」は P3 だけが書く（エンジンが書いたものは消す。描き直しでは、描く資料のものだけを消す）
  let forged = false;
  for (const item of items) {
    if (!("rendered" in item) || (opts.retry && item.file !== undefined)) continue;
    forged = true;
    delete item.rendered;
  }
  const taken = new Set(items.map((x) => (x.file === undefined ? undefined : safeRelative(x.file))).filter((x): x is string => !!x));
  const jobs: RenderJob[] = [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    if (item.file !== undefined || item.html === undefined) continue;
    const id = String(item.id ?? "");
    const fail = (error: string) => {
      item.renderError = error;
      summary.failed.push({ id, error });
    };
    if (!UI_ID.test(id)) {
      fail(`id は英数字・_・- で書いてください（${id}）`);
      continue;
    }
    const out = await lstat(join(uiDir, `${id}.png`)).catch(() => undefined);
    if (taken.has(`${id}.png`) || (out && !out.isFile())) {
      fail(taken.has(`${id}.png`) ? `出力先 ${id}.png はほかの資料の画像です` : `出力先 ${id}.png がふつうのファイルではありません`);
      continue;
    }
    const html = safeRelative(item.html);
    if (!html || !/\.html?$/i.test(html)) {
      fail(`原稿が ui/ の中の HTML ではありません: ${String(item.html)}`);
      continue;
    }
    const st = await lstat(join(uiDir, html)).catch(() => undefined);
    if (!st?.isFile() || st.size > RENDER_LIMITS.htmlBytes) {
      fail(!st ? `原稿がありません: ${html}` : st.isSymbolicLink() ? "原稿がシンボリックリンクです" : `原稿が読めません: ${html}`);
      continue;
    }
    if (byId.has(id) || jobs.length >= RENDER_LIMITS.pages) {
      fail(byId.has(id) ? "id が重なっています" : `描画できるのは ${RENDER_LIMITS.pages} 枚までです`);
      continue;
    }
    const viewport = Number(item.viewport);
    jobs.push({ id, html: await readFile(join(uiDir, html), "utf8"), width: Number.isInteger(viewport) ? viewport : 1280 });
    byId.set(id, item);
  }
  if (jobs.length) {
    opts.log({ kind: "info", text: opts.retry ? `画面イメージを描き直します（${jobs.length} 枚: ${[...byId.keys()].join(", ")}）` : `画面イメージを描画します（${jobs.length} 枚。評価の後に P3 が描きます）` });
    try {
      // 個人設定（パスの対応）を読めないときは、空の対応で描かずに理由を残す
      if (opts.settingsError) throw new RenderError(`個人設定を読めないので描画しません（Docker は起動していません）: ${opts.settingsError}`, "paths");
      const results = await (opts.render ?? renderHtml)(jobs, uiDir, uiDir, { ...opts, onCleanup: (text) => opts.log({ kind: "error", text }) });
      for (const r of results) {
        const item = byId.get(r.id)!;
        if (r.ok) {
          item.file = `${r.id}.png`;
          item.rendered = { by: "p3", clipped: !!r.clipped, blocked: r.blocked.length };
          delete item.renderError;
          summary.rendered.push(r.id);
          if (r.blocked.length) opts.log({ kind: "info", text: `${r.id}: 読み込みを ${r.blocked.length} 件止めました` });
        } else {
          const error = r.error ?? "描画できませんでした";
          item.renderError = error;
          summary.failed.push({ id: r.id, error });
          opts.log({ kind: "error", text: `${r.id} を描画できません: ${error}` });
        }
      }
    } catch (e) {
      const message = e instanceof RenderError ? e.message : `描画できません: ${(e as Error).message}`;
      opts.log({ kind: "error", text: `画面イメージを描画できません: ${message}` });
      for (const [id, item] of byId) {
        item.renderError = message;
        summary.failed.push({ id, error: message });
      }
    }
  }
  if (forged || jobs.length || items.some((x) => x.renderError)) await writeJsonRecord(indexFile, index);
  return summary;
}

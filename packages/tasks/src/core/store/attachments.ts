import { createHash, randomBytes } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ATTACHMENT_FILE_LIMITS, ATTACHMENT_FORMAT_LIST, FILE_EXTENSIONS, formatOfName, type Attachment, type FileFormat, type FixedAttachment } from "../../shared/types.ts";
import { imageInfo, UI_LIMITS } from "../preflight/uiMaterials.ts";
import { dataFs, nowIso } from "@infodb/p3-shared/node/fsutil.ts";
import { writeJsonRecord } from "./jsonRecord.ts";

export const ATTACHMENT_ID = /^A-\d{8}-\d{6}-[0-9a-f]{4}$/;

/** 上限（件数と合計は1つの要望あたり。証拠のファイルは1つのタスクあたり） */
export const ATTACHMENT_LIMITS = {
  ...ATTACHMENT_FILE_LIMITS,
  /** xlsx（ZIP）の項目数と、展開したときの合計（中身は読まない。一覧だけで断る） */
  zipEntries: 10_000,
  zipUncompressed: 200 * 1024 * 1024,
} as const;

export class AttachmentError extends Error {}

/** 保存の名前の拡張子 */
export const extOf = (f: FileFormat) => FILE_EXTENSIONS[f][0];
/** 原本を返すときの型（画像のほかはダウンロードさせる） */
export const ATTACHMENT_TYPES: Record<FileFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  text: "text/plain; charset=utf-8",
  pdf: "application/pdf",
};

/** 新しい ID（A-... / E-...。作った日時 + 乱数） */
export function newFileId(prefix: "A" | "E", createdAt: string): string {
  return `${prefix}-${createdAt.replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${randomBytes(2).toString("hex")}`;
}

/**
 * 原本を1件、<dir>/<ID>/ に置いて、確定した ID を返す（添付と証拠のファイル）。ID は秒と乱数4桁なので重なることがある。使われて
 * いれば next で作り直し、既にあるものには触れない。書きかけのフォルダ（.tmp-<ID>）を先に自分のものとして作り、全部書いてから
 * 名前を変える（途中で止まっても一覧に半端なものが出ない）
 */
export async function placeOriginal(dir: string, first: string, next: () => string, contents: (id: string) => [name: string, data: string | Buffer][]): Promise<string> {
  await dataFs.mkdir(dir, { recursive: true });
  const taken = (e: unknown) => ["EEXIST", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code ?? "");
  for (let id = first; ; id = next()) {
    const tmp = join(dir, `.tmp-${id}`);
    try {
      await dataFs.mkdir(tmp);
    } catch (e) {
      if (taken(e)) continue;
      throw e;
    }
    try {
      const used = await lstat(join(dir, id)).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return false;
          throw e;
        },
      );
      if (!used) {
        for (const [name, data] of contents(id)) await dataFs.writeFile(join(tmp, name), data);
        await dataFs.rename(tmp, join(dir, id));
        return id;
      }
    } catch (e) {
      if (!taken(e)) {
        await dataFs.rm(tmp, { recursive: true, force: true });
        throw e;
      }
    }
    await dataFs.rm(tmp, { recursive: true, force: true });
  }
}

/** 断るときに出す、使える種類 */
const SHORT: Record<FileFormat, string> = { png: "PNG", jpeg: "JPEG", xlsx: "xlsx", text: `テキスト（${FILE_EXTENSIONS.text.join(" / ")}）`, pdf: "PDF" };

export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * ZIP の一覧（中央ディレクトリ）だけを読む。展開はしない（中身の読み取りは xlsx の展開で、別に上限をかけて行う）。
 * 読めなければ undefined
 */
export function zipEntries(buf: Buffer): { name: string; uncompressed: number }[] | undefined {
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return undefined;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  // 一覧の終わり（終端の記録より前のはず）。項目はここを越えない
  const end = at + buf.readUInt32LE(eocd + 12);
  if (end > eocd) return undefined;
  const entries: { name: string; uncompressed: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== 0x02014b50) return undefined;
    const nameLen = buf.readUInt16LE(at + 28);
    const extra = buf.readUInt16LE(at + 30);
    const comment = buf.readUInt16LE(at + 32);
    const next = at + 46 + nameLen + extra + comment;
    if (next > end) return undefined;
    entries.push({ name: buf.toString("utf8", at + 46, at + 46 + nameLen), uncompressed: buf.readUInt32LE(at + 24) });
    at = next;
  }
  return entries;
}

/**
 * 中身から形式を決めて確かめる。拡張子とも合わせる。allowed は受け付ける形式（既定は要望の添付）。だめなら AttachmentError。
 * テキストは UTF-8 として読めて NUL を含まないもの（BOM は可。JSON・CSV の構文までは見ない）、PDF は先頭が %PDF- のもの
 */
export function inspectAttachment<F extends FileFormat = (typeof ATTACHMENT_FORMAT_LIST)[number]>(
  data: Buffer,
  name: string,
  allowed: readonly F[] = ATTACHMENT_FORMAT_LIST as unknown as readonly F[],
): { format: F; width?: number; height?: number } {
  const want = formatOfName(name) as F | undefined;
  if (!want || !allowed.includes(want)) {
    throw new AttachmentError(`置けるのは ${allowed.map((f) => SHORT[f]).join(" / ")} です（${name}）。xls や xlsm は xlsx で保存し直すか、画像にしてください`);
  }
  if (want === "text") {
    if (data.length > ATTACHMENT_LIMITS.textBytes) throw new AttachmentError(`テキストが大きすぎます（上限 ${ATTACHMENT_LIMITS.textBytes} バイト）`);
    if (data.includes(0)) throw new AttachmentError(`${name}: テキストとして読めません（NUL を含みます）`);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      throw new AttachmentError(`${name}: UTF-8 のテキストとして読めません`);
    }
    return { format: want };
  }
  if (want === "pdf") {
    if (data.length > ATTACHMENT_LIMITS.pdfBytes) throw new AttachmentError(`PDF が大きすぎます（上限 ${ATTACHMENT_LIMITS.pdfBytes} バイト）`);
    if (data.subarray(0, 5).toString("latin1") !== "%PDF-") throw new AttachmentError(`${name}: PDF として読めません`);
    return { format: want };
  }
  if (want === "xlsx") {
    if (data.length > ATTACHMENT_LIMITS.xlsxBytes) throw new AttachmentError(`xlsx が大きすぎます（上限 ${ATTACHMENT_LIMITS.xlsxBytes} バイト）`);
    if (data.length < 4 || data.readUInt32LE(0) !== 0x04034b50) throw new AttachmentError(`${name}: xlsx（ZIP）として読めません`);
    const entries = zipEntries(data);
    if (!entries) throw new AttachmentError(`${name}: xlsx（ZIP）の一覧が読めません`);
    if (entries.length > ATTACHMENT_LIMITS.zipEntries) throw new AttachmentError(`${name}: 中のファイルが多すぎます（${entries.length}）`);
    const total = entries.reduce((n, e) => n + e.uncompressed, 0);
    if (total > ATTACHMENT_LIMITS.zipUncompressed) throw new AttachmentError(`${name}: 展開すると大きすぎます（${total} バイト）`);
    if (entries.some((e) => e.name.startsWith("/") || e.name.includes("\\") || e.name.split("/").includes(".."))) throw new AttachmentError(`${name}: 中に外を指すパスがあります`);
    const names = new Set(entries.map((e) => e.name));
    if (!names.has("[Content_Types].xml") || !names.has("xl/workbook.xml")) throw new AttachmentError(`${name}: xlsx のブックではありません`);
    if ([...names].some((n) => /vbaProject\.bin$/i.test(n))) throw new AttachmentError(`${name}: マクロを含むブックは扱いません（マクロを外した xlsx にしてください）`);
    return { format: want };
  }
  if (data.length > ATTACHMENT_LIMITS.imageBytes) throw new AttachmentError(`画像が大きすぎます（上限 ${ATTACHMENT_LIMITS.imageBytes} バイト）`);
  const info = imageInfo(data);
  if (!info) throw new AttachmentError(`${name}: PNG / JPEG として読めません`);
  if (info.format !== want) throw new AttachmentError(`${name}: 拡張子と中身の形式が合いません（中身は ${info.format}）`);
  if (info.width > UI_LIMITS.width || info.height > UI_LIMITS.height || info.width * info.height > UI_LIMITS.pixels) {
    throw new AttachmentError(`${name}: 画像の大きさが上限を超えています（${info.width}x${info.height}）`);
  }
  return { ...info, format: want };
}

/** ダウンロードの名前（制御文字・パスの区切りを外す） */
export function safeFileName(name: string, format: FileFormat): string {
  // oxlint-disable-next-line no-control-regex -- 制御文字を外すのが目的
  const base = name.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  const ext = `.${extOf(format)}`;
  const withExt = formatOfName(base) === format ? base : `${base || "attachment"}${ext}`;
  return withExt || `attachment${ext}`;
}

/**
 * requests/<要望ID>/attachments/<ID>/
 *   meta.json   元の名前・説明・出典・形式・大きさ・sha256・追加した人と日時
 *   file.<拡張子> 原本（内部の名前）
 *
 * 1件1フォルダなので、複数人が同時に足しても衝突しない。書きかけ（.tmp-）と消しかけ（.del-）は一覧に出さない。
 */
export class AttachmentStore {
  constructor(readonly requestsDir: string) {}

  dir(requestId: string) {
    return join(this.requestsDir, requestId, "attachments");
  }

  private fileOf(requestId: string, a: Pick<Attachment, "id" | "format">) {
    return join(this.dir(requestId), a.id, `file.${extOf(a.format)}`);
  }

  async add(requestId: string, input: { data: Buffer; name: string; description?: string; source?: string }, actor?: string): Promise<Attachment> {
    const name = input.name.trim().split(/[\\/]/).pop() ?? "";
    if (!name) throw new AttachmentError("ファイル名がありません");
    const info = inspectAttachment(input.data, name);
    const { items } = await this.list(requestId);
    if (items.length >= ATTACHMENT_LIMITS.count) throw new AttachmentError(`添付は1つの要望に ${ATTACHMENT_LIMITS.count} 件までです`);
    const total = items.reduce((n, a) => n + a.bytes, 0) + input.data.length;
    if (total > ATTACHMENT_LIMITS.totalBytes) throw new AttachmentError(`添付の合計が上限（${ATTACHMENT_LIMITS.totalBytes} バイト）を超えます`);
    const createdAt = nowIso();
    const id = newFileId("A", createdAt);
    const text = (v?: string) => (v?.trim() ? v.trim() : undefined);
    let a: Attachment = {
      id,
      requestId,
      name,
      format: info.format,
      bytes: input.data.length,
      sha256: sha256(input.data),
      ...(text(input.description) ? { description: text(input.description) } : {}),
      ...(text(input.source) ? { source: text(input.source) } : {}),
      ...(info.width ? { width: info.width, height: info.height } : {}),
      createdAt,
      ...(actor ? { createdBy: actor } : {}),
    };
    const placed = await placeOriginal(this.dir(requestId), id, () => newFileId("A", createdAt), (next) => [
      [`file.${extOf(a.format)}`, input.data],
      ["meta.json", JSON.stringify(withoutRequest({ ...a, id: next }), null, 2) + "\n"],
    ]);
    a = { ...a, id: placed };
    return a;
  }

  /** 古い順。読めないものは invalid に理由（黙って捨てない） */
  async list(requestId: string): Promise<{ items: Attachment[]; invalid: { id: string; error: string }[] }> {
    const names = await readdir(this.dir(requestId)).catch(() => [] as string[]);
    const items: Attachment[] = [];
    const invalid: { id: string; error: string }[] = [];
    for (const id of names.filter((n) => !n.startsWith("."))) {
      try {
        items.push(await this.read(requestId, id));
      } catch (e) {
        invalid.push({ id, error: (e as Error).message });
      }
    }
    items.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return { items, invalid };
  }

  private async read(requestId: string, id: string): Promise<Attachment> {
    if (!ATTACHMENT_ID.test(id)) throw new AttachmentError("名前が A-YYYYMMDD-HHMMSS-xxxx ではありません");
    const dir = join(this.dir(requestId), id);
    const st = await lstat(dir);
    if (!st.isDirectory()) throw new AttachmentError("フォルダではありません");
    const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
    if (meta.id !== id || !(ATTACHMENT_FORMAT_LIST as readonly string[]).includes(meta.format) || typeof meta.name !== "string") throw new AttachmentError("meta.json が読めません");
    return { ...meta, requestId };
  }

  async get(requestId: string, id: string): Promise<Attachment | undefined> {
    if (!ATTACHMENT_ID.test(id)) return undefined;
    return this.read(requestId, id).catch(() => undefined);
  }

  /** 原本を読む。保存したときの形式・大きさ・sha256 と合うかを確かめる（差し替えやシンボリックリンクは断る） */
  async content(requestId: string, id: string): Promise<{ meta: Attachment; data: Buffer }> {
    const meta = await this.get(requestId, id);
    if (!meta) throw new AttachmentError(`添付 ${id} がありません`);
    const file = this.fileOf(requestId, meta);
    const st = await lstat(file).catch(() => undefined);
    if (!st?.isFile()) throw new AttachmentError(`添付 ${id} の原本がありません`);
    const data = await readFile(file);
    if (data.length !== meta.bytes || sha256(data) !== meta.sha256) {
      throw new AttachmentError(`添付 ${id} の原本が保存したときと変わっています`);
    }
    return { meta, data };
  }

  async remove(requestId: string, id: string): Promise<void> {
    if (!(await this.get(requestId, id))) throw new AttachmentError(`添付 ${id} がありません`);
    // 先に名前を変えて一覧から外してから消す（消しかけを開始時のコピーが読まない）
    const del = join(this.dir(requestId), `.del-${id}-${randomBytes(2).toString("hex")}`);
    await dataFs.rename(join(this.dir(requestId), id), del);
    await dataFs.rm(del, { recursive: true, force: true });
  }

  /**
   * Preflight を始めるときに、今の添付を run の中へコピーして固定する。画像は <runDir>/ui/current/、xlsx は
   * <runDir>/attachments/ に置き、一覧を <runDir>/attachments.json に書く。コピーの途中で消された・変わったものがあれば
   * AttachmentError（その Preflight は始めない。原本は残る）
   */
  async snapshot(requestId: string, runDir: string): Promise<FixedAttachment[]> {
    const { items } = await this.list(requestId);
    const fixed: FixedAttachment[] = [];
    for (const a of items) {
      let data: Buffer;
      try {
        ({ data } = await this.content(requestId, a.id));
      } catch (e) {
        throw new AttachmentError(`添付を固定できません（始める間に添付が変わりました。もう一度始めてください）: ${(e as Error).message}`);
      }
      const path = a.format === "xlsx" ? `attachments/${a.id}.xlsx` : `ui/current/${a.id}.${extOf(a.format)}`;
      await dataFs.mkdir(join(runDir, path, ".."), { recursive: true });
      await dataFs.writeFile(join(runDir, path), data);
      const { requestId: _, ...rest } = a;
      fixed.push({ ...rest, path });
    }
    if (fixed.length) await writeJsonRecord(join(runDir, "attachments.json"), fixed);
    return fixed;
  }
}

const withoutRequest = ({ requestId: _, ...a }: Attachment) => a;

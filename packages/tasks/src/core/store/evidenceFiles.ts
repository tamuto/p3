import { access, lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { dataFs, nowIso } from "@infodb/p3-shared/node/fsutil.ts";
import { EVIDENCE_FILE_FORMAT_LIST, type EvidenceFile } from "../../shared/types.ts";
import { EVIDENCE_FILE_ID, EvidenceFileError, type EvidenceFileOp } from "../../features/requirements/shared/evidenceFiles.ts";
import { AttachmentError, extOf, inspectAttachment, newFileId, sha256 } from "./attachments.ts";

/** 足すファイル（CLI・API から） */
export interface EvidenceFileInput {
  data: Buffer;
  name: string;
  description?: string;
  criterionId?: string;
}

/**
 * タスクの証拠のファイルの原本（一覧はタスクの frontmatter。規則は features/requirements/shared/evidenceFiles.ts）。
 *
 * requests/<要望ID>/tasks/<ID>.files/<ファイルの ID>/
 *   meta.json     ID・形式・大きさ・sha256（原本を確かめるため）
 *   file.<拡張子>  原本（内部の名前）
 *
 * 足すときは、全部を確かめてから原本を置き、その後でタスクの一覧に載せる（core/requestOps.ts の updateTask）。一覧に載らなかった原本は
 * 消す。途中で止まって残った原本は一覧に無いので見えない。外すときは一覧から外してから原本を消す。アーカイブではタスクのファイルと一緒に
 * tasks/.archive/<ID>.files/ へ移る（core/store/collection.ts の fileLayout）
 */
export class EvidenceFileStore {
  constructor(readonly requestsDir: string) {}

  dir(rid: string, tid: string, archived = false) {
    return join(this.requestsDir, rid, "tasks", ...(archived ? [".archive"] : []), `${tid}.files`);
  }

  /** 全部を確かめる（何も書かない）。だめなら EvidenceFileError */
  check(inputs: readonly EvidenceFileInput[], actor?: string): (EvidenceFileInput & { file: Omit<EvidenceFile, "criterionText"> })[] {
    const text = (v?: string) => (v?.trim() ? v.trim() : undefined);
    return inputs.map((input) => {
      const name = input.name.trim().split(/[\\/]/).pop() ?? "";
      if (!name) throw new EvidenceFileError("ファイル名がありません");
      let info: ReturnType<typeof inspectAttachment<(typeof EVIDENCE_FILE_FORMAT_LIST)[number]>>;
      try {
        info = inspectAttachment(input.data, name, EVIDENCE_FILE_FORMAT_LIST);
      } catch (e) {
        throw e instanceof AttachmentError ? new EvidenceFileError(e.message) : e;
      }
      const createdAt = nowIso();
      const file: Omit<EvidenceFile, "criterionText"> = {
        id: newFileId("E", createdAt),
        name,
        format: info.format,
        bytes: input.data.length,
        ...(text(input.description) ? { description: text(input.description) } : {}),
        ...(text(input.criterionId) ? { criterionId: text(input.criterionId) } : {}),
        ...(info.width ? { width: info.width, height: info.height } : {}),
        createdAt,
        ...(actor ? { createdBy: actor } : {}),
      };
      return { ...input, file };
    });
  }

  /**
   * 確かめたファイルの原本を置き、一覧に足す操作を返す。途中で失敗したら置いたものを消して投げる。
   * 一覧に載せられなかったら、呼ぶ側が discard で消す
   */
  async place(rid: string, tid: string, checked: ReturnType<EvidenceFileStore["check"]>): Promise<EvidenceFileOp[]> {
    const placed: string[] = [];
    try {
      for (const { data, file } of checked) {
        const tmp = join(this.dir(rid, tid), `.tmp-${file.id}`);
        await dataFs.mkdir(tmp, { recursive: true });
        await dataFs.writeFile(join(tmp, `file.${extOf(file.format)}`), data);
        await dataFs.writeFile(join(tmp, "meta.json"), JSON.stringify({ id: file.id, format: file.format, bytes: file.bytes, sha256: sha256(data) }, null, 2) + "\n");
        await dataFs.rename(tmp, join(this.dir(rid, tid), file.id));
        placed.push(file.id);
      }
    } catch (e) {
      await this.discard(rid, tid, [...placed, ...checked.map((c) => `.tmp-${c.file.id}`)]);
      throw e;
    }
    return checked.map(({ file }) => ({ op: "add", file }));
  }

  /** 原本を消す（一覧から外した後・一覧に載らなかったもの）。先に名前を変えてから消す。無ければ何もしない */
  async discard(rid: string, tid: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const from = join(this.dir(rid, tid), id);
      const del = join(this.dir(rid, tid), `.del-${id.replace(/^\./, "")}-${randomBytes(2).toString("hex")}`);
      if (await dataFs.rename(from, del).then(() => true, () => false)) await dataFs.rm(del, { recursive: true, force: true });
    }
  }

  /**
   * 一覧にあるファイルの原本を読む。ID・保存したときの形式・大きさ・sha256 と合うかを確かめる（差し替えやシンボリックリンクは断る）。
   * archived はアーカイブしたタスク。アーカイブの途中で止まって原本が通常の側に残っていれば、そこを読む
   */
  async content(rid: string, tid: string, file: EvidenceFile, archived = false): Promise<Buffer> {
    if (!EVIDENCE_FILE_ID.test(file.id)) throw new EvidenceFileError(`証拠のファイル ${file.id} の ID が読めません`);
    let base = this.dir(rid, tid, archived);
    if (archived && !(await exists(base)) && !(await exists(join(this.requestsDir, rid, "tasks", `${tid}.md`)))) base = this.dir(rid, tid);
    const dir = join(base, file.id);
    const meta = await readFile(join(dir, "meta.json"), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>, () => undefined);
    const path = join(dir, `file.${extOf(file.format)}`);
    const st = await lstat(path).catch(() => undefined);
    if (!meta || !st?.isFile()) throw new EvidenceFileError(`証拠のファイル ${file.id} の原本がありません`);
    const data = await readFile(path);
    if (meta.id !== file.id || meta.format !== file.format || meta.bytes !== file.bytes || data.length !== file.bytes || sha256(data) !== meta.sha256) {
      throw new EvidenceFileError(`証拠のファイル ${file.id} の原本が保存したときと変わっています`);
    }
    return data;
  }
}

const exists = (p: string) => access(p).then(() => true, () => false);

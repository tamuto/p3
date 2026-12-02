import { access, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseFrontmatter, stringifyFrontmatter } from "./frontmatter.ts";
import { dataFs, createExclusive, nowIso, withFileLock, writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";

export interface Entity {
  id: string;
  rev: number;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
  body: string;
}

export class ConflictError extends Error {
  constructor(
    public id: string,
    public expected: number,
    public actual: number,
  ) {
    super(`${id}: rev conflict (expected ${expected}, actual ${actual})`);
  }
}

export class NotFoundError extends Error {
  constructor(public id: string) {
    super(`${id} not found`);
  }
}

/** エンティティをどこに置き、どう採番するか */
export interface Layout {
  /** エンティティのファイル */
  path(id: string): string;
  /** ディスク上にある ID */
  scan(): Promise<string[]>;
  /** 採番で使わない ID（アーカイブ済みなど。読み込みの対象ではない） */
  reserved?(): Promise<string[]>;
  /** 新しい ID。attempt は衝突してやり直した回数 */
  nextId(existing: string[], attempt: number): string;
  /** アーカイブ: 移す元と先。also: 一緒に移すもの（タスクの証拠のファイルのフォルダ。無ければ移さない） */
  archive(id: string): { from: string; to: string; also?: { from: string; to: string }[] };
}

export interface CollectionOptions<T extends Entity> {
  layout: Layout;
  normalize: (data: Record<string, unknown>, body: string, id: string) => T;
  /** frontmatter に書くキー順 */
  keyOrder: (keyof T)[];
  /** ファイルに書かないキー（場所から決まるもの） */
  derived?: (keyof T)[];
  /** 書く直前の加工（ステータスを変えた日時の記録など）。prev は作成時 undefined */
  beforeWrite?: (prev: T | undefined, next: T) => T;
  /**
   * 読めた値ではなくファイルの元の値のまま書き戻すキー（直接編集で壊れた項目を、関係のない更新で黙って消さない）。
   * 更新の patch に含めたキーは patch の値を書く
   */
  keepRaw?: (item: T) => readonly string[];
  /**
   * 別のプロセス（CLI・serve）と、読み直しから書く・移すまでを1つずつにするロックのファイル（ID ごと）。更新・アーカイブ・作成で取る。
   * 要望とそのタスクは同じロック（要望ごと）を使うので、タスクの更新と要望のアーカイブが重なっても、移した後のファイルを書き戻さない
   */
  lock?: (id: string) => string | undefined;
}

/** ロックを待ちきれなかったときの案内 */
const LOCK_BUSY = "別のプロセスがこの要望を保存中です。少し待ってやり直してください";

/** 全件の読み込みの準備（prepareLoad）。commit で読んだ結果を公開し、abort で捨てる */
export interface PreparedLoad {
  /** 読めた ID（読めなかったものは含まない） */
  ids: string[];
  commit(): void;
  abort(): void;
}

/** extra: frontmatter のうち、この版が知らない項目（新しい版が足した項目など）。書き戻すときに残す */
type ReadResult<T> = { item: T; extra: Record<string, unknown> } | { error: string } | { missing: true };

/**
 * 1エンティティ = 1 Markdown ファイル（YAML frontmatter + 本文）のコレクション。
 * メモリ上にキャッシュし、ファイル変更（人手・AI・Codex・git pull）は reload() で取り込む。
 *
 * 全件の読み込み（load / prepareLoad）は、読み終えてから入れ替える（読んでいる途中の空や半分の状態を見せない）。
 * 読み込みの間に作成・更新・アーカイブ・1件の読み直しがあった ID は、読んだ結果ではなくその時点の状態を残す
 * （読み込みが先に読んだ古い内容で、後の書き込みを戻さない）。
 */
export class MarkdownCollection<T extends Entity> {
  private items = new Map<string, T>();
  /** 読めないファイル。壊れたファイルで全体が落ちないようにする */
  readonly errors = new Map<string, string>();
  private layout: Layout;
  /** 進行中の全件の読み込みごとの「その間に変わった ID」 */
  private loads = new Set<Set<string>>();

  constructor(private opts: CollectionOptions<T>) {
    this.layout = opts.layout;
  }

  async load(): Promise<void> {
    (await this.prepareLoad()).commit();
  }

  /** ディスクから全件を読む。公開は commit でまとめて（同期で）行う */
  async prepareLoad(): Promise<PreparedLoad> {
    const touched = new Set<string>();
    this.loads.add(touched);
    const items = new Map<string, T>();
    const errors = new Map<string, string>();
    try {
      for (const id of await this.layout.scan()) {
        const r = await this.read(id);
        if ("item" in r) items.set(id, r.item);
        else if ("error" in r) errors.set(id, r.error);
      }
    } catch (e) {
      this.loads.delete(touched);
      throw e;
    }
    return {
      ids: [...items.keys()],
      commit: () => {
        if (!this.loads.delete(touched)) return;
        for (const id of touched) {
          const live = this.items.get(id);
          if (live) items.set(id, live);
          else items.delete(id);
          const err = this.errors.get(id);
          if (err !== undefined) errors.set(id, err);
          else errors.delete(id);
        }
        this.items = items;
        this.errors.clear();
        for (const [id, e] of errors) this.errors.set(id, e);
      },
      abort: () => void this.loads.delete(touched),
    };
  }

  /**
   * 1件をディスクから読むだけ（読み込んだ内容・索引・変更通知には触れない）。監視に頼らずに今のファイルを確かめるため。
   * 無ければ { missing }、読めなければ { error }
   */
  peek(id: string): Promise<ReadResult<T>> {
    return this.read(id);
  }

  private async read(id: string): Promise<ReadResult<T>> {
    try {
      const { data, body } = parseFrontmatter(await readFile(this.layout.path(id), "utf8"));
      const item = this.opts.normalize(data, body, id);
      const known = new Set<string>(["body", ...(this.opts.keyOrder as string[]), ...((this.opts.derived ?? []) as string[]), ...Object.keys(item)]);
      const extra = Object.fromEntries(Object.entries(data).filter(([k]) => !known.has(k)));
      for (const k of this.opts.keepRaw?.(item) ?? []) if (k in data) extra[k] = data[k];
      return { item, extra };
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? { missing: true } : { error: String(e) };
    }
  }

  private touch(id: string) {
    for (const t of this.loads) t.add(id);
  }

  private put(id: string, item: T) {
    this.items.set(id, item);
    this.touch(id);
  }

  /** 1件を読み直す。消えていれば除く */
  async reload(id: string): Promise<void> {
    this.apply(id, await this.read(id));
  }

  private apply(id: string, r: ReadResult<T>) {
    if ("item" in r) {
      this.put(id, r.item);
      this.errors.delete(id);
    } else {
      this.items.delete(id);
      if ("error" in r) this.errors.set(id, r.error);
      else this.errors.delete(id);
      this.touch(id);
    }
  }

  list(): T[] {
    return [...this.items.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  }

  get(id: string): T | undefined {
    return this.items.get(id);
  }

  require(id: string): T {
    const v = this.items.get(id);
    if (!v) throw new NotFoundError(id);
    return v;
  }

  path(id: string) {
    return this.layout.path(id);
  }

  private serialize(item: T, extra: Record<string, unknown> = {}): string {
    const { body, ...rest } = item;
    const skip = new Set<string>(["body", ...((this.opts.derived ?? []) as string[])]);
    const ordered: Record<string, unknown> = {};
    // extra に知っているキーがあるのは keepRaw のとき（元の値のまま書く）
    for (const k of this.opts.keyOrder) if (!skip.has(k as string)) ordered[k as string] = k in extra ? extra[k as string] : (rest as Record<string, unknown>)[k as string];
    for (const [k, v] of Object.entries(rest)) if (!(k in ordered) && !skip.has(k)) ordered[k] = v;
    for (const [k, v] of Object.entries(extra)) if (!(k in ordered) && !skip.has(k)) ordered[k] = v;
    return stringifyFrontmatter(ordered, body);
  }

  /** 作る。省いた項目は normalize の既定値になる */
  async create(input: Partial<Omit<T, "id" | "rev" | "createdAt" | "updatedAt">>, actor?: string): Promise<T> {
    // タスクは要望のロックの中で作る（要望のアーカイブと重なって、移した後のフォルダに作らない）。要望（ID は新しく作る）は取らない
    return this.locked("", () => this.createUnlocked(input, actor));
  }

  private async createUnlocked(input: Partial<Omit<T, "id" | "rev" | "createdAt" | "updatedAt">>, actor?: string): Promise<T> {
    // アーカイブ済みの ID も使わない（アーカイブしたタスクへの関係が新しいタスクを指さないように）
    const existing = [...new Set([...this.items.keys(), ...(await this.layout.scan()), ...((await this.layout.reserved?.()) ?? [])])];
    // 別のプロセス（CLI・AI）と同時に作っても、排他作成で衝突を検出して次の ID にする
    for (let attempt = 0; ; attempt++) {
      const id = this.layout.nextId(existing, attempt);
      const now = nowIso();
      const item = this.opts.normalize({}, "", id);
      Object.assign(item, input, { id, rev: 1, createdAt: now, updatedAt: now, updatedBy: actor });
      const final = this.opts.beforeWrite?.(undefined, item) ?? item;
      Object.assign(item, final);
      if (await createExclusive(this.layout.path(id), this.serialize(item))) {
        this.put(id, item);
        return item;
      }
      existing.push(id);
    }
  }

  /**
   * 決めた ID で作る（予約した ID で作り直せるように）。既にファイルがあれば書かずに undefined（排他作成）
   */
  async createAt(id: string, input: Partial<Omit<T, "id" | "rev" | "createdAt" | "updatedAt">>, actor?: string): Promise<T | undefined> {
    const now = nowIso();
    const item = this.opts.normalize({}, "", id);
    Object.assign(item, input, { id, rev: 1, createdAt: now, updatedAt: now, updatedBy: actor });
    Object.assign(item, this.opts.beforeWrite?.(undefined, item) ?? item);
    if (!(await createExclusive(this.layout.path(id), this.serialize(item)))) return undefined;
    this.put(id, item);
    return item;
  }

  /**
   * 部分更新。expectedRev を渡すと楽観ロック（AI が古い状態を元に上書きするのを防ぐ）。
   * patch に関数を渡すと、直前に読み直した今の値から patch を作る（基準の操作のように、今の値に当てる変更）。関数が投げたら書かない
   */
  async update(id: string, patch: Partial<T> | ((cur: T) => Partial<T>), opts: { expectedRev?: number; actor?: string } = {}): Promise<T> {
    return this.locked(id, () => this.updateUnlocked(id, patch, opts));
  }

  /** ロックの中で動かす（ロックを持たないコレクションはそのまま） */
  private locked<R>(id: string, fn: () => Promise<R>): Promise<R> {
    const lock = this.opts.lock?.(id);
    return lock ? withFileLock(lock, fn, { busyMessage: LOCK_BUSY }) : fn();
  }

  private async updateUnlocked(id: string, patch: Partial<T> | ((cur: T) => Partial<T>), opts: { expectedRev?: number; actor?: string }): Promise<T> {
    // 外部での編集を取りこぼさないよう、更新の直前にディスクから読み直す。
    // この版が知らない項目（新しい版の p3 が書いた項目）は消さずに書き戻す（古い版の更新で親子などが消えないように）
    const r = await this.read(id);
    this.apply(id, r);
    const extra = "item" in r ? { ...r.extra } : {};
    const cur = this.require(id);
    if (opts.expectedRev !== undefined && opts.expectedRev !== cur.rev) {
      throw new ConflictError(id, opts.expectedRev, cur.rev);
    }
    if (typeof patch === "function") patch = patch(cur);
    // patch で書き換えるキーは、元の値を残す対象（keepRaw・知らない項目）から外す
    for (const k of Object.keys(patch)) delete extra[k];
    const merged = {
      ...cur,
      ...patch,
      id,
      rev: cur.rev + 1,
      createdAt: cur.createdAt,
      updatedAt: nowIso(),
      updatedBy: opts.actor ?? cur.updatedBy,
    } as T;
    const next = this.opts.beforeWrite?.(cur, merged) ?? merged;
    await writeFileAtomic(this.layout.path(id), this.serialize(next, extra));
    this.put(id, next);
    return next;
  }

  /** 物理削除はせず .archive/ へ移す */
  async archive(id: string): Promise<void> {
    return this.locked(id, () => this.archiveUnlocked(id));
  }

  private async archiveUnlocked(id: string): Promise<void> {
    // ロックの中で読み直す（別のプロセスが先に移した・消したなら無い）
    this.apply(id, await this.read(id));
    this.require(id);
    const { from, to, also = [] } = this.layout.archive(id);
    const exists = (p: string) => access(p).then(() => true, () => false);
    // 既にアーカイブに同じ ID があれば上書きしない（rename は黙って置き換えるので先に確かめる）
    for (const t of [to, ...also.map((a) => a.to)]) if (await exists(t)) throw new Error(`${id} は既にアーカイブにあります（${t}）。上書きしません`);
    await dataFs.mkdir(dirname(to), { recursive: true });
    await dataFs.rename(from, to);
    // 一緒に移すもの。移せなければエンティティも戻して投げる（通常の側に原本だけを残さない）。途中で止まったときは、
    // アーカイブした側を読むとき通常の側の残りも読む（core/store/evidenceFiles.ts の content）
    for (const a of also) {
      if (!(await exists(a.from))) continue;
      try {
        await dataFs.rename(a.from, a.to);
      } catch (e) {
        await dataFs.rename(to, from);
        throw e;
      }
    }
    this.items.delete(id);
    this.touch(id);
  }
}

/** ディレクトリの中の "<ID>.md"（タスク）。ID は要望の中の連番 */
export function fileLayout(dir: string, idPattern: RegExp, format: (n: number) => string): Layout {
  /** ディレクトリの中の有効な名前の ID（中身は読まないので、壊れたファイルでも ID は予約される） */
  const ids = async (d: string) =>
    (await readdir(d).catch(() => [] as string[]))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .filter((id) => idPattern.test(id));
  return {
    path: (id) => join(dir, `${id}.md`),
    scan: () => ids(dir),
    reserved: () => ids(join(dir, ".archive")),
    nextId: (existing, attempt) => {
      const nums = existing.map((id) => Number(/\d+/.exec(id)?.[0] ?? 0));
      return format((nums.length ? Math.max(...nums) : 0) + 1 + attempt);
    },
    archive: (id) => ({
      from: join(dir, `${id}.md`),
      to: join(dir, ".archive", `${id}.md`),
      also: [{ from: join(dir, `${id}.files`), to: join(dir, ".archive", `${id}.files`) }],
    }),
  };
}

/** "<ID>/<file>"（要望）。フォルダごと1件で、ID は新しく作る */
export function folderLayout(dir: string, file: string, idPattern: RegExp, newId: () => string): Layout {
  return {
    path: (id) => join(dir, id, file),
    scan: async () =>
      (await readdir(dir, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory() && idPattern.test(d.name))
        .map((d) => d.name),
    nextId: () => newId(),
    archive: (id) => ({ from: join(dir, id), to: join(dir, ".archive", id) }),
  };
}

import { randomInt } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { DATA_FORMAT, PROJECT_FILE, protectDataDir, readDataFormat } from "@infodb/p3-shared/node/dataFormat.ts";
import { dataFs, createExclusive, nowIso, publishExclusive, writeFileAtomic } from "@infodb/p3-shared/node/fsutil.ts";
import { byNewest, cardOf, checkKeyInput, checkValueInput, keyProblem, SYSTEM_KEYS, SYSTEM_PREFIX, systemKey, valueIdProblem, type KeySummary, type MetricKey, type MetricValue, type Problem, type SystemKey } from "../shared/metric.ts";
import type { MilestoneNames } from "../shared/status.ts";

/**
 * 観測の項目キーと値の保存（docs/architecture.md「p3-observer」の「保存」）。プロジェクトのデータのフォルダの observer/metrics/ だけを読み書きする
 * （以前の観測の observer/definitions などは読まない・消さない）。
 *   keys/<キー>.json                 利用者が登録した項目キー（システムの項目は SYSTEM_KEYS で、ファイルを持たない）
 *   value-entries/<キー>/<ID>.json   値の1件（{ format, key, value }）。足すのは新しいファイルを置くことだけで、置いたファイルは書き換えない。
 *                                    別々のブランチ・プロセスで足しても別のファイルが並ぶだけで、git でもぶつからない（データの形 2）
 *   values/<キー>.json               以前の形（{ format, key, seq, values }）。読むことはでき、その項目に書くときに1件1ファイルへ移して消す
 * 値は両方を ID で合わせて読む（同じ ID は1件1ファイルのほう）。値のフォルダを values/ と分けるのは、キー foo の以前のファイル
 * values/foo.json と、キー foo.json の値のフォルダが重ならないようにするため。
 * 項目キーの同時の更新は版の照合に頼る。以前の形からの移しは、項目ごとのロック（value-entries/.locks/<キー>）の中で行い、
 * 並べて移す・消すときに値が欠けたり、消した値が戻ったりしないようにする。
 */
const FORMAT = 1;
const ENTRY_FORMAT = 1;
/** 移しのロックを待つ長さと、ほかのプロセスのロックを残ったものとみなすまでの長さ */
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;
const BASE32 = "0123456789abcdefghjkmnpqrstvwxyz";

export type MetricErrorCode = "invalid" | "not_found" | "conflict" | "in_use" | "forbidden" | "unreadable";
/** 人が指したマイルストーンの版を、値に保存する ID にする（引き直しが無ければそのまま） */
export function milestoneRef(names: MilestoneNames | undefined, version: string | undefined, mode: "read" | "write"): string | undefined {
  if (!version || !names) return version;
  const id = names[mode](version);
  if (id !== undefined) return id;
  if (mode === "read") throw new MetricError("not_found", `マイルストーンがありません: ${version}`);
  throw new MetricError("invalid", `マイルストーンがありません: ${version}`, [{ path: "milestone", message: "登録にあるマイルストーンの版を指定してください" }]);
}

/** 値に付いたマイルストーンの ID と人向けの版の対応（API の milestoneLabels） */
export function milestoneLabels(names: MilestoneNames | undefined, ids: Iterable<string>): Record<string, string> {
  return Object.fromEntries([...new Set(ids)].map((id) => [id, names ? names.label(id) : id]));
}

/**
 * 絞り込みの選択肢: 表示は版、指定（value）は版で引き直せればその版、引き直せないもの（登録から消えた記録）は ID のまま
 */
export function milestoneChoices(names: MilestoneNames | undefined, ids: Iterable<string>): { value: string; label: string }[] {
  return Object.entries(milestoneLabels(names, ids)).map(([id, label]) => ({ value: !names || names.read(label) === id ? label : id, label }));
}

export class MetricError extends Error {
  constructor(
    readonly code: MetricErrorCode,
    message: string,
    readonly problems: Problem[] = [],
    readonly current?: MetricKey,
    /** 読めなかったときの、項目ごとの場所（values/<キー>.json か value-entries/<キー>.json。末尾はどちらも <キー>.json） */
    readonly file?: string,
  ) {
    super(message);
  }
}

interface LegacyFile {
  format: number;
  key: string;
  seq: number;
  values: MetricValue[];
}

/** 新しい値の ID（作成日時 + 乱数。時刻順に並び、別のマシンで同時に振っても実用上重ならない） */
export function newValueId(now = new Date()): string {
  let rand = "";
  for (let i = 0; i < 8; i++) rand += BASE32[randomInt(32)];
  return `V${now.toISOString().replace(/\D/g, "")}-${rand}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MetricStore {
  readonly dir: string;
  constructor(private readonly dataDir: string) {
    this.dir = join(dataDir, "observer", "metrics");
    // データのフォルダへの書き込みはデータの形の版を確かめてから（観測だけで開いたときも）
    protectDataDir(dataDir);
  }
  private keyPath = (key: string) => join(this.dir, "keys", `${key}.json`);
  private legacyPath = (key: string) => join(this.dir, "values", `${key}.json`);
  private entriesDir = (key: string) => join(this.dir, "value-entries", key);
  private entryPath = (key: string, id: string) => join(this.entriesDir(key), `${id}.json`);
  private lockPath = (key: string) => join(this.dir, "value-entries", ".locks", key);

  /** 項目キーの一覧（システムの項目は値が無くても出す）・値に付いたマイルストーン（絞り込みの選択肢）・読めないファイル */
  async list(milestone?: string): Promise<{ keys: KeySummary[]; milestones: string[]; unreadable: { file: string; reason: string }[] }> {
    const unreadable: { file: string; reason: string }[] = [];
    const names = await readdir(join(this.dir, "keys")).catch(() => [] as string[]);
    const user: MetricKey[] = [];
    for (const n of names.filter((f) => f.endsWith(".json")).sort()) {
      try {
        user.push(await this.readKey(n.slice(0, -5)));
      } catch (e) {
        unreadable.push({ file: `keys/${n}`, reason: (e as Error).message });
      }
    }
    const keys: KeySummary[] = [];
    const milestones = new Set<string>();
    for (const k of [...SYSTEM_KEYS, ...user]) {
      try {
        const all = await this.readValues(k.key);
        for (const v of all) if (v.milestone) milestones.add(v.milestone);
        const values = this.filter(all, milestone);
        keys.push({ ...k, count: values.length, ...(values[0] ? { latest: values[0] } : {}), ...cardOf(k, values) });
      } catch (e) {
        unreadable.push({ file: (e instanceof MetricError && e.file) || `values/${k.key}.json`, reason: (e as Error).message });
        keys.push({ ...k, count: 0 });
      }
    }
    return { keys, milestones: [...milestones].sort(), unreadable };
  }

  /** 項目キーと値（新しい順） */
  async get(key: string, milestone?: string): Promise<{ key: MetricKey; values: MetricValue[] }> {
    const k = await this.requireKey(key);
    return { key: k, values: this.filter(await this.readValues(k.key), milestone) };
  }

  async createKey(input: Record<string, unknown>, actor: string): Promise<MetricKey> {
    const { value, problems } = checkKeyInput(input, true);
    if (!value) throw new MetricError("invalid", "項目キーを登録できません", problems);
    const at = nowIso();
    const k: MetricKey = { ...value, rev: 1, createdAt: at, createdBy: actor, updatedAt: at, updatedBy: actor };
    if (!(await createExclusive(this.keyPath(k.key), json({ format: FORMAT, ...k })))) {
      throw new MetricError("invalid", `項目キー ${k.key} はもうあります`, [{ path: "key", message: "同じ項目キーがもうあります" }]);
    }
    return k;
  }

  /** 変える（rev は読んだときの版。違えば競合で今の定義を返す）。値があるあいだは値の形を変えられない。direction を省くと今の向きのまま */
  async updateKey(key: string, rev: number, input: Record<string, unknown>, actor: string): Promise<MetricKey> {
    this.checkUserKey(key, "変えられません");
    const cur = await this.requireKey(key);
    if (cur.rev !== rev) throw new MetricError("conflict", `項目キー ${key} はほかで変わりました（今の版 ${cur.rev}）。読み直してやり直してください`, [], cur);
    const { value, problems } = checkKeyInput({ direction: cur.direction, ...input, key }, false);
    if (!value) throw new MetricError("invalid", "項目キーを変えられません", problems);
    if (value.type !== cur.type && (await this.readValues(key)).length) {
      throw new MetricError("in_use", `項目キー ${key} には値があるので、値の形を変えられません（先に値を消す）`, [{ path: "type", message: "値があるあいだは変えられません" }]);
    }
    const next: MetricKey = { ...value, key, rev: cur.rev + 1, createdAt: cur.createdAt, createdBy: cur.createdBy, updatedAt: nowIso(), updatedBy: actor };
    await writeFileAtomic(this.keyPath(key), json({ format: FORMAT, ...next }));
    return next;
  }

  /** 消す。値があれば断る（先に値を消す） */
  async deleteKey(key: string, rev: number): Promise<void> {
    this.checkUserKey(key, "消せません");
    const cur = await this.requireKey(key);
    if (cur.rev !== rev) throw new MetricError("conflict", `項目キー ${key} はほかで変わりました（今の版 ${cur.rev}）。読み直してやり直してください`, [], cur);
    const n = (await this.readValues(key)).length;
    if (n) throw new MetricError("in_use", `項目キー ${key} には値が ${n} 件あるので消せません（先に値を消す）`);
    await dataFs.unlink(this.keyPath(key));
    await dataFs.unlink(this.legacyPath(key)).catch(() => {});
    await dataFs.rm(this.entriesDir(key), { recursive: true, force: true });
  }

  /** 利用者の値を足す（システムの項目には足せない） */
  async addValue(key: string, input: Record<string, unknown>, actor: string): Promise<MetricValue> {
    this.checkUserKey(key, "値を手で足せません");
    const k = await this.requireKey(key);
    const { value, problems } = checkValueInput(k.type, input, nowIso());
    if (!value) throw new MetricError("invalid", `項目キー ${key} に値を足せません`, problems);
    return this.append(key, value, actor);
  }

  /** 利用者の値を消す（システムの値は消せない）。以前の形の値なら先にその項目を移し、その値のファイルだけを消す */
  async deleteValue(key: string, id: string): Promise<void> {
    this.checkUserKey(key, "値を手で消せません");
    await this.requireKey(key);
    const missing = () => new MetricError("not_found", `項目キー ${key} に値 ${id} はありません`);
    if (valueIdProblem(id)) throw missing();
    if (!(await this.readValues(key)).some((v) => v.id === id)) throw missing();
    await this.migrate(key);
    await dataFs.unlink(this.entryPath(key, id)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw missing();
      throw e;
    });
  }

  /**
   * システムの値を記録する（tasks の操作のその場で呼ぶ）。once のときは、同じ対象の値が既にあれば記録しない。
   * 記録しなかったら undefined
   */
  async recordSystem(key: SystemKey, v: { value: number; target: string; milestone?: string; by?: string; at?: string }, opts: { once?: boolean } = {}): Promise<MetricValue | undefined> {
    const k = systemKey(key);
    if (!k) throw new MetricError("not_found", `システムの項目 ${key} はありません`);
    if (opts.once && (await this.readValues(key)).some((x) => x.target === v.target)) return undefined;
    const at = v.at ?? nowIso();
    return this.append(key, { at, value: v.value, target: v.target, ...(v.milestone ? { milestone: v.milestone } : {}) }, v.by ?? "p3");
  }

  /** 値を1件足す。その項目に以前の形の値があれば先に移す。同じ ID のファイルがあれば（まず無い）振り直し、置いたファイルは書き換えない */
  private async append(key: string, value: Omit<MetricValue, "id" | "by" | "recordedAt">, by: string): Promise<MetricValue> {
    await this.readValues(key); // 読めない値があれば書かない
    await this.migrate(key);
    for (let i = 0; i < 5; i++) {
      const v: MetricValue = { id: newValueId(), ...value, by, recordedAt: nowIso() };
      if (await this.publish(key, v)) return v;
    }
    throw new Error(`項目キー ${key} の値の ID を振れませんでした（同じ ID が続きました）`);
  }

  /** 値のファイルを、無いときだけ置く。置く前にデータの形の版を記録し、記録できない（project.yaml の版が読めない）なら置かない */
  private async publish(key: string, v: MetricValue): Promise<boolean> {
    await dataFs.mkdir(this.entriesDir(key), { recursive: true }); // ここで版を記録する（guardDataWrite）
    const st = readDataFormat(this.dataDir);
    const hasProject = await stat(join(this.dataDir, PROJECT_FILE)).then(() => true, () => false);
    if (hasProject && (st.unreadable || (st.recorded ?? 0) < DATA_FORMAT)) {
      throw new MetricError("unreadable", `${PROJECT_FILE} にデータの形の版 ${DATA_FORMAT} を記録できないので、観測の値を書きません（${PROJECT_FILE} の dataFormat を確かめてください）`);
    }
    return publishExclusive(this.entryPath(key, v.id), json({ format: ENTRY_FORMAT, key, value: v }));
  }

  /**
   * 以前の形 values/<キー>.json の値を、ID と中身をそのままにして1件1ファイルへ移し、全部が置かれたことを確かめてから以前のファイルを消す。
   * 既にある同じ ID のファイルは書き直さない。途中で止まっても、次に書くときにやり直せる。項目ごとのロックの中で、以前のファイルを読み直して行う
   */
  private async migrate(key: string): Promise<void> {
    if (!(await exists(this.legacyPath(key)))) return;
    await this.withLock(key, async () => {
      const legacy = await this.readLegacy(key);
      if (!legacy) return;
      const { values: entries } = await this.readEntries(key);
      const have = new Set(entries.map((v) => v.id));
      for (const v of legacy.values) if (!have.has(v.id)) await this.publish(key, v);
      const after = new Set((await this.readEntries(key)).values.map((v) => v.id));
      const lost = legacy.values.filter((v) => !after.has(v.id)).map((v) => v.id);
      if (lost.length) throw new Error(`values/${key}.json の値を移しきれませんでした（${lost.join(", ")}）。以前のファイルは残しました`);
      await dataFs.unlink(this.legacyPath(key));
    });
  }

  /** 項目ごとのロック（作れなければ待つ。持ち主のプロセスが無い・古すぎるロックは残ったものとして外す） */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const path = this.lockPath(key);
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (!(await createExclusive(path, json({ pid: process.pid, host: hostname(), at: nowIso() })))) {
      if (await staleLock(path)) {
        await dataFs.unlink(path).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new MetricError("conflict", `項目キー ${key} の値をほかのプロセスが移しています。少し待ってからやり直してください`);
      await sleep(20 + randomInt(30));
    }
    try {
      return await fn();
    } finally {
      await dataFs.unlink(path).catch(() => {});
    }
  }

  private checkUserKey(key: string, what: string) {
    if (key.startsWith(SYSTEM_PREFIX)) throw new MetricError("forbidden", `${key} はシステムの項目なので${what}（p3 が記録します）`);
  }

  private filter = (values: MetricValue[], milestone?: string) => (milestone ? values.filter((v) => v.milestone === milestone) : values).slice().sort(byNewest);

  private async requireKey(key: string): Promise<MetricKey> {
    const sys = systemKey(key);
    if (sys) return sys;
    if (keyProblem(key)) throw new MetricError("not_found", `項目キー ${key} はありません`);
    return this.readKey(key);
  }

  private async readKey(key: string): Promise<MetricKey> {
    const text = await readFile(this.keyPath(key), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw new MetricError("not_found", `項目キー ${key} はありません`);
      throw e;
    });
    const raw = parse(text, `keys/${key}.json`);
    if (raw.format !== FORMAT || raw.key !== key || typeof raw.rev !== "number") throw new MetricError("unreadable", `keys/${key}.json の形が違います（format ${String(raw.format)}）`);
    const { value, problems } = checkKeyInput(raw, true);
    if (!value) throw new MetricError("unreadable", `keys/${key}.json が読めません: ${problems.map((p) => `${p.path}: ${p.message}`).join(" / ")}`);
    const meta = (k: "createdAt" | "createdBy" | "updatedAt" | "updatedBy") => (typeof raw[k] === "string" ? { [k]: raw[k] } : {});
    return { ...value, rev: raw.rev, ...meta("createdAt"), ...meta("createdBy"), ...meta("updatedAt"), ...meta("updatedBy") };
  }

  /** その項目の値の全部（以前の形と1件1ファイルを ID で合わせる。同じ ID は1件1ファイルのほう）。読めなければ断る（書き込みもしない） */
  private async readValues(key: string): Promise<MetricValue[]> {
    const legacy = await this.readLegacy(key);
    const { values } = await this.readEntries(key);
    const have = new Set(values.map((v) => v.id));
    return [...values, ...(legacy?.values.filter((v) => !have.has(v.id)) ?? [])];
  }

  private async readLegacy(key: string): Promise<LegacyFile | undefined> {
    const file = `values/${key}.json`;
    const text = await readFile(this.legacyPath(key), "utf8").catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return undefined;
      throw e;
    });
    if (text === undefined) return undefined;
    const bad = (why: string) => new MetricError("unreadable", `${file} ${why}。上書きしません`, [], undefined, file);
    let raw: Record<string, unknown>;
    try {
      raw = parse(text, file);
    } catch {
      throw bad("が JSON として読めません");
    }
    if (raw.format !== FORMAT || raw.key !== key || typeof raw.seq !== "number" || !Array.isArray(raw.values)) throw bad(`の形が違います（format ${String(raw.format)}）`);
    const seen = new Map<string, string>();
    const values: MetricValue[] = [];
    for (const v of raw.values as unknown[]) {
      const p = valueProblem(v);
      if (p) throw bad(`の値が読めません（${p}）`);
      const mv = v as MetricValue;
      const body = JSON.stringify(mv);
      const prev = seen.get(mv.id);
      if (prev !== undefined && prev !== body) throw bad(`に中身の違う同じ ID の値があります（${mv.id}）`);
      if (prev === undefined) values.push(mv);
      seen.set(mv.id, body);
    }
    return { format: FORMAT, key, seq: raw.seq, values };
  }

  private async readEntries(key: string): Promise<{ values: MetricValue[] }> {
    const file = `value-entries/${key}.json`;
    const names = await readdir(this.entriesDir(key)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [] as string[];
      throw e;
    });
    const values: MetricValue[] = [];
    for (const n of names.filter((f) => f.endsWith(".json")).sort()) {
      const id = n.slice(0, -5);
      const where = `value-entries/${key}/${n}`;
      const bad = (why: string) => new MetricError("unreadable", `${where} ${why}。上書きしません`, [], undefined, file);
      const text = await readFile(join(this.entriesDir(key), n), "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
      if (text === undefined) continue; // 読む間に消えた
      let raw: Record<string, unknown>;
      try {
        raw = parse(text, where);
      } catch {
        throw bad("が JSON として読めません");
      }
      const p = raw.format !== ENTRY_FORMAT ? `format ${String(raw.format)}` : raw.key !== key ? `key ${String(raw.key)}` : valueProblem(raw.value);
      if (p) throw bad(`の形が違います（${p}）`);
      const v = raw.value as MetricValue;
      if (v.id !== id) throw bad(`のファイル名と値の ID（${v.id}）が違います`);
      values.push(v);
    }
    return { values };
  }
}

/** 保存された値の1件として読めるか（ID はファイル名に使える形） */
function valueProblem(v: unknown): string | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return "値がオブジェクトではありません";
  const o = v as Record<string, unknown>;
  const idp = valueIdProblem(o.id);
  if (idp) return idp;
  for (const f of ["at", "by", "recordedAt"] as const) if (typeof o[f] !== "string") return `${String(o.id)} の ${f} がありません`;
  if (!("value" in o)) return `${String(o.id)} の value がありません`;
  return undefined;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** ロックが残ったものか（中身が読めない・古すぎる・同じホストで持ち主のプロセスが無い） */
async function staleLock(path: string): Promise<boolean> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return false; // 外れた。もう一度作る
  try {
    const l = JSON.parse(text) as { pid?: number; host?: string; at?: string };
    const at = Date.parse(l.at ?? "");
    if (Number.isNaN(at) || Date.now() - at > LOCK_STALE_MS) return true;
    if (l.host === hostname() && typeof l.pid === "number" && l.pid !== process.pid) {
      try {
        process.kill(l.pid, 0);
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
    return false;
  } catch {
    // 書きかけ（作った直後）は少し待つ。古くなれば上の時刻で外す
    const st = await stat(path).catch(() => undefined);
    return !!st && Date.now() - st.mtimeMs > LOCK_STALE_MS;
  }
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function parse(text: string, file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // 下で断る
  }
  throw new MetricError("unreadable", `${file} が JSON として読めません。上書きしません`);
}

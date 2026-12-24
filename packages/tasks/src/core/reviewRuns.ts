import { readdir } from "node:fs/promises";
import { DataFormatNewerError } from "@infodb/p3-shared/node/dataFormat.ts";
import type { PreflightLogEntry, RunOwner } from "../shared/types.ts";
import { ownerState, systemProbe, type OwnerProbe, type OwnerState } from "./preflight/owner.ts";
import { readJsonRecord, writeJsonRecord } from "./store/jsonRecord.ts";
import { ChatGptAuthError } from "./chatgpt.ts";
import { CodexUnavailableError, CodexUsageLimitError } from "./preflight/codexEngine.ts";
import { LocalResultError, LocalRunError } from "./localRun.ts";

/**
 * レビューの実行の記録の共通部分（マイルストーンレビュー・タスクの AI レビュー）。比較材料と結果の形は各レビューに残し、ここには
 * 「保存の仕方」と「実行中の run の扱い」だけを置く。
 *
 *   - JSON は tmp に書いてから rename する。無いのは not_found、読めないのは broken（一覧からも隠さない）
 *   - 状態は running → completed / failed / cancelled の一方向。終わった run は変えない（finished で断る。遅れて届いた結果も取り込まない）
 *   - 同じ対象（キー）で実行中の run は1つだけ。変える直前に読み直して確かめる
 *   - 実行しているプロセスが死んだと確かめられた run だけ自動で失敗（crashed）にする。分からない run は人が明示して中断する
 *   - 取消は、このプロセスの run なら止め、ほかのプロセスの run なら要求を run.json に書く（所有者が見つけて止める）
 */

/** 履歴の操作の失敗。not_found: 無い / broken: 読めない / bad_id: ID が使えない / exists: 既にある / finished: 終わった run */
export class ReviewStoreError extends Error {
  constructor(
    readonly code: "not_found" | "broken" | "bad_id" | "exists" | "finished",
    message: string,
  ) {
    super(message);
  }
}

/** 取消・中断を受け付けない（終わっている・動いている所有者がいる） */
export class ReviewCancelRefused extends Error {
  constructor(
    readonly code: "finished" | "owner_alive" | "not_needed",
    message: string,
  ) {
    super(message);
  }
}

export const writeJson = writeJsonRecord;

/** run の記録を読む（無ければ not_found、JSON として読めない・形が違えば broken） */
export function readJson<T>(path: string, label: string, check: (x: unknown) => void): Promise<T> {
  const broken = (m: string) => new ReviewStoreError("broken", `レビューの記録を読めません: ${label}（${m}）`);
  return readJsonRecord<T>(path, {
    missing: () => {
      throw new ReviewStoreError("not_found", `レビューの記録がありません: ${label}`);
    },
    invalidJson: (m) => {
      throw broken(m);
    },
    shape: (v) => {
      try {
        check(v);
      } catch (e) {
        throw broken((e as Error).message);
      }
      return v as T;
    },
  });
}

/** フォルダの中のフォルダ（無ければ空。シンボリックリンクは含めない） */
export async function dirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** 開始の日時を run の ID にする形（YYYYMMDD-HHMMSS） */
export const runStamp = (now = new Date()) => now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

/** 開始の日時（このプロセスでは前より必ず後にする。一覧を開始の順に並べるので、同じミリ秒の開始でも順が分かるように） */
let lastStart = 0;
export function startedNow(): string {
  lastStart = Math.max(Date.now(), lastStart + 1);
  return new Date(lastStart).toISOString();
}

/** 実行の記録に共通の項目 */
export interface RunLike {
  id: string;
  /** local は手元のエージェントの結果を待つ run（所有者を持たない。core/localRun.ts） */
  engine: string;
  status: "running" | "completed" | "failed" | "cancelled";
  owner?: RunOwner;
  cancelRequested?: { at: string; by?: string };
  abandoned?: { at: string; by?: string };
  failure?: string;
  error?: string;
  finishedAt?: string;
  log: PreflightLogEntry[];
}

export type RunEnd<R extends RunLike> = Partial<R> & { status: Exclude<RunLike["status"], "running"> };

/** run の保存（キーは対象。マイルストーンの ID・<要望>/<タスク> など） */
export interface RunStore<R extends RunLike, Res> {
  runIds(key: string): Promise<string[]>;
  readRun(key: string, run: string): Promise<R>;
  /** 終わりにする（結果があれば書き終えてから）。終わっていれば finished で断る */
  finish(key: string, run: string, patch: RunEnd<R>, result?: Res): Promise<R>;
  updateRunning(key: string, run: string, fn: (r: R) => R): Promise<R>;
}

/**
 * run.json の終わり・書き換えの規則（各ストアの finish / updateRunning の中身）。write は run.json を書く、writeResult は結果を書く
 */
export async function finishRunFile<R extends RunLike, Res>(
  label: string,
  cur: R,
  patch: RunEnd<R>,
  result: Res | undefined,
  io: { writeRun: (r: R) => Promise<void>; writeResult: (r: Res) => Promise<void> },
): Promise<R> {
  if (cur.status !== "running") throw new ReviewStoreError("finished", `${label} は既に終わっています（${cur.status}）`);
  if (patch.status === "completed") {
    if (result === undefined) throw new Error("completed には結果が要ります");
    await io.writeResult(result);
  }
  const next = { ...cur, ...patch, finishedAt: patch.finishedAt ?? new Date().toISOString() } as R;
  await io.writeRun(next);
  return next;
}

export async function updateRunFile<R extends RunLike>(label: string, cur: R, fn: (r: R) => R, writeRun: (r: R) => Promise<void>): Promise<R> {
  if (cur.status !== "running") throw new ReviewStoreError("finished", `${label} は既に終わっています（${cur.status}）`);
  const next = fn(cur);
  await writeRun(next);
  return next;
}

/**
 * 実行中の run の扱い（回復・二重の開始の確かめ・取消・ログの書き足しと取消の要求の見つけ方・終わりの書き方）。
 * local: このプロセスで動いている run の ID
 */
export class RunControl<R extends RunLike, Res> {
  /** このプロセスで終わったが、終わりを記録できなかった run（ID → 対象・始めたときの記録・書けない理由・書き直す終わり） */
  private unrecorded = new Map<string, { key: string; run: R; reason: string; end: RunEnd<R> }>();

  constructor(
    private store: RunStore<R, Res>,
    private local: { has(id: string): boolean },
    private probe: OwnerProbe = systemProbe,
    private onChange: (key: string, r: R) => void = () => undefined,
  ) {}

  ownerOf(r: R): { state: "local" } | OwnerState {
    if (this.local.has(r.id)) return { state: "local" };
    const u = this.unrecorded.get(r.id);
    if (u) return { state: "dead", reason: `終わりを記録できていません（${u.reason}）` };
    return ownerState(r.owner, this.probe);
  }

  /** 死んだと確かめられた所有者の run を失敗（crashed）にする。先に、このプロセスで終わりを記録できなかった run を書き直す */
  async recoverDead(key: string): Promise<void> {
    await this.recordUnrecorded(key);
    for (const id of await this.store.runIds(key)) {
      const r = await this.store.readRun(key, id).catch(() => undefined);
      if (r?.status !== "running" || this.local.has(r.id) || this.unrecorded.has(r.id)) continue;
      const o = this.ownerOf(r);
      if (o.state !== "dead") continue;
      const fin = await this.store.finish(key, id, { status: "failed", failure: "crashed", error: `実行していたプロセスが途中で終わりました（${o.reason}）` } as RunEnd<R>).catch((e: unknown) => {
        // 確かめた後に、ほかの回復や人の中断が先に終わりを書いた（その記録を保つ）
        if (e instanceof ReviewStoreError && e.code === "finished") return undefined;
        throw e;
      });
      if (fin) this.onChange(key, fin);
    }
  }

  /** 実行中の run（回復した後に残るもの。終わりをまだ記録できない run も、二重に始めないように含める） */
  async findRunning(key: string): Promise<{ run: R; owner: { state: "local" } | OwnerState } | undefined> {
    await this.recoverDead(key);
    for (const { key: k, run } of this.unrecorded.values()) if (k === key) return { run, owner: this.ownerOf(run) };
    for (const id of await this.store.runIds(key)) {
      const r = await this.store.readRun(key, id).catch(() => undefined);
      if (r?.status === "running") return { run: r, owner: this.ownerOf(r) };
    }
    return undefined;
  }

  /**
   * 取り消す。このプロセスの run は abortLocal で止め、ほかのプロセスの run は要求を書く。
   * acknowledgeStopped: 人が「実行しているプロセスは止まっている」と確かめた。所有者が分からない run を記録の上で中断にする
   * （動いていると確かめられる所有者がいれば断る。ほかの環境のプロセスを止めたとは限らない）
   */
  async cancel(key: string, run: string, by: string | undefined, opts: { acknowledgeStopped?: boolean; abortLocal?: () => void; label: string }): Promise<{ run: R; requested: boolean }> {
    const isLocal = this.local.has(run);
    await this.recordUnrecorded(key);
    const out = await (async () => {
      const cur = await this.store.readRun(key, run);
      if (cur.status !== "running") throw new ReviewCancelRefused("finished", `${opts.label} は既に終わっています（${cur.status}）`);
      // 手元のエージェントの結果を待つ run: 待つのをやめる（成果物は残す）
      if (cur.engine === "local") {
        if (opts.acknowledgeStopped) throw new ReviewCancelRefused("not_needed", `${opts.label} は手元のエージェントの run です（--acknowledge-stopped は要りません）`);
        return { run: await this.store.finish(key, run, { status: "cancelled", error: "手元のエージェントの結果を待つのをやめました（成果物のファイルは残します）" } as RunEnd<R>), requested: false };
      }
      const o = this.ownerOf(cur);
      if (opts.acknowledgeStopped && !isLocal) {
        if (o.state === "alive") throw new ReviewCancelRefused("owner_alive", `${opts.label} を実行しているプロセスは動いています。--acknowledge-stopped ではなく取消を使ってください`);
        const fin = await this.store.finish(key, run, {
          status: "cancelled",
          abandoned: { at: new Date().toISOString(), ...(by ? { by } : {}) },
          error: "人が中断しました（ほかの環境で動いているプロセスを止めたとは限りません）",
        } as RunEnd<R>);
        return { run: fin, requested: false };
      }
      if (o.state === "dead") {
        const fin = await this.store.finish(key, run, { status: "failed", failure: "crashed", error: `実行していたプロセスが途中で終わりました（${o.reason}）` } as RunEnd<R>);
        return { run: fin, requested: false };
      }
      const next = await this.store.updateRunning(key, run, (r) => ({ ...r, cancelRequested: { at: new Date().toISOString(), ...(by ? { by } : {}) } }));
      return { run: next, requested: true };
    })();
    opts.abortLocal?.();
    this.onChange(key, out.run);
    return out;
  }

  /**
   * ほかのプロセスからの取消の要求を見つけ、ログを run.json に書き足す。止めるときは返した関数を待つ
   * （途中の書き足しが終わってから返す。終わりを書いた後に、実行中の run.json で上書きしない）
   */
  watch(key: string, run: string, log: readonly PreflightLogEntry[], abort: AbortController, pollMs = 1000): () => Promise<void> {
    let flushed = 0;
    const poll = async () => {
      const cur = await this.store.readRun(key, run);
      if (cur.status !== "running") return abort.abort(new Error("ended"));
      if (cur.cancelRequested) abort.abort(new Error("cancelled"));
      // 書けた分だけ進める（書けなければ次にもう一度書く。書いている間に足した分は次に書く）
      const lines = [...log];
      if (lines.length === flushed) return;
      await this.store.updateRunning(key, run, (r) => ({ ...r, log: lines }));
      flushed = lines.length;
    };
    // 前の分が終わるまで次を始めない（遅い書き足しが、後の書き足しや終わりの記録を上書きしない）
    let tick: Promise<void> | undefined;
    const timer = setInterval(() => {
      tick ??= poll()
        .catch(() => undefined)
        .finally(() => (tick = undefined));
    }, pollMs);
    timer.unref?.();
    return async () => {
      clearInterval(timer);
      await tick;
    };
  }

  /**
   * 終わりを書く（まだ実行中かを確かめてから）。既に終わっていれば、遅れて届いた結果を取り込まない。
   * 書けなくても例外にせず（受け取る人がいないので serve ごと落ちる）、ログに残して覚えておく（recordUnrecorded で書き直す）
   */
  async end(key: string, run: R, end: RunEnd<R>, result?: Res): Promise<void> {
    const at = new Date().toISOString();
    try {
      this.onChange(key, await this.store.finish(key, run.id, { ...end, finishedAt: at }, end.status === "completed" ? result : undefined));
    } catch (e) {
      if (e instanceof ReviewStoreError && e.code === "finished") {
        const cur = await this.store.readRun(key, run.id).catch(() => undefined);
        if (cur) this.onChange(key, cur);
        return;
      }
      const reason = (e as Error).message;
      console.error(`[review] ${key}/${run.id}: 終わりを記録できません: ${reason}`);
      // 結果はもう無いので、成功だったものは失敗にする。失敗・取り消しは元の終わり方のまま書き直す
      const error = `結果を記録できませんでした（${reason}）`;
      const again = end.status === "completed" ? { status: "failed", failure: "error", error, log: [...(end.log ?? []), { at, kind: "error", text: error }] } : end;
      this.unrecorded.set(run.id, { key, run, reason, end: { ...again, finishedAt: at } as RunEnd<R> });
      this.onChange(key, run);
    }
  }

  /**
   * 終わりを記録できなかった run（unrecorded）を書き直す。もう終わっていれば変えない。まだ書けなければ覚えたままにする
   * （例外にしない。残っているかは ownerOf・findRunning で分かる）
   */
  private async recordUnrecorded(key: string): Promise<void> {
    for (const [id, u] of this.unrecorded) {
      if (u.key !== key) continue;
      try {
        const fin = await this.store.finish(key, id, u.end);
        this.unrecorded.delete(id);
        this.onChange(key, fin);
      } catch (e) {
        // もう終わっている・記録ごと消された: 書くことは無い
        if (e instanceof ReviewStoreError && (e.code === "finished" || e.code === "not_found")) this.unrecorded.delete(id);
        else u.reason = (e as Error).message;
      }
    }
  }
}

// --- レビューの実行の共通の骨組み（タスクの AI レビュー・マイルストーンレビュー） ------------------------------------------

type Push = (e: Omit<PreflightLogEntry, "at">) => void;

/** AI の実行の失敗の分類（レビュー 2 つとリリースノートの要約で共通）。invalid は「結果を読めない」のエラー */
export function classifyAiFailure<F extends string = "unavailable" | "usage_limit" | "invalid_output" | "error">(e: unknown, invalid: (e: unknown) => boolean): [F, string] {
  const msg = (e as Error)?.message ?? String(e);
  const kind = e instanceof CodexUnavailableError || e instanceof ChatGptAuthError ? "unavailable" : e instanceof CodexUsageLimitError ? "usage_limit" : invalid(e) ? "invalid_output" : "error";
  return [kind as F, msg];
}

/** 頼む先を選ぶ（明示 → preflight.engine の設定 → codex）。無ければ reviewer は undefined（各機能が unavailable で断る） */
export async function pickReviewer<E extends string, S>(reviewers: Partial<Record<E, S>>, explicit: E | undefined, configured: (() => Promise<E>) | undefined): Promise<{ name: E; reviewer?: S }> {
  const name = explicit ?? (await configured?.().catch(() => "codex" as E)) ?? ("codex" as E);
  return { name, reviewer: reviewers[name] };
}

/**
 * レビューの実行の骨組み: このプロセスの実行・二重の開始の確かめ・実行（ログ・時間切れ・取り消し・ほかのプロセスの取消の要求・失敗の分類・
 * 遅れた結果の拒否）・回復・取り消し・待つ。材料・依頼文・結果の読み方・終わる前の確かめ（after。材料の変化など）は各レビュー
 */
export class ReviewRunner<R extends RunLike, Res, Rec extends { run: R }> {
  private local = new Map<string, { key: string; abort: AbortController; done: Promise<void> }>();
  /** 始めている途中（登録する前）の対象（reserving） */
  private reserved = new Set<string>();
  readonly control: RunControl<R, Res>;

  constructor(
    private store: RunStore<R, Res> & { hasHistory(key: string): Promise<boolean>; get(key: string, run: string): Promise<Rec> },
    private opts: { timeoutMs: number; probe?: OwnerProbe; pollMs?: number; emit: (r: R) => void },
  ) {
    this.control = new RunControl(store, this.local, opts.probe, (_k, r) => opts.emit(r));
  }

  /**
   * 同じ対象の開始を1つだけ進める（確かめてから登録するまでの間に、もう1つ始めない）。最初の待ちより前に取り、終わるか失敗したら外す。
   * 開始の途中なら、待たずに busy が返すエラーを投げる（run はまだ無いので ID は無い）
   */
  async reserving<T>(key: string, work: () => Promise<T>, busy: () => Error): Promise<T> {
    if (this.reserved.has(key)) throw busy();
    this.reserved.add(key);
    try {
      return await work();
    } finally {
      this.reserved.delete(key);
    }
  }

  /** 実行中の run が無いことを確かめてから create を呼ぶ（あれば busy が返すエラーを投げ、何も作らない） */
  async begin(key: string, create: () => Promise<void>, busy: (b: { run: R; owner: { state: "local" } | OwnerState }) => Error): Promise<void> {
    const b = await this.control.findRunning(key);
    if (b) throw busy(b);
    await create();
  }

  /** このプロセスで実行する（終わるのは waitLocal で待つ） */
  launch(key: string, run: R, work: (push: Push, signal: AbortSignal) => Promise<{ result: Res; end?: Partial<R> }>, classify: (e: unknown) => [string, string], after?: (end: RunEnd<R>, push: Push) => Promise<RunEnd<R>>): void {
    const abort = new AbortController();
    const job = { key, abort, done: Promise.resolve() };
    this.local.set(run.id, job);
    this.opts.emit(run);
    const exec = async () => {
      const log: PreflightLogEntry[] = [];
      const push: Push = (e) => log.push({ at: new Date().toISOString(), ...e });
      const { timeoutMs } = this.opts;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([abort.signal, timeout]);
      // ほかのプロセスからの取消の要求を見つけ、ログを run.json に書き足す
      const stopWatch = this.control.watch(key, run.id, log, abort, this.opts.pollMs ?? 1000);
      const failed = ([failure, error]: [string, string]) => {
        push({ kind: "error", text: error });
        return { status: "failed", failure, error } as RunEnd<R>;
      };
      let end: RunEnd<R>;
      let result: Res | undefined;
      try {
        const r = await work(push, signal);
        if (signal.aborted) throw signal.reason;
        result = r.result;
        end = { ...r.end, status: "completed" } as RunEnd<R>;
      } catch (e) {
        if (abort.signal.aborted) {
          end = { status: "cancelled", error: "取り消しました" } as RunEnd<R>;
          push({ kind: "error", text: "取り消しました" });
        } else end = failed(timeout.aborted ? ["timeout", `時間切れです（${Math.round(timeoutMs / 1000)} 秒）`] : classify(e));
      } finally {
        await stopWatch();
      }
      try {
        if (after) end = await after(end, push);
      } catch (e) {
        // 確かめられなかった結果は取り込まない（もともと失敗・取り消しなら、その終わり方のまま）
        const f = failed(classify(e));
        if (end.status === "completed") end = f;
      }
      // 既に終わっていた（人が中断した・回復した）なら、遅れて届いた結果は取り込まない
      await this.control.end(key, run, { ...end, log: [...log] }, result);
    };
    job.done = exec().finally(() => this.local.delete(run.id));
  }

  /**
   * 手元のエージェントの結果を取り込む（core/localRun.ts の complete。状態を確かめてから終える）。
   * ingest が LocalResultError を投げたら何も確定せず、問題をログに残して投げ直す（同じ run でやり直せる）
   */
  async completeLocal(key: string, runId: string, ingest: (run: R) => Promise<{ result: Res; end?: Partial<R> }>): Promise<{ run: R; already: boolean }> {
    const label = `${key}/${runId}`;
    const out = await (async () => {
      const cur = await this.store.readRun(key, runId);
      if (cur.engine !== "local") throw new LocalRunError(`${label} は手元のエージェントの run ではありません（engine: ${cur.engine}）`);
      if (cur.status === "completed") return { run: cur, already: true };
      if (cur.status !== "running") throw new LocalRunError(`${label} は${cur.status === "cancelled" ? "取り消し済み" : "終わった run"}です（取り込めません）。やり直すなら --prepare から`);
      const at = new Date().toISOString();
      try {
        const got = await ingest(cur);
        const end = { ...got.end, status: "completed", log: [...cur.log, { at, kind: "info", text: "手元のエージェントの結果を取り込みました" }] } as RunEnd<R>;
        return { run: await this.store.finish(key, runId, end, got.result), already: false };
      } catch (e) {
        if (!(e instanceof LocalResultError)) throw e;
        await this.store.updateRunning(key, runId, (r) => ({ ...r, log: [...r.log, ...e.problems.map((p) => ({ at, kind: "error" as const, text: `取り込めません: ${p}` }))] }));
        throw e;
      }
    })();
    if (!out.already) this.opts.emit(out.run);
    return out;
  }

  /** 死んだ所有者の run を回復する（一覧・取得の前に） */
  async recover(key: string): Promise<void> {
    if (!(await this.store.hasHistory(key))) return;
    // 自分より新しい形のデータでは回復を書かず、今の記録をそのまま見せる
    await this.control.recoverDead(key).catch((e: unknown) => {
      if (!(e instanceof DataFormatNewerError)) throw e;
    });
  }

  /** 記録（実行中なら所有者の状態を添える） */
  async get(key: string, run: string): Promise<Rec & { owner?: { state: "local" } | OwnerState }> {
    await this.recover(key);
    const rec = await this.store.get(key, run);
    return { ...rec, ...(rec.run.status === "running" ? { owner: this.control.ownerOf(rec.run) } : {}) };
  }

  /** 取り消す（このプロセスの run は止め、ほかのプロセスの run は要求を書く。acknowledgeStopped は人が止まっていると確かめた run を記録の上で中断にする） */
  cancel(key: string, run: string, by: string | undefined, opts: { acknowledgeStopped?: boolean } = {}): Promise<{ run: R; requested: boolean }> {
    const local = this.local.get(run);
    return this.control.cancel(key, run, by, { ...opts, label: `${key}/${run}`, abortLocal: () => local?.abort.abort(new Error("cancelled")) });
  }

  async waitLocal(run: string): Promise<void> {
    await this.local.get(run)?.done;
  }

  running(): number {
    return this.local.size;
  }

  /** このプロセスの実行が全部終わるまで待つ（cancel: 先に全部を取り消す） */
  async settle(opts: { cancel?: boolean } = {}): Promise<void> {
    const jobs = [...this.local.values()];
    if (opts.cancel) for (const j of jobs) j.abort.abort(new Error("cancelled"));
    await Promise.allSettled(jobs.map((j) => j.done));
  }
}

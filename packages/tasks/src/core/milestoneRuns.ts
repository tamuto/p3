import { randomBytes } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { dataFs, withFileLock } from "@infodb/p3-shared/node/fsutil.ts";
import { dirs, finishRunFile, readJson, ReviewStoreError, runStamp, updateRunFile, writeJson, type RunEnd, type RunLike, type RunStore } from "./reviewRuns.ts";

/**
 * マイルストーンごとの run の保存（マイルストーンのレビュー・手元のエージェントのリリースノートの要約）。
 *
 *   <data>/<dir>/<マイルストーンID>/<run>/input.json    固定した材料（作ったら変えない）
 *   <data>/<dir>/<マイルストーンID>/<run>/run.json      実行の記録
 *   <data>/<dir>/<マイルストーンID>/<run>/<結果>         確定した結果（completed のときだけ。書き終えてから completed にする）
 *   <data>/<dir>/.locks/<マイルストーンID>.lock        状態を変えるときのロック（プロセス間）
 *
 *   - 状態の規則は reviewRuns.ts（running → completed / failed / cancelled の一方向。終わった run は変えない）
 *   - パスの ID（マイルストーン・run）は形を確かめ、保存先の外を指すもの・「.」「..」は断る。同じ run は作り直さない
 */

const MILESTONE_ID = /^[A-Za-z0-9._-]+$/;

export function checkMilestoneKey(id: string): void {
  if (!MILESTONE_ID.test(id) || id === "." || id === "..") throw new ReviewStoreError("bad_id", `マイルストーンの ID に使えません: ${JSON.stringify(id)}（英数字と . _ -）`);
}

export interface MilestoneRunSpec {
  /** データのフォルダの下の置き場所 */
  dir: string;
  /** run の ID の頭（MR・RG） */
  prefix: string;
  /** 記録の名前（エラーの文） */
  what: string;
  /** 確定した結果のファイル */
  resultFile: string;
  checkRun: (x: unknown) => void;
  checkInput: (x: unknown) => void;
  checkResult: (x: unknown) => void;
}

export class MilestoneRunFiles<I, R extends RunLike & { milestone: string }, Res> implements RunStore<R, Res> {
  private runId: RegExp;

  constructor(
    readonly dataDir: string,
    protected spec: MilestoneRunSpec,
  ) {
    this.runId = new RegExp(`^${spec.prefix}-\\d{8}-\\d{6}-[0-9a-f]{4}$`);
  }

  get dir() {
    return join(this.dataDir, this.spec.dir);
  }

  isRunId(id: string): boolean {
    return this.runId.test(id);
  }

  checkRunId(id: string): void {
    if (!this.isRunId(id)) throw new ReviewStoreError("bad_id", `${this.spec.what}の run の ID ではありません: ${JSON.stringify(id)}（${this.spec.prefix}-YYYYMMDD-HHMMSS-xxxx）`);
  }

  newRunId(now = new Date()): string {
    return `${this.spec.prefix}-${runStamp(now)}-${randomBytes(2).toString("hex")}`;
  }

  private within(...parts: string[]): string {
    const p = resolve(this.dir, ...parts);
    if (!p.startsWith(resolve(this.dir) + sep)) throw new ReviewStoreError("bad_id", `保存先の外を指します: ${parts.join("/")}`);
    return p;
  }

  milestoneDir(mid: string): string {
    checkMilestoneKey(mid);
    return this.within(mid);
  }

  runDir(mid: string, run: string): string {
    checkMilestoneKey(mid);
    this.checkRunId(run);
    return this.within(mid, run);
  }

  /** マイルストーンの状態を変えるときのロック（ほかのプロセスの開始・終わり・取消と1つずつにする） */
  withLock<T>(mid: string, fn: () => Promise<T>): Promise<T> {
    checkMilestoneKey(mid);
    return withFileLock(join(this.dir, ".locks", `${mid}.lock`), fn, {
      busyMessage: `マイルストーン ${mid} の${this.spec.what}の記録を変えられませんでした（別のプロセスが使っています。少し待ってやり直してください）`,
    });
  }

  /** 履歴のあるマイルストーン（run のフォルダが1つでもあるもの。project.yaml に無い孤立も含む） */
  async milestones(): Promise<string[]> {
    const out: string[] = [];
    for (const d of await dirs(this.dir)) {
      if (d.startsWith(".") || !MILESTONE_ID.test(d) || d === "..") continue;
      if ((await dirs(join(this.dir, d))).some((r) => this.isRunId(r))) out.push(d);
    }
    return out.sort();
  }

  async hasHistory(mid: string): Promise<boolean> {
    return (await this.runIds(mid)).length > 0;
  }

  /** run の ID（新しい順） */
  async runIds(mid: string): Promise<string[]> {
    return (await dirs(this.milestoneDir(mid))).filter((r) => this.isRunId(r)).sort().reverse();
  }

  /** 新しい run を作る（input.json と running の run.json）。同じ ID が既にあれば exists で断る。呼ぶ側がロックの中で呼ぶ */
  async create(input: I, run: R): Promise<void> {
    const dir = this.runDir(run.milestone, run.id);
    await dataFs.mkdir(this.milestoneDir(run.milestone), { recursive: true });
    try {
      await dataFs.mkdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new ReviewStoreError("exists", `既にある run です: ${run.milestone}/${run.id}`);
      throw e;
    }
    await writeJson(join(dir, "input.json"), input);
    await writeJson(join(dir, "run.json"), run);
  }

  readRun(mid: string, run: string): Promise<R> {
    return readJson<R>(join(this.runDir(mid, run), "run.json"), `${mid}/${run}`, (x) => {
      const r = x as Partial<RunLike> & { milestone?: unknown; startedAt?: unknown };
      if (typeof r.id !== "string" || typeof r.milestone !== "string" || typeof r.startedAt !== "string") throw new Error("形が違います");
      if (!Array.isArray(r.log)) throw new Error("log がありません");
      this.spec.checkRun(x);
    });
  }

  readInput(mid: string, run: string): Promise<I> {
    return readJson<I>(join(this.runDir(mid, run), "input.json"), `${mid}/${run} の input.json`, this.spec.checkInput);
  }

  readResult(mid: string, run: string): Promise<Res> {
    return readJson<Res>(join(this.runDir(mid, run), this.spec.resultFile), `${mid}/${run} の ${this.spec.resultFile}`, this.spec.checkResult);
  }

  /** 1回分（無ければ not_found、どれかが読めなければ broken） */
  async get(mid: string, run: string): Promise<{ run: R; input: I; result?: Res }> {
    const r = await this.readRun(mid, run);
    const input = await this.readInput(mid, run);
    const result = r.status === "completed" ? await this.readResult(mid, run) : undefined;
    return { run: r, input, ...(result ? { result } : {}) };
  }

  /** run.json を書き換える（呼ぶ側がロックの中で呼ぶ）。終わった run は finished で断る */
  async updateRunning(mid: string, run: string, fn: (r: R) => R): Promise<R> {
    return updateRunFile(`${mid}/${run}`, await this.readRun(mid, run), fn, (r) => writeJson(join(this.runDir(mid, run), "run.json"), r));
  }

  /** 終わりにする（呼ぶ側がロックの中で呼ぶ）。completed は結果を書き終えてから。既に終わっていれば finished で断り、何も書かない */
  async finish(mid: string, run: string, patch: RunEnd<R>, result?: Res): Promise<R> {
    const dir = this.runDir(mid, run);
    return finishRunFile(`${mid}/${run}`, await this.readRun(mid, run), patch, result, {
      writeRun: (r) => writeJson(join(dir, "run.json"), r),
      writeResult: (r) => writeJson(join(dir, this.spec.resultFile), r),
    });
  }
}

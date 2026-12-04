import {
  REVIEW_STATUSES,
  REVIEW_VERDICTS,
  type ReviewInput,
  type ReviewListItem,
  type ReviewResult,
  type ReviewRun,
  type ReviewVerdict,
} from "../shared/milestoneReview.ts";
import { ReviewStoreError } from "../../../core/reviewRuns.ts";
import { checkMilestoneKey, MilestoneRunFiles } from "../../../core/milestoneRuns.ts";

export { ReviewStoreError };

/**
 * マイルストーンレビューの履歴（保存の形と規則は core/milestoneRuns.ts。結果は review.json）。
 *
 *   <data>/milestone-reviews/<マイルストーンID>/<run>/input.json    固定した比較材料（作ったら変えない）
 *   <data>/milestone-reviews/<マイルストーンID>/<run>/run.json      実行の記録（状態・実行者・エンジン・所有者・失敗の理由・取消の要求）
 *   <data>/milestone-reviews/<マイルストーンID>/<run>/review.json   結果（completed のときだけ。書き終えてから completed にする）
 *
 *   - 今の要望・目的と比べても、過去の input / review は変えない
 */

export const MILESTONE_REVIEWS_DIR = "milestone-reviews";
const PREFIX = "MR";
const RUN_ID = /^MR-\d{8}-\d{6}-[0-9a-f]{4}$/;

export const checkReviewMilestoneId = checkMilestoneKey;

export function checkRunId(id: string): void {
  if (!RUN_ID.test(id)) throw new ReviewStoreError("bad_id", `レビューの run の ID ではありません: ${JSON.stringify(id)}（MR-YYYYMMDD-HHMMSS-xxxx）`);
}

export function newReviewRunId(now = new Date()): string {
  return new MilestoneReviewStore("").newRunId(now);
}

export class MilestoneReviewStore extends MilestoneRunFiles<ReviewInput, ReviewRun, ReviewResult> {
  constructor(dataDir: string) {
    super(dataDir, {
      dir: MILESTONE_REVIEWS_DIR,
      prefix: PREFIX,
      what: "レビュー",
      resultFile: "review.json",
      checkRun: checkRunShape,
      checkInput: (x) => {
        const i = x as Partial<ReviewInput>;
        if (!i.milestone || !Array.isArray(i.units) || !Array.isArray(i.requests) || typeof i.hash !== "string") throw new Error("形が違います");
      },
      checkResult: (x) => {
        const r = x as Partial<ReviewResult>;
        if (typeof r.overall !== "string" || !Array.isArray(r.units)) throw new Error("形が違います");
      },
    });
  }

  /** 一覧（新しい順）。読めない記録も broken として出す */
  async list(mid: string): Promise<ReviewListItem[]> {
    const out: ReviewListItem[] = [];
    for (const id of await this.runIds(mid)) {
      try {
        const rec = await this.get(mid, id);
        const verdicts: Partial<Record<ReviewVerdict, number>> = {};
        for (const u of rec.result?.units ?? []) verdicts[u.verdict] = (verdicts[u.verdict] ?? 0) + 1;
        out.push({
          state: "ok",
          run: rec.run,
          units: rec.input.units,
          ...(rec.input.milestone.purpose ? { purpose: rec.input.milestone.purpose } : {}),
          inputHash: rec.input.hash,
          ...(rec.result ? { verdicts } : {}),
        });
      } catch (e) {
        out.push({ state: "broken", id, error: (e as Error).message });
      }
    }
    // 同じ秒の run は ID では並ばないので、始めた時刻（ミリ秒）の新しい順にする（読めない記録は ID の時刻で）
    const at = (x: ReviewListItem) => (x.state === "ok" ? x.run.startedAt.replace(/[-:]/g, "").replace("T", "-") : x.id.slice(3, 18));
    return out.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
  }
}

function checkRunShape(x: unknown) {
  const r = x as Partial<ReviewRun>;
  if (typeof r.id !== "string" || typeof r.milestone !== "string" || !REVIEW_STATUSES.includes(r.status as never) || typeof r.startedAt !== "string") throw new Error("形が違います");
  if (!Array.isArray(r.log)) throw new Error("log がありません");
}

/** 判定の区分か */
export const isVerdict = (v: unknown): v is ReviewVerdict => REVIEW_VERDICTS.includes(v as ReviewVerdict);

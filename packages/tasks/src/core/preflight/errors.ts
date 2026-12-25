import type { ProposedTask, ProposedChild } from "../../shared/types.ts";
import { NEW_REQUEST_HINT } from "../../shared/preflightClosed.ts";

// Preflight のエラーの型。ほかのモジュールの型は同じクラスを再公開する

/** 前の run の終わりを、まだ記録できない（recordUnrecorded） */
export class UnrecordedError extends Error {}

/** 同じ要望の Preflight が実行中か、ほかの操作（取り込み・採用・タスク化）の途中（エンジンを使えないのとは別） */
export class PreflightBusyError extends Error {}

/** タスク化した後の要望なので始めない（409 code: preflight_closed。shared/preflightClosed.ts） */
export class PreflightClosedError extends Error {
  readonly code = "preflight_closed";
  constructor(reason: string) {
    super(`${reason}。${NEW_REQUEST_HINT}（p3 request new "…"。続きの要望なら --parent で子にできます）`);
  }
}

/** タスク案の題か受け入れ基準が、編集を始めたあとに外で変わった（409 code: rev_conflict。current に今の案） */
export class DraftConflictError extends Error {
  constructor(
    readonly current: ProposedTask,
    what: "title" | "criteria" = "title",
  ) {
    super(
      what === "title"
        ? `${current.key} の題が他で変わりました（今の題: ${current.title}）`
        : `${current.key} の受け入れ基準が他で変わりました（読み直してから直してください）`,
    );
  }
}

/** 子の案の題が他で変わった（画面の編集。409 rev_conflict） */
export class ChildConflictError extends Error {
  constructor(readonly current: ProposedChild) {
    super(`${current.key} の題が他で変わりました（今の題: ${current.title}）`);
  }
}

/** 確認したときから子の案が変わった（採用は何も書いていない。409 drafts_changed） */
export class ChildDraftsChangedError extends Error {
  readonly code = "drafts_changed";
  constructor(runId: string) {
    super(`${runId} の子の案が確認したあとで変わりました。何も作っていません。読み直して確かめてから、もう一度採用してください`);
  }
}

/** pulse の問い合わせの ID の形が違う（400） */
export class PulseInputError extends Error {}

/** 画面イメージを描き直せない（理由）。描き直しの実行中は RerenderBusyError */
export class RerenderRefusedError extends Error {}

/** 中断できない（完了した run・動いている run への確認の操作など）。何も変えていない */
export class CancelRefusedError extends Error {
  constructor(
    readonly code: "completed" | "alive" | "not_needed" | "unrecorded",
    message: string,
  ) {
    super(message);
  }
}

export { LocalResultError, LocalRunError } from "../localRun.ts";
export { RerenderBusyError } from "./rerenderLock.ts";

import { localToday } from "../../../shared/dates.ts";

/** 行の高さ。狭い幅ではステータスの段と題の2行（16px・行の高さ 20px）が入る高さにする */
export const ROW_H = 64;
export const HEAD_H = 64;

/** ISO 日時 → ローカルの日付 */
export const dateOf = (iso: string) => localToday(new Date(iso));

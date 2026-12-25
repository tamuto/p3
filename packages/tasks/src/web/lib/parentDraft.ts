/** 親の選択の下書き。空文字は「なし」（親を外す）で、編集していないことは null で表す */
export interface ParentDraft {
  /** 選び始めたときの親 */
  base: string;
  value: string;
}

/** 選んだ値を下書きにする（今の親と同じに戻したら、編集していない） */
export const editParent = (d: ParentDraft | null, current: string, value: string): ParentDraft | null => (value === current ? null : { base: d?.base ?? current, value });

/** 今の親が下書きと同じになった（保存した・外で同じ親になった）ら、下書きを終える */
export const settleParent = (d: ParentDraft | null, current: string): ParentDraft | null => (d?.value === current ? null : d);

/** 選んでいる間に、親が他で変わったか */
export const parentMoved = (d: ParentDraft | null, current: string): boolean => !!d && d.base !== current;

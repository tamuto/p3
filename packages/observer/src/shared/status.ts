/**
 * observer の起動状態（CLI の p3 observer status・API の GET /api/observer/status が同じ形を返す）。
 * 項目キーと値の保存はプロジェクトごと（metric.ts）。起動状態はプロジェクトを決めずに返す（docs/architecture.md「p3-observer」）
 */
export interface ObserverStatus {
  product: "observer";
  /** 配布の単位（@infodb/p3）の版。tasks と共通 */
  version: string;
  /** 起動の状態。今は動いていれば ready だけ */
  state: "ready";
  /** 起動状態はプロジェクトを決めないので null */
  dataDir: null;
  /** この serve の製品（API のときだけ。アプリが取り付けた製品を渡す。CLI には無い） */
  products?: string[];
}

/** 項目キーと値の保存先（入口・アプリが解決したプロジェクト。dataDir はそのデータのフォルダ） */
export interface MetricTarget {
  dataDir: string;
  /** マイルストーンの版と ID の引き直し（入口が渡す。値には ID を保存し、人には版を見せる。無ければ指定をそのまま使う） */
  milestones?: MilestoneNames;
}

/** マイルストーンの版と ID の引き直し（規則は tasks の shared/milestoneOrder.ts） */
export interface MilestoneNames {
  /** 読むとき: 版 → ID（登録から消えた記録は ID のまま。undefined は該当なし） */
  read(version: string): string | undefined;
  /** 書くとき: 登録にある版 → ID（undefined は未登録） */
  write(version: string): string | undefined;
  /** ID → 人向けの版 */
  label(id: string): string;
}

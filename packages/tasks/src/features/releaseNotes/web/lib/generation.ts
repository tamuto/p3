import type { ReleaseGeneration } from "../../../../shared/types.ts";

/**
 * 画面に出す生成を決める。開始の応答・一覧・通知のあとの取得は、頼んだ順に届くとは限らない（開始の応答より先に終わりの知らせが届くこともある）ので、
 * 届いた順ではなく中身で選ぶ: 後から始めたものを出し、同じ生成なら終わったものを実行中に戻さない。取れなかった（null）ときは今のまま
 */
export function newerGeneration(cur: ReleaseGeneration | null, next: ReleaseGeneration | null): ReleaseGeneration | null {
  if (!cur || !next) return next ?? cur;
  if (cur.id === next.id) return next.status === "running" ? (cur.status === "running" ? next : cur) : next;
  return next.startedAt < cur.startedAt ? cur : next;
}

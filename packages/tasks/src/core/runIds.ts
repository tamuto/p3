/**
 * このプロセスが出した実行の番号。実行の管理（状態・待機・取消）は番号がキーなので、保存先が別（別の要望・別のマイルストーン）でも
 * 同じ番号を2回は出さない。保存先の重複は、各ストアが作るときに確かめる
 */
const issued = new Set<string>();

/** 初めての番号なら控えて true。使われていれば false（番号を作り直す） */
export function claimRunId(id: string): boolean {
  if (issued.has(id)) return false;
  issued.add(id);
  return true;
}

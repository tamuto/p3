// p3-gitstats のコマンド（引数の解釈と表示）
const USAGE = `p3-gitstats — git の履歴から種別ごとの行数とコミットごとの変化を数える（README.md）

使い方: p3-gitstats [-h | --help]`;

/**
 * @param {string[]} argv
 * @returns {Promise<number>} 終了コード
 */
export async function main(argv) {
  void argv;
  console.log(USAGE);
  return 0;
}

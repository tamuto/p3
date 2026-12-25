// 実時計が巻き戻る条件をまねる（確認用。テストからは読まない）。読み込んだ後の new Date() と Date.now() は、後で呼ぶほど古い。
// OS の時刻は変えない。使い方は docs/development.md の「時計の巻き戻りを確かめる」
const Real = Date;
const start = Real.now();
const now = () => 2 * start - Real.now();
globalThis.Date = class extends Real {
  constructor(...args) {
    if (args.length) super(...args);
    else super(now());
  }
  static now() {
    return now();
  }
};

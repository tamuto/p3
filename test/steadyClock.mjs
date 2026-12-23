// テストの時計を巻き戻らないものにする。WSL2 などでは実行中に実時計が戻り、続けて作った記録の作成時刻が作った順と逆になって、
// 「最新」「作成順」を見るテストが時々失敗する（要望 261223-5gxt7）。製品の並べ方は変えない。
// Date は、始めたときの実時刻に単調時計（起動からの経過。プロセスをまたいで共通）の経過を足して返す。
// vitest の setupFiles で読み、テストが起こす CLI・サーバにも NODE_OPTIONS の --import で効かせる。ブラウザの時計は変えない。
const KEY = "TEST_STEADY_CLOCK";
const INSTALLED = Symbol.for("p3.test.steadyClock");

if (!globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true;
  const Real = Date;
  // 始点は最初のプロセスが決めて、子へ渡す（P3_ で始まる名前は UI テストの環境が落とすので使わない）
  process.env[KEY] ??= `${Real.now()}:${process.hrtime.bigint()}`;
  const [epoch, origin] = process.env[KEY].split(":");
  const now = () => Number(epoch) + Number((process.hrtime.bigint() - BigInt(origin)) / 1_000_000n);
  // 記録の作成時刻に使う new Date() は、同じプロセスで同じ値を返さないように次のミリ秒まで待つ（値を足して進めると、
  // ほかのプロセスより先へ進んでしまう）
  let last = 0;
  const next = () => {
    let t = now();
    while (t <= last) t = now();
    return (last = t);
  };
  // Proxy にして instanceof と静的メソッドはそのまま使う
  globalThis.Date = new Proxy(Real, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [next()], newTarget),
    apply: () => new Real(next()).toString(),
    get: (target, prop, receiver) => (prop === "now" ? now : Reflect.get(target, prop, receiver)),
  });
  const option = `--import ${import.meta.url}`;
  if (!process.env.NODE_OPTIONS?.includes(option)) process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, option].filter(Boolean).join(" ");
}

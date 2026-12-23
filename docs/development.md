# 開発

p3 そのものを開発する人の手順です。Node 26 と pnpm を使います。コマンドはリポジトリのルートで動かします。

## 動かす

```bash
pnpm install
pnpm dev              # 画面を開発用に起動する  http://localhost:5173
pnpm -s p3 --project p3 whoami     # このチェックアウトの p3 を動かす（データは外にあるので --project を付ける）
```

## 確かめる

変更をコミットする前に、全部のチェックを通します。

```bash
pnpm -s check
```

**できたと分かる目安**: 最後までエラーなく終わる。

### 時計の巻き戻りを確かめる

作成した順を見るテストを足した・直したときは、時刻が逆向きに進む条件でも通します（OS の時刻は変えません）。

```bash
NODE_OPTIONS="--import $PWD/test/reverseClock.mjs" pnpm -s test
pnpm -s build && NODE_OPTIONS="--import $PWD/test/reverseClock.mjs" pnpm -s test:ui
```

**できたと分かる目安**: 普段と同じく、全部のテストが通る。

### 中断と書き足しの重なりを確かめる

レビューや要約の実行の記録を書く処理を変えたときは、次を通します。

```bash
pnpm -s vitest run test/milestoneReview -t "中断した後に届いた"
```

**できたと分かる目安**: 通る。20 秒の時間切れや、状態が `running` のままという失敗なら、中断の記録が消えています。

### 番号が重なる場合を確かめる

添付・証拠のファイル・実行の記録の番号は「秒までの時刻 + 乱数4桁」です。重なったときは失敗にせず作り直し、先にあるものには触れません。
`test/idCollision.test.ts` が、時刻を止めて乱数の候補を指定して確かめます。

## 公開する

版を出すときは、`release/<版>` のブランチで作業します。

### 1. 版を上げて確かめる

1. ルートと `packages/*` の `package.json` の `version` を、同じ新しい版にする
2. チェックと配布物の確認を通す

```bash
pnpm release:check
```

**できたと分かる目安**: 最後の結果が `"ok": true` で終わる。

3. ブランチをマージして、タグを付ける

```bash
git tag v<版> && git push origin v<版>
```

### 2. npm に公開する

```bash
npm login
pnpm build
npm publish ./dist/package
```

**できたと分かる目安**: 別の環境で `npx @infodb/p3 --help` が動く。

### 3. Docker Hub に公開する

npm に出したのと同じコミットで。

```bash
V=$(node -p "require('./packages/p3/package.json').version")
docker login
docker buildx build --pull --platform linux/amd64 --build-arg P3_VERSION=$V \
  -t tamuto/p3:$V -t tamuto/p3:latest --push .
```

**できたと分かる目安**: 別の環境で `docker run --rm tamuto/p3:<版> --help` が動く。

### 道具（tools/）を公開する

`tools/<名前>/` の道具は、本体と別の版で出します。`release/p3-<名前>/<版>` のブランチで `tools/<名前>/package.json` の `version` だけを上げ、`pnpm -s check` を通してから:

```bash
npm login
cd tools/<名前> && npm publish
git tag p3-<名前>@<版> && git push origin p3-<名前>@<版>
```

**できたと分かる目安**: 別の環境で `npx @infodb/p3-<名前> --help` が動く。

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

## 公開する

版を出すときは、`release/<版>` のブランチで作業します。

### 1. 版を上げて確かめる

1. ルートと `packages/*` の `package.json` の `version` を、同じ新しい版にする
2. チェックと配布物の確認を通す

```bash
pnpm -s check
node scripts/verify-pack.mjs --docker
```

**できたと分かる目安**: どちらも最後まで `ok` で終わる。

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

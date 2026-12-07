# infodb p3（P³）

AI と進める開発で、「何を頼んだか・何を根拠に決めたか・何をどう確かめたか」を残すツールです。
実装は AI エージェント（Claude Code・Codex など）や人が行い、p3 はその前後を記録します。

- 作業の単位は **要望**。要望から **タスク** を作り、終わったら人が確かめて閉じます
- 人も AI も同じ CLI（`p3`）を使い、ブラウザの画面でも見て書けます
- データはファイルで置きます。DB も認証も要りません

## 必要なもの

- Node.js 24 以上（推奨 26）
- Git

## はじめる

共有されたプロジェクトのリポジトリを取得してあるなら:

```bash
cd ~/src/myapp
npx @infodb/p3 join --yes
npx @infodb/p3 serve
```

ブラウザで http://localhost:4310 を開き、要望の一覧（「進捗」）が出れば始められています。

自分で新しく作るとき・Preflight を使うときは [はじめかた](docs/getting-started.md) を読んでください。

## 文書

| 読みたいこと | 文書 |
| --- | --- |
| 参加する・新しく作る・Preflight を使えるようにする | [はじめかた](docs/getting-started.md) |
| 要望を書いてから閉じるまで | [使い方](docs/usage.md) |
| p3 そのものを開発する・公開する | [開発](docs/development.md) |

すべてのコマンドは `npx @infodb/p3 help` で見られます。

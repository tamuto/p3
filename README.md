# infodb p3（P³）

> 正式名称は **infodb p3**。`npx @infodb/p3`（pnpm なら `pnpx @infodb/p3`）で CLI を起動する。

p3 は、AI と進める開発の要求・判断・実装・検証をつなぎ、その根拠を後から追えるようにするツール。実装そのものは Codex・
Claude Code などの AI エージェントや人が行い、p3 はその前後（何を頼んだか・何を根拠に決めたか・何をどう確かめたか）を記録する。
新しいコーディングエージェントではない。

- 作業の単位は **要望**。要望ごとにフォルダを作り、そこから生まれたタスクと記録をその下にファイルで置く。DB も認証も要らない
- 人も AI エージェントも同じ CLI（`p3`）で操作し、ブラウザの画面（`p3 serve`）で見て書ける
- タスクは 未着手 / 作業中 / 完了 の3つだけ。完了したら成果物・変更の記録・受け入れ基準ごとの証拠を残し、人が確かめて要望を「完了済」にする
- 必要になったら、作る前の評価（**Preflight**）や、作った後の AI のレビューを足せる。どれも人の判断の材料で、承認の代わりではない
- 工程ごとに p3 が受け持つこと・受け持たないことは [設計: 開発の工程と P3 の受け持ち](docs/architecture.md#開発の工程と-p3-の受け持ち)

> 現在はプロトタイプ。

## 必要なもの

- Node.js 24 以上（推奨 26）
- Git

始めるのはこの2つだけでよい。Preflight などは、後から必要なものを選んで足す（[導入ガイド](docs/installation.md)）。

## 最短の手順

共有されたプロジェクトのリポジトリを取得してあるなら:

1. そのリポジトリのフォルダに移る: `cd ~/src/myapp`
2. 参加する: `npx @infodb/p3 join --yes`
3. 画面を開く: `npx @infodb/p3 serve` を実行したまま、ブラウザで http://localhost:4310 を開く

ブラウザに、そのプロジェクトの「進捗」（要望の一覧）が出れば始められている。

- `join` は、このマシンにプロジェクトを登録するだけ（共有されたファイルは変えない）。`serve` は画面を開く
- 自分で新しく作るなら、[導入ガイド: 新しく作る](docs/installation.md#新しく作る)
- データがリポジトリの外にある・うまくいかないときも、[導入ガイド](docs/installation.md#段階-0-要望とタスクを使う)

## 次にできること

| 段階 | できるようになること | 文書 |
| --- | --- | --- |
| 1 | 要望をタスクにする前に、評価とタスク案を受け取る（Preflight。Codex か手元の AI エージェント。タスク化した後は再評価せず、新しい要望でやり直す） | [導入ガイド: 段階 1](docs/installation.md#段階-1-preflight-を足す) |
| 2 | 品質基準・タスクやマイルストーンのレビューなど、要るものだけ足す | [導入ガイド: 段階 2](docs/installation.md#段階-2-必要になったら足す) |

P3 を Docker のコンテナで動かすこともできる（[導入ガイド: Docker で動かす](docs/installation.md#docker-で動かすプロジェクトを跨ぐ-serve)）。

観測 **p3-observer** も同じ `p3` に入っている。観測は項目キーごとに値（メトリクス）を貯めて見せるだけで、値を何を実行して得たかは扱わず、判定もしない
（目安と望ましい向きは並べて見せるだけで、一覧は向きで 成果・問題・参考 に分ける）。項目キーを先に登録し、CI・スクリプト・人が CLI（`p3 observer key add`・`value add`）・API・画面でそのキーに値を足す。
要望の到達時間・完了時に満たしていない受け入れ基準・手戻りは、要望・タスクの操作のときに p3 がシステムの項目として記録する（開発の指標）。
`p3 serve` は常に tasks と observer の両方を起動し、画面のナビゲーションで行き来する（[使い方: 製品](docs/how-to-use.md#製品tasks-と-observer)・[設計: p3-observer](docs/architecture.md#p3-observer)）。

git の履歴から種別ごとの行数とコミットごとの変化を数えて観測に記録するには、別の道具 [p3-gitstats](https://github.com/tamuto/p3/tree/main/tools/gitstats#readme)（`pnpx @infodb/p3-gitstats`）を使う（p3 が無くても表示だけはできる）。
PR を作らず AI が手元でマージまで進める開発フローを試すには、別の道具 [p3-flow](https://github.com/tamuto/p3/tree/main/tools/flow#readme)（`pnpx @infodb/p3-flow skill`。v0）を使う。

## 文書

| 読みたいこと | 文書 |
| --- | --- |
| 使い始めるまで（段階 0〜2、つまずいたとき・マシンごとの設定・Docker で動かす） | [導入ガイド](docs/installation.md) |
| p3 の版をそろえる・「新しい p3 で書かれています」と出て書き込めない（古い p3 はデータを読むだけにする） | [導入ガイド: 同じ版で動かすこと](docs/installation.md#補足-nodejs-の版と同じ版で動かすこと) |
| 要望を1件、作ってから人が確認して閉じるまで。状態・データ・画面・CLI のリファレンス | [使い方ガイド](docs/how-to-use.md) |
| 作業中に進められなくなったとき（止まっている理由）・受け入れ基準と証拠 | [使い方ガイド: 止まっている理由](docs/how-to-use.md#止まっている理由)・[受け入れ基準と証拠](docs/how-to-use.md#受け入れ基準と証拠) |
| 大きい要望を子の要望に分ける・子の表示順を保つ（表示順は実行の順ではない） | [使い方ガイド: 親と子の要望](docs/how-to-use.md#親と子の要望) |
| マイルストーンの目的と予定している機能（いつでも書き直せる。レビューは保存した内容と要望を比べる） | [使い方ガイド: タグ・期限・マイルストーン](docs/how-to-use.md#タグ期限マイルストーン) |
| マイルストーンレビュー（目的・予定機能に対して実装のコードと履歴を確かめ、達成の度合い・不足・意図しない変更を読む。Codex か手元の AI エージェント） | [使い方ガイド: マイルストーンレビュー](docs/how-to-use.md#マイルストーンレビュー) |
| マイルストーンのリリースノート（タスクの変更の記録から機能の要約を作る。Codex か手元の AI エージェント） | [使い方ガイド: リリースノート](docs/how-to-use.md#リリースノート) |
| 観測の項目キーと値・開発の指標（システムの項目: 要望の到達時間・着手待ち・AI 作業・完了したタスクの受け入れ基準・手戻り）と、利用者が決める項目（費用・不具合・CI の測定値など） | [使い方ガイド: 製品（tasks と observer）](docs/how-to-use.md#製品tasks-と-observer) |
| P3 そのものの開発・ソースの構成・配布物 | [開発ガイド](docs/development.md) |
| 画面の文字の大きさの決まりと、UI テストで確かめる画面（観測の画面を含む） | [開発ガイド: 画面の文字と余白](docs/development.md#画面の文字と余白) |
| 画面の共通部品と意味の色、その検査の対象と例外の足し方 | [開発ガイド: 画面の共通部品](docs/development.md#画面の共通部品) |
| 設計の方針と規則（なぜそうするか） | [docs/architecture.md](docs/architecture.md) |
| 開発の工程ごとに P3 が受け持つこと・意図して持たないこと | [設計: 開発の工程と P3 の受け持ち](docs/architecture.md#開発の工程と-p3-の受け持ち) |
| パッケージの構成（入口・アプリ・機能・shared）と製品ごとの設計の置き場所・機能の棚卸し | [設計: パッケージの構成](docs/architecture.md#パッケージの構成)・[機能の棚卸し](docs/feature-inventory.md) |
| 観測 p3-observer の線引き（項目キーと値だけ）・システムの項目の記録・保存・依存の向き（tasks → observer）・起動の構成（常に両方） | [設計: p3-observer](docs/architecture.md#p3-observer) |
| ChatGPT のサインインの設計 | [docs/chatgpt-sign-in.md](docs/chatgpt-sign-in.md) |
| npm への公開の手順 | [docs/publishing.md](docs/publishing.md) |

すべてのコマンドとオプションは `p3 help`。

技術: TypeScript, React 19, TanStack Router, Tailwind CSS 4, Vite, Hono, Node（tsx）, pnpm, [@infodb/codex-workspace](https://github.com/tamuto/llmcs/tree/main/codex-workspace-ts)

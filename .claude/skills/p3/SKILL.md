---
name: p3
description: infodb p3（P³）自身の開発で、このリポジトリの要望とタスクを p3 で管理する。ユーザーが要望の登録・Preflight（頼まれた評価の実行と結果の確認）・タスクの着手や完了・進捗の確認を頼んだとき、または要望 ID（261009-k7m3x の形）やタスク（T003）に触れたときに使う。
---

# p3 で P3 自身の開発を管理する（開発向け）

このリポジトリ（infodb p3 本体）の作業も、p3 の要望とタスクで管理する。
操作の手順・人と AI の役割・してはいけないことは、**開発中のソースの CLI が返す手順**に従う。p3 を操作する前に
`pnpm -s p3 guide --json` を実行し、返った `guide` を最後まで読むこと（原本は `packages/p3/src/cli/guide.md`。利用者のプロジェクトでは、置いた
入口 `packages/p3/skills/p3/SKILL.md` から公開版の `guide` を読む）。ここには P3 の開発だけで違う点を書く。
`guide` を取得できなければ（CLI を壊す変更の途中など）、p3 を操作せず、下の「CLI の呼び方」の最後に従ってユーザーに伝える。

## CLI の呼び方（開発中のソースで動かす）

公開版（`pnpx @infodb/p3`）ではなく、このリポジトリのソースで動かす:

```bash
P3_ACTOR=ai:<エージェント名> pnpm -s p3 --project p3 <コマンド> [引数] --json   # リポジトリのルートで
```

- データはこのリポジトリの外にあり `.p3/` が無いので、いつも `--project p3` を付ける（付けないと止まる）。
  対象は `pnpm -s p3 --project p3 whoami` で確かめる
- 別の場所（作業ツリーなど）から呼ぶときは `pnpm -s --dir <依存を入れたチェックアウト> p3 --project p3 ...`。p3 は呼び出し元の場所
  （`INIT_CWD`）に戻ってから、今の要望を判定する。作業ツリーで直接動かすなら、そこで `pnpm install` する
- 手順の中の `p3 <コマンド>` は、この呼び方（`pnpm -s p3 --project p3 <コマンド>`）に読み替える。頼まれた Preflight（手順の「Preflight を頼まれたとき」）も同じ呼び方: `pnpm -s p3 --project p3 preflight <要望ID> --prepare --json` → `--complete --run <run> --json`
- p3-flow の手順の `p3-gitstats`（`pnpx @infodb/p3-gitstats`）は未公開なので `node tools/gitstats/bin/p3-gitstats.mjs` で動かし、記録のときは `--p3 "pnpm -s p3 --project p3"` を付ける
- p3-flow の手順の `p3-flow check`（`pnpx @infodb/p3-flow check`）は、このリポジトリのソースの
  `node tools/flow/bin/p3-flow.mjs check <集約ブランチ> <基準ブランチ> <要望ID> <データフォルダ>` で動かす
- ブランチを切り替えると、この CLI もそのブランチのコードで動く。CLI を壊す変更の途中で CLI が動かなくなったら、
  `git stash` などで戻してから操作し、ユーザーに伝える

## 開発の決まり

- タスクを完了にする前に `pnpm -s check`（型検査・lint・テスト・画面のビルド・UI テスト）を通す。CI は足さない。lint の指摘を
  無効化のコメントで一律に黙らせない
- 完了の順番は `guide` の手順どおり。データのフォルダがこの作業ツリーの中で git 管理されているかは `p3 --project p3 whoami` と `git check-ignore` で確かめ、そうなら要望のフォルダも
  同じコミットに入れる。push したら、コミットの URL（`git remote get-url origin` のリポジトリの `/commit/<sha>`）か PR の URL を
  `move ... done --output` で足す
- 依存の `@infodb/codex-workspace`・`@infodb/chatgpt-plan`（llmcs）は公開版を使う。公開から1日を待たずに入れる例外は
  `test/package.test.ts` が確かめる
- 手順の本文（役割・終わり方）は `packages/p3/src/cli/guide.md` の1か所に書く。置く入口の `packages/p3/skills/p3/SKILL.md` と `packages/p3/src/cli/project.ts` の
  `agentsSnippet`（`AGENTS_SNIPPET`）は入口だけで、入口に書くこと（呼び方・読み込みの約束）を変えたら両方を直し、`ENTRY_VERSION`
  （`packages/p3/src/cli/guide.ts`）を上げる。本文だけの改訂では上げない（`test/agents.test.ts` が確かめる）
- このリポジトリの `.claude/skills/p3/SKILL.md`（このファイル）は開発向けで、置く入口とわざと違う。`whoami` / `guide` の `agents` に
  このファイルの `outdated`・`modified` と、AGENTS.md の節の `missing` が出ても、このリポジトリでは人に伝えなくてよい（ほかの状態は伝える）
- 機能を足す・変えるときに直す場所: 規則は1か所に書く（CLI と API の両方に書かない）。p3 の動きの根拠はソースコードで、仕様や設計を写した文書は作らない。
  人向けの文書（README・docs/ の getting-started・usage・development）は、人の操作が変わったときだけ直し、人がすること・コマンド・できたと分かる目安だけを書く
  （条件・例外・内部の動きは書かない。困ったときの説明はエラーの案内が持つ）。`docs/old/` は以前の文書で、直さない・根拠にしない。CLI のヘルプ
  （`cli/help.ts`）・API の説明（`server/api/manifest.ts`）は入口が変わったときだけ。AI の手順が変わったら
  手順の原本 `packages/p3/src/cli/guide.md`（入口が変わったときだけ `packages/p3/skills/p3/SKILL.md`・`AGENTS_SNIPPET`・`ENTRY_VERSION` も）。確認作業の記録（どの幅で確かめたか）はドキュメントに書かず、PR とタスクの成果物に残す

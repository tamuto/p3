# はじめかた

コマンドは `npx @infodb/p3`（pnpm なら `pnpx @infodb/p3`）で動きます。以下では `p3` と書きます。

## 参加する

ほかの人が作ったプロジェクトのリポジトリを取得してあるとき。
ほかのリポジトリも一緒に使うプロジェクトなら、同じフォルダの中に、同じ名前で並べて取得しておきます。

```bash
cd ~/src
git clone <URL>/myapp.git
git clone <URL>/myapp-docs.git     # 一緒に使うリポジトリ（名前は p3 repo ls で分かる）
cd myapp
p3 join --yes
```

`join` は、並べたリポジトリをまとめて登録し、登録したものを一覧で出します。

見つからなかったリポジトリは「見つからなかった参照先」に出ます。同じフォルダに取得してから `p3 join --yes` をやり直すか、
表示された `p3 repo path <名前> <パス>` で場所を登録します。

**できたと分かる目安**: `p3 whoami` にプロジェクトの名前が出る。

p3 は `.p3` フォルダのあるリポジトリの中でだけ、どのプロジェクトかを自分で決めます。
ほかの場所（ほかのリポジトリ・データを外に置いたとき）では `p3 --project <名前> <コマンド>` のように付けます。名前は `p3 project ls` で見られます。

## 新しく作る

管理したいリポジトリの中で。

```bash
cd ~/src/myapp
p3 init --yes --agents claude --description "社内向けの経費精算アプリ"
```

- `--agents` には、作業に使う AI を書きます（`claude`・`codex`・`both`）
- `--description` には、何を作っているかを一文で書きます
- できた `.p3` フォルダをリポジトリに入れて共有すると、ほかの人が「参加する」で加われます

**できたと分かる目安**: `p3 whoami` にプロジェクトの名前が出る。

## 画面を開く

```bash
p3 serve
```

動かしたまま、ブラウザで http://localhost:4310 を開きます。

**できたと分かる目安**: 「進捗」（要望の一覧）と「新しい要望」のボタンが出る。

## AI エージェントに使わせる

参加した人が手元の AI に p3 を使わせるときは、AI 向けの使い方をリポジトリに置きます。

```bash
p3 agents claude      # Codex なら codex、両方なら both
```

## Preflight を使えるようにする

Preflight は、要望をタスクにする前に AI が評価とタスク案を作る機能です。使わなくてもタスクは作れます。

### 手元の AI エージェントに頼む

準備は要りません。AI に「要望 <要望ID> の Preflight をして」と頼みます。

### Codex に頼む

Docker と ChatGPT のアカウントが要ります。

```bash
docker version        # Client と Server の両方が出ることを確かめる
p3 chatgpt login      # ブラウザで ChatGPT にサインインする
p3 codex update       # Codex のイメージを作る（数分かかる）
```

**できたと分かる目安**: `p3 whoami` の Preflight の行に「Codex で実行できます」と出る。

## うまくいかないとき

p3 は止まったときに、理由と次にすることを表示します。出た案内に従ってください。

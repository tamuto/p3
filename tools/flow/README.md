# p3-flow（v0）

AI 駆動開発の開発フローの **リファレンス実装** です。AI が要望の成果をマイルストーンごとのブランチに集めて push し、行数と変化を [p3](https://github.com/tamuto/p3) の観測に記録します。`main` などの開発の起点のブランチは AI が更新せず、人がリリースのときに反映します。

**p3 が要ります。** 要望・マイルストーン・観測を p3 から取るので、p3 を使っていないプロジェクトでは使えません。

中身は AI 向けのスキル（手順の `p3-flow` と、役割を分けるときのフロント担当の `p3-front`）と、push の前の確認のコマンド（`p3-flow check`）です。マージや push をするコマンドはありません。v0 なので、手順は次の版で変わることがあります。

## 置く

プロジェクトのリポジトリの中で、使う AI を指定して動かします。

```bash
pnpx @infodb/p3-flow skill claude   # claude / agents / both
```

| 指定 | スキルを置くフォルダ |
| --- | --- |
| `claude` | `.claude/skills/`（Claude Code） |
| `agents` | `.agents/skills/`（Codex・Antigravity など） |
| `both` | 上の両方 |

### 1つの AI がすべて行うとき・役割を分けるとき

`--front` を付けなければ、`p3-flow/SKILL.md` だけを置きます。人との窓口とレビューをする AI（フロント）と、実装する AI（ワーカー。Claude Code の `claude -p` か Codex CLI の `codex exec`）を分けるときは、`--front` にフロントが読む先を指定します。ワーカーは `--worker` で選びます（次の「ワーカーを選ぶ」）。

構文:

```text
p3-flow skill claude|agents|both [--front <claude|agents|both>] [--worker <claude|codex>] [--force] [--project <名前>] [--dir <フォルダ>] [--p3 <コマンド>]
```

```bash
pnpx @infodb/p3-flow skill claude --front agents   # ワーカーは Claude Code、フロントは .agents/skills を読む AI
```

| 指定 | `p3-flow/SKILL.md` | `p3-front/SKILL.md` |
| --- | --- | --- |
| `skill claude` | `.claude/skills/` | 置かない |
| `skill agents` | `.agents/skills/` | 置かない |
| `skill both` | 両方 | 置かない |
| `skill claude --front agents` | 両方 | `.agents/skills/` |
| `skill claude --front claude` | `.claude/skills/` | `.claude/skills/` |
| `skill claude --front both` | 両方 | 両方 |

`p3-flow` は、最初の指定と `--front` の両方の先に置きます。`p3-front` は `--front` の先だけに置きます。フロント担当もワーカーも `p3` のスキルを読むので、それぞれが読む先に `p3 agents` で置いておきます。

#### ワーカーを選ぶ

```bash
pnpx @infodb/p3-flow skill agents --front claude --worker codex   # フロントは .claude/skills を読む AI、ワーカーは Codex CLI
```

| 指定 | ワーカー | `AGENTS.md` の節に出る行 |
| --- | --- | --- |
| `--worker claude`（`--front` を付けて省いたときも） | Claude Code | ``- ワーカー: `claude`（Claude Code）`` |
| `--worker codex` | Codex CLI | ``- ワーカー: `codex`（Codex CLI）`` |

- `--worker` は `--front` と一緒のときだけ指定できます。`--front` が無い・値が無い・`claude` と `codex` 以外のときは、何も書かずに終了コード 1 で止まります
- 置く先と置くファイルは、ワーカーを変えても同じです。`p3-front/SKILL.md` の1つに、両方のワーカーの手順があります
- 節のワーカーの行は、`p3-front/SKILL.md` が置いてあるときだけ出ます。節の行より、人が AI に明示した指定が優先されます
- `--front` を付けずに動かしても、置いてある `p3-front` があれば、ワーカーは `claude` とみなします。`codex` の節は保護されますが、表示された案内のとおり `--force` を足すと `claude` に変わります
- `codex` にすると、Preflight（Codex が評価する）と同じ系統のモデルが実装することになります。評価の見落としが実装でも見落とされやすいので、レビューで確かめてください
- p3 のデータをリポジトリの外に置いたときは、Codex のワーカーの起動と再開に `--add-dir <dataDir>`（`p3 whoami` の `dataDir`）が要ります。フロントは `p3-front` の手順に従って付けます

`codex` の節を同梱の版にするときは、`--front` と `--worker codex` を付けたまま `--force` を足します。

```bash
pnpx @infodb/p3-flow skill agents --front claude --worker codex --force
```

以前の版の `p3-front/SKILL.md` と、ワーカーの行が無い節は、それぞれ保護されます。以前の版の `p3-front/SKILL.md` には Codex CLI の手順が無いので、`codex` を使うときは上の指定で両方を新しくします。

以前の版の指定 `codex` は、`agents` に変わりました（`codex` は使えません）。置く場所（`.agents/skills/`）は同じなので、ファイルは移さなくてかまいません。p3 本体の `p3 agents` の指定は `claude` / `codex` / `both` のままです。

置くのは、リポジトリのルートです。下のフォルダや追加の作業ツリー（`git worktree`）から動かしても、メインの作業ツリーのルートに置きます。git を使っていないフォルダでは、`.p3` のあるフォルダに置きます。

どの指定でも、`AGENTS.md` に節「開発フロー（p3-flow）」を置き、置いてあるスキルのパスを並べます。置いたファイルはコミットします。Node 24 以上が要ります。

**できたと分かる目安**: 「置く先のルート」に自分のリポジトリが出て、置いたファイルが並ぶ。

置く前に、`p3 whoami` でプロジェクトが決まるかを確かめます。必要なら次の指定を足します。

| 指定 | 使うとき |
| --- | --- |
| `--project <名前>` | p3 のデータをリポジトリの外に置いたとき（名前は `p3 project ls` で見られます） |
| `--dir <フォルダ>` | 同じく外に置いたデータを、フォルダで指すとき |
| `--p3 <コマンド>` | p3 の呼び方を変えるとき（既定は `pnpx @infodb/p3`。空白を含む部分は引用符で囲みます） |

```bash
pnpx @infodb/p3-flow skill claude --project myapp
```

プロジェクトが決まらない・p3 を呼べない・リポジトリや `.p3` のあるフォルダの外で動かしたときは、何も書かずに終了コード 1 で止まります。出た案内に従って直してください。

すでにあって内容が違うスキルと節は上書きせず、「保護」と表示します。後から `--front` や置く先を足したときも、節は保護されます。新しい版や新しい節にするときは、手で直した内容が無くなってよいかを確かめてから、同じ指定に `--force` を足します（節の外の文は残ります）。

```bash
pnpx @infodb/p3-flow skill claude --force
pnpx @infodb/p3-flow skill claude --front agents --force   # フロント担当も置いているとき
pnpx @infodb/p3-flow skill claude --front agents --worker codex --force   # ワーカーが Codex CLI のとき
```

push の前に通す検証など、プロジェクトの決まりは、節の外の別の見出しに書きます。

```markdown
## 検証
- マージと push の前に `pnpm check` を通す
```

検証が失敗したとき、AI は原因を確かめます。その要望の変更が原因なら、直して流し直して先へ進みます。変更が原因ではなく、何も直さず回し直すと通る失敗（不安定なテスト）があれば、マージや push の前に止まります。

以前の版の説明を見て手で書いた節があるときは、新しい節と重ならないように消します（検証の決まりは上のように残します）。

## 設定する

```bash
p3 config set milestoneBranchPattern=release/{version}  # マイルストーンブランチの名前を stage/1.5.0 の形から変えるときだけ
p3 config set baseBranch=develop                       # 開発の起点を、リモートの既定のブランチから変えるときだけ
```

- `milestoneBranchPattern` を決めなければ `stage/{version}` です。変えるときは `{version}` を必ず入れます
- p3 の参照先の名前（`p3 repo ls`）は、英小文字・数字・`.`・`_`・`-` だけにします

## どこに集まるか

| 要望 | AI がすること | 人が反映するブランチ |
| --- | --- | --- |
| マイルストーンあり | 要望のブランチをマイルストーンブランチへマージして push する | マイルストーンブランチ |
| マイルストーンなし | 要望のブランチを push して終わる | 要望のブランチ |

マイルストーンなしで終えた後でも、マイルストーンを付けてもう一度頼めば、そのマイルストーンブランチへ集まります。

## 人がすること

1. 反映するブランチを確かめる。マイルストーンブランチなら、要望ごとに1つのマージのコミットになっています

   ```bash
   git log --first-parent --oneline main..stage/1.5.0  # 入った要望（Revert の行は外したもの）
   git show --first-parent <マージのコミット>            # その要望の変更（衝突したときは、どう解決したかがメッセージにあります）
   ```

2. 直すものがあれば、新しい作業として AI に頼む
3. PR などのリリースの手続きで `main` へ反映する
4. 確かめた要望を完了済にする（p3 の画面か `p3 request set <要望ID> status=done`。AI がするのは対応済まで）

AI は push の前に、公開するコミットが全部その要望のものかを確かめます。別の要望のコミットなどが混ざっていれば（作業の途中でマイルストーンを付け替えたときなど）、push せずに一覧を見せて止まるので、どうするかを決めてください。

この確認は、集約ブランチに切り替えて次のように動かします。指定は、集約ブランチ・基準ブランチ・要望 ID・p3 のデータのフォルダです。

```bash
pnpx @infodb/p3-flow check stage/1.5.0 main <要望ID> .p3
```

**できたと分かる目安**: 「対象外 0 件」と出る。

## 要望を外す・入れ直す

マイルストーンブランチに入った要望は、AI に頼んで外せます。AI は変更を打ち消すコミットを足して push します（強制 push はしません）。

| すること | 人が AI に頼むこと |
| --- | --- |
| 今回のリリースから外す | 「<要望ID> を stage/1.5.0 から外して」 |
| 同じマイルストーンに入れ直す | 「<要望ID> を stage/1.5.0 に入れ直して」（打ち消しを打ち消します） |
| 別のマイルストーンに入れ直す | 先にマイルストーンを付け替えてから「<要望ID> を入れ直して」（その要望のコミットだけを写します） |

マイルストーンの付け替えは人が行います。後の要望が影響を受けるときは、AI は push せずに止まって聞きます。

**できたと分かる目安**: 外した要望は進行中になり、入れ直すと対応済に戻る。

## 止まったとき

AI が止まったときは、要望のタスクに止まっている理由と決めてほしいことが付いています。

## p3 の観測に残るもの

| 項目 | 中身 |
| --- | --- |
| `code.loc.<参照先>.<種別>` | push したときの種別ごとの行数（[p3-gitstats](https://www.npmjs.com/package/@infodb/p3-gitstats)） |
| `change.lines.added`・`change.lines.deleted` | 要望ごとの変化（同上） |

`change.lines.*` は、要望の変更量の合計には使えません。コミットごとの値なので、マイルストーンなしで push した後にマイルストーンを付けてもう一度 push すると、要望のブランチのコミットとマージのコミットの両方が入り、同じ変更が2回数えられます。

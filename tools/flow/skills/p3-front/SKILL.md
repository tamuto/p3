---
name: p3-front
description: フロント担当の AI が、人との窓口とレビュー役になり、p3 の要望の実装をワーカーの AI（Claude Code の claude -p か Codex CLI の codex exec）に任せる手順。タスク化済みの要望の実装をワーカーに任せるとき、ワーカーの成果を公開前にレビューするとき、差し戻すとき、ワーカーが止まった理由を人に取り次ぐとき、レビュー後にマージ・push して要望を対応済にするときに使う。ワーカーとして呼ばれた AI は使わない。
---

# p3-front: ワーカーに任せ、公開前にレビューする

> **v0 です。** 役割を分ける開発フローはまだ固めている途中で、この手順は次の版で変わることがあります。

人と話すフロントと、実装するワーカーを分け、**集約ブランチへのマージ・push の前に、フロントが必ずレビューする**。
2つの AI の間の受け渡しは、git のコミットと p3 の記録で行う。

先に、このプロジェクトに置かれている次の2つのスキルを読む。ここには、フロントとワーカーに分けることで加わる決まりだけを書く。

- `p3` スキル: このプロジェクトでの p3 の呼び方と、開発の決まり。p3 の操作は、そこから読む `guide` に従う
- `p3-flow` スキル: ブランチ・コミット・マージ・push・記録の決まり。集約ブランチなどの用語もこれに合わせる

どちらかが無ければ、作業を始めずに人に伝える。

以下の `p3 <コマンド>`・`p3-flow check`・`p3-gitstats` は、そのプロジェクトでの呼び方（上の2つのスキルと、プロジェクトの決まり）に読み替える。
p3 を変更するコマンドには `P3_ACTOR=ai:<名前>` を付ける。

## 役割

| 作業 | 担当 |
| --- | --- |
| 人との相談、要望の登録 | フロント |
| Preflight | 人。**人に頼まれたときだけ** フロントが `guide` の手順で行う |
| タスク化（`accept`） | 人 |
| ワーカーへの委任、レビュー、差し戻し、止まった理由の取り次ぎ | フロント |
| 要望ブランチでの実装・検証・タスクごとのコミット・p3 への記録 | ワーカー |
| マージ・再検証・`p3-flow check`・push・GitStats・最後のタスクの完了・`resolved` | フロント（人の明示の指示があれば、レビュー後にワーカーへ任せてよい） |
| 人への最終報告 | フロント（公開をワーカーに任せたときも） |
| 要望の完了済（`done`）・見送り、基準ブランチへの反映 | 人 |

**ワーカーは、マージ・push・`resolved` の手前で終わる。** 最後のタスク（リポジトリごと）は `doing` のまま、成果物・変更の記録・証拠を残す。
続けられなければ `block` を付けて終わる。最後でないタスクは、`guide` のとおりワーカーが完了にする。

## 1. 委任する前

1. 人が要望をタスク化（`accept`）したことを `p3 request show <要望ID> --brief --json` で確かめる。していなければ委任しない
2. 要望の本文、全タスクの本文と受け入れ基準、`p3 drafts <要望ID>`（Preflight があれば、その指摘）、`integration` を読む
3. `p3-flow` の「始める前に確かめる」「要望ブランチを作る」を行い、要望ブランチに切り替える
4. 委任前の状態を控える。レビューで、ワーカーが変えたものを見分けるために使う

   ```bash
   git branch --show-current
   git rev-parse HEAD          # 以下 <委任前の HEAD>
   git status --short          # 未コミットの変更。あれば git diff の内容も控える
   git ls-remote origin        # リモートのブランチの位置
   ```

   未コミットの変更があり、ワーカーの作業と混ざるおそれがあれば、消したり退避したりせず人に確かめる

## 2. ワーカーを動かす

### ワーカーを選ぶ

ワーカーは Claude Code（`claude`）か Codex CLI（`codex`）。次の順で決める。

1. 人が明示で指定したワーカー
2. 指定が無ければ、プロジェクトの `AGENTS.md` の「ワーカー」の行（`claude` か `codex`）
3. どちらも無ければ `claude`

| ワーカー | 起動するもの | p3 の担当の名前（`<WORKER_ACTOR>`） |
| --- | --- | --- |
| `claude` | `claude -p` | `ai:claude` |
| `codex` | `codex exec` | `ai:codex` |

差し戻し・再開・公開の委任は、委任したのと同じワーカーで行う（`session_id` と `thread_id` は、ほかのワーカーでは使えない）。

### どちらのワーカーでも

- リポジトリのルートで、非対話で実行する。指示はファイルに書いて標準入力で渡し、指示と結果のファイルはリポジトリの外に置く
- `P3_ACTOR` は担当ごとに分ける。フロントは `ai:antigravity`、ワーカーは `ai:claude` や `ai:codex` など。同じ名前を使うと、だれの操作か履歴で見分けられない。
  指示にも、p3 を変更するコマンドに付ける名前を書く
- コマンドを事前に禁じて抑えるのではなく、してはいけないことを指示に書き、終わった後に git と p3 の履歴で確かめる

### Claude Code で動かす（`claude`）

```bash
P3_ACTOR=ai:claude claude -p --model <モデル> --effort <水準> --permission-mode auto --output-format json < <指示のファイル> > <結果のファイル>
```

- `--model` と `--effort` は、下の「モデルと effort を選ぶ」で決めて、いつも付ける
- `--permission-mode bypassPermissions` は **使わない**（root では拒否されて動かない）
- `--bare` は **使わない**（サブスクリプションの OAuth 認証を読まない）

#### モデルと effort を選ぶ（Claude Code）

フロントが、タスクの本文・対象ファイル・受け入れ基準から、次の3段階で選ぶ。複数のタスクをまとめて任せるときは、いちばん難しいタスクに合わせる。

| 難易度 | 目安 | 指定 |
| --- | --- | --- |
| 軽微・定型（**既定**） | 文書・スキル・設定・単純な修正 | `--model sonnet --effort medium` |
| 通常 | 通常の実装・中規模の修正 | `--model sonnet --effort high` |
| 高難度 | 複数のパッケージや層をまたぐ設計の変更、非同期の競合・状態遷移などの複雑な原因調査と修正、影響範囲の広い変更 | `--model opus --effort high`（必要なら `xhigh`） |

```bash
P3_ACTOR=ai:claude claude -p --model sonnet --effort medium --permission-mode auto --output-format json < <指示のファイル> > <結果のファイル>
```

- モデルは、バージョン番号を固定せず、Claude Code の最新を指すエイリアス（`sonnet` / `opus`）で指定する。新しいモデルに自動で追従し、この手順が古くならないようにするため
- 人がモデル名（フル名も含む）や effort を指定したら、上の目安や差し戻し時の昇格より、指定に従う
- 使ったモデルと effort は控えて、人への最終報告に入れる（「7. 人に報告する」）

#### 結果の JSON を確かめる

| 項目 | 確かめること |
| --- | --- |
| `session_id` | 控える。差し戻しと再開に使う。再開した後の結果で値が変わっていたら、新しい方を使う |
| `is_error` | `true` なら終わっていない。`result` の内容と実際の状態から、どこまで進んだかを調べる |
| `permission_denials` | 空でなければ、拒否された操作と、そのために抜けた作業（検証・記録など）を調べる |
| `safety_stops` | 件数の数値で返ることがあり、数値の `0` と空は停止なし。それ以外は、止められた操作と、そのために抜けた作業を調べる |

- 項目が無い・JSON として読めないときは、「問題なし」とみなさず、要確認として扱う
- `is_error` が `false` でも、作業が終わった証拠にはならない。`result` の報告も自己申告なので、次のレビューで git と p3 の実際の状態を確かめる
- **結果がはっきりしないうちは、公開（マージ・push）へ進まない**。調べても分からなければ人に相談する

### Codex CLI で動かす（`codex`）

```bash
P3_ACTOR=ai:codex codex -a never exec --sandbox workspace-write [--add-dir <dataDir>] --json -c model_reasoning_effort=<水準> -o <最終応答のファイル> - < <指示のファイル> > <イベントJSONLのファイル>
```

- `[ ]` の指定は、当てはまるときだけ付ける（`[ ]` は書かない）
- オプションを置く位置は、例のとおりにする（Codex CLI 0.180.0 の引数の解析に合わせてある）。使う版の `codex --help`・`codex exec --help`・`codex exec resume --help` と照らし合わせる
- `-a never` で承認を聞かずに進め、`--sandbox workspace-write` で書き込める範囲を絞る
- p3 のデータのフォルダ（`p3 whoami --json` の `dataDir`）がリポジトリの外にあるときは、初回も再開も **毎回** `--add-dir <dataDir>` を付ける
- `--sandbox danger-full-access` は、外部で隔離済みのコンテナなどで、OS のサンドボックスが使えない・外部コマンドが通らないときに限り、`workspace-write` の代わりに指定する。**通常のホストでは使わない**
- 指示は `-` で標準入力から読ませる。最終応答（`-o`）とイベント（標準出力の JSONL）は別のファイルにし、実行ごとに新しい名前にする（前の結果と読み違えないため）
- `workspace-write` では、版や設定によって `.git` への書き込みと外部への通信が止められ、コミットや push ができないことがある。
  できなかったときは、権限を自分で広げず、要確認として人に伝える

#### モデルと effort を選ぶ（Codex CLI）

Codex CLI には、最新のモデルを指す固定のエイリアスが無い。`-m` は省略して、CLI か `config.toml` の既定のモデルを使い、
難易度に応じて `model_reasoning_effort` を選ぶ。難易度の目安とまとめて任せるときの合わせ方は、Claude Code の表と同じ。

| 難易度 | 指定 |
| --- | --- |
| 軽微・定型（**既定**） | `-c model_reasoning_effort=medium` |
| 通常 | `-c model_reasoning_effort=high` |
| 高難度 | `-c model_reasoning_effort=high` か `-c model_reasoning_effort=xhigh` |

- 人が `-m <モデル>` や effort を指定したら、上の目安や差し戻し時の昇格より、いつも指定に従う。指定されたモデルは `-c` と並べて `-m <モデル>` で付け、再開でも付ける
- 使ったモデルと effort は控えて、人への最終報告に入れる。`-m` を省いたときのモデルは「CLI の既定」とし、推測で名前を書かない

#### 結果の JSONL を確かめる

| 項目 | 確かめること |
| --- | --- |
| 終了コード | `0` |
| `thread.started` | `thread_id` を控える。差し戻しと再開に使う |
| `turn.completed` | イベントの末尾にある |
| `turn.failed`・`error` | どちらのイベントも無い |
| 最終応答 | `-o` のファイルか、最後の `agent_message` で読める |

- 終了コードが `0` でない・項目が欠けている・JSONL が壊れている・失敗のイベントがあるときは、「問題なし」とみなさず要確認とし、どこまで進んだかを調べる
- すべてそろっていても、作業が終わった証拠にはならない。最終応答も自己申告なので、次のレビューで git と p3 の実際の状態を確かめる
- **結果がはっきりしないうちは、公開（マージ・push）へ進まない**。調べても分からなければ人に相談する

### 指示に書くこと（英語）

簡潔で厳密な英語にする。要望やタスクの本文は写さず、p3 から読ませる。`<...>` は、このプロジェクトの値に置き換える。
`<P3_COMMAND>` は p3 の呼び方、`<P3_SKILL>`・`<P3_FLOW_SKILL>` はワーカーが読むスキルのファイルのパス、
`<WORKER_ACTOR>` は選んだワーカーの担当の名前（`ai:claude` か `ai:codex`）。

```text
You are the worker for p3 request <REQUEST_ID>, tasks <TASK_IDS>, on branch <REQUEST_BRANCH>.

Read first:
- <P3_SKILL> and <P3_FLOW_SKILL>
- the output of `<P3_COMMAND> guide --json`, the request, and each task including its acceptance criteria
Run p3 as `<P3_COMMAND>`, and use P3_ACTOR=<WORKER_ACTOR> for every p3 command.

Do:
- Implement only what the request and tasks require. Expected files: <FILES>.
- Run the full verification: <COMMANDS>. Fix failures caused by your changes.
- Make one commit per task, with <REQUEST_ID>/<TASK_ID> in the message and no other request ID.
- Record --output, --record and --evidence-json for each task; use --attach-evidence for files needed as evidence.
  Mark a criterion "met" only if you verified it, with the basis you actually used.
- Complete every task except the last one of this repository (<LAST_TASK_ID>). Keep that one in "doing" with its records.
- If you cannot continue, record `p3 block` with a reason and the decision needed, then stop.
- Write p3 records, block reasons and commit messages in concise, natural Japanese.

Do not:
- merge into <INTEGRATION_BRANCH>, push, run p3-gitstats, or set the request to resolved
- edit files outside the scope, or rewrite acceptance criteria

Final response, in English, facts only:
1. changed files and commit SHAs
2. commands executed and their results, including failures
3. remaining issues, or "None"
```

## 3. レビューする（公開の前に毎回）

マイルストーンの有無によらず、**要望ブランチの上で、マージも push もしていないうちに** 行う。

```bash
git branch --show-current
git status --short
git diff HEAD                                        # 未コミットの変更（追跡していないファイルは status で見つけて読む）
git log --format='%h %an %s%n%b' <委任前の HEAD>..HEAD
git diff <委任前の HEAD> HEAD                         # 委任した後のコミットの変更
git reflog --date=iso                                # ブランチの切り替え・マージ・reset など
git ls-remote origin                                 # 控えた値と比べ、push していないことを見る
p3 request show <要望ID> --json
p3 show <要望ID>/<タスクID> --json                    # タスクごとに。変更の記録・証拠・履歴
```

次を全部確かめる。ワーカーの説明ではなく、差分と記録を根拠にする。

- **範囲**: 頼んでいないファイルの変更、関係ない直し、委任前からあった変更の巻き込みが無い
- **要件**: 要望の「決めたこと」「しないこと」「完了条件」、タスクの本文、Preflight の指摘に漏れが無い
- **証拠**: 受け入れ基準の `met` ごとに、根拠（`basis`）が実際の差分・コミット・実行結果と合う。確かめていない `met` が無い。
  疑わしければ、フロントがコマンドを実行するかファイルを読んで確かめる
- **検証**: 決まりの検証を全部通している。失敗を回し直しただけで済ませていない（`p3-flow` の「検証する」）
- **コミット**: タスクと対応し、メッセージの要望 ID がこの要望のものだけ
- **手順**: 最後のタスクが `doing` のまま。早すぎるマージ・push・`resolved`、受け入れ基準の書き換え、担当と違う `P3_ACTOR` の変更が無い
- **日本語**: 変更の記録・証拠・`block` の理由・コミットメッセージが、簡潔で自然で、読んで意味が通る

早すぎる push など、取り消しにくい逸脱を見つけたら、自分で戻さずに人へ伝える。

## 4. 差し戻す

不備があれば、フロントが直さず、同じワーカーの同じセッションに英語で修正を求める。どこが、どの要件に対して、どう足りないかと、終わりの条件を書く。

```bash
# claude
P3_ACTOR=ai:claude claude -p --resume <session_id> --model <モデル> --effort <水準> --permission-mode auto --output-format json < <修正の指示> > <結果のファイル>
# codex
P3_ACTOR=ai:codex codex -a never exec --sandbox workspace-write [--add-dir <dataDir>] resume <thread_id> --json -c model_reasoning_effort=<水準> -o <最終応答のファイル> - < <修正の指示> > <イベントJSONLのファイル>
```

- Codex は、承認（`-a never`）・`--sandbox`・`--add-dir`・`model_reasoning_effort` が引き継がれるとみなさず、毎回指定する。`--sandbox` は初回と同じ値にする
- モデルと effort は、ふつうは前回と同じ値を付ける。引き上げた経緯は最終報告に入れる（人の指定があるときは、指定に従う）
  - Claude Code: `sonnet` で1回差し戻しても解消しないとき、または原因の分析や設計が不十分と判断したときは、
    2回目の `--resume` で `--model opus`（`--effort high` など）に引き上げてよい
  - Codex CLI: 1回差し戻しても解消しないときは、2回目の `resume` で `model_reasoning_effort` を `high` か `xhigh` に引き上げてよい
- 「マージ・push・`resolved` をしない」「最後のタスクは `doing` のまま」「報告は英語の事実だけ」を、もう一度書く
- 公開前でも amend・rebase・squash はさせない。直しは、同じタスクの ID を入れたコミットを足す。記録と証拠も、直した後の内容に改めさせる
- 終わったら、結果（Claude Code は JSON、Codex CLI は JSONL）の確認とレビューを最初からやり直す
- **自動の差し戻しは2回まで。** 2回で解消しなければ、残った不備・試したこと・選択肢を日本語で示して人に相談する

## 5. ワーカーが止まったとき（`block`）

1. `p3 show <要望ID>/<タスクID> --json` で、理由と決めてほしいことを読む。差分も見て、事実かを確かめる
2. 人に、論点・選択肢・それぞれの影響を自然な日本語で伝えて聞く。ワーカーの文をそのまま貼らない。フロントが人の代わりに決めない
3. 人の回答を記録して解除する。人が言っていないことは書かない

   ```bash
   p3 unblock <タスクID> --req <要望ID> --resolution "<人の回答>" --json
   ```

4. 「差し戻す」と同じコマンド（`claude` は `--resume <session_id>`、`codex` は `resume <thread_id>`。担当の名前と権限の指定も同じ）で再開する。
   英語で、解除したことと決まった内容を伝え、p3 の記録を読ませる。これは差し戻しの回数に数えない

`block` が無いまま途中で終わっていたら、結果の出力と実際の状態から原因を調べる。続けられるなら再開し、人の判断が要るなら相談する。

## 6. 公開する

レビューに通ってから行う。集約ブランチは、このときの `integration` で決める。コマンド・衝突したとき・push を断られたとき・
p3 のデータの記録だけのコミットは `p3-flow` に従う。

**担当は、どの手順も通常はフロント**。人の明示の指示でワーカーに任せたときは、2 から後をワーカーが行う。
1 のレビューと最終報告は、いつもフロントが行う。

### マイルストーンあり（集約ブランチ = マイルストーンブランチ）

1. 要望ブランチの上で「レビューする」に通す（必ずフロント）
2. マイルストーンブランチへ `git merge --no-ff` でマージする
3. マージした状態で、検証をもう一度全部通す。省略できるのは、下の「マージ後の再検証を省略できるとき」の条件をすべて満たすときだけ
4. push の直前に `p3-flow check` を通す
5. マイルストーンブランチを push する
6. GitStats を記録する
7. push したコミットの URL を足して最後のタスクを完了にし、全タスクの完了を確かめて、要望を `resolved` にする

#### マージ後の再検証を省略できるとき

衝突も push の拒否も無い通常のマージの後、push の前に、要望ブランチとマージ後のツリーを比べる。

```bash
git rev-parse <要望ブランチ>^{tree}   # 要望ブランチの内容
git rev-parse HEAD^{tree}             # マージ後の内容（マイルストーンブランチの上で）
```

次の3条件を **すべて** 満たすときだけ、上の 3 の再検証を省略できる（`p3-flow` の 5a の条件と同じで、ここでは検証の合格をフロントがレビューで確かめる）。

1. 2つのツリーのハッシュが完全に一致している（ほかの要望の割り込みや、衝突の解決による差が無い）
2. 同じ内容のコミットについて、決まりの検証がすべて合格したことを、フロントがレビューで確かめてある
3. 不安定なテストの失敗や、解決していない警告が残っていない

次のときは省略せず、マージ後の検証を全部通す。

- 3条件のどれかが欠ける、または分からない（`git rev-parse` が失敗した、どのコミットを検証したか分からないなど）
- 衝突を解決した
- push を断られて、マージをやり直した

省略しても、`p3-flow check` は省かない。省略したときは、根拠（一致したツリーのハッシュと、要望ブランチでの検証結果）を人への報告に残す。

### マイルストーンなし（集約ブランチ = 要望ブランチ）

マージはしない。レビューした要望ブランチを、そのまま公開する。

1. 要望ブランチの上で「レビューする」に通す（必ずフロント）
2. 同じ要望ブランチで、検証を全部通す
3. push の直前に `p3-flow check` を通す
4. 要望ブランチを push する
5. GitStats を記録する
6. push したコミットの URL を足して最後のタスクを完了にし、全タスクの完了を確かめて、要望を `resolved` にする

### どちらでも守ること

- 検証に合格し、`p3-flow check` が終了コード 0 のときだけ push する
- 検証の失敗が今の要望の変更によるものなら、push せずに差し戻す。直した後は、レビューからやり直す。
  不安定なテストや原因の分からない失敗は、`p3-flow` のとおり止まって人に伝える
- push か GitStats の記録が済んでいなければ、最後のタスクを完了にしない。要望を `resolved` にもしない
- 複数のリポジトリにまたがる要望は、リポジトリごとにここまで回し、全部済んでから `resolved` にする

### 公開をワーカーに任せるとき

**人が「マージ・push もワーカーに」と明示したときだけ**（利用枠の事情など）。フロントから始めない。

- フロントのレビューに通った後で、「差し戻す」と同じコマンド（同じワーカー・担当の名前・権限の指定）で再開し、英語で続きを指示する。最初の委任の指示にまとめて入れない
- 指示には、レビューに通ったコミットの SHA、集約ブランチ、上の手順、「検証と `p3-flow check` が通ったときだけ push する」を書く。
  確認は省かない。通らなければ push せず、`block` を付けて終わらせる
- 終わったら、フロントが結果の出力（JSON か JSONL）、集約ブランチの履歴、`origin` の位置、GitStats の記録、タスクと要望の状態を確かめる

## 7. 人に報告する

フロントが、`git diff` と p3 の記録を一次ソースにして、簡潔で自然な日本語で書く。ワーカーの報告を訳したり貼ったりしない。

- 何が変わったか（使う人から見た振る舞い）と、その理由
- 検証の結果、未達・未検証の受け入れ基準、残った課題
- 使ったワーカー（`claude` / `codex`）と、そのモデルと effort。差し戻しで引き上げたなら、その経緯
- マージ後の再検証を省略したなら、その根拠（一致したツリーのハッシュと、要望ブランチでの検証結果）
- 集約ブランチ、push したコミットの URL、GitStats の記録
- 差し戻しや、人に決めてもらったことがあれば、その内容
- 人が次にすること（成果の確認、要望の完了済。マイルストーンありは集約ブランチ、無しは要望ブランチを基準ブランチへ反映する）

## 言語

| 書くもの | 書く人 | 言語と内容 |
| --- | --- | --- |
| 委任・差し戻し・再開の指示 | フロント | 簡潔で厳密な英語 |
| 完了報告（`claude` は結果の JSON の `result`、`codex` は最終応答） | ワーカー | 英語の事実だけ（変更ファイル、実行したコマンドと結果、残課題） |
| p3 の記録（`--record`・`--evidence-json`・`block` の理由） | ワーカー | 簡潔で自然な日本語 |
| コミットメッセージ | コミットする側 | 簡潔で自然な日本語 |
| 相談・最終報告 | フロント | 簡潔で自然な日本語。根拠は `git diff` と p3 の記録 |

ワーカーの報告を英語の事実に限るのは、ワーカーの不自然な日本語が、フロントの日本語に移るのを防ぐため。

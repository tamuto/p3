---
name: p3-flow
description: 要望の成果をマイルストーンのブランチ（マイルストーンが無ければ要望のブランチ）に集めて push し、開発の過程を p3 の観測に記録する開発フロー（p3-flow）。p3 の要望の作業でブランチを作るとき、タスクをコミットするとき、要望を終えてマージ・push・記録するとき、マージで衝突したとき、push を断られたとき、途中で止まった続きをするときに使う。main などの基準ブランチは更新しない。
---

# p3-flow: 要望の成果を集約ブランチに集める

> **v0 です。** 開発フローはまだ固めている途中で、この手順は次の版で変わることがあります。

p3 を使うプロジェクトのための手順。要望・タスク・マイルストーン・観測を p3 から取るので、**p3 が無ければ使えない**（`p3 whoami` が通らなければ止めて人に伝える）。
p3 の操作（着手・完了・変更の記録・止まっている理由など）は p3 の手順（`p3 guide`）に従い、ここにはブランチ・コミット・マージ・push・記録の決まりだけを書く。
`p3 <コマンド>` は、そのプロジェクトでの p3 の呼び方に読み替える。p3-flow に、マージや push をするコマンドは無い（git と p3 で行う）。

## ブランチの役割

| ブランチ | 役割 |
| --- | --- |
| 基準ブランチ | 開発の起点（`main` など）。**AI は直接コミット・マージ・push しない**。反映は人がリリースの手続きで行う |
| マイルストーンブランチ | そのマイルストーンに入れた要望の成果を集める。基準ブランチから分岐する |
| 要望ブランチ | 要望1つに1つ。p3 が割り当てた名前（`branches`）を使う |
| 集約ブランチ | 成果を集める先の呼び名。**マイルストーンがあればマイルストーンブランチ、無ければ要望ブランチ自身** |

どれになるかは自分で決めず、`p3 request show <要望ID> --brief --json` の `integration` を読む。

- `baseBranch`: 基準ブランチ。`null` なら、そのリポジトリのリモートの既定のブランチ（`git ls-remote --symref origin HEAD` の `ref: refs/heads/<名前>`。`main` とは限らない）
- `milestone`・`milestoneBranch`: 要望のマイルストーン（ID と版）と、そのブランチ
- `branches`: 今のタスクの作業先（リポジトリ）ごとの集約ブランチ。`reason` があれば決まっていない。**推測で代えず、理由を人に伝えて止める**
- `unassigned`: ブランチの割り当てが無い作業先。git でないフォルダならこの手順の対象外。git のリポジトリなら人に伝えて止める

集約ブランチは、**作業を終えてマージ・push するときの値**で決める。作業を始めたときの値は覚えておかなくてよい。
マイルストーンなしで push して終えた後に、人がマイルストーンを付けてもう一度頼んだら、そのマイルストーンブランチへマージして push する。

## 複数のリポジトリにまたがる要望

集約ブランチはリポジトリごとに別のものなので、**下の流れをリポジトリごとに1つずつ、最後の記録まで回す**（タスクの依存の順に。同時に進めない）。
リポジトリごとに、そこを作業先にする **最後のタスクを作業中のまま残す**（止まったときに理由を付けられるのは作業中のタスクだけ）。

## 流れ

### 1. 始める前に確かめる

- 参照先の名前（`p3 repo ls`）が、英小文字・数字・`.`・`_`・`-` だけか。ほかの文字があると GitStats を記録できないので、**作業を始める前に** 人に伝えて止める
- `p3-gitstats --help`（`pnpx @infodb/p3-gitstats --help`）に `--repo` があるか。無ければ古い版なので人に伝える
- 集約ブランチが決まっていて、基準ブランチと同じ名前でなく、git で使える名前か（`git check-ref-format --branch <名前>`）
- 開始前の不備のために、未着手のタスクを作業中にして止まっている理由を付けない。そのまま人に伝える

### 2. 要望ブランチを作る

`git fetch origin` してから、次のところから作る。既にあればそれを使う。

- **マイルストーンあり**: マイルストーンブランチから。リモートにも手元にも無ければ、先に基準ブランチから作る

  ```bash
  git switch -c stage/1.5.0 origin/main --no-track              # マイルストーンブランチが無いときだけ
  git switch -c req/261222-j03n6-x origin/stage/1.5.0 --no-track  # 今作ったところなら origin/ なしの名前から
  ```

- **マイルストーンなし**: 基準ブランチから。集約のためのブランチは作らない

  ```bash
  git switch -c req/261222-j03n6-x origin/master --no-track      # 基準ブランチの上書きが無く、リモートの既定が master の例
  ```

### 3. タスクごとにコミットする

- **タスク1つにコミット1つ** が原則。別のタスクの変更を1つのコミットに混ぜない
- メッセージに `<要望ID>/<タスクID>`（例 `261222-j03n6/T001`）を入れる。**要望 ID の形（`\d{6}-[a-z0-9]{5}`）の文字列は、その要望のものだけ** にする。
  ほかの要望やマイルストーンの ID が混ざると、GitStats がどの要望の変化か決められない（マイルストーンは版で書く。版が同じ形なら書かない）
- squash・rebase・amend などで、タスクとコミットの対応を失わせない
- 調査・人の判断など、git の作業先が無いタスクにコミットは要らない
- 作業の途中で分岐元の変更を取り込んでよいのは **マイルストーンありのときだけ**（マイルストーンブランチを要望ブランチへマージする）。
  マイルストーンなしで基準ブランチを取り込むと、ほかの要望の変化が GitStats に混ざる。どうしても要るなら止めて人に聞く

### 4. 検証する

プロジェクトのテスト・型検査・lint など、決まりで通すことになっているものを全部、要望ブランチで通す。通らなければ先へ進まない。

### 5a. マイルストーンあり: マージして push する

```bash
git fetch origin
git switch stage/1.5.0
git merge --ff-only origin/stage/1.5.0                     # リモートにあるとき。早送りできなければ止めて人に伝える
git merge --no-ff -m "Merge 261222-j03n6: req/261222-j03n6-x" req/261222-j03n6-x
# ここで検証をもう一度全部通す
# ここで「公開するコミットを確かめる」（下）を通す
git push origin stage/1.5.0
```

- `-m` を付け、**要望 ID を独立した語で書く**（`Merge <要望ID>: <要望ブランチ>`）。ブランチ名だけだと、名前の形（`work{id}` など）によっては GitStats が ID を読めない。
  git の既定のメッセージはマージ先の名前も入れるので、ブランチ名にマイルストーンの ID があると ID が2つになる
- 未コミットの変更と重なってマージが始まらなければ、消したり退避（stash）したりせず、止めて人に伝える
- マージの後の検証が通らなければ push しない（要望ブランチで直し、未公開のマージを作り直す）
- 衝突したら「衝突したとき」、断られたら「push を断られたとき」へ

### 5b. マイルストーンなし: 要望ブランチを push する

先に「公開するコミットを確かめる」（次）を通す。

```bash
git push -u origin req/261222-j03n6-x
```

**ここで終わり**。集約のためのブランチもマージのコミットも作らない。PR の作成と基準ブランチへのマージは人が行う。

### 公開するコミットを確かめる（5a・5b の push の直前に毎回）

これから公開するコミット（リモートの集約ブランチに無いもの。集約ブランチがまだ無ければ、リモートの基準ブランチに無いもの）が、全部この要望のものかを確かめる。
マイルストーンの付け替えで混ざった別の要望や、手元の集約ブランチだけにあったコミットを、ここで見つける。
集約ブランチに切り替えた状態で、2行目の4つの値を今回のものにして動かす（集約ブランチ・基準ブランチ・要望 ID・p3 のデータのフォルダ = `p3 whoami --json` の `dataDir`）。

```bash
node --input-type=module - \
  stage/1.5.0 main 261222-j03n6 .p3 <<'JS'
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
const [branch, base, id, data] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 28 }).trim();
git("fetch", "-q", "origin");
const from = git("ls-remote", "origin", `refs/heads/${branch}`) ? branch : base;
// 要望 ID の読み方は p3-gitstats と同じ（前後が英小文字・数字でないもの。同じ ID が何度あっても1つ）
const idsOf = (sha) => [...new Set(git("log", "-1", "--format=%B", sha).match(/(?<![0-9a-z])\d{6}-[a-z0-9]{5}(?![0-9a-z])/g))];
const dir = relative(realpathSync(git("rev-parse", "--show-toplevel")), realpathSync(data));
const inData = (path) => dir !== "" && !isAbsolute(dir) && dir.split(sep)[0] !== ".." && path.startsWith(`${dir.split(sep).join("/")}/`);
const pathsOf = (sha) => git("diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--no-renames", "-z", sha).split("\0").filter(Boolean);
const ok = (sha) => {
  const ids = idsOf(sha);
  if (ids.length) return ids.length === 1 && ids[0] === id;
  const paths = pathsOf(sha); // ID が無くてよいのは、p3 のデータだけを変えた記録のコミット
  return paths.length > 0 && paths.every(inData);
};
const list = git("log", "--no-merges", "--format=%H", `refs/remotes/origin/${from}..HEAD`).split("\n").filter(Boolean);
const bad = list.filter((sha) => !ok(sha));
const merged = git("log", "-1", "--format=%P").includes(" ");
if (merged && idsOf("HEAD").join() !== id) bad.push("HEAD");
for (const sha of bad) console.error(`対象外: ${git("log", "-1", "--format=%h %an %s", sha)}`);
console.log(`origin/${from}..HEAD のコミット ${list.length} 件、対象外 ${bad.length} 件`);
process.exitCode = bad.length ? 1 : 0;
JS
```

- **終了コード 0 のときだけ push する**。fetch などの失敗で 0 以外になったときも push しない
- 「対象外」が出たら push せず、その一覧を人に見せて止める。**自分で取り除いたり、別のブランチへ移したりしない**
- `対象外` がマージのメッセージだけ（自分がまだ公開していないマージ）なら、メッセージを直してやり直してよい

### 6. 記録する

push が通ったら、**p3 のデータだけのコミットを積む前に**（HEAD が push した成果のコミットのうちに）、次の2つを順に行う。

**(1) GitStats**（p3 のデータが別の場所にあるなら `--p3 "<p3 の呼び方> --project <名前>"` も付ける）

```bash
pnpx @infodb/p3-gitstats --record --repo app --since 'HEAD^1'     # マイルストーンあり: マージする前の先頭（マージのコミットの第一親）
pnpx @infodb/p3-gitstats --record --repo app --since <分岐元>      # マイルストーンなし: git merge-base origin/<基準ブランチ> HEAD
```

- `--repo` には p3 の参照先の名前を **いつも** 付ける
- 出力の「注意」も読む。値の形が数値でない項目には、終了コード 0 でも記録されない。記録できていない値があれば、できたことにしない
- マイルストーンなしで2回目以降の push をしたら、`--since` は前に push した後の記録だけのコミット（無ければ前に push したコミット）にする

**(2) 開発の過程**（項目 `flow.request`。push した成果ごとに1件）

1. `p3 observer list --json` に `flow.request` が無ければ登録する: `p3 observer key add flow.request --name 開発の過程 --type json`。
   JSON 以外の形で既にあれば、書かずに止めて人に伝える
2. `p3 observer show flow.request --json` を読み、**同じ要望・同じ参照先・同じ push したコミット** の値があれば足さない。
   新しい成果を push したのなら、前の値は残して1件足す
3. 足す（`--milestone` はマイルストーンがあるときだけ）

   ```bash
   p3 observer value add flow.request - --target 261222-j03n6 --milestone 1.5.0 <<'JSON'
   {
     "repo": "app",
     "milestone": { "id": "261218-8xptx", "version": "1.5.0" },
     "request": "261222-j03n6",
     "baseBranch": "main",
     "integrationBranch": "stage/1.5.0",
     "requestBranch": "req/261222-j03n6-x",
     "branchPoint": "<分岐元の完全な SHA>",
     "tasks": [{ "task": "T001", "commit": "<完全な SHA>" }, { "task": "T002", "commit": "<完全な SHA>" }],
     "mergeCommit": "<マージのコミットの完全な SHA>",
     "push": { "branch": "stage/1.5.0", "commit": "<push したコミットの完全な SHA>" }
   }
   JSON
   ```

   - マイルストーンなしなら `milestone` と `mergeCommit` を省く。`integrationBranch` と `push.branch` は要望ブランチになる
   - `baseBranch` は実際に使った名前（`null` のままにしない）。`tasks` はそのリポジトリを作業先にするタスクだけ
   - push できた成果だけを記録する。失敗は値にせず、止まっている理由で残す

### 7. 終える

1. そのリポジトリの最後のタスクを完了にし、push したコミットの URL を `--repo-output <参照先>=<URL>` で足す。**push と2つの記録が全部済むまで完了にしない**
2. 残りのリポジトリがあれば、同じ流れを回す
3. 全部のリポジトリで下の「完了の条件」がそろったら、要望を対応済にする（`p3 request set <要望ID> status=resolved`）
4. p3 のデータが作業しているリポジトリの中で git 管理されているなら、変わった要望のフォルダと観測のファイルを、記録だけのコミットにして集約ブランチへ push する
   （メッセージに要望 ID を入れない。push の前に「公開するコミットを確かめる」も通す）。この push は成果ではないので、GitStats と `flow.request` は記録しない
5. 人に伝える: 集約ブランチと push したコミット、記録したもの。基準ブランチへの反映と、要望の完了済は人が行う

要望ブランチは、続きの作業のために残す。

## 完了の条件

リポジトリごとに確かめ、**1つでも欠けていれば未完了** とし、何が欠けているかを人に示す。

- [ ] 必要なタスクが全部完了している
- [ ] git の作業先があるタスクが、コミットと対応している
- [ ] 検証が済んでいる（マージしたなら、マージの後も）
- [ ] マイルストーンありなら、`--no-ff` のマージが済んでいる
- [ ] 集約ブランチの push が済んでいる
- [ ] GitStats と `flow.request` が p3 に記録されている

## 衝突したとき

衝突の解決は、今の要望のマージの一部として AI が判断して行う。

1. **相手の意図を読む**: 衝突した箇所を変えた相手のコミットを探し（`git log --merge -p <ファイル>`・`git log origin/<マージ先> -- <ファイル>`）、
   メッセージ・差分・そこに書かれた参照を読む。要望 ID が分かれば、`p3 request show <要望ID> --json` とそのタスクの変更の記録も読む。
   相手は AI の作業とは限らない（人が急いで入れた修正など）
2. **両立するなら両方を取り込む**: 別の理由で同じ箇所を変えただけなら、両方の変更が生きるように解決する。相手の修正を消さない
3. **解決したら検証を全部通す**
4. **経緯をマージのコミットのメッセージに書く**: 何が衝突したか（ファイル）、相手はどのコミットか、どう解決したか。
   相手は **短い SHA で書き、件名を写さない**（件名にある別の要望 ID が混ざるため）。同じ経緯を最後のタスクの変更の記録にも書く
5. **次のときだけ止める**。マージを中止し（`git merge --abort`）、push しない
   - 両方の変更が意味として食い違う（同じ振る舞いを別々の方向に変えている）
   - 解決した後の検証が、直しても通せない
   - 相手の意図が、メッセージ・差分・参照から読み取れない

## push を断られたとき

- **先にほかの push があった**（`fetch first`・`non-fast-forward`）
  - マイルストーンブランチ: まだ公開していない自分のマージだけを捨てて作り直す

    ```bash
    git fetch origin
    git log --first-parent --format='%h %s' origin/stage/1.5.0..HEAD
    ```

    出たのが自分のマージのコミット1件だけであることを確かめる。違えば止めて人に伝える。確かめてから捨てる:

    ```bash
    git reset --keep origin/stage/1.5.0
    ```

    - `--keep` は未コミットの変更（p3 の記録・ほかの編集）を残し、相手の変更と同じファイルに重なるときは何も変えずに失敗する。
      **失敗したら `--hard` や stash で進めず、止めて人に伝える**（`--hard` は未コミットの変更を消す）
    - 通ったら 5a のマージからやり直し、検証と「公開するコミットを確かめる」も通し直す。3回続けて断られたら止める
  - 要望ブランチ: 同じ要望をほかの誰かが進めている。取り込んだり捨てたりせず、止めて人に伝える
- **権限やブランチの保護**（`permission denied`・`protected branch`・`GH006` など）: やり直しても直らない。繰り返さず、断られた内容をそのまま人に伝える
- どの場合も `--force`（`--force-with-lease` も）は使わない

## 止まるとき・続きをするとき

- **止まるとき**: そのリポジトリの最後のタスクに理由を付ける（`p3 block <T> --req <要望ID> --reason "<理由>" --decision "<決めてほしいこと>"`）。
  push が済んだ後で記録に失敗したときも同じで、タスクを完了にしない。理由に、push したコミットの SHA と、まだ無い記録を書く
- **続きをするとき**: push 済みのリポジトリのマージ・push はやり直さない。`origin/<集約ブランチ>` にそのコミットがあることを確かめ、足りない記録だけを足す。
  HEAD が先へ進んでいたら、push したコミットの作業ツリーで GitStats を動かす（同じコミットの値は二度入らない）

  ```bash
  git worktree add --detach <一時のフォルダ> <push したコミット>     # この中で 6 の GitStats を動かし、終わったら git worktree remove
  ```

  例: `app` は全部済み、`infra` は push まで済んで GitStats だけ失敗したなら、`infra` の GitStats と `flow.request` だけを行い、`infra` の最後のタスクの
  止まっている理由を解除して完了にし、要望を対応済にする。`app` には何もしない

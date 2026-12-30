import { RELATION_TYPES, REQUEST_STATUSES, relationTypes } from "@infodb/p3-tasks/shared/types.ts";

/** p3 help */

export const HELP = `p3（infodb p3）— 要望ごとにフォルダを分けて管理するファイルベースのタスク管理

使い方: p3 <コマンド> [引数] [オプション]

プロジェクト
  init                         新しくプロジェクトを作る。管理したいリポジトリの中で実行し、データのフォルダを作って個人設定に登録する。
                               このリポジトリを本体の参照先として登録する。データの既定はリポジトリのルートの .p3（既にあれば作らずに断る → join）
                               --project 名前 --dir フォルダ（外に置くとき。相対は今いる場所から）--repo-name 参照先の名前（既定はフォルダ名）--description
                               --instructions 観点 --yes
                               --agents claude|codex|both  AI 向けの使い方（AGENTS.md の節と、選んだ先のスキル）を置く先（省くと both）
  agents claude|codex|both [--force]  AI 向けの使い方を、今いるリポジトリに後から置く・最新にする（選んだ先だけ。データ・個人設定は変えない）
                               置く先はリポジトリのルート（追加の作業ツリーからでもメインの作業ツリー。git 管理外なら .p3 のあるフォルダ）
                               データを外に置いたなら、リポジトリの中で --project 名前（か --dir フォルダ）を付ける
                               違うものは上書きせず知らせる。--force で選んだ先のスキルと p3 の節だけを同梱の版にする（ほかの文は残す）
  guide                        AI エージェント向けの作業の手順（この CLI に同梱した版）を出す。プロジェクトを決めず、何も変えない
                               --json で schemaVersion・cliVersion（実行中の版）・entryVersion（入口の決まりの版）・guide（手順の全文）
  join                         既にあるプロジェクト（共有されたデータのフォルダ）に参加する。個人設定に登録するだけで、データ・リポジトリのファイルは変えない
                               隣に同じ名前で並べたほかの参照先もまとめて登録する（登録済みは変えない。無いものは repo path を案内）
                               --project 名前 --dir フォルダ（既定はリポジトリのルートの .p3）--repo-name 参照先の名前（共有の定義にあるもの）--yes
  project [ls | add <名前> <フォルダ> | rm <名前>]  個人設定のプロジェクト
  config [set キー=値 ...]      設定の表示・変更（name description branchPattern baseBranch milestoneBranchPattern instructions。キー= で外す）
                               baseBranch  基準ブランチ（全部のリポジトリで使う上書き。無ければリポジトリごとのリモートの既定のブランチ）
                               milestoneBranchPattern  マイルストーンブランチの形（{version} は版で必須、{id} は ID。無ければ stage/{version}）
  repo [ls | add | set | path | rm]   Preflight が読む参照先（リポジトリ・フォルダ。数と名前は自由）
                               add <名前> [<パス>] [role=… readFirst=true writable=true]  共有の定義を足す
                               set <名前> キー=値 …  共有の定義を変える / path <名前> <パス>  このマシンのパスだけ登録
                               rm <名前>  共有の定義ごと消す（--local はこのマシンのパスだけ）
  user-config [set キー=値 ...]  個人設定（このマシン・この人。全プロジェクト共通）の値と出どころ（環境変数 / 個人設定 / 既定）
                               set ui.theme=system|light|dark / codex.auth / codex.authVolume / codex.authFile / codex.model
                                   codex.effort / codex.ensureImage / preflight.engine / serve.host / serve.port（キー= で消す）
                               set codex.pathMap+=<このマシンのパス>=<Docker デーモンから見たパス>  パスの対応を足す
                               set codex.pathMap-=<このマシンのパス>  外す（codex.pathMap= で全部外す）
                               paths <このマシンのパス> ...  Docker にマウントするときのホストのパスと決め方（DevContainer では自動。変えない）
  quality                      品質基準（project.yaml の quality。ID・文・対象の参照先・確かめ方。無くても作業は続けられる）
                               add --text 文 [--repo 名前 ...] [--how 確かめ方]  /  set <Q1> [--text] [--repo 名前 ...|all] [--how]  /  rm <Q1>
                               --repo は繰り返して複数の参照先（例: --repo app --repo infra）。add で省くと全参照先、set で省くと対象を変えない。
                                 all は全参照先で、個別の名前とは一緒に使えない。--repo を繰り返せるのは quality add / set だけ。--how= で確かめ方を外す
                               タスクを作るときに、作業先に当てはまる基準を受け入れ基準に足す（既にあるタスクは変えない）。P3 はコマンドを実行しない
  progress                     要望ごとの進捗（マイルストーンごと。--all で完了・見送りも。既定でも対応済を出す）
  milestone [ls | add <版> --title <名称> | set <版> | rm <版>]  マイルストーン（リリース。人は版で指す。ID は p3 が振る）  --title 名称 --due YYYY-MM-DD --done
                               版と名称は必須（add は --title が要る。set は指定しない項目を変えず、空は断る）
  milestone set <版> --version <新しい版>  版を変える（要望・ノート・レビュー・観測の値は付け替えない）。--if-match <値> で競合を確かめる
  milestone show <版>          目的・予定している機能（--json の milestonesVersion が --if-match の値）
  milestone purpose <版>       目的を保存する  --body 本文|- / --file 目的.md / --off（外す）
  milestone goal add <版> <文>  予定機能を足す（ID は G1, G2, ... を振り、振り直さない）。goal set <版> <G番号> <文> / goal rm <版> <G番号>
                               マイルストーンの変更はどれも --version <版> を付けると、その版から変わっていれば競合（終了コード 3）
  milestone review <版>        目的・予定機能に対して参照先のコードと履歴を確かめるレビューを Codex で実行して待つ（記録する。--engine codex|mock。Ctrl-C で取消）
  milestone review <版> --prepare  手元の対話エージェント（Claude Code など）でレビューする準備（モデルは呼ばない。指示と成果物 result.json を返す）
                               --complete --run MR-...（確かめて記録する。問題があれば何も確定しない）/ --cancel --run MR-...（やめる）
  milestone reviews <版>       レビューの履歴 / review-show <版> <run> 1回分 / review-cancel <版> <run> 取消
                               （所有者を確かめられない run は --acknowledge-stopped で中断。無い → 2、実行中・終わっている → 3）
  release-notes [ls]           マイルストーンごとのリリースノートの有無と要望の数
  release-notes show <版>       保存したノート（本文・照合の値）と、対象の要望（収録 / 対象外）・警告（未完了・記録なし など）
  release-notes generate <版>   変更の記録から機能の要約を Codex で生成し、本文の案を stdout に出す（保存しない。進み具合と出典は stderr。
                               Ctrl-C で取り消す。材料が無ければ Codex を呼ばずに断る）--engine codex|mock（mock は要約しない試し用）
  release-notes generate <版> --prepare  手元の対話エージェントで要約する準備（モデルは呼ばない。指示と成果物 result.json を返す）
                               --complete --run RG-...（確かめて案を出す。保存しない）/ --cancel --run RG-...（やめる）
  release-notes save <版>       本文を保存する  --body 本文|- / --file 本文.md  --based-on <材料の hash>（生成の案を元にしたとき）
                               既にあるノートの更新は --version <照合の値>（show で見る。違えば競合で終了コード 3）
  release-notes export <版>     保存した本文だけを stdout に出す（出典・frontmatter は出さない）
  release-notes complete-requests <版> --based-on <hash>
                               対応済の要望を一括で完了済にする（見送り以外の全要望が全タスク完了のときだけ。タスクは変えない）。
                               できるか・対象・hash は show で見る。材料が変わっていれば何も変えずに終了コード 3、途中で止まったら非ゼロ
                               例: p3 release-notes generate 1.1.0 > draft.md → 直す → p3 release-notes save 1.1.0 --file draft.md
                                   p3 release-notes export 1.1.0 > RELEASE.md
  whoami                       実行中の p3 の版・操作するプロジェクト・データの形（この p3 で書けるか）・変更者・今の要望・このマシンで Codex の Preflight を使えるか
  serve [--port] [--host]      ブラウザ用のビューアを起動（既定は個人設定の serve.port / serve.host か $P3_PORT / $P3_HOST）。
                               常にタスク管理（tasks）と観測基盤（observer。/observer）の両方を起動し、画面のナビゲーションで行き来する
                               --all-projects  個人設定に登録したプロジェクトを跨いで扱う（画面で選ぶ。--project / --dir とは一緒に使えない）
  chatgpt login | status | logout   Preflight に使う ChatGPT プランの接続（このマシン。プロジェクトに属さない）
                               login: --paste（コールバックに届かないとき URL を貼る）--no-browser --port 1455
                               logout: --forget（このマシンの登録ごと消す）
  observer status              p3-observer（観測基盤）の起動状態と版（tasks と共通の版）。プロジェクトを決めず、何も作らない
                               --json で product・version・state・dataDir（null）
  observer list [--milestone <版>]   観測の項目キーの一覧とカードの数（システムの項目 p3.… を含む。データのフォルダの observer/metrics/）
  observer show <キー> [--milestone <版>]   項目キーと値（新しい順）。目安は並べて見せるだけで、判定はしない
  observer key add <キー> --name <名前> --type number|string|boolean|json [--unit <単位>] [--body <説明>]
                                 [--min <下限>] [--max <上限>] [--expected <期待する値>] [--aggregate sum|avg|last] [--direction higher|lower|none]
                                 項目キーを登録する（英小文字・数字・.・_・-。p3. は作れない。--aggregate はカードに出す数で、合計・平均は数値だけ。既定は最後の値。--direction は望ましい向きで、既定はなし。判定はしない）
  observer key set <キー> --rev <今の版> [--name ..] [--type ..] …   変える（省いた項目は今のまま。値があるあいだは --type を変えられない）
  observer key rm <キー> --rev <今の版>   消す（値があれば断る）
  observer value add <キー> <値|-> [--at <日付か日時>] [--target <対象>] [--milestone <版>] [--note <メモ>]
                               値を足す（- は標準入力。構造化データは JSON）。何を実行して得たかは受け取らない
  observer value rm <キー> <値 ID>   値を消す（直すときは消して入れ直す）。システムの項目の値は足す・消すことはできない
  codex update                 Codex のイメージを今すぐ作り直し、入った Codex の版を表示（Docker が要る。認証は要らない）
                               Preflight の前は、作ってから1日より古いときだけ作り直す
  render <原稿.html>             自己完結した HTML / CSS を PNG にする（画面イメージと同じ描画。Docker が要る）
                               --out 画像.png --width 1280。render update で描画のイメージを作り直す

要望
  request new <タイトル>         --body 本文|- --area パス --due YYYY-MM-DD --milestone 版 --tag 値（外部 ID・分類。繰り返し可）
                               --attach ファイル（PNG / JPEG / xlsx。繰り返し可。作る前に全部確かめ、だめなら要望を作らない）
                               --parent <要望>  子の要望にする（省いた期限・マイルストーン・タグは親から写す）
  request ls                   一覧（--status draft,active ... --milestone 版 --tag 値。繰り返すとどれか。--parent <要望> で直下の子を表示順に）
  request show [<要望>]         --brief 作業に要る項目だけ（本文・状態・ブランチ・集約ブランチ・タスクの一覧・親子）
  request set [<要望>] キー=値   title status due milestone tags areas parent（status: ${REQUEST_STATUSES.join(" ")}。parent= で親を外す）
                               --body 本文|-  本文を書き換える（- は標準入力。どの状態でも書き換えられる。--rev で楽観ロック）
                               例: p3 request show <要望> --brief --json で rev を見て
                                   p3 request set <要望> --body - --rev 3 < body.md
                               評価のあとでタイトル・本文を変えると、その評価からはタスク化できない（もう一度 preflight）
                               --tag 値 ...  タグをこの値の並びに置き換える（カンマで分けない。tags=a,b はカンマで分ける）
  request order <親> [<子>...]   直下の子の表示順を保存する（子を全部、上から順に。--rev で楽観ロック）。子を省くと今の並びを出す
                               表示の順だけで、実行の順・着手できるかは表さない（前提は子の本文で確かめる）
  request archive <要望>        子のある要望・親のある要望はできない（先に親を外す）

タスク（今の要望の中。--req <要望> で指定、要望の作業ツリーの中なら省略可）
  ls                           一覧  --status s1,s2  --area パス  -q 語句  --repo <参照先>|none（作業先）  --all（全要望）
                               --blocked 止まっているタスクだけ（ほかの条件と AND。--archived とは一緒に使えない）
  show <T003|要望|語句>          詳細と関係（依存・置き換え）
                               --brief 作業に要る項目だけ（本文・状態・依存とその状態・置き換えの注意・成果物・rev）
  new <タイトル>                 --body 本文|- --area a --label l --status --output 成果物（繰り返し可）
                               --repo <参照先>|none 作業先（作業先にできる参照先だけ。足りないブランチは割り当てる）
                               --criterion 文  受け入れ基準（繰り返し可。ID は A1, A2, ... を振る。作業先に当てはまる品質基準も足す）
  set <T003> キー=値 ...         title status labels areas outputs repo（空で消す。outputs= はカンマ区切りで置き換える。repo=none は作業先なし）
                               --repo-output <参照先>=<成果物>  リポジトリごとの成果物を足す（repoOutputs= で全部外す）
                               --criterion 文  受け入れ基準を足す / --evidence・--evidence-file・--evidence-json  証拠を残す（move と同じ）
  move <T003> <ステータス>        --output URL・文章・パス（成果物を足す。繰り返し可。カンマで分けない）
                               --repo-output <参照先>=<URL>  リポジトリごとの成果物（PR・コミットの URL。最後のタスクに全リポジトリ分を残す）
                               --record 本文|-  変更の記録（何を変えたか・なぜ・入れた決まり・やめたもの。AI が完了にするときは必須。set でも直せる）
                               --evidence <ID>=met|unmet|unverified[:本文]  受け入れ基準ごとの証拠（繰り返し可。met は本文が要る）
                               --evidence-file 証拠.md|-  見出し「## A1 met」ごとの証拠をまとめて（- は --record - と一緒に使えない）
                               --evidence-json 証拠.json|-  根拠つきでまとめて [{"id":"A1","result":"met","evidence":"…","basis":{"kind":"machine",…}}]
                               （--evidence は前の同じ結果の根拠を引き継ぐ。--evidence-file は根拠を書けず、met は未検証に数える）
                               不足（証拠なし・未達・未検証・基準を変えた後）があっても完了は拒まず、stderr に出す
                               --attach-evidence [<基準ID>=]<ファイル>  証拠のファイルも一緒に付ける（繰り返し可。だめなら状態も保存しない）
  block <T003> --reason 理由|- [--decision 決めてほしいこと|-]
                               作業中のタスクに止まっている理由を付ける・内容を直す（状態は作業中のまま。止まった時刻は直しても変えない）
                               理由 2000・決めてほしいこと 2000 文字まで。- は標準入力（どれか1つ）
  unblock <T003> --resolution 回答・解決の内容|-
                               停止を解除する（回答・解決の内容は必須・4000 文字まで。状態は変えず、自動では再開しない）
                               止まったままは未着手・完了へ動かせない（先に解除する）。付けた・直した・解除したことは履歴に残る
  criteria <T003>              受け入れ基準と証拠・不足（作業した側の申告。人が要望を完了済にする前に読む）
                               add <文>...  足す / edit <ID> <文>  文を変える（記録済みの証拠は再確認が必要になる）
                               rm <ID>...  消す（証拠は残る。ID は使い直さない） / order <ID>...  並べ替える（今の ID を全部）
  evidence <T003> <ID> <結果>   証拠を残す（再記録は置き換え）。本文は続けて書くか --body 本文|- / --file 本文.md
                               --basis unverified|read|machine  根拠の種類（作業した側の申告。P3 は検査を実行しない）
                                 read: --reference 読んだもの / machine: --command コマンド --check-result 結果 --target <参照先>:<コミット>
                               evidence <T003> --file 証拠.md|-  まとめて / --evidence-json 証拠.json|-  根拠つきでまとめて
                               evidence <T003> rm <ID>...  消す
  evidence-file <T003> [ls]    証拠のファイル（PNG / JPEG / xlsx / テキスト / PDF）の一覧。--archived でアーカイブしたタスク（ls / get だけ）
                               add <ファイル>... [--criterion A1] [--description 説明]  足す（状態は変えない。完了の後も足せる）
                               get <E-ID> [--out ファイル]  原本を書き出す / rm <E-ID>...  外す
  archive <T003>               .archive/ へ移す（消さない。ID は再利用しない）
  ls --archived                アーカイブしたタスクの一覧（今の要望。読むだけ。壊れたファイルは「読めない」に出す）
  show <T003> --archived       アーカイブしたタスクの詳細（本文・変更の記録・成果物）。通常の ls / show / 進捗には出ない
  find <語句>                    要望のタイトル・本文と、タスクのタイトル・本文・変更の記録から探す（全要望。参照も可。完了済・見送りも出る）
                               空白で分けると全部の語を含むもの。20 件まで出し、--all で全部。アーカイブ・メモ・Preflight の記録は探さない
Preflight
  preflight [<要望>]            評価・細分化を実行し、完了まで待つ  --engine codex|mock
                               タスク化した後の要望（進行中・対応済・完了済、タスク化・分割の採用をした要望）は再評価しない。変えたいことは新しい要望に
                               前回の結果とまだ渡していないメモを引き継ぐ
                               --note 本文|-  メモ（確認事項への回答・方針の変更）を書き足してから実行  --note-only 書くだけ
  preflight [<要望>] --prepare  手元の対話エージェント（Claude Code など）で評価する準備。モデルは呼ばない。評価対象を固定し、
                               指示のファイル（instructions.md）と成果物のパス・run の ID を返して終わる（--note も使える）
  preflight [<要望>] --complete --run PF-...  エージェントが書いた成果物を確かめて取り込む（問題があれば何も確定せず、直してやり直せる）
  preflight [<要望>] --cancel --run PF-...    run を中断する（最新でなくてもよい。手元のエージェントの run は評価を待つのをやめる。
                               Codex / Mock の run は、動いているプロセスに中断を頼み、止まるまで少し待つ。止まらなければ requested）
                               --acknowledge-stopped  動いているか確かめられない run（以前の版・別の環境）を、止まっていることを確かめて中断にする
                               （記録だけ。プロセスやコンテナは止めない）
  preflight [<要望>] --rerender [--run PF-...]  評価をやり直さずに、描けなかった画面イメージだけを描き直し、判定を決め直す（足りれば
                               描画の失敗で clarify にした判定を go に戻す）。対象は完了・未タスク化の最新の run（--run を省くと最新）
  clarify [<要望>]              確認事項（ID・確認先・質問・必要な根拠・判断への影響）と回答の状態  --run PF-...
  answer [<要望>] <Q1>          確認事項に回答する（要望に残す。過去の run は書き換えない。再評価は preflight で明示して始める）
                               --body 回答|-  --by 回答した役割  --on YYYY-MM-DD
                               --answer-json 回答.json|-  まとめて / answer [<要望>] <Q1> rm  消す
  notes [<要望>]                メモの一覧（次の Preflight に渡すもの・渡し済み）
  attach [ls]                  要望の添付（PNG / JPEG / xlsx）の一覧。要望は --req（要望の作業ツリーの中なら省略可）
  attach add <ファイル>           添付を足す  --description 説明 --source 出典。次の Preflight を始めるときに run に固定して渡す
  attach get <A-ID> / rm <A-ID>  原本を書き出す（--out ファイル、--run PF-... でその run に固定した原本）/ 外す
  drafts [<要望>]               最新の評価とタスク案  --run PF-...（評価対象が今の要望と同じか: inputMatch）
  accept [<要望>]               タスク案をタスク化  --run PF-...  --only D1,D2  --skip D3
                               評価のあとでタイトル・本文が変わった run からはしない（code: stale_input。再評価する）
                               分割の run（子の要望の案 C1, C2 ...）は、選んだ案から下書きの子の要望を作る（親は残す。子の Preflight はまだ）。
                               途中で失敗したら同じ accept で続ける（作った子は作り直さない）

共通オプション
  --project 名前 操作するプロジェクト（既定: 今いるリポジトリの .p3/。無ければ止まるので付ける）
  --dir パス     データのフォルダを直接指す
  --req 要望     今の要望（既定: $P3_REQUEST → 要望の作業ツリー）。ID の一部（k7m3x）でもよい
  --json        JSON で出力（AI 向け）
  --actor 名前   変更者（既定: $P3_ACTOR → human:<git の user.name>）
  --rev 番号     楽観ロック。指定した rev でなければ更新しない（set / move）

タスクの関係（同じ要望の中だけ。Preflight のタスク化が張り、手では張らない。A → B のとき A には「相手の役割 B」、B には「相手の役割 A」と出る）:
${relationTypes.map((t) => `  ${t.padEnd(13)} ${RELATION_TYPES[t].verb}  →「${RELATION_TYPES[t].label}」/ 逆「${RELATION_TYPES[t].inverse}」`).join("\n")}
`;


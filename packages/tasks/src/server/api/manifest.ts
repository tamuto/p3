import { RELATION_TYPES } from "../../shared/types.ts";

/**
 * 自己記述。GET /api/ai/manifest
 * この REST API はローカルの画面のためのもので、AI エージェントには CLI を使わせる。
 */
export const AI_MANIFEST = {
  name: "p3",
  description:
    "1リポジトリ=1プロジェクトのファイルベースのタスク管理。作業の単位は要望で、要望ごとにフォルダを分ける" +
    "（.p3/requests/<要望ID>/request.md, tasks/T001.md, preflight/）。" +
    "AI エージェントは `p3` CLI（`p3 help`、`--json` 出力）を使うこと。要望の作業ツリーの中で実行すると、その要望が対象になる。",
  refs: {
    request: "<要望ID>（例: 261009-k7m3x）",
    task: "<要望ID>/T003。同じ要望の中なら T003",
  },
  versionHeader:
    "応答は実行中の p3 の版を x-p3-version で返す。x-p3-version を付けて版が違う変更の要求（GET・HEAD 以外）は 409 client_outdated で断る（開いたままの古い画面。付けなければ照合しない）。" +
    "データの形が自分より新しいデータへの変更は 409 data_format_newer（p3 を新しくする）",
  relationTypes: RELATION_TYPES, // タスクの関係は depends_on だけ（Preflight のタスク化が張る。手で張る API は無い。以前の supersedes はファイルに残っても出さない）
  endpoints: [
    { method: "GET", path: "/api/mode", desc: "serve の形 {mode: single（project: 名前）| all-projects, products: この serve の製品（常に tasks・observer の両方）}" },
    { method: "GET", path: "/api/observer/status", desc: "p3-observer の起動状態 {product, version（共通の版）, state, dataDir, products}。どの serve でも使える" },
    { method: "GET", path: "/api/observer/keys[?milestone=<版>]", desc: "観測の項目キーの一覧（システムの項目 p3.… を含む）と最後の値・値の数 {keys, milestones（値に付いたマイルストーンの ID）, milestoneChoices（{value, label}）, unreadable}。プロジェクトを跨ぐ serve は /api/projects/<名前>/observer/..." },
    { method: "POST", path: "/api/observer/keys", desc: "項目キーを登録する {key（英小文字・数字・.・_・-）, name, type: number|string|boolean|json, unit?, description?, guide?: {min?, max?} | {expected?}}。誤りは 400 {code: invalid, problems}" },
    { method: "GET", path: "/api/observer/keys/:key[?milestone=<版>]", desc: "項目キーと値（新しい順）{key, values: [{id, at, value, by, recordedAt, target?, milestone?（ID）, note?}], milestoneLabels（ID → 版）}" },
    { method: "PUT", path: "/api/observer/keys/:key", desc: "項目キーを変える {rev, name, type, …}。版が違えば 409 {code: conflict, current}、値があるのに type を変えると 409 in_use" },
    { method: "DELETE", path: "/api/observer/keys/:key?rev=<版>", desc: "項目キーを消す（値があれば 409 in_use）" },
    { method: "POST", path: "/api/observer/keys/:key/values", desc: "値を足す {value, at?（日付か日時。省くと今）, target?, milestone?（登録にある版）, note?}。何を実行して得たかは受け取らない。システムの項目は 403" },
    { method: "DELETE", path: "/api/observer/keys/:key/values/:id", desc: "値を消す（システムの項目は 403）" },
    {
      method: "GET",
      path: "/api/projects",
      desc:
        "（all-projects だけ）個人設定を読み直した一覧 {projects: [{name, generation（登録世代）, state: ok|error, error?, open}], invalid: [{name, reason}], configError?}。" +
        "ここに無い API は /api/projects/:project/... の下に置く（通常の serve の /api/... と同じ）。変える操作には x-p3-project-generation が要る（無ければ 428、違えば 409 code: changed）。" +
        "プロジェクトを書かないデータの API は 404 code: project_required。/api/chatgpt（engine は null）・/api/user-theme・/api/events（一覧・テーマ・接続の変更）はプロジェクトを選ばずに使える",
    },
    {
      method: "GET|POST",
      path: "/api/quality",
      desc:
        "品質基準（project.yaml の quality。{id, text, repos?, how?} の並び）。GET は {quality: {state: unset | set | invalid, ...}}。" +
        "POST {ops: [{op: add | replace | edit | remove, ...}]} で操作を順に当てて quality だけを書く（replace の base（編集を始めたときの一覧）が今と違えば 409 quality_conflict、" +
        "規則に合わなければ 400 quality_invalid、読めない設定は 400 quality_unreadable。設定の保存 PUT /api/project は quality を書かない）。タスクを作るときに作業先に当てはまる基準を受け入れ基準に足す。コマンドは実行しない",
    },
    { method: "GET", path: "/api/project", desc: "プロジェクト設定と milestonesVersion（マイルストーンの照合の値）。milestones の各項目は id（p3 が振る中の識別子。参照に使う）と version（人が見て指定する版）を持つ" },
    {
      method: "PUT",
      path: "/api/project",
      desc:
        "プロジェクト設定を項目ごとに保存する。milestones の各項目は version（版。必須・重複不可）・title（名称。必須）と、既にある行は id（新しい行は省くとサーバが振る）を持つ。" +
        "purpose（目的）・goals（予定機能 {id, text}）も持てる（キーを省くと今の値を残す。null・空で消す）。" +
        "baseBranch（基準ブランチの上書き）は null・空で外す。milestoneBranchPattern（マイルストーンブランチの形。{version} は必須、{id} も併記できる）は null・空で既定の stage/{version} に戻る。" +
        "milestonesVersion を付けると最新と照らし、違えば 409 code: milestones_conflict で何も書かない",
    },
    {
      method: "POST",
      path: "/api/reload",
      desc:
        "データのフォルダ（project.yaml・要望・タスク）を全部読み直し、関係の索引も作り直す。応答 {requests, tasks, errors, loadedAt} は読み直しを終えた後。" +
        "読み込み中に呼ぶと、終わってからもう1回読む。project.yaml などが読めなければ 503 で何も変えない。終えたら変更通知 kind: reload",
    },
    {
      method: "GET|POST|PATCH|DELETE",
      path: "/api/repos[/:name]",
      desc: "参照先（共有の定義）。GET は読めたかの状態と、ローカルの画面にだけこのマシンのパス。POST {name, role?, readFirst?, writable?, map?, path?}",
    },
    { method: "PUT|DELETE", path: "/api/repos/:name/path", desc: "参照先のこのマシンのパス（個人設定）。このマシンのローカルの画面（Origin）からだけ" },
    { method: "GET", path: "/api/requests[?parent=<要望ID>]", desc: "要望の一覧と進捗（更新の新しい順。parent で直下の子だけを親の表示順に）。止まっている自分のタスクの数 blocked と配下の数 subtree.blocked（作業中にも数える）、タスクの印に停止の今の値 block と証拠の概要 evidence（{met, total, metByBasis, problems}。met は根拠が read・machine の満たしただけ。本文は載せない。基準も証拠も無ければ省く）" },
    { method: "POST", path: "/api/requests", desc: "要望の作成（milestone は版で渡し、ID にして保存する。parent で子の要望にする。省いた期限・マイルストーン・タグは親から写す）" },
    {
      method: "GET",
      path: "/api/requests/:rid",
      desc: "要望・タスク・Preflight・対応済なのに未完了のタスクがあるときの知らせ（issue）・親子（parent・ancestors・children・hierarchyIssues）・対応済にできるか（completion: blocker・見送りで対象外の子 excluded）・" +
        "確認事項への回答（requirement: {answers（state: answered）, problems}）",
    },
    {
      method: "POST",
      path: "/api/requests/:rid/answers",
      desc:
        "Preflight の確認事項（run の assessment.clarifications）に回答する {run, question, answer（null で消す）, by?, on?（YYYY-MM-DD）, rev?}（CLI の p3 answer と同じ）。" +
        "回答は要望の clarifyAnswers に残し、過去の run は書き換えない。回答は評価対象に入る（変えるとその評価からは採用しない）。再評価は別に明示して始める。規則に合わなければ 400 requirement_invalid",
    },
    {
      method: "PATCH",
      path: "/api/requests/:rid",
      desc:
        "要望の更新（rev で楽観ロック。競合は 409 code: rev_conflict）。タイトル・本文はどの状態でも変えられる（評価のあとで変えるとその評価からはタスク化できない）。" +
        "status=resolved（対応済）は全タスクが完了のときだけ。done / rejected は人が決める。" +
        "parent で親を付け替える（null で外す）。無い・自分・子孫・アーカイブ済みの親は 409 code: hierarchy_invalid（reason）",
    },
    {
      method: "PUT",
      path: "/api/requests/:rid/child-order",
      desc:
        "子の表示順の保存 {children: [直下の子の ID を全部、上から順に], rev?}（親の childOrder だけを書く。結果は {request, children}）。" +
        "重複・無い要望・直下の子でない・足りないは 409 code: child_order_invalid（reason・ids・今の並び children。子が変わっていれば読み直す）、rev が違えば 409 code: rev_conflict。" +
        "表示の順で、実行の順・着手できるかは表さない",
    },
    { method: "GET|POST", path: "/api/requests/:rid/tasks", desc: "要望のタスク（GET の ?blocked=true で止まっているものだけ（status・area・q と AND）。POST の criteria: [文] で受け入れ基準を付ける（ID は p3 が振る。作業先に当てはまる品質基準も足す。品質基準が読めなければ 400 quality_unreadable）。対応済の要望に未完了のタスクを足すと進行中に戻し reopened を返す。対応済の祖先も戻して reopenedAncestors、完了済の祖先は warnings の ancestor_done）" },
    { method: "GET|PATCH|DELETE", path: "/api/requests/:rid/tasks/:tid", desc: "タスク（GET は受け入れ基準の状態 acceptance（不足 shortfalls。基準なしは null）も返す。PATCH は rev で楽観ロック、null で項目を消す。" +
        "受け入れ基準・証拠は PATCH の acceptance: [{op: add|edit|remove|order|record|unrecord, ...}] で順に当て、規則に合わなければ何も書かず 400 code: acceptance_invalid。" +
        "record の basis は根拠 {kind: unverified} / {kind: read, reference} / {kind: machine, command, result, target}（作業した側の申告。P3 は検査を実行しない）。" +
        "省くと同じ結果の前の証拠の根拠を引き継ぎ、無ければ unverified は未確認・ほかは根拠なし。met / unmet に未確認、unverified にほかの根拠は付けられず、旧区分 declaration は 400。" +
        "根拠が read・machine の met だけを満たしたに数え（acceptance.met と根拠ごとの metByBasis）、根拠の無い met は未検証の項目に入る。" +
        "完了から戻すと手戻りの履歴 reworkHistory に追記する（値は受け付けない。履歴が読めず足せなければ reworkSkipped）。完了になる・完了から戻る・完了のまま基準・証拠を直して不足の数か満たした割合が変わる・要望が初めて対応済・完了済になると観測のシステムの項目に値を記録し、記録できなければ observationSkipped（文の並び。操作はした。タスクの作成・マイルストーンの一括完了の結果も同じ）。" +
        "止まっている理由（停止）は PATCH の blockOp: {op: set, reason, decision?}（作業中だけ。内容を直しても since は変えない）/ {op: clear, resolution}（解除。状態は変えない）で変え、" +
        "日時・履歴は受け付けない。規則に合わなければ 400 block_invalid / block_not_doing、止まったまま未着手・完了へ動かすと 409 blocked（解除と移動を同じ PATCH に書けば一緒に保存する））" },
    {
      method: "GET",
      path: "/api/requests/:rid/archived-tasks[/:tid]",
      desc:
        "アーカイブしたタスク（読むだけ。各タスクに archived: true）。一覧は {request, tasks, errors}（ID の数値順。壊れたファイルは errors）、" +
        "1件は {task}。無い → 404、読めない → 500 code: archive_unreadable。通常の tasks・進捗・対応済の判定には入らない。DELETE /tasks/:tid がアーカイブする",
    },
    {
      method: "POST",
      path: "/api/requests/:rid/tasks/:tid/files",
      desc:
        "タスクの証拠のファイルを足す。multipart {file, description?, criterionId?}（基準 ID は今の基準だけ。付けた時点の基準の文も残る）。" +
        "PNG / JPEG / xlsx / テキスト（.txt .log .json .csv .md）/ PDF を中身で確かめ、タスクごとに件数・合計に上限。規則に合わなければ 400 evidence_file_invalid（何も保存しない）。" +
        "状態は変えない（完了の後も足せる）。返すのはタスク（一覧は evidenceFiles）。Preflight には渡さない",
    },
    {
      method: "GET|DELETE",
      path: "/api/requests/:rid/tasks/:tid/files/:fid",
      desc: "証拠のファイルの原本（一覧にある ID だけ。画像のほかはダウンロード）・外す（返すのはタスク）。GET /api/requests/:rid/archived-tasks/:tid/files/:fid はアーカイブしたタスクの原本（読むだけ）",
    },
    { method: "POST", path: "/api/requests/:rid/preflight", desc: "Preflight の実行 {engine?: codex|mock, note?: メモ}。前回の結果とまだ渡していないメモを引き継ぐ。タスク化した後の要望は 409 code: preflight_closed（メモも残さない。変えたいことは新しい要望に）" },
    { method: "GET|POST", path: "/api/requests/:rid/notes", desc: "Preflight へのメモ（GET は渡し済みか・次に引き継ぐ前回の run も返す。POST {body}）" },
    {
      method: "GET",
      path: "/api/requests/:rid/preflight/:run/ui/:material",
      desc: "画面資料の画像（PNG / JPEG）。資料の一覧は run の ui（items の id・対象のタスク案・説明・前提）。原稿（HTML）は返さない",
    },
    {
      method: "GET|POST",
      path: "/api/requests/:rid/attachments",
      desc: "要望の添付（PNG / JPEG / xlsx）。POST は multipart {file, description?, source?}。中身で形式を確かめ、件数・容量に上限。次の Preflight を始めるときに run に固定する",
    },
    { method: "GET|DELETE", path: "/api/requests/:rid/attachments/:aid", desc: "添付の原本（xlsx はダウンロード）・外す（固定済みの過去の run の資料は残る）" },
    { method: "GET", path: "/api/requests/:rid/preflight/:run/attachments/:aid", desc: "その run に固定した添付の原本（run の attachments に一覧）" },
    { method: "GET", path: "/api/requests/:rid/preflight/:run/attachments/:aid/extract", desc: "その run に固定した xlsx から取り出した内容（Markdown のテキスト）" },
    {
      method: "GET",
      path: "/api/requests/:rid/preflight-status[?run=PF-...]",
      desc:
        "最新の Preflight と見ている run の今の状態だけ（要望と run.json をディスクから読む。読み込んだ内容・ファイル・rev は変えない。案・ログは返さない）。" +
        "{requestId, state: ok|gone|broken, latest: RunPulse|null, run?: RunPulse}。RunPulse は {id, state: ready|pending|missing|broken, status?, startedAt?, finishedAt?, version?}" +
        "（pending は保存の途中、version が変われば run を取り直す）。latest は要望の lastPreflight（未実行なら null）。ID の形が違えば 400",
    },
    {
      method: "GET",
      path: "/api/requests/:rid/preflight[/:run]",
      desc:
        "Preflight の run。各 run に inputMatch {status: same|changed|unknown, changed?: [title|body], reason?}（評価対象と今の要望が同じか。タグ・期限・ステータスは比べない）。" +
        "running の run には liveness {state: alive|waiting|dead|unknown, reason?}（実行しているプロセスの今の状態）と、頼まれていれば cancelRequested {at, by?}。" +
        "中断した run には interrupted {reason, at, acknowledgedBy?}。画面資料が足りない完了した run には rerender（描き直せるなら {ok: true, targets}、" +
        "でなければ {ok: false, reason}）",
    },
    {
      method: "POST",
      path: "/api/requests/:rid/preflight/:run/rerender",
      desc:
        "画面イメージを描き直す（評価はやり直さない。描けなかった画面イメージだけを描き、判定を評価のファイルの元の値から決め直す。終わるまで待つ）" +
        "→ {rendered, failed: [{id, error}], verdict, restored, run}。描き直せるのは完了・未タスク化の最新の run で、画像の無い原稿があるもの。" +
        "描き直せない run は 409（code: rerender_refused）、同じ run を描き直している最中は 409（rerender_busy）、無い run は 404",
    },
    {
      method: "POST",
      path: "/api/requests/:rid/preflight/:run/cancel",
      desc:
        "run を中断する {acknowledgeStopped?: boolean}（最新でなくてもよい）→ {state: cancelled|requested|already, message, run, acknowledgeable?}。" +
        "requested は中断を頼んだ（まだ running。実行しているプロセスが止める）。acknowledgeable は動いているか確かめられない run で、" +
        "止まっていることを人が確かめたら acknowledgeStopped: true で中断にできる。無い run は 404、完了した run・動いている run への確認は 409（code: completed|alive）。終わりを記録できなかった run をまだ記録できなければ 409（code: unrecorded）",
    },
    {
      method: "PATCH",
      path: "/api/requests/:rid/preflight/:run/drafts/:key",
      desc:
        "タスク案を直す {title?, description?, include?, repo?, acceptanceCriteria?, expectedTitle?, expectedCriteria?}。" +
        "acceptanceCriteria は受け入れ基準の並び全体 [{id?, text}]（id は残し、無い項目に振る。空で基準なし）で、expectedCriteria（編集を始めたときの基準）が要る。違えば 409 rev_conflict。" +
        "expectedTitle（編集を始めたときの題。制御用で案には書かない）を渡すと、" +
        "案のファイルを読み直した今の題と比べ、違えば 409 code: rev_conflict（current に今の案）で書かない。画面から題を変えるときは必ず渡す",
    },
    {
      method: "PATCH",
      path: "/api/requests/:rid/preflight/:run/children/:key",
      desc: "子の要望の案（分割の run）を直す {title?, description?, include?, expectedTitle?}（expectedTitle はタスク案と同じ。採用を始めた run は変えない）",
    },
    {
      method: "GET",
      path: "/api/requests/:rid/preflight/:run/materialize",
      desc: "タスク化の確認（mode: tasks。採用する案と inputMatch。何も変えない）。分割の run は mode: children で、採用する子の案・version（案の版）・problems・adoption（途中経過）",
    },
    {
      method: "POST",
      path: "/api/requests/:rid/preflight/:run/materialize",
      desc:
        "採用したタスク案をタスク化 {archive?: [{id, rev}]}（選んだ候補だけアーカイブ）。結果は {tasks, archived, kept}。" +
        "評価のあとで要望のタイトル・本文が変わった（か確かめられない）run は 409 code: stale_input {inputMatch} で何も書かない（再評価する）。候補の rev の競合は 409 code: rev_conflict。" +
        "分割の run は子の要望を作る {version?}: 結果は {created, failed, pending}（失敗があれば 207。同じ要求でやり直せる）。親の題・本文・子の集合が変わった run は stale_input（inputMatch.changed に children）、確認のあとで案が変わったら 409 code: drafts_changed",
    },
    { method: "GET", path: "/api/release-notes", desc: "マイルストーンごとのリリースノートの有無（ok / invalid / none）・要望の数。milestone は ID、version は版。project.yaml に無いノートは known: false と警告。以下の :mid は版（登録から消えたものは ID。改版の前の版は 404 unknown_milestone）" },
    {
      method: "GET",
      path: "/api/release-notes/:mid",
      desc: "保存したノート {note（本文・出典・版 version）, noteError（読めない理由）, material（対象の要望・収録の可否・警告・材料の hash）, materialChanged（保存のあとで材料が変わった）, completion（要望を一括で完了済にできるか {ready, targets, alreadyDone, skipped, blockers, basedOn}）}",
    },
    {
      method: "POST",
      path: "/api/release-notes/:mid/complete-requests",
      desc:
        "対応済の要望を一括で完了済にする {basedOn: completion.basedOn}。見送り以外の全要望が全タスク完了のときだけ。タスク・ノート・マイルストーンは変えない。" +
        "材料が変わった・できないときは何も書かずに 409 code: material_changed / blocked {plan}。途中で止まったら 409 code: partial {result: completed, failed, notRun}",
    },
    {
      method: "PUT",
      path: "/api/release-notes/:mid",
      desc:
        "保存 {body, title?, basedOn?（元にした材料の hash）, version?（更新は読んだときの版が必須）}。版が違う・既にあるは 409 code: rev_conflict {reason, current}、消えたノートの更新は 404。" +
        "要望・マイルストーンの状態は変えない。材料が変わっていれば warnings に material_changed",
    },
    { method: "GET", path: "/api/release-notes/:mid/export", desc: "保存した本文だけ（Markdown のダウンロード。出典・frontmatter は含めない）" },
    {
      method: "POST",
      path: "/api/release-notes/:mid/generate",
      desc: "機能の要約の生成を始める {engine?: codex|mock}（202。保存しない）。材料が無い・上限超えは 400 code: no_material / too_large（Codex は呼ばない）、実行中は 409 code: running",
    },
    { method: "GET", path: "/api/release-notes/:mid/generations", desc: "このマイルストーンの生成（新しい順。serve のメモリにだけある）" },
    {
      method: "GET|POST",
      path: "/api/release-generations/:id[/cancel]",
      desc: "生成1件 {status: running|completed|failed|cancelled, failure?, items（文と出典）, markdown（本文の案）, warnings, materialChanged, log} / 取り消し",
    },
    { method: "GET", path: "/api/milestone-reviews", desc: "レビューの履歴のあるマイルストーンの ID {milestones}（project.yaml に無い孤立も。履歴のあるマイルストーンは消せない。版は変えられる）" },
    { method: "GET", path: "/api/milestones/:mid/review-preview", desc: "マイルストーンレビューの今の材料（比較単位・目的・要望の件数と状態・参照先のコード・範囲・警告・hash）。何も書かない" },
    {
      method: "GET|POST",
      path: "/api/milestones/:mid/reviews",
      desc: "レビューの履歴 {items}（新しい順。読めない記録は state: broken）/ 実行を始める {engine?: codex|mock}（202。目的も予定機能も無ければ 400 no_goals、実行中は 409 running）",
    },
    {
      method: "GET|POST",
      path: "/api/milestones/:mid/reviews/:run[/cancel]",
      desc: "1回分 {run, input, result, owner?} / 取消 {acknowledgeStopped?}（ほかのプロセスの run は要求を残す。終わっている・所有者が動いていれば 409）。結果は参考で、要望・ノート・リリース済みを変えない",
    },
    { method: "GET", path: "/api/resolve?q=&request=", desc: "参照・タイトルから対象を特定" },
    { method: "GET", path: "/api/chatgpt", desc: "ChatGPT プランの接続の状態（トークンは返さない）。このマシンからだけ" },
    { method: "POST", path: "/api/chatgpt/login|cancel|paste|logout", desc: "サインインの開始・取消・コールバックの URL の貼り付け・解除。このマシンのローカルの画面（Origin）からだけ" },
    { method: "GET|PUT", path: "/api/user-theme", desc: "画面のテーマ {theme: system|light|dark}（個人設定の ui.theme。このマシンのすべてのプロジェクトで共通。ほかの個人設定は返さない）。PUT はこのマシンのローカルの画面（Origin）からだけ" },
    { method: "GET", path: "/api/events", desc: "変更通知 (SSE)。リリースノートは changed/release-note {milestone}、生成は release-generation {id, milestone, status}" },
  ],
};

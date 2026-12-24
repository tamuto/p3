import { Link } from "@tanstack/react-router";
import { Alert, Empty } from "@infodb/p3-shared/web/ui.tsx";
import type { ReviewCodeRef } from "../shared/milestoneReview.ts";

/** レビューの画面と結果の両方で使う部品（目的・確かめるコード・根拠のリンク） */
export const STATUS_JA: Record<string, string> = { draft: "下書き", active: "進行中", resolved: "対応済", done: "完了済", rejected: "見送り" };

export function Purpose({ text }: { text?: string }) {
  return (
    <div>
      <p className="text-base font-medium">目的</p>
      {text ? <p className="mt-1 text-base whitespace-pre-wrap break-words">{text}</p> : <Empty plain className="mt-1">（なし）</Empty>}
    </div>
  );
}

/** 確かめるコード（参照先ごとの状態・HEAD・タスクに残したコミット）。detail: コミットを1件ずつ出す（評価したときの材料） */
export function CodeList({ code, detail = false }: { code?: ReviewCodeRef[]; detail?: boolean }) {
  if (!code) return null;
  const ok = code.filter((c) => c.status === "ok");
  return (
    <div>
      <p className="text-base font-medium">確かめるコード（参照先。読むだけで Codex に渡します）</p>
      {code.length ? (
        <ul className="mt-1 space-y-1 text-base" aria-label="確かめるコード">
          {code.map((c) => (
            <li key={c.name} className="break-words">
              <span className="font-mono">{c.name}</span>
              {c.status === "ok" ? (
                <span className="text-fg-3">
                  {c.head ? ` · ${c.branch ? `${c.branch} ` : ""}${c.head.slice(0, 7)}` : c.history === "unavailable" ? " · git の履歴なし" : ""}
                  {c.dirty ? ` · 未コミットの変更 ${c.dirty} 件` : ""}
                  {c.commits.length > 0 &&
                    ` · タスクのコミット ${c.commits.filter((x) => x.found).length} 件${c.commits.some((x) => !x.found) ? `（見つからない ${c.commits.filter((x) => !x.found).length} 件）` : ""}`}
                </span>
              ) : (
                <span className="text-warn"> · 読めません（{c.reason ?? c.status}）</span>
              )}
              {detail && c.commits.length > 0 && (
                <ul className="mt-1 pl-4" aria-label={`${c.name} のタスクのコミット`}>
                  {c.commits.map((x) => (
                    <li key={`${x.sha}:${x.from}`} className="break-all">
                      <code className="font-mono">{x.sha.slice(0, 12)}</code> <RefLink r={x.from} />
                      {!x.found && <span className="text-warn">（履歴に無い）</span>}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {!ok.length && <Alert tone="warn" live="off" className="mt-1">読める参照先がありません。実装は確かめられず、記録だけの点検になります（達成とは判定しません）。</Alert>}
    </div>
  );
}

const RECORD_REF = /^\d{6}-[0-9a-z]{5}(\/T\d+)?$/;

/** 根拠の参照。要望 ID・<要望ID>/T001 は今の要望・タスクへのリンク（消されていれば開いた先で「無い」と出る）。コードの場所・コミットは文字のまま */
export function RefLink({ r }: { r: string }) {
  if (!RECORD_REF.test(r)) return <code className="font-mono break-all">{r}</code>;
  const [rid, tid] = r.split("/");
  return tid ? (
    <Link to="/" search={{ task: r }} className="font-mono underline">
      {r}
    </Link>
  ) : (
    <Link to="/requests/$requestId" params={{ requestId: rid }} className="font-mono underline">
      {r}
    </Link>
  );
}

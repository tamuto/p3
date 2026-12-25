import type { ReactNode } from "react";
import { Alert, Badge, Empty, type Tone } from "@infodb/p3-shared/web/ui.tsx";
import { Markdown } from "../../../web/components/Markdown.tsx";
import { fmtTime } from "../../../web/lib/format.ts";
import { type AcceptanceEvidence, type AcceptanceStatus, basisDetail, basisLabel, type CriterionState, EVIDENCE_BASIS_HINT, EVIDENCE_BASIS_LABEL, evidenceBasisOf, MET_BASIS_KINDS } from "../shared/acceptance.ts";

const STATE: Record<CriterionState, { label: string; tone: Tone }> = {
  met: { label: "満たした", tone: "emerald" },
  unmet: { label: "満たせなかった", tone: "rose" },
  unverified: { label: "未検証", tone: "amber" },
  missing: { label: "証拠なし", tone: "slate" },
  stale: { label: "再確認が必要", tone: "amber" },
};

/** 満たした数と根拠の内訳（例: 「満たした 2/3（読んで確認 1・検査結果あり 1）」。根拠の記録が無い met は未検証に入る） */
export function metSummary(acc: AcceptanceStatus): string {
  const kinds = MET_BASIS_KINDS.filter((k) => acc.metByBasis[k] > 0).map((k) => `${EVIDENCE_BASIS_LABEL[k]} ${acc.metByBasis[k]}`);
  return `満たした ${acc.met}/${acc.total}${kinds.length ? `（${kinds.join("・")}）` : ""}`;
}

/** 不足の数（完了の近くに出す）。不足が無ければ「すべて満たした」 */
export function shortfallSummary(acc: AcceptanceStatus): string {
  const n = (s: CriterionState) => acc.items.filter((i) => i.state === s).length;
  const parts = [
    n("unmet") && `未達 ${n("unmet")} 件`,
    n("missing") && `証拠なし ${n("missing")} 件`,
    n("unverified") && `未検証 ${n("unverified")} 件`,
    n("stale") && `基準を変えた後の古い証拠 ${n("stale")} 件`,
    acc.orphans.length && `対応する基準のない証拠 ${acc.orphans.length} 件`,
    acc.problems.length && `読めない値 ${acc.problems.length} 件`,
  ].filter(Boolean);
  return parts.length ? `${parts.join("・")}。内容を確かめて判断してください。不足があっても完了にでき、要望を完了済にするときに人が確かめます` : `${acc.total} 件すべてを満たした（作業した側の申告）`;
}

/** 根拠（結果と別のラベル）。記録の無い証拠は「根拠の記録なし」、読んだもの・検査の項目を並べる */
function BasisView({ e }: { e: AcceptanceEvidence }) {
  const { basis, recorded } = evidenceBasisOf(e);
  const tone: Tone = !recorded && e.result === "met" ? "amber" : basis.kind === "unverified" ? "slate" : "indigo";
  return (
    <div className="min-w-0 space-y-1">
      <p className="flex flex-wrap items-center gap-2">
        <span className="text-base text-fg-4">根拠</span>
        <Badge tone={tone}>{basisLabel(e)}</Badge>
      </p>
      <p className="text-base text-fg-4">{recorded ? EVIDENCE_BASIS_HINT[basis.kind] : "確かめた方法の記録が無いため、満たしたには数えず未検証として扱います"}</p>
      {basisDetail(basis).length > 0 && (
        <dl className="grid min-w-0 gap-x-2 text-base sm:grid-cols-[auto_1fr]">
          {basisDetail(basis).map((d) => (
            <div key={d.label} className="contents">
              <dt className="text-fg-4">{d.label}</dt>
              <dd className="min-w-0 font-mono break-all whitespace-pre-wrap">{d.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function EvidenceBody({ e }: { e: AcceptanceEvidence }) {
  return (
    <div className="min-w-0 space-y-1">
      <BasisView e={e} />
      {e.evidence.trim() ? (
        <div className="min-w-0 break-words [&_a]:break-all [&_code]:break-all">
          <Markdown text={e.evidence} />
        </div>
      ) : (
        <Empty plain>（本文なし）</Empty>
      )}
      <p className="text-base text-fg-4">
        {fmtTime(e.recordedAt)}
        {e.recordedBy ? ` · ${e.recordedBy}` : ""}
      </p>
    </div>
  );
}

/** 基準1項目（左に基準、右に結果と証拠。狭い画面では縦に積む） */
export function CriterionItem({ id, text, state, evidence, staleFrom, children }: { id: string; text: string; state: CriterionState; evidence?: AcceptanceEvidence; staleFrom?: string; children?: ReactNode }) {
  return (
    <li className="grid min-w-0 gap-3 rounded-lg bg-surface-2 p-3 sm:grid-cols-2" aria-label={`受け入れ基準 ${id}`}>
      <div className="min-w-0 space-y-1">
        <p className="font-mono text-sm font-semibold">{id}</p>
        <p className="break-words">{text}</p>
      </div>
      <div className="min-w-0 space-y-2">
        <p className="flex flex-wrap items-center gap-2">
          <span className="text-base text-fg-4">結果</span>
          <Badge tone={STATE[state].tone}>{STATE[state].label}</Badge>
        </p>
        {staleFrom !== undefined && <Alert tone="warn" live="off">記録したときの基準: {staleFrom}</Alert>}
        {evidence ? <EvidenceBody e={evidence} /> : <Empty plain>確認の材料がありません</Empty>}
        {children}
      </div>
    </li>
  );
}

/** 読めない値の知らせ */
export function Problems({ acc }: { acc: AcceptanceStatus }) {
  if (!acc.problems.length) return null;
  return (
    <Alert box>
      <p>ファイルの受け入れ基準・証拠に読めない値があります（直すまで画面からは変えられません。ほかの保存では元の値を残します）:</p>
      <ul className="list-disc pl-5">
        {acc.problems.map((p) => (
          <li key={p} className="break-words">
            {p}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

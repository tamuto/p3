import { type AcceptanceEvidence, type AcceptanceResult, type EvidenceBasis, type EvidenceBasisKind, evidenceBasisOf } from "../shared/acceptance.ts";

/** 根拠の入力（種類ごとの欄。使わない欄も残し、種類を戻したときに消えないようにする） */
export interface BasisInput {
  kind: EvidenceBasisKind;
  reference: string;
  command: string;
  result: string;
  target: string;
}

export const basisInputOf = (e?: AcceptanceEvidence): BasisInput => {
  const b: EvidenceBasis = e ? evidenceBasisOf(e).basis : { kind: "read", reference: "" };
  return {
    kind: kindForResult(e?.result ?? "", b.kind),
    reference: b.kind === "read" ? b.reference : "",
    command: b.kind === "machine" ? b.command : "",
    result: b.kind === "machine" ? b.result : "",
    target: b.kind === "machine" ? b.target : "",
  };
};

/** 入力を保存する根拠にする（欄の空白は shared の cleanBasis が除く） */
export const basisOfInput = (b: BasisInput): EvidenceBasis =>
  b.kind === "read"
    ? { kind: "read", reference: b.reference }
    : b.kind === "machine"
      ? { kind: "machine", command: b.command, result: b.result, target: b.target }
      : { kind: b.kind };

/** 種類に要る欄がそろっているか（そろっていなければ理由） */
export function basisMissing(b: BasisInput): string | undefined {
  if (b.kind === "read" && !b.reference.trim()) return "読んだものと確かめた内容を書いてください";
  if (b.kind === "machine") {
    const lack = [!b.command.trim() && "コマンド", !b.result.trim() && "結果", !b.target.trim() && "対象"].filter(Boolean);
    if (lack.length) return `検査の${lack.join("・")}を書いてください`;
  }
  return undefined;
}

/** 根拠の入力の比較（使っている種類の欄だけ） */
export const basisKey = (b: BasisInput) => JSON.stringify(basisOfInput(b));

/** 結果に合う根拠の種類（unverified は未確認だけ。未確認から満たした・満たせなかったへは読んで確認） */
export const kindForResult = (result: AcceptanceResult | "", kind: EvidenceBasisKind): EvidenceBasisKind =>
  result === "unverified" ? "unverified" : kind === "unverified" ? "read" : kind;

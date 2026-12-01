// 画面の共通部品（packages/shared/src/web/ui.tsx）の形: 知らせの色・枠・読み上げの組み合わせと、既存の呼び出し（引数なし・box）の互換。
// 空の表示の枠あり・なし、要望の状態の印（共通の Badge の色・2種類の固定幅）
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert, Empty, type AlertTone } from "../packages/shared/src/web/ui.tsx";
import { RequestStatusBadge } from "../packages/tasks/src/web/components/RequestStatus.tsx";
import { REQUEST_STATUSES } from "../packages/tasks/src/shared/types.ts";

const html = (p: Parameters<typeof Alert>[0]) => renderToStaticMarkup(h(Alert, p));

describe("知らせ（Alert）", () => {
  it("既定は誤りの色で、すぐ読み上げる（role=alert）。box は枠と線を付ける", () => {
    expect(html({ children: "失敗" })).toBe('<div role="alert" class="text-base break-words whitespace-pre-wrap text-danger">失敗</div>');
    expect(html({ box: true, children: "失敗" })).toMatch(/^<div role="alert" class="[^"]*rounded-md px-3 py-2 ring-1 ring-inset bg-danger-soft text-danger-strong ring-danger-line"/);
  });

  it.each<[AlertTone, string, string]>([
    ["danger", "text-danger", "bg-danger-soft"],
    ["warn", "text-warn", "bg-warn-soft"],
    ["info", "text-info", "bg-info-soft"],
    ["ok", "text-ok", "bg-ok-soft"],
    ["plain", "text-fg-3", "bg-surface-2"],
  ])("%s は枠なしで %s、枠ありで %s", (tone, text, bg) => {
    expect(html({ tone, children: "x" })).toContain(text);
    expect(html({ tone, children: "x" })).not.toContain("bg-");
    expect(html({ tone, box: true, children: "x" })).toContain(bg);
  });

  it("読み上げ方: status は控えめ、off は role を付けない。aria-label・aria-live と中の操作はそのまま渡る", () => {
    expect(html({ live: "status", children: "x" })).toMatch(/^<div role="status"/);
    const off = html({ live: "off", tone: "warn", children: "x" });
    expect(off).not.toMatch(/role=|aria-live/);
    const rich = html({ live: "status", "aria-live": "polite", "aria-label": "止まっています", className: "flex gap-2", children: [h("span", { key: 1 }, "理由"), h("button", { key: 2, type: "button" }, "開く")] });
    expect(rich).toContain('aria-live="polite"');
    expect(rich).toContain('aria-label="止まっています"');
    expect(rich).toContain("flex gap-2");
    expect(rich).toContain("<button");
  });
});

describe("空の表示（Empty）と要望の状態の印", () => {
  it("既定は点線の枠で中央、plain は枠なしの文（どちらも 16px の控えめな色）", () => {
    expect(renderToStaticMarkup(h(Empty, { children: "ありません" }))).toBe('<p class="text-base text-fg-4 rounded-md border border-dashed border-line-strong p-4 text-center">ありません</p>');
    expect(renderToStaticMarkup(h(Empty, { plain: true, className: "mt-1", children: "ありません" }))).toBe('<p class="text-base text-fg-4 mt-1">ありません</p>');
  });

  it("7種類の状態は Badge の色で、md は幅 14・16px、sm は幅 11・14px。補足は title", () => {
    const tones = REQUEST_STATUSES.map((s) => renderToStaticMarkup(h(RequestStatusBadge, { status: s })).match(/ring-inset whitespace-nowrap (bg-[\w-]+)/)?.[1]);
    expect(tones).toEqual(["bg-surface-2", "bg-special-soft", "bg-warn-soft", "bg-accent-soft", "bg-info-soft", "bg-ok-soft", "bg-danger-soft"]);
    const md = renderToStaticMarkup(h(RequestStatusBadge, { status: "resolved" }));
    expect(md).toMatch(/^<span data-aux="true" title="作業は全部終わり[^"]*" class="[^"]*w-14 text-base!"/);
    expect(renderToStaticMarkup(h(RequestStatusBadge, { status: "done", size: "sm" }))).toMatch(/class="[^"]*text-sm[^"]*w-11 py-0! leading-4"/);
  });
});

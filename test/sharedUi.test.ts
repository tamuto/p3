// 画面の共通部品（packages/shared/src/web/ui.tsx）の形: 知らせの色・枠・読み上げの組み合わせと、既存の呼び出し（引数なし・box）の互換
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert, type AlertTone } from "../packages/shared/src/web/ui.tsx";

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

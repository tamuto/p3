// 表示の測定（画像の比較ではなく DOM の寸法で）: ページの横のはみ出し・枠からのはみ出し・画面内への収まり・局所スクロールの到達。
// どれも問題の一覧（空なら問題なし）を返し、失敗の説明に幅・テーマ・対象・寸法を出せるようにする。
import type { Locator, Page } from "playwright-core";

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const fmt = (b: Box) => `x ${Math.round(b.left)}〜${Math.round(b.right)}, y ${Math.round(b.top)}〜${Math.round(b.bottom)}（${Math.round(b.width)}×${Math.round(b.height)}）`;

export async function box(l: Locator): Promise<Box> {
  const b = await l.boundingBox();
  if (!b) throw new Error(`寸法を測れません（見えていません）: ${String(l)}`);
  return { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height, width: b.width, height: b.height };
}

/**
 * ページ全体の横のはみ出し: 文書の幅が画面より広い、または画面の左右からはみ出した要素・文字が、途中で切る / スクロールする
 * 要素（overflow が visible 以外。意図した局所スクロール）の中に無い
 */
export function pageOverflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const problems: string[] = [];
    const sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    if (sw > vw + 1) problems.push(`文書の幅 ${sw}px が画面の幅 ${vw}px より広い`);
    // from から上（from を含む）に、切る / スクロールする要素があるか
    const clipped = (from: Element | null): boolean => {
      for (let e = from; e && e !== document.documentElement && e !== document.body; e = e.parentElement) {
        if (getComputedStyle(e).overflowX !== "visible") return true;
      }
      return false;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && problems.length < 8; n = walker.nextNode()) {
      const text = n instanceof Text ? n : null;
      const el = text ? text.parentElement : (n as Element);
      if (!el || (text && !text.data.trim())) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("dialog:not([open])")) continue;
      let r: DOMRect;
      if (text) {
        const range = document.createRange();
        range.selectNodeContents(text);
        r = range.getBoundingClientRect();
      } else r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      // 文字は親から、要素はその親から上を見る（要素自身が切っていても、要素の箱が出ていればはみ出し）
      if (clipped(text ? el : el.parentElement)) continue;
      const what = text ? `文字「${text.data.trim().slice(0, 40)}」` : `${el.tagName.toLowerCase()}「${(el.textContent ?? "").trim().slice(0, 40)}」`;
      problems.push(`${what} が画面の外（x ${Math.round(r.left)}〜${Math.round(r.right)}、画面の幅 ${vw}）`);
    }
    return problems;
  });
}

/**
 * 枠からのはみ出し: 枠（container）の中の要素と文字が枠の外に出ていない。枠の中で切る / スクロールする要素の中身は、
 * その要素が枠の中にあればよい（局所スクロール）。
 * 文字の上下は行の高さで比べる: 文字の矩形の高さはフォントの上下の幅で決まり、日本語のフォントでは行の高さより大きいので、
 * 行が枠に収まっていてもはみ出して見える（測る結果をフォントで変えない）
 */
export function escapes(container: Locator): Promise<string[]> {
  return container.evaluate((root) => {
    const c = root.getBoundingClientRect();
    const problems: string[] = [];
    const clippedWithin = (el: Element | null): boolean => {
      for (let e = el; e && e !== root; e = e.parentElement) {
        if (getComputedStyle(e).overflowX !== "visible" || getComputedStyle(e).overflowY !== "visible") return true;
      }
      return false;
    };
    const out = (r: DOMRect) => r.left < c.left - 1 || r.right > c.right + 1 || r.top < c.top - 1 || r.bottom > c.bottom + 1;
    const where = (r: DOMRect) => `x ${Math.round(r.left)}〜${Math.round(r.right)}, y ${Math.round(r.top)}〜${Math.round(r.bottom)}`;
    const frame = `枠 x ${Math.round(c.left)}〜${Math.round(c.right)}, y ${Math.round(c.top)}〜${Math.round(c.bottom)}`;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n && problems.length < 8; n = walker.nextNode()) {
      if (n instanceof Text) {
        if (!n.data.trim() || !n.parentElement || clippedWithin(n.parentElement)) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        // 行（矩形）ごとに、フォントの幅が行の高さを超える分を上下から等しく除く（文字は行の上下の中央に置かれる）
        const lineHeight = parseFloat(getComputedStyle(n.parentElement).lineHeight); // normal なら NaN（そのまま比べる）
        const lines = [...range.getClientRects()].map((l) => {
          const over = Math.max(0, (l.height - lineHeight) / 2) || 0;
          return { left: l.left, right: l.right, top: l.top + over, bottom: l.bottom - over };
        });
        if (!lines.length) continue; // 描いていない文字
        const [left, top] = [Math.min(...lines.map((l) => l.left)), Math.min(...lines.map((l) => l.top))];
        const r = new DOMRect(left, top, Math.max(...lines.map((l) => l.right)) - left, Math.max(...lines.map((l) => l.bottom)) - top);
        if (r.width && out(r)) problems.push(`文字「${n.data.trim().slice(0, 40)}」が枠の外（${where(r)}、${frame}）`);
      } else if (n instanceof Element) {
        const style = getComputedStyle(n);
        if (style.display === "none" || style.position === "fixed" || n.closest("[aria-hidden=true]") || clippedWithin(n.parentElement)) continue;
        const r = n.getBoundingClientRect();
        if ((r.width || r.height) && out(r)) problems.push(`${n.tagName.toLowerCase()}「${(n.textContent ?? "").trim().slice(0, 40)}」が枠の外（${where(r)}、${frame}）`);
      }
    }
    return problems;
  });
}

/** 画面（viewport）の中に全体が入っている */
export async function inViewport(page: Page, l: Locator, what: string): Promise<string[]> {
  const vp = page.viewportSize()!;
  const b = await box(l);
  return b.left < -1 || b.top < -1 || b.right > vp.width + 1 || b.bottom > vp.height + 1 ? [`${what} が画面（${vp.width}×${vp.height}）の外: ${fmt(b)}`] : [];
}

/** スクロールする要素を端（右か下）まで送り、目印がその要素の見えている範囲に入ることを確かめる */
export async function reachByScroll(scroller: Locator, target: Locator, dir: "x" | "y", what: string): Promise<string[]> {
  const before = await scroller.evaluate((el, d) => {
    const can = d === "x" ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    if (d === "x") el.scrollLeft = el.scrollWidth;
    else el.scrollTop = el.scrollHeight;
    return can;
  }, dir);
  const s = await box(scroller);
  const t = await box(target);
  const inside = t.left >= s.left - 1 && t.right <= s.right + 1 && t.top >= s.top - 1 && t.bottom <= s.bottom + 1;
  return inside ? [] : [`${what}: 端まで送っても（送れる量 ${before}px）目印が見えている範囲に入らない（目印 ${fmt(t)}、範囲 ${fmt(s)}）`];
}

/**
 * 縦に送れる量（scrollHeight − clientHeight、px）。対象を省くと文書（ページ全体）。overflow が visible・hidden の要素は 0
 * （送れない）。二重の縦スクロールは、本文を送る要素のほかに文書や外側の枠も送れることで見つける
 */
export function scrollableY(page: Page, l?: Locator): Promise<number> {
  const measure = (e: Element | null) => {
    if (!e) {
      const d = document.scrollingElement ?? document.documentElement;
      return Math.max(0, d.scrollHeight - d.clientHeight);
    }
    const oy = getComputedStyle(e).overflowY;
    return oy === "auto" || oy === "scroll" ? Math.max(0, e.scrollHeight - e.clientHeight) : 0;
  };
  return l ? l.evaluate(measure) : page.evaluate(measure, null);
}

/** 操作できる（見えていて、ほかの要素に隠れていない。押しはしない） */
export async function reachable(l: Locator, what: string): Promise<string[]> {
  try {
    await l.scrollIntoViewIfNeeded({ timeout: 5000 });
    await l.click({ trial: true, timeout: 5000 });
    return [];
  } catch (e) {
    return [`${what} を操作できない: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`];
  }
}

/** 暗いテーマで描いているか（html の dark） */
export const isDark = (page: Page) => page.evaluate(() => document.documentElement.classList.contains("dark"));

/** rgb(a) の明るさ（0〜1） */
export function luminance(css: string): number {
  const [r, g, b] = (css.match(/\d+(\.\d+)?/g) ?? ["255", "255", "255"]).slice(0, 3).map(Number);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

export { fmt as fmtBox };

/**
 * 文字の大きさ（計算済みの font-size）: 見えている文字はどれも aux px 以上。本文・フォームの見出し・主な操作（p・li・label・button・
 * a・入力・見出し・summary・表のセル）は body px 以上。補助の情報（ID・パスなどの等幅の文字・バッジ・件数）は、本文の要素の中でも
 * 等幅（font-mono）か data-aux を付けた要素の中なら aux px でよい。記号だけの印（文字を持たない装飾・aria-hidden）は数えない
 */
export function fontProblems(root: Locator, sizes = { body: 16, aux: 14 }): Promise<string[]> {
  return root.evaluate((el, s) => {
    const problems: string[] = [];
    const BODY = "p, li, label, button, a, input, textarea, select, h1, h2, h3, h4, summary, td, th, legend, dt, dd";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n && problems.length < 40; n = walker.nextNode() as Text | null) {
      const parent = n.parentElement;
      if (!parent || !n.data.trim() || !/[\p{L}\p{N}]/u.test(n.data)) continue;
      if (parent.closest("[aria-hidden='true'], dialog:not([open]), svg")) continue;
      const style = getComputedStyle(parent);
      const r = parent.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || (r.width === 0 && r.height === 0)) continue;
      const size = parseFloat(style.fontSize);
      const what = `「${n.data.trim().slice(0, 30)}」（${parent.tagName.toLowerCase()} ${size}px）`;
      if (size < s.aux - 0.01) {
        problems.push(`${what} が ${s.aux}px より小さい`);
        continue;
      }
      const host = parent.closest(BODY);
      const aux = /\bfont-mono\b/.test(parent.className.toString()) || parent.closest("[data-aux], code, pre, kbd") !== null || style.fontFamily.includes("Mono");
      if (host && !aux && size < s.body - 0.01) problems.push(`${what} は本文・見出し・操作なのに ${s.body}px より小さい`);
    }
    return problems;
  }, sizes);
}

/**
 * 見出しの階層と見た目（docs/development.md「画面の文字と余白」）: h1 24px 太字・h2 18px・h3 と h4 16px（どれも font-semibold 以上）で、
 * 文書の順に前の見出しから階層を飛ばさない。本文の Markdown（data-markdown）・閉じた dialog・隠したタブの中は対象外。読み上げ用（sr-only）は階層だけ見る
 */
export function headingProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const want: Record<string, [number, number]> = { H1: [24, 700], H2: [18, 600], H3: [16, 600], H4: [16, 600] };
    const problems: string[] = [];
    let prev = 0;
    for (const h of document.querySelectorAll<HTMLElement>("h1, h2, h3, h4")) {
      if (h.closest("[data-markdown], dialog:not([open]), [hidden]")) continue;
      const s = getComputedStyle(h);
      const level = Number(h.tagName[1]);
      const what = `${h.tagName.toLowerCase()}「${(h.textContent ?? "").trim().slice(0, 24)}」`;
      const [size, weight] = want[h.tagName];
      const srOnly = s.position === "absolute" && h.getBoundingClientRect().width <= 1;
      if (!srOnly && (Math.abs(parseFloat(s.fontSize) - size) > 0.01 || Number(s.fontWeight) !== weight)) problems.push(`${what} が ${s.fontSize} ${s.fontWeight}（${size}px ${weight} にする）`);
      if (level > prev + 1) problems.push(`${what} が階層を飛ばしている（前は h${prev}）`);
      prev = level;
    }
    return problems;
  });
}

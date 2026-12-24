// Rasterize a text layer to an ImageBitmap for the WebGL compositor, with simple
// word-wrap + vertical centering. Uses OffscreenCanvas 2D (works on the main
// thread and inside the preview worker). Browser-only (OffscreenCanvas is absent
// in the unit-test DOM) so it's excluded from coverage; textKey is pure.
import type { Size } from "./previewBudget";
import type { TextLayer } from "./scene";

/** Stable cache key for a rasterized text layer (text + style + box size). */
export function textKey(t: TextLayer): string {
  const marks = `${t.bold ? "b" : ""}${t.italic ? "i" : ""}${t.underline ? "u" : ""}${t.strike ? "s" : ""}${t.weight ?? ""}`;
  const kara = t.karaoke ? `k${t.karaoke.sungChars}` : "";
  return `text:${t.text}|${t.fontPx}|${t.color}|${t.align}|${t.anchorV}|${t.font}|${marks}|${kara}|${t.letterSpacingPx}|${Math.round(t.box.w)}x${Math.round(t.box.h)}`;
}

/** How large the picture of a text layer is. The preview makes room for it before it is drawn. */
export const textSize = ({ box }: TextLayer): Size => ({
  w: Math.max(1, Math.round(box.w)),
  h: Math.max(1, Math.round(box.h)),
});

/** Top of the text BLOCK inside its box, for a vertical anchor. Mirrors the ASS \an row the
 *  exporter emits: middle centres the block on the box centre, top starts it there and grows
 *  downward, bottom ends it there. */
export function blockTop(anchorV: TextLayer["anchorV"], boxH: number, blockH: number): number {
  if (anchorV === "top") return boxH / 2;
  if (anchorV === "bottom") return boxH / 2 - blockH;
  return (boxH - blockH) / 2;
}

const RTL_LETTER =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Adlam}]/u;

/** Which way a paragraph reads: its first strong letter decides, as libass decides it in the export
 *  (Encoding -1). Digits, punctuation and marks have no direction of their own and are skipped. */
export function lineDirection(text: string): "ltr" | "rtl" {
  for (const ch of text) if (/\p{L}/u.test(ch)) return RTL_LETTER.test(ch) ? "rtl" : "ltr";
  return "ltr";
}

export function rasterizeText(t: TextLayer): ImageBitmap | null {
  const { w, h } = textSize(t);
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext("2d");
  if (!ctx) return null;
  // Weight + slant go in the shorthand `font`; a numeric weight is honoured verbatim, else bold/normal.
  // libass synthesises faux-bold/italic from the single-weight families, and the browser does the same,
  // so the exporter and preview stay visually paired.
  const weightStr = t.weight != null ? `${t.weight} ` : t.bold ? "bold " : "";
  ctx.font = `${t.italic ? "italic " : ""}${weightStr}${t.fontPx}px ${t.font}`;
  // letterSpacing must be set BEFORE measureText/wrap so the width accounts for it (Chromium-only; the
  // Tauri webview + the worker both have it). Guard for the older lib typing.
  if ("letterSpacing" in ctx)
    (ctx as unknown as { letterSpacing: string }).letterSpacing = `${t.letterSpacingPx}px`;
  ctx.textBaseline = "middle";
  ctx.textAlign = t.align;
  const lines = wrapLines(ctx, t.text, w);
  const lineH = t.fontPx * 1.25;
  const blockH = lines.length * lineH;
  const top = blockTop(t.anchorV, h, blockH);
  const x = t.align === "left" ? 0 : t.align === "right" ? w : w / 2;
  // A reveal build draws nothing of a word it has not reached: no fill, outline, shadow, rule or box. The export hides
  // all of them with \alpha (art-daddy/backlog#467). A word-highlight dims only the fill, so its line is drawn whole.
  const reveal = t.karaoke?.secondaryColor === "transparent";
  // Background box behind the whole block (mirrors the exporter's BorderStyle=3 fill + padding). libass boxes each
  // glyph it draws, so under a reveal the box grows with the words (measured through the bundled ffmpeg): here it
  // covers each line's revealed part.
  if (t.bgBox) {
    const pad = t.bgBox.paddingPx;
    ctx.save();
    ctx.globalAlpha = t.bgBox.opacity;
    ctx.fillStyle = t.bgBox.color;
    if (reveal) {
      lines.forEach((line, i) => {
        const sweep = sweepOf(ctx, line, x, t);
        const sungW = ctx.measureText(sweep.sung).width;
        const left = line.dir === "rtl" ? sweep.start - sungW : sweep.start;
        if (sungW > 0)
          ctx.fillRect(left - pad, top + i * lineH - pad, sungW + 2 * pad, lineH + 2 * pad);
      });
    } else {
      const blockW = lines.reduce((m, ln) => Math.max(m, ctx.measureText(ln.text).width), 0);
      const bx = t.align === "left" ? 0 : t.align === "right" ? w - blockW : (w - blockW) / 2;
      ctx.fillRect(bx - pad, top - pad, blockW + 2 * pad, blockH + 2 * pad);
    }
    ctx.restore();
  }
  ctx.fillStyle = t.color;
  let y = top + lineH / 2;
  for (const line of lines) {
    const { text: ln, dir } = line;
    // Set before drawing: an Arabic line's closing punctuation belongs at its LEFT end.
    ctx.direction = dir;
    const sweep = t.karaoke ? sweepOf(ctx, line, x, t) : null;
    // Shadow sits behind the glyph. The outline (if any) is drawn UNDER the fill and casts the shadow;
    // the fill then goes on top without re-casting it (mirrors ASS: border, then primary fill).
    if (t.shadow) {
      ctx.shadowColor = t.shadow.color;
      ctx.shadowOffsetX = t.shadow.depthPx;
      ctx.shadowOffsetY = t.shadow.depthPx;
      ctx.shadowBlur = 0;
    }
    if (t.outline) {
      ctx.lineWidth = t.outline.widthPx * 2; // ASS \bord is a radius; Canvas lineWidth is the full stroke
      ctx.strokeStyle = t.outline.color;
      if (reveal && sweep) drawFrom(ctx, sweep.sung, sweep.start, y, dir, "stroke");
      else ctx.strokeText(ln, x, y);
      ctx.shadowColor = "transparent"; // don't let the fill re-cast the shadow over the outline
    }
    if (sweep) {
      drawKaraokeLine(ctx, sweep, y, t, dir);
      ctx.fillStyle = t.color;
    } else {
      ctx.fillText(ln, x, y);
    }
    ctx.shadowColor = "transparent"; // reset before the next line
    // Underline / strike: Canvas2D has no glyph decoration, so draw the rules ourselves (mirrors the
    // ASS Underline/StrikeOut style fields). Baseline is "middle", so strike sits at y and underline
    // just below the glyph bottom. A reveal rules only the words it has reached.
    if (t.underline || t.strike) {
      let lw = ctx.measureText(ln).width;
      let lx = t.align === "left" ? x : t.align === "right" ? x - lw : x - lw / 2;
      if (reveal && sweep) {
        lw = ctx.measureText(sweep.sung).width;
        lx = dir === "rtl" ? sweep.start - lw : sweep.start;
      }
      ctx.strokeStyle = t.color;
      ctx.lineWidth = Math.max(1, t.fontPx * 0.06);
      if (t.underline) {
        ctx.beginPath();
        ctx.moveTo(lx, y + t.fontPx * 0.38);
        ctx.lineTo(lx + lw, y + t.fontPx * 0.38);
        ctx.stroke();
      }
      if (t.strike) {
        ctx.beginPath();
        ctx.moveTo(lx, y);
        ctx.lineTo(lx + lw, y);
        ctx.stroke();
      }
    }
    y += lineH;
  }
  return cv.transferToImageBitmap();
}

/** Where one wrapped line's karaoke sweep stands: the part of the line the sweep has reached (its characters that sit
 *  before `sungChars` in the layer's text), the rest, and where the sung part starts: where the line starts reading,
 *  its left edge, or its right edge in a right-to-left line. */
function sweepOf(
  ctx: OffscreenCanvasRenderingContext2D,
  line: WrappedLine,
  cx: number,
  t: TextLayer,
): { sung: string; unsung: string; start: number } {
  const sungChars = t.karaoke!.sungChars;
  let sungLocal = 0;
  while (sungLocal < line.at.length && line.at[sungLocal] < sungChars) sungLocal++;
  const totalW = ctx.measureText(line.text).width;
  const left = t.align === "left" ? cx : t.align === "right" ? cx - totalW : cx - totalW / 2;
  return {
    sung: line.text.slice(0, sungLocal),
    unsung: line.text.slice(sungLocal),
    start: line.dir === "rtl" ? left + totalW : left,
  };
}

/** Fill or stroke `text` from `start`, the way the line reads (rightward, or leftward in a right-to-left line). */
function drawFrom(
  ctx: OffscreenCanvasRenderingContext2D,
  text: string,
  start: number,
  y: number,
  dir: "ltr" | "rtl",
  paint: "fill" | "stroke",
): void {
  const prevAlign = ctx.textAlign;
  ctx.textAlign = dir === "rtl" ? "right" : "left";
  if (paint === "stroke") ctx.strokeText(text, start, y);
  else ctx.fillText(text, start, y);
  ctx.textAlign = prevAlign;
}

/** Draw one wrapped line's karaoke sweep: the sung part in the primary colour (`t.color`), the rest in
 *  `secondaryColor` (skipped when "transparent" — a reveal build). */
function drawKaraokeLine(
  ctx: OffscreenCanvasRenderingContext2D,
  sweep: { sung: string; unsung: string; start: number },
  y: number,
  t: TextLayer,
  dir: "ltr" | "rtl",
): void {
  const k = t.karaoke!;
  ctx.fillStyle = t.color; // sung (primary)
  drawFrom(ctx, sweep.sung, sweep.start, y, dir, "fill");
  if (k.secondaryColor !== "transparent") {
    ctx.fillStyle = k.secondaryColor; // unsung (secondary)
    const along = (dir === "rtl" ? -1 : 1) * ctx.measureText(sweep.sung).width;
    drawFrom(ctx, sweep.unsung, sweep.start + along, y, dir, "fill");
  }
}

/** A line to draw: its text, its paragraph's direction, and `at`, where each of its characters is in the layer's text.
 *  A line leaves out the whitespace it wraps at and draws one space for each run of whitespace between two words (at
 *  where the run starts). A reveal counts what it has reached in the layer's text, whitespace included, so it finds
 *  its place on a line through `at`: counting the lines' own lengths ran a character ahead on every line after one
 *  that ended in a space, as a wrapped Japanese caption's lines do (art-daddy/backlog#467). */
interface WrappedLine {
  text: string;
  dir: "ltr" | "rtl";
  at: number[];
}

/** Lines to draw, each with its paragraph's direction (a paragraph is one authored line). */
function wrapLines(
  ctx: OffscreenCanvasRenderingContext2D,
  text: string,
  maxW: number,
): WrappedLine[] {
  const lines: WrappedLine[] = [];
  let paraAt = 0;
  for (const para of text.split("\n")) {
    const dir = lineDirection(para);
    let line: WrappedLine = { text: "", dir, at: [] };
    let wordEnd = 0;
    for (const found of para.matchAll(/\S+/g)) {
      const word = found[0];
      const wordAt = paraAt + found.index!;
      const chars = Array.from({ length: word.length }, (_, i) => wordAt + i);
      const test = line.text ? `${line.text} ${word}` : word;
      if (line.text && ctx.measureText(test).width > maxW) {
        lines.push(line);
        line = { text: word, dir, at: chars };
      } else {
        line = { text: test, dir, at: line.text ? [...line.at, wordEnd, ...chars] : chars };
      }
      wordEnd = wordAt + word.length;
    }
    lines.push(line);
    paraAt += para.length + 1;
  }
  return lines;
}

// Reads the style a sentence is DRAWN in, never the classes it carries (backlog#922). The app's own stylesheet
// (src/index.css through Tailwind, with the app's tailwind.config.js) is compiled for exactly the classes in the page
// and put in the document, so getComputedStyle answers what the person sees: a later utility that wins over the
// marker, a small grey inherited from a parent, or a dimmed ancestor all show up here, where a class string hides them.
import { readFileSync } from "node:fs";
import path from "node:path";

import postcss from "postcss";
import tailwindcss from "tailwindcss";
import loadConfig from "tailwindcss/loadConfig";

const ROOT = path.resolve(__dirname, "../..");
const CONFIG = loadConfig(path.join(ROOT, "tailwind.config.js"));
const APP_CSS = readFileSync(path.join(ROOT, "src/index.css"), "utf8");

/** Compiles the app's stylesheet for the classes now in the document (portals included) and applies it, replacing the
 *  one an earlier call applied. Call it after the render, and again after the page changes. */
export async function applyAppStyles(): Promise<void> {
  for (const old of Array.from(document.head.querySelectorAll("style[data-app-styles]")))
    old.remove();
  const html = document.documentElement.outerHTML;
  const result = await postcss([
    tailwindcss({ ...CONFIG, content: [{ raw: html, extension: "html" }] }),
  ]).process(APP_CSS, { from: undefined });
  const style = document.createElement("style");
  style.setAttribute("data-app-styles", "");
  style.textContent = result.css;
  document.head.appendChild(style);
}

export interface Look {
  /** Font size in CSS pixels. */
  size: number;
  rgb: [number, number, number];
  /** The colour's own alpha times the opacity of the element and every ancestor. */
  alpha: number;
}

function parseColor(raw: string): { rgb: [number, number, number]; alpha: number } {
  const value = raw.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return {
      rgb: [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number],
      alpha: 1,
    };
  }
  const fn = /^rgba?\(([^)]*)\)$/.exec(value);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    const nums = parts.map((p, i) =>
      p.endsWith("%") ? (parseFloat(p) / 100) * (i < 3 ? 255 : 1) : Number(p),
    );
    if (nums.length >= 3 && nums.every((n) => Number.isFinite(n))) {
      return { rgb: [nums[0], nums[1], nums[2]], alpha: nums.length > 3 ? nums[3] : 1 };
    }
  }
  throw new Error(`cannot read the colour "${raw}"`);
}

/** The element's font size in CSS pixels. happy-dom sometimes hands down a parent's `0.875rem` unresolved (an inherited
 *  value a browser computes to 14px), so a root-relative size is resolved here as a browser would. */
function fontPx(el: Element): number {
  const raw = getComputedStyle(el).fontSize.trim();
  const n = parseFloat(raw);
  if (raw.endsWith("rem"))
    return n * (el === document.documentElement ? 16 : fontPx(document.documentElement));
  if (raw.endsWith("px")) return n;
  throw new Error(`cannot read the font size "${raw}"`);
}

/** The size, colour and visible alpha an element's text is drawn in. */
export function lookOf(el: Element): Look {
  const style = getComputedStyle(el);
  const { rgb, alpha } = parseColor(style.color);
  let opacity = 1;
  for (let node: Element | null = el; node; node = node.parentElement) {
    const own = parseFloat(getComputedStyle(node).opacity);
    if (Number.isFinite(own)) opacity *= own;
  }
  return { size: fontPx(el), rgb, alpha: alpha * opacity };
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** The reply text is 14 px rgb(229 229 229) (luminance 0.78). Normal white is at least that size, at least
 *  luminance 0.7 (neutral-300, 0.66, is grey), a neutral colour (not a red or amber tint) and not dimmed. */
export function isNormalWhite(look: Look): boolean {
  const spread = Math.max(...look.rgb) - Math.min(...look.rgb);
  return look.size >= 14 && luminance(look.rgb) >= 0.7 && spread <= 40 && look.alpha >= 0.95;
}

function drawnAs(el: Element, look: Look): string {
  const words = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return `"${words}" is drawn at ${look.size}px in rgb(${look.rgb.join(" ")}) (luminance ${luminance(look.rgb).toFixed(2)}, alpha ${look.alpha.toFixed(2)})`;
}

/** Fails unless the element's text is drawn in the person's normal white letters. */
export function expectNormalWhite(el: Element): void {
  const look = lookOf(el);
  if (!isNormalWhite(look)) {
    throw new Error(
      `${drawnAs(el, look)}; a sentence for the person must be normal white (14px or more, white, not dimmed)`,
    );
  }
}

/** Fails unless the element's text is drawn small and not white: the style kept for the agent, internal or thinking. */
export function expectSmallGrey(el: Element): void {
  const look = lookOf(el);
  const white = luminance(look.rgb) >= 0.7 && look.alpha >= 0.95;
  if (look.size >= 14 || white) {
    throw new Error(
      `${drawnAs(el, look)}; text for the agent or internal must stay small and grey`,
    );
  }
}

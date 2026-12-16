// What a deliverable carries of the brand, decided from the server's export policy for the signed-in account and the person's own two
// switches (art-daddy/backlog#12). Pure: exportBranding asks the server and reads the switches, this decides, and the render draws it.
//
// The server alone says whether the switches may apply and at what size the mark is drawn. Every doubt (no answer, an answer for someone
// else, a field the app does not understand) comes out as the full branding every export has always had.
import type { ExportPolicy } from "../api/auth";
import type { BrandRatio, MarkSize } from "./branding";

/** The person's two switches for one account. Both are on unless the person turned them off. */
export interface BrandingSwitches {
  watermark: boolean;
  endCard: boolean;
}

/** What one export carries. */
export interface BrandingChoice {
  watermark: boolean;
  endCard: boolean;
  /** The mark's size against the full mark (1: full size). Always 1 without a mark. */
  scale: number;
}

export const FULL_BRANDING: Readonly<BrandingChoice> = Object.freeze({
  watermark: true,
  endCard: true,
  scale: 1,
});

/** The smallest mark the app draws, whatever a server says. */
export const MIN_MARK_SCALE = 0.25;

/** Where the authored bug's right and bottom edges sit in each full-frame watermark, as fractions of its width and height
 *  (scripts/brand-video.mjs: the right edge at `w * (1 - INSET)`, the bottom at `h * (1 - edgePct)`; brand.drift.test.ts holds the two
 *  together). A smaller mark keeps that point where it is, so it shrinks into the same corner with the same margins. */
export const MARK_CORNER: Readonly<Record<BrandRatio, { x: number; y: number }>> = Object.freeze({
  "16x9": { x: 0.95, y: 0.975 },
  "1x1": { x: 0.95, y: 0.975 },
  "9x16": { x: 0.95, y: 0.95 },
});

/** A mark's size as the server gave it: a number from MIN_MARK_SCALE to 1 (never NaN or infinite), else full size. */
export function markScale(value: unknown): number {
  return typeof value === "number" && value >= MIN_MARK_SCALE && value <= 1
    ? value
    : FULL_BRANDING.scale;
}

/** The branding of one export. `policy` is the server's answer for the account exporting now, or null when there is none; `switches` the
 *  person's choice for that account. */
export function brandingChoice(
  policy: ExportPolicy | null,
  switches: BrandingSwitches | null,
): BrandingChoice {
  if (!policy) return { ...FULL_BRANDING };
  const watermark =
    policy.watermark === true &&
    !(policy.watermark_optional === true && switches?.watermark === false);
  const endCard = !(policy.end_card_optional === true && switches?.endCard === false);
  return { watermark, endCard, scale: watermark ? markScale(policy.watermark_scale) : 1 };
}

/** Where a smaller mark is drawn on an `ow` x `oh` picture: its size and its top-left corner, all even (the picture is 4:2:0, and ffmpeg's
 *  overlay would round an odd offset down on its own). Null for a mark drawn full size. */
export interface MarkPlacement {
  w: number;
  h: number;
  x: number;
  y: number;
}

const even = (n: number): number => 2 * Math.floor(n / 2);
const fraction = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1);

export function markPlacement(
  ow: number,
  oh: number,
  size: MarkSize | undefined,
): MarkPlacement | null {
  if (!size || !Number.isFinite(ow) || !Number.isFinite(oh) || ow < 2 || oh < 2) return null;
  const scale = markScale(size.scale);
  if (scale >= 1) return null;
  const w = Math.max(2, even(ow * scale));
  const h = Math.max(2, even(oh * scale));
  return {
    w,
    h,
    x: even(fraction(size.corner.x) * (ow - w)),
    y: even(fraction(size.corner.y) * (oh - h)),
  };
}

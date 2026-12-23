// Fix 1's decision, one zooming clip at a time (Phase 3a): may this clip's cover aperture be the exact mask stream, or does it keep 0.27.0's per-pixel `geq`?
// The builder (render.ts) passes in what it knows and takes back a mask stream or null (= emit today's text). It touches nothing but what it is handed: the export's budget (what the mask
// takes is booked on it) and the builder's tally (the closed word of `LeanKeptReason` for every refusal, so the export's report can say why a clip kept today's recipe). It never throws.
import { apertureRects, maskStream, type MaskStream } from "./leanMasks";
import type { LeanMaskBudget, LeanOptions } from "./leanOptions";
import type { LeanTally } from "./leanRecord";
import { opaqueThroughout, pixFmtHasAlpha } from "./pixelFormats";

/** Added graph text per command the lean masks may use (DESIGN-3a 2.1 item 6; the native staging cap is 32 MiB for the whole job). */
export const LEAN_MAX_MASK_CHARS = 2 * 1024 * 1024;
/** Mask rectangles (`drawbox` filters) per command (revised with the per-clip budget: see leanMasks.ts). */
export const LEAN_MAX_MASK_BOXES = 12000;

/**
 * The filters a zooming clip may carry between its pre-scale and the alpha stage and still take the mask: each one leaves the picture's size and its
 * pixel format class alone. `alphamerge` REPLACES the alpha plane, so a filter that writes alpha (`chromakey`) or can resize (`custom` is the agent's
 * raw filter text) must keep today's `geq`; an allow-list, because a deny-list misses the next effect. Not every member keeps the alpha plane whole:
 * `noise` (grain, `alls`) grains it, and a `tmix` the agent wrote with `planes` or `scale` can dim it, so on the plain merge such a clip loses that
 * alpha. A zoom without a glow has taken the plain merge with them since Phase 3a. A glowing zoom takes it only where every filter before its alpha
 * stage is one the builder wrote and knows keeps an opaque alpha plane opaque (render.ts `preAlphaOpaque`, art-daddy/backlog#739); otherwise its mask
 * merges through a darken blend that keeps the alpha the bloom carries (art-daddy/backlog#867).
 */
const PRE_ALPHA_SAFE = new Set([
  "exposure",
  "eq",
  "colortemperature",
  "colorbalance",
  "vibrance",
  "colorlevels",
  "curves",
  "lut3d",
  "gblur",
  "hqdn3d",
  "unsharp",
  "noise",
  "vignette",
  "tmix",
]);

/** True when every filter of the clip's pre-alpha stage is one single named filter on the allow-list (no chain, no label inside the text). */
export function preAlphaIsLeanSafe(filters: readonly string[]): boolean {
  return filters.every((filter) => {
    const text = filter.trim();
    const name = /^([A-Za-z0-9_]+)(?:=|$)/.exec(text)?.[1];
    const unquoted = text.replace(/'[^']*'/g, "");
    return name !== undefined && PRE_ALPHA_SAFE.has(name) && !/[,;[\]]/.test(unquoted);
  });
}

/** What the builder has spent so far in one command. */
export type { LeanMaskBudget };

/** A zooming clip's mask stream and the picture size it was drawn for: the size the probe read on the file's first frame. A recording can
 *  change its frame size mid-stream, and an export trimmed past the change decodes pictures of another size, so the builder merges the mask
 *  only where the picture arrives at this size and cuts the aperture with today's `geq` elsewhere (art-daddy/backlog#965). */
export interface ZoomMask extends MaskStream {
  width: number;
  height: number;
}

export interface ZoomMaskRequest {
  lean: LeanOptions;
  tally: LeanTally;
  budget: LeanMaskBudget;
  /** The clip's input file, and the filter text of its pre-scale (what the probe must run to learn the picture's size). */
  path: string;
  preScale: string;
  /** The aperture's width and height in pre-scaled pixels as expressions of T, W and H (the text the `geq` holds). */
  widthExpr: string;
  heightExpr: string;
  fps: number;
  /** The frames the clip is drawn on, within this command's range: [from, to). */
  from: number;
  to: number;
  /** Shapes the proof does not cover (DESIGN-3a 2.1 item 7): a speed other than 1, a crop or flip, an animated still, a window's frozen frame. A turn
   *  is no longer among them: it runs after the mask, on the masked picture, and its parity is proved by rotatedPhotos.smoke.e2e.ts (art-daddy/backlog#276).
   *  Nor is a glow: its bloom runs before the mask and leaves the picture's size and timestamps alone. Over filters the builder wrote and knows keep an
   *  opaque alpha plane opaque the mask replaces that alpha; over grain or a custom effect on the allow-list, which can write alpha, the builder merges
   *  the mask through a darken blend that keeps the alpha the bloom carries (art-daddy/backlog#867). glowZoom.smoke.e2e.ts proves both against the
   *  `geq` (art-daddy/backlog#739). A chroma key or a filter off the allow-list is unproven, glow or not. */
  unproven: boolean;
  /** The clip glows. Before art-daddy/backlog#739 no glowing zoom took the mask, so its mask takes only the room the zooms without a glow leave
   *  (`ownMaskBudget`): those decide as they did before, whatever glows around them. */
  glow: boolean;
}

/** What the glowing zooms of one budget may take, while its owner builds (`ownMaskBudget`). */
interface GlowRoom {
  /** What the budget's glowing zooms had taken before this owner began; the zooms without a glow leave room for it. */
  base: { chars: number; boxes: number };
  /** Null in the owner's first round, where every glowing zoom keeps its `geq`; in the second, the room the zooms without a glow left. */
  limit: { chars: number; boxes: number } | null;
  /** The glowing zooms that kept their `geq` in the first round because no room was known yet. */
  waits: number;
}

const glowRooms = new WeakMap<LeanMaskBudget, GlowRoom>();

/** A mask budget with nothing spent. */
export function freshMaskBudget(): LeanMaskBudget {
  return { chars: 0, boxes: 0, glowChars: 0, glowBoxes: 0 };
}

/**
 * Builds a command (or a streamed export's commands) on one mask budget so that a glowing zoom's mask takes only the room the zooms without a glow
 * leave (art-daddy/backlog#739; review of art-daddy/artdaddy#228, round 2). Before it, no glowing zoom took the mask, so every mask the others take is
 * room they had then; a glowing zoom earlier in the export that took one first left a later grain-only zoom on its `geq` and changed its pictures.
 * The first round builds with every glowing zoom on its `geq`. Where one waited and room is left, the budget is put back as it was and the second
 * round builds again: each zoom without a glow decides on its own counters, against the same caps, exactly as in the first round, and the glowing
 * ones take what the first round left, in order. Every build of the planner's on the same budget inside `build` is one of these rounds (an owner
 * within an owner just builds). `build` must spend nothing but the budget: the planner's builders write graph text and touch no file or process.
 */
export function ownMaskBudget<T>(budget: LeanMaskBudget, build: () => T): T {
  if (glowRooms.has(budget)) return build();
  budget.glowChars ??= 0;
  budget.glowBoxes ??= 0;
  const start = { ...budget };
  const room: GlowRoom = {
    base: { chars: start.glowChars, boxes: start.glowBoxes },
    limit: null,
    waits: 0,
  };
  glowRooms.set(budget, room);
  try {
    const first = build();
    const left = {
      chars: LEAN_MAX_MASK_CHARS - budget.chars,
      boxes: LEAN_MAX_MASK_BOXES - budget.boxes,
    };
    if (room.waits === 0 || left.chars <= start.glowChars || left.boxes <= start.glowBoxes)
      return first;
    Object.assign(budget, start);
    room.limit = left;
    return build();
  } finally {
    glowRooms.delete(budget);
  }
}

/** The mask stream for one zooming clip, or null: today's `geq` stays. */
export function leanZoomMask(req: ZoomMaskRequest): ZoomMask | null {
  const { lean, tally } = req;
  try {
    if (lean.plain === true) return null;
    if (lean.zoom !== true) {
      tally.kept("flag_off");
      return null;
    }
    if (req.unproven) {
      tally.kept("not_proven");
      return null;
    }
    const key = `${req.path}\n${req.preScale}`;
    const probed = lean.probed?.get(key);
    if (!probed) {
      // Not read yet: ask (the async boundary answers and builds again). If nothing ever answers, the clip keeps `geq`, counted as unknown.
      if (lean.requests && !lean.requests.some((r) => r.key === key))
        lean.requests.push({
          key,
          path: req.path,
          filters: `setsar=1,showinfo,${req.preScale},showinfo`,
        });
      tally.kept("unknown_source");
      return null;
    }
    // A file that turns see-through after an opaque first frame (a PNG or ProRes join) would lose that alpha to `alphamerge`: only a source shown to be
    // opaque throughout takes the mask (pixelFormats.ts `opaqueThroughout`, the transition mask's test, art-daddy/backlog#772).
    const alpha = pixFmtHasAlpha(probed.fmt);
    if (alpha !== false || !opaqueThroughout(probed)) {
      tally.kept(alpha === true ? "see_through" : "unknown_source");
      return null;
    }
    const input = {
      widthExpr: req.widthExpr,
      heightExpr: req.heightExpr,
      width: probed.scaled[0],
      height: probed.scaled[1],
      fps: req.fps,
      from: req.from,
      to: req.to,
    };
    const rects = apertureRects(input);
    if (!rects) {
      tally.kept("error");
      return null;
    }
    const mask = maskStream(input, rects);
    if (!mask) {
      tally.kept("over_budget");
      return null;
    }
    const room = glowRooms.get(req.budget);
    if (req.glow) {
      if (room && room.limit === null) room.waits += 1;
      const limit = room?.limit;
      if (
        !limit ||
        req.budget.glowChars + mask.text.length > limit.chars ||
        req.budget.glowBoxes + mask.boxes > limit.boxes
      ) {
        tally.kept("over_budget");
        return null;
      }
      req.budget.glowChars += mask.text.length;
      req.budget.glowBoxes += mask.boxes;
      tally.ran("zoom");
      return { ...mask, width: input.width, height: input.height };
    }
    const glowed = room?.base ?? {
      chars: req.budget.glowChars ?? 0,
      boxes: req.budget.glowBoxes ?? 0,
    };
    if (
      req.budget.chars + glowed.chars + mask.text.length > LEAN_MAX_MASK_CHARS ||
      req.budget.boxes + glowed.boxes + mask.boxes > LEAN_MAX_MASK_BOXES
    ) {
      tally.kept("over_budget");
      return null;
    }
    req.budget.chars += mask.text.length;
    req.budget.boxes += mask.boxes;
    tally.ran("zoom");
    return { ...mask, width: input.width, height: input.height };
  } catch {
    tally.kept("error");
    return null;
  }
}

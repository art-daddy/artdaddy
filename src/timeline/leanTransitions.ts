// The transition window as a mask (art-daddy/backlog#772). Fix 2 (leanFades.ts) already runs a transition's `geq` only on the frames of its window,
// but on those frames it is still an expression ffmpeg works out for every sample of the four planes, and the dip's colour layer is another one, for
// every sample of a full-canvas RGBA picture. Both factors depend on the frame's time and, for a wipe or a whip, on the column alone, so the one row
// of a frame holds all of it: the row is worked out once in a one-row picture, stretched down the frame (neighbour scaling repeats it) and merged
// into the alpha plane, the clip's with `blend`'s darken (the smaller of the two alphas: a contained clip's bars stay 0), the dip's colour layer's
// with `alphamerge`. Measured on the bundled ffmpeg, every frame is the same as the `geq` gives, whatever the kind.
//
// Pure: the builder (render.ts) hands in the text it wrote and takes back the lines that replace it, or null for today's text. It reads today's
// text instead of a second copy of the rule that writes it, so a change there that this module does not know (another factor, a window of
// another shape) is today's text again. Both masks ride the switch of the windows (`lean_fades`): off, or a plain retry, is today's text. Nothing
// is counted: fix 2 counted the window when it wrote it, and a clip without the mask keeps that window. Never throws.
import type { LeanOptions } from "./leanOptions";
import { opaqueThroughout } from "./pixelFormats";

/** The first filter of a clip's alpha stage (render.ts): when the source is opaque and nothing before it writes alpha, the picture enters it
 *  with an alpha of 255, and of 0 on a contained clip's bars. */
const ALPHA_STAGE = "format=yuva420p";
/** A transition's `geq` with fix 2's window, as render.ts writes it: the factor of the alpha, then the window's closing edge. */
const TRANSITION_GEQ =
  /^geq=lum='lum\(X,Y\)':cb='cb\(X,Y\)':cr='cr\(X,Y\)':a='alpha\(X,Y\)\*([^']+)':enable='lt\(t,(-?\d+\.\d{6})\)'$/;
/** A dip's short colour layer (fix 2's `layer`), as render.ts writes it: size, rate, length, first frame, colour, factor and label. */
const DIP_LAYER =
  /^color=c=black:s=(\d+)x(\d+):r=([^:,'[\]]+):d=(\d+\.\d{6}),setpts=PTS\+(\d+),format=rgba,geq=r='(0|255)':g='\6':b='\6':a='255\*([^']+)'\[dip(\w+)\]$/;
/** The words of a factor that one row holds: the frame's time and the column, never the row (`Y`, `H`) or a sample (`alpha(X,Y)`). */
const ROW_WORDS = /clip|lt|gt|[XWT]|\d+(?:\.\d+)?|[-+*/(),]/g;
const MAX_FACTOR_CHARS = 2_000;
const MAX_SIDE = 32_768;

/** What the builder knows about one clip whose transition `geq` it has just written. */
export interface TransitionMaskRequest {
  lean: LeanOptions;
  /** The clip's alpha stage so far: exactly `format=yuva420p` and the transition's `geq`, its window included. Anything else (an opacity
   *  before it) keeps today's text. */
  stage: readonly string[];
  /** The clip's input file and the filters that bring its picture to its box (render.ts `pixels`; the probe reads its pixel format). */
  path: string;
  toBox: readonly string[];
  /** The box: the size of every frame the alpha stage takes, bars included. */
  width: number;
  height: number;
  fps: number;
  /** The project frame the clip's first frame (its first lead-in clone) is stamped with. */
  first: number;
  /** A shape the proof does not cover: a speed other than 1, a zoom, a filter before the alpha stage that can write alpha or is not the
   *  builder's own (grain, a chroma key, a custom effect), an animated still whose loop the export runs, a window's frozen frame or seek margin,
   *  a contained clip's crop. */
  unproven: boolean;
}

/** The mask that takes the transition `geq`'s place: `[picture][mask]` + `merge`. */
export interface TransitionMask {
  /** The mask's chain, from its source to its last filter; the builder labels it. */
  mask: string;
  /** The filter that merges the mask into the picture's alpha plane on the window's frames and passes the picture through after them. */
  merge: string;
}

function sixPlaces(x: number): string {
  const text = x.toFixed(6);
  return text === "-0.000000" ? "0.000000" : text;
}

/** True when a factor is made only of the words one row holds. */
function rowFactor(factor: string): boolean {
  return (
    factor.length > 0 && factor.length <= MAX_FACTOR_CHARS && factor.replace(ROW_WORDS, "") === ""
  );
}

const side = (n: number): boolean => Number.isSafeInteger(n) && n > 0 && n <= MAX_SIDE;

/**
 * The mask for one clip's transition, or null: the clip keeps today's `geq`.
 *
 * The picture's alpha is 255 on every sample of its picture when it enters the alpha stage (the source decodes without one and nothing before
 * the stage writes one, `unproven`) and 0 on a contained clip's bars, so today's `alpha(X,Y)*f` is `255*f` on the picture, the same number
 * ffmpeg rounds the same way, which the mask's row holds, and 0 on the bars. The darken merge keeps the smaller of the two alphas, which is the
 * mask's on the picture and the bars' 0 on the bars: today's frames, on any frame and whatever the size the picture arrives at. A recording can
 * change its frame size mid-stream, so where the bars are (and whether there are any) is read on no frame (art-daddy/backlog#772, review of
 * art-daddy/artdaddy#296: `alphamerge`, which put the mask in their place, made them opaque black). Outside the window the blend passes the
 * picture through untouched. The mask has a frame for every frame from the clip's first to the window's last (`first` up to the frame
 * `lt(t,theta)` closes on); `enable` passes every later frame through as the window does, and `eof_action=pass` keeps a picture that ends inside
 * the window from being given the mask's frames (with the default, the blend repeats frames until the mask ends).
 *
 * The source's pixel format comes from ffmpeg (leanProbe.ts), as the zoom mask's does: the first build asks, the async boundary answers and
 * builds again, and a clip whose answer does not come, or whose frames are not all shown to be opaque (pixelFormats.ts `opaqueThroughout`: a
 * file can turn half see-through after an opaque first frame, and `min` is not today's product there), keeps today's `geq`.
 */
export function transitionMask(req: TransitionMaskRequest): TransitionMask | null {
  try {
    const { lean } = req;
    if (lean.plain === true || lean.fades !== true || req.unproven) return null;
    if (req.stage.length !== 2 || req.stage[0] !== ALPHA_STAGE) return null;
    const today = TRANSITION_GEQ.exec(req.stage[1]);
    if (!today) return null;
    const [, factor, theta] = today;
    if (!rowFactor(factor)) return null;
    const { width, height, fps, first } = req;
    if (!side(width) || !side(height) || width % 2 !== 0 || height % 2 !== 0) return null;
    if (!Number.isFinite(fps) || fps <= 0 || !Number.isSafeInteger(first)) return null;
    // The window is open on frames before `firstClosed` (leanWindows.ts `transitionWindow`, half a frame before it): read it back from the text.
    const firstClosed = Math.round(Number(theta) * fps + 0.5);
    if (!Number.isSafeInteger(firstClosed) || sixPlaces((firstClosed - 0.5) / fps) !== theta)
      return null;
    const frames = firstClosed - first;
    if (frames < 1) return null;
    const toBox = req.toBox.filter((filter) => !filter.startsWith("pad="));
    if (toBox.length === 0) return null;
    const filters = toBox.join(",");
    const key = `${req.path}\n${filters}`;
    const probed = lean.probed?.get(key);
    if (!probed) {
      if (lean.requests && !lean.requests.some((r) => r.key === key))
        lean.requests.push({
          key,
          path: req.path,
          filters: `setsar=1,showinfo,${filters},showinfo`,
        });
      return null;
    }
    if (!opaqueThroughout(probed)) return null;
    const shift = first === 0 ? "" : first > 0 ? `+${first}` : `${first}`;
    return {
      mask:
        `color=c=black:s=${width}x1:r=${fps}:d=${sixPlaces((frames - 0.5) / fps)},setpts=PTS${shift},` +
        `format=yuva420p,geq=lum=0:a='255*${factor}',scale=${width}:${height}:flags=neighbor`,
      merge: `blend=c3_mode=darken:enable='lt(t,${theta})':eof_action=pass`,
    };
  } catch {
    return null;
  }
}

/**
 * The lines that make a dip's short colour layer (fix 2's `layer`, render.ts writes `today`), or null: today's line stays. The colour is a plain
 * picture of it with an alpha plane; the alpha is the dip's ramp, worked out in one gray row and stretched down the canvas. The new pictures are
 * labelled after today's (`dip<i>` gives `dipc<i>` and `dipm<i>`), which no other line of the graph uses. Same length, same first frame, same
 * samples (measured on the bundled ffmpeg: the layer and the overlay it feeds, black and white, odd sizes up to a 1080p canvas, over pictures
 * with and without alpha). A layer that starts before frame 0 keeps today's line. It rides the switch of the transition windows, as the clip's
 * mask does: either switch off (the short layer's or the windows') is today's line.
 */
export function dipColourLayer(
  lean: LeanOptions | null | undefined,
  today: string,
): string[] | null {
  try {
    if (!lean || lean.plain === true || lean.fades !== true || lean.dip !== true) return null;
    const layer = DIP_LAYER.exec(today);
    if (!layer) return null;
    const [, w, h, rate, length, from, value, factor, label] = layer;
    const width = Number(w);
    const height = Number(h);
    if (!side(width) || !side(height) || !rowFactor(factor)) return null;
    const timing = `r=${rate}:d=${length},setpts=PTS+${from}`;
    return [
      `color=c=${value === "255" ? "white" : "black"}:s=${width}x${height}:${timing},format=gbrap[dipc${label}]`,
      `color=c=black:s=${width}x1:${timing},format=gray,geq=lum='255*${factor}',scale=${width}:${height}:flags=neighbor[dipm${label}]`,
      `[dipc${label}][dipm${label}]alphamerge[dip${label}]`,
    ];
  } catch {
    return null;
  }
}

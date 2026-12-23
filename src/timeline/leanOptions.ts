// The lean render paths' option and its inputs (Phase 3a). A plan built WITHOUT `ExportOptions.lean` is 0.27.0's plan byte for byte (the frozen graph
// corpus, `render.corpus.test.ts`, builds without it). The two production boundaries (`prepareRender`, `exportItems.ts`) pass it, with the six
// switches read from the export flags and whatever the builder asked ffmpeg about before they build again.
import { exportFlag, type ExportFlagName } from "../api/exportFlags";
import type { DecodedFrameFacts } from "./decoderBudget";
import type { LeanFix } from "./leanRecord";

/** The six remote switches, by the name lane L2 added on both sides (`FLAGS-AND-FACTS.md` Table A, rows 14 to 19, in this order); the type makes a name that is not in `EXPORT_FLAG_NAMES` a compile error. */
export const LEAN_FLAG_NAMES: Readonly<Record<LeanFix, ExportFlagName>> = {
  zoom: "lean_zoom",
  fades: "lean_fades",
  dip: "lean_dip",
  stills: "lean_stills",
  grade: "lean_grade",
  decoders: "lean_decoders",
};

/** What the builder wants ffmpeg to tell it about one picture before it can take a lean path: the filters the picture chain runs up to and including
 *  its pre-scale, each followed by `showinfo`. The answer is keyed by `key` (the input's path and the filter text). */
export interface LeanProbeRequest {
  key: string;
  path: string;
  /** The filter chain to run on the input's first frame, `setsar=1,showinfo,<pre-scale>,showinfo`. */
  filters: string;
}

/** What ffmpeg said: the pixel format and size the picture arrives in (after any automatic rotation), and its size after the pre-scale. */
export interface LeanProbed {
  fmt: string;
  source: readonly [number, number];
  scaled: readonly [number, number];
  /** The codec its stream mapping names when ffmpeg's own decoder reads it (`h264`, `png`, ...), else null. */
  codec: string | null;
  /** The file gave one frame only: a single picture, which is every frame the export reads of it. */
  single: boolean;
}

/** What the lean masks have spent in one export so far (graph text and drawbox filters); one object is shared by every part of a streamed export.
 *  `chars` and `boxes` are what the masks of zooms without a glow took; `glowChars` and `glowBoxes` what glowing zooms took, which may only use the
 *  room the others leave (leanZoom.ts `ownMaskBudget`, art-daddy/backlog#739). The caps hold for the two together. */
export interface LeanMaskBudget {
  chars: number;
  boxes: number;
  glowChars: number;
  glowBoxes: number;
}

export interface LeanOptions {
  zoom?: boolean;
  fades?: boolean;
  dip?: boolean;
  stills?: boolean;
  grade?: boolean;
  decoders?: boolean;
  /** The person's Try again after a failure of an export that ran a lean fix: every lean path stays out of this build, and nothing is counted as kept (the record is
   *  empty; the retry's own trace event says it was a retry). */
  plain?: boolean;
  /** What leanProbe.ts read from ffmpeg for the requests an earlier build made. */
  probed?: ReadonlyMap<string, LeanProbed>;
  /** Filled by the builder with the probes it wanted and did not have; the async boundary answers them and builds again. */
  requests?: LeanProbeRequest[];
  /** Fix 4 of the faster exports (joinSpans.ts, art-daddy/backlog#474), which is not one of the six switched paths: the sources the builder would
   *  show by themselves if they decode without see-through areas. The async boundary reads them with the app's one reader of that
   *  (sourceFacts.ts) and builds again with the answers in `opaque`. */
  spanAsks?: string[];
  /** What the source-facts reader said about the sources asked about: true when the picture decodes without see-through areas, false when it has
   *  them. A source it could not read is not in the map, and is drawn as before. */
  opaque?: ReadonlyMap<string, boolean>;
  /** Filled by the builder with the sources of a long export the chip encodes in segments whose joins would move onto the key frame grid by
   *  what the load's cache knows of them (render.ts `joinsMayMove`): the async boundary reads them again (decodedFrames.ts `readFramesNow`)
   *  and builds again with the answers in `colour`. */
  colourAsks?: string[];
  /** The frame and colour of each source asked about, read from the file during this export's preparation: the only facts a join moves on.
   *  A source whose read failed or did not end in time is not in the map, and its export keeps today's parts. */
  colour?: ReadonlyMap<string, DecodedFrameFacts>;
  /** The mask budget of the whole export (DESIGN-3a 2.1 item 6): the builder of one command spends from it, and a streamed export passes the same object to every part. */
  budget?: LeanMaskBudget;
}

/** The six switches as they stand now: the compiled default is ON (every flag gives a way back) and the server can only switch one off (exportFlags.ts).
 *  One switch depends on another, so that no state of the switches is hungrier than 0.27.0: on the reported reel the zoom mask alone peaked at 6,634 MiB of
 *  working set where 0.27.0 peaked at 6,298 MiB, over the 6,400 MiB the app allows that PC's export, and only the held pictures of `lean_stills` more than repay
 *  it (all six on: 3,823 MiB). So the mask runs only while `lean_stills` is on: switching the held pictures off for a field problem puts the zoom back to 0.27.0's
 *  recipe too, and no state leaves the mask without them. */
export function readLeanFlags(): Pick<LeanOptions, LeanFix> {
  const on = (fix: LeanFix): boolean => exportFlag(LEAN_FLAG_NAMES[fix]);
  return {
    zoom: on("zoom") && on("stills"),
    fades: on("fades"),
    dip: on("dip"),
    stills: on("stills"),
    grade: on("grade"),
    decoders: on("decoders"),
  };
}

// Fix 3's decision, one still picture at a time (Phase 3a), and the shrink of art-daddy/backlog#315: is this picture decoded ONCE, fitted or pre-scaled once to
// the size this export draws it from, and that one frame repeated in the graph, or does it keep 0.27.0's `-loop 1 -framerate` input (the file read and decoded
// again for every frame: 12 MP JPEG +43 ms a frame, DESIGN-3a 2.3; a 48 MP photo about 0.3 s a frame, then shrunk again every frame)? Pure: the builder (render.ts)
// passes in what it knows and takes back the loop or null (= emit today's text). It never throws; every refusal is one of the closed words of `LeanKeptReason`,
// counted on the builder's tally so the export's record can say why a picture kept today's recipe.
//
// Why every picture may be held, whatever its size (the 15 Nov budget of 256 MiB a frame and 1.5 GiB a command is gone, art-daddy/backlog#315): a picture read
// for every frame keeps the same buffers alive as a held one, until the export ends. Its decoder keeps the decoded original in its pool, and the filter that fits
// it (the fit, or a zoom's pre-scale) keeps one fitted frame in its own pool; a held picture keeps the same two, the second as the repeated frame. The repeat
// costs no memory the read did not already cost, and saves the decode and the shrink of every frame after the first. What bounds the held frame is the frame
// itself: the fit's box, or a zoom's largest box (render.ts preScaleText), the very size the export always drew the picture from. It is not capped at the
// picture's own size: every effect, grade and turn after it runs at that size, and a capped copy changed the picture (the review of 2 Dec 2026).
import type { StillLoop, StillReader } from "../media/stillReader";
import type { LeanOptions } from "./leanOptions";
import type { LeanTally } from "./leanRecord";

export interface PictureLoopRequest {
  lean: LeanOptions;
  tally: LeanTally;
  /** How ffmpeg opens the file (stillReader.ts): only "picture" (JPEG, PNG, WebP, BMP, TIFF) is in scope; the animated readers keep their own loops. */
  reader: StillReader;
  fps: number;
}

/** The loop of a picture decoded once: its one fitted frame repeated and restamped on the project's clock, right after the fit (or a zoom's pre-scale). Null when
 *  the frame rate is not a positive number. The same tail the export already uses for one decoded frame of an animated still in a look (render.ts). */
export function heldPictureLoop(fps: number): StillLoop | null {
  if (!Number.isFinite(fps) || fps <= 0) return null;
  return {
    input: [],
    graph: `loop=loop=-1:size=1:start=0,settb=1/${fps},setpts=N`,
    graphAfterFit: true,
    passes: Infinity,
    hold: false,
  };
}

/** The picture's loop in the graph of a whole-timeline export (the lean paths), or null: today's `-loop 1 -framerate` input stays. */
export function leanPictureLoop(req: PictureLoopRequest): StillLoop | null {
  const { lean, tally } = req;
  try {
    if (lean.plain === true) return null;
    if (req.reader !== "picture") return null;
    if (lean.stills !== true) {
      tally.kept("flag_off");
      return null;
    }
    const loop = heldPictureLoop(req.fps);
    if (!loop) {
      tally.kept("error");
      return null;
    }
    tally.ran("stills");
    return loop;
  } catch {
    tally.kept("error");
    return null;
  }
}

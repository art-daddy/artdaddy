// For tests and for the measuring kit (scripts/qa/segmentKit.ts) only. Lets a chip maker whose segments were never measured draw them in this
// process, by filling in the data a later change writes once it is measured (art-daddy/backlog#603): the maker's name in SEGMENT_MAKERS
// (exportSegments.ts) and the interval of its key frames (keyframeGrid.ts). So what is built here is what that change would ship, and the app
// itself has no way in for a maker without a measurement.
import { chipVideoArgs, type ChipMaker } from "../timeline/exportEncoder";
import * as exportSegments from "../timeline/exportSegments";
import { KEYFRAME_GRIDS } from "../timeline/keyframeGrid";

/** Fills the maker in, its key frames `interval` frames apart, and gives back the undo. */
export function asIfMeasured(maker: ChipMaker, interval: number): () => void {
  if (!Number.isSafeInteger(interval) || interval < 1)
    throw new Error(`key frames are a whole number of frames apart, not ${interval}`);
  const { codec } = chipVideoArgs(maker, "medium");
  const grid = KEYFRAME_GRIDS.get(codec) as { interval: number | null } | undefined;
  if (!grid) throw new Error(`keyframeGrid.ts says nothing of ${codec}'s key frames`);
  const makers = exportSegments.SEGMENT_MAKERS as unknown as ChipMaker[];
  // Where the scratch is counted by rows of each maker's own, a maker without any is counted by AMD's.
  const { SEGMENT_PICTURE_BITS: bits } = exportSegments as unknown as {
    SEGMENT_PICTURE_BITS?: Partial<Record<ChipMaker, unknown>>;
  };
  const before = grid.interval;
  const listed = makers.includes(maker);
  const counted = bits !== undefined && maker in bits;
  grid.interval = interval;
  if (!listed) makers.push(maker);
  if (bits && !counted) bits[maker] = bits.amd;
  return () => {
    grid.interval = before;
    if (!listed) makers.splice(makers.indexOf(maker), 1);
    if (bits && !counted) delete bits[maker];
  };
}

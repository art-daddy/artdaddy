// The chip makers and a long export's segments (exportSegments.ts), one row a maker (art-daddy/backlog#603): the switch that takes the
// maker's segments away from the server, how many of them its chip encodes at once, and the measurement that let it in. Pure but for the
// switches, which exportFlags.ts holds: nothing here builds a command, reads the PC or starts anything.
//
// A maker is let in by a measurement and never by a switch: a switch can only take segments away, so a maker without a measurement draws none
// with every switch on. Letting one in is data, written together: its measurement here, its name in SEGMENT_MAKERS and its rows in
// SEGMENT_PICTURE_BITS (exportSegments.ts) and its key frame interval (keyframeGrid.ts); segmentMakers.test.ts and the types fail while they
// disagree. The measurement is made by `npm run kit:segments` (scripts/qa/segmentKit.ts) on a PC with that maker's chip.
//
// The processor has no row: what its x264 encodes is no maker's, so no maker's switch and no maker's number touches it.

import { exportFlag, type ExportFlagName } from "../api/exportFlags";
import { CHIP_MAKERS, type ChipMaker, type ExportEncoder } from "./exportEncoder";

/** One long edit exported whole (one encode, today's path) and in segments, on one PC, one export at a time. */
export interface SegmentMeasurement {
  /** The chip, as Windows names it. */
  readonly chip: string;
  /** The day of the runs, as year-month-day. */
  readonly day: string;
  /** The edit: its length, picture, frame rate and cuts. */
  readonly edit: string;
  /** How long every run took, in seconds. */
  readonly wholeSeconds: readonly number[];
  readonly segmentedSeconds: readonly number[];
}

export interface SegmentMakerRow {
  /** The switch that takes this maker's segments away and no other's (exportFlags.ts). */
  readonly flag: ExportFlagName;
  /** How many of an export's segments this maker's chip encodes at once; for a maker without a measurement, the number the kit tries. The
   *  app process has a most of its own, which this never raises ({@link segmentsAtOnce}). */
  readonly atOnce: number;
  /** What let the maker in, or null: not measured, so its chip encodes no segments. */
  readonly measured: SegmentMeasurement | null;
}

export const SEGMENT_MAKER_ROWS: Readonly<Record<ChipMaker, SegmentMakerRow>> = {
  // 64% less time. What a join does to the picture is written where the joins are placed (exportSegments.ts, keyframeGrid.ts).
  amd: {
    flag: "segments_amd",
    atOnce: 2,
    measured: {
      chip: "AMD Radeon 780M Graphics",
      day: "2026-12-13",
      edit: "10 minutes, 1080 by 1920, 30 frames a second, 180 cuts",
      wholeSeconds: [334.02, 354.8],
      segmentedSeconds: [122.06, 126.05],
    },
  },
  nvidia: { flag: "segments_nvidia", atOnce: 2, measured: null },
  intel: { flag: "segments_intel", atOnce: 2, measured: null },
  apple: { flag: "segments_apple", atOnce: 2, measured: null },
};

/** The maker whose chip an encoder id names, or null for the processor's. */
export function segmentMakerOf(encoder: ExportEncoder | null | undefined): ChipMaker | null {
  return CHIP_MAKERS.find((maker) => encoder === `chip-${maker}`) ?? null;
}

/** How many segments run at once when this maker's chip encodes them: its row's number, never above `most` (exportSegments.ts
 *  `SEGMENTS_AT_ONCE`, the most the app process runs side by side); `most` where no chip encodes. */
export function segmentsAtOnce(maker: ChipMaker | null | undefined, most: number): number {
  return maker ? Math.min(SEGMENT_MAKER_ROWS[maker].atOnce, most) : most;
}

/** Whether the server took this maker's segments away. Never for the processor's, which are no maker's. */
export function segmentMakerSwitchedOff(maker: ChipMaker | null | undefined): boolean {
  return maker ? !exportFlag(SEGMENT_MAKER_ROWS[maker].flag) : false;
}

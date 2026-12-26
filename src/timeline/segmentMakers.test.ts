// The chip makers and a long export's segments (segmentMakers.ts, art-daddy/backlog#603): the table is held to its rule over every maker it
// has, so that a maker let in without its measurement, or measured and only half let in, fails here. What the numbers do to an export is held
// through the app's own door in exportQueue.segmentMakers.test.ts and in the plans in render.segmentMakers.test.ts.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import {
  EXPORT_FLAG_NAMES,
  __resetExportFlags,
  __setExportFlag,
  type ExportFlagName,
} from "../api/exportFlags";
import { CHIP_MAKERS, ENCODER_IDS, chipVideoArgs, type ChipMaker } from "./exportEncoder";
import { SEGMENTS_AT_ONCE, SEGMENT_MAKERS } from "./exportSegments";
import { keyframeInterval } from "./keyframeGrid";
import {
  SEGMENT_MAKER_ROWS,
  segmentMakerOf,
  segmentMakerSwitchedOff,
  segmentsAtOnce,
} from "./segmentMakers";

afterEach(() => __resetExportFlags());

const DRAWN: readonly ChipMaker[] = SEGMENT_MAKERS;

describe("a maker's chip encodes segments only by a measurement of its own", () => {
  it.each(CHIP_MAKERS)(
    "%s: measured, named by the rule and its key frames known, or none of the three",
    (maker) => {
      const measured = SEGMENT_MAKER_ROWS[maker].measured !== null;
      expect(DRAWN.includes(maker), "named in SEGMENT_MAKERS").toBe(measured);
      for (const tier of ["high", "medium", "low"] as const) {
        const { codec, pixFmt, rate } = chipVideoArgs(maker, tier);
        const args = ["-i", "cut.mp4", "-c:v", codec, "-pix_fmt", pixFmt, ...rate];
        expect(keyframeInterval(args) !== null, `key frames known at ${tier}`).toBe(measured);
      }
    },
  );

  it("each measurement is of a named chip on a day, both ways run at least twice, and its slowest run in segments beat its fastest whole one", () => {
    const measured = CHIP_MAKERS.flatMap((maker) => SEGMENT_MAKER_ROWS[maker].measured ?? []);
    expect(measured.length).toBeGreaterThanOrEqual(1);
    for (const { chip, day, edit, wholeSeconds, segmentedSeconds } of measured) {
      expect(chip).not.toBe("");
      expect(edit, chip).not.toBe("");
      expect(new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10), chip).toBe(day);
      for (const runs of [wholeSeconds, segmentedSeconds]) {
        expect(runs.length, chip).toBeGreaterThanOrEqual(2);
        for (const seconds of runs) expect(seconds, chip).toBeGreaterThan(0);
      }
      expect(Math.max(...segmentedSeconds), chip).toBeLessThan(Math.min(...wholeSeconds));
    }
  });

  it("each maker runs a whole number of segments at once, at least one and no more than the app process runs", () => {
    for (const maker of CHIP_MAKERS) {
      const { atOnce } = SEGMENT_MAKER_ROWS[maker];
      expect(Number.isInteger(atOnce), maker).toBe(true);
      expect(atOnce, maker).toBeGreaterThanOrEqual(1);
      expect(atOnce, maker).toBeLessThanOrEqual(SEGMENTS_AT_ONCE);
    }
  });
});

describe("each maker's segments have a switch of their own", () => {
  it("named after the maker, one a maker, among the switches the server can turn off", () => {
    for (const maker of CHIP_MAKERS) {
      expect(SEGMENT_MAKER_ROWS[maker].flag).toBe(`segments_${maker}`);
      expect(EXPORT_FLAG_NAMES).toContain(SEGMENT_MAKER_ROWS[maker].flag);
    }
  });

  it("whatever the server switches off, a maker's segments are off by its own switch and by no other, and the processor's by none", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom(...EXPORT_FLAG_NAMES)), (off) => {
        __resetExportFlags();
        for (const name of off) __setExportFlag(name, false);
        const gone = new Set<ExportFlagName>(off);
        for (const maker of CHIP_MAKERS)
          expect(segmentMakerSwitchedOff(maker), maker).toBe(
            gone.has(SEGMENT_MAKER_ROWS[maker].flag),
          );
        expect(segmentMakerSwitchedOff(null)).toBe(false);
        expect(segmentMakerSwitchedOff(undefined)).toBe(false);
      }),
    );
  });
});

describe("what an export's encoder and maker say of its segments", () => {
  it("every chip's encoder names its maker, and every one of the processor's names none", () => {
    expect(ENCODER_IDS.map((id) => [id, segmentMakerOf(id)])).toEqual(
      ENCODER_IDS.map((id) => [id, id.startsWith("chip-") ? id.slice("chip-".length) : null]),
    );
    expect(new Set(ENCODER_IDS.map(segmentMakerOf))).toEqual(new Set([null, ...CHIP_MAKERS]));
    expect(segmentMakerOf(null)).toBeNull();
    expect(segmentMakerOf(undefined)).toBeNull();
  });

  it("as many at once as the maker's own chip encodes, whatever the others' do, and never more than the most, which is the count where no chip encodes", () => {
    // The rows may be alike as shipped, so each is given a number of its own.
    const rows = SEGMENT_MAKER_ROWS as Record<ChipMaker, { atOnce: number }>;
    const shipped = CHIP_MAKERS.map((maker) => rows[maker].atOnce);
    const upTo16 = fc.integer({ min: 1, max: 16 });
    try {
      fc.assert(
        fc.property(fc.tuple(...CHIP_MAKERS.map(() => upTo16)), upTo16, (own, most) => {
          for (const [at, maker] of CHIP_MAKERS.entries()) rows[maker].atOnce = own[at];
          for (const [at, maker] of CHIP_MAKERS.entries())
            expect(segmentsAtOnce(maker, most), maker).toBe(own[at] < most ? own[at] : most);
          expect(segmentsAtOnce(null, most)).toBe(most);
          expect(segmentsAtOnce(undefined, most)).toBe(most);
        }),
      );
    } finally {
      for (const [at, maker] of CHIP_MAKERS.entries()) rows[maker].atOnce = shipped[at];
    }
  });
});

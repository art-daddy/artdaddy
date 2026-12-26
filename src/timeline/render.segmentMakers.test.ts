// The plan of a long export on each maker's chip (segmentMakers.ts, art-daddy/backlog#603). A maker without a measurement keeps the one-piece
// export. What is measured later is held here before it is: with a maker's numbers filled in as that change will fill them in
// (test/asIfMeasured.ts), its chip draws segments with the one-piece export's own encoder arguments and its key frames on the one-piece file's
// grid. The pictures themselves need the chip: scripts/qa/segmentKit.ts compares them.
import { afterEach, describe, expect, it } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { asIfMeasured } from "../test/asIfMeasured";
import { parseAvExpr } from "../test/avExpr";
import { DECODED_FRAME_FIELD, parseFrameProbe } from "./decodedFrames";
import { frameFactsOf, type DecodedFrameFacts } from "./decoderBudget";
import { CHIP_MAKERS, type ChipMaker } from "./exportEncoder";
import { deliveredPicture, dialogCalibrationEngine } from "./exportOptions";
import { GIB, ceilingBytes } from "./exportPlan";
import type { Timeline } from "./model";
import { buildRenderCommand, rebuildOnProcessor, rebuildWithin, type RenderPlan } from "./render";
import { SEGMENT_MAKER_ROWS } from "./segmentMakers";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const undos: Array<() => void> = [];
/** Until the test ends, `maker` is measured and its key frames are `interval` frames apart. */
const fillIn = (maker: ChipMaker, interval: number): void => {
  undos.push(asIfMeasured(maker, interval));
};
afterEach(() => {
  for (const undo of undos.splice(0)) undo();
  __resetExportFlags();
});

/** What the export's probe reads of every source: one look, said for certain, so the joins may move onto the grid. */
const PROBE = parseFrameProbe(
  JSON.stringify({
    streams: [
      {
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        color_range: "tv",
        color_space: "bt709",
        color_transfer: "bt709",
        color_primaries: "bt709",
        chroma_location: "left",
      },
    ],
  }),
);
const SOURCES = Array.from({ length: 4 }, (_, index) => `/clips/source${index}.mp4`);
const COLOUR = new Map<string, DecodedFrameFacts>(
  SOURCES.map((path) => [path, frameFactsOf(PROBE)!]),
);

/** 40 cuts of 2 s from four sources with a song under them: long enough for two segments. */
const EDIT = {
  canvas: { width: 1080, height: 1920, fps: 30 },
  tracks: [
    {
      id: "video",
      kind: "video",
      z: 0,
      clips: Array.from({ length: 40 }, (_, index) => ({
        id: `cut${index}`,
        kind: "video",
        media_ref: SOURCES[index % SOURCES.length],
        source_in: 10 + index,
        source_out: 12 + index,
        timeline_in: 2 * index,
        timeline_out: 2 * index + 2,
        [DECODED_FRAME_FIELD]: PROBE,
      })),
    },
    {
      id: "music",
      kind: "audio",
      z: 1,
      clips: [
        {
          id: "song",
          kind: "audio",
          media_ref: "/music.m4a",
          source_in: 0,
          source_out: 80,
          timeline_in: 0,
          timeline_out: 80,
        },
      ],
    },
  ],
} as Any as Timeline;

/** The plan of a deliverable from the Export dialog, Fast on this maker's chip. */
const build = (chip: ChipMaker, extra: Any = {}): RenderPlan =>
  buildRenderCommand(EDIT, "C:/out/film.partial", {
    engine: "auto",
    mode: "fast",
    chip,
    quality: "medium",
    lean: {
      zoom: true,
      fades: true,
      dip: true,
      stills: true,
      grade: true,
      decoders: true,
      colour: COLOUR,
    },
    branding: {
      watermark: "/brand/watermark.png",
      endcard: "/brand/endcard.mp4",
      endcardDuration: 2,
    },
    ...extra,
  } as Any);
const textOf = (plan: RenderPlan | null): string => JSON.stringify(plan);
const drawnInSegments = (maker: ChipMaker): boolean => build(maker).segments !== undefined;

/** The options that choose and set a command's video encoder: from `-c:v` up to its sound's. */
function encodeOf(args: readonly string[]): readonly string[] {
  const from = args.lastIndexOf("-c:v");
  const sound = args.findIndex((arg, at) => at > from && (arg === "-an" || arg === "-c:a"));
  expect(from, args.join(" ")).toBeGreaterThanOrEqual(0);
  expect(sound, args.join(" ")).toBeGreaterThan(from);
  return args.slice(from, sound);
}

describe("a long export on a maker's chip", () => {
  it.each([
    ["nvidia", 250, "-forced-idr"],
    ["intel", 256, "-forced_idr"],
  ] as const)(
    "%s: the one-piece export while not measured; its numbers filled in, segments by the same encoder arguments, their key frames the one-piece file's",
    (maker, interval, idr) => {
      const onePiece = build(maker, { segments: false });
      expect(onePiece.transport).toBe("partition-pipes-v1");
      expect(textOf(build(maker)), "not measured").toBe(textOf(onePiece));

      fillIn(maker, interval);
      const plan = build(maker);
      expect(plan.encoder).toBe(`chip-${maker}`);
      expect(plan.steps!.map((step) => step.role)).toEqual(["audio", "segment", "segment"]);
      // The delivered file's frames: the video's and the end card's, which the last segment draws.
      const total = Number(plan.args[plan.args.indexOf("-frames:v") + 1]);
      expect(total).toBeGreaterThan(2400);
      const segments = plan.steps!.filter((step) => step.role === "segment");
      const starts: number[] = [];
      const forced: number[] = [];
      let start = 0;
      for (const [index, { args }] of segments.entries()) {
        expect(encodeOf(args), `segment ${index}`).toEqual(encodeOf(onePiece.args));
        const at = args.indexOf("-force_key_frames");
        expect(args.slice(at + 2)).toEqual([idr, "1", "-f", "nut", `seg${index}.nut`]);
        const isKey = parseAvExpr(args[at + 1].replace(/^expr:/, ""));
        const end = index === segments.length - 1 ? total : start + plan.segments!.frames[index];
        for (let frame = start; frame < end; frame++)
          if (isKey.eval({ n: frame - start }) !== 0) forced.push(frame);
        starts.push(start);
        start = end;
      }
      expect(
        starts.filter((frame) => frame % interval !== 0),
        "joins off the grid",
      ).toEqual([]);
      expect(forced).toEqual(
        Array.from({ length: Math.ceil(total / interval) }, (_, index) => index * interval),
      );
    },
  );

  it("AMD's is the same plan whatever is filled in for the others", () => {
    const amd = build("amd");
    expect(amd.segments?.count).toBe(2);
    fillIn("nvidia", 250);
    fillIn("intel", 256);
    expect(textOf(build("amd"))).toBe(textOf(amd));
  });

  it("each maker's switch takes its own exports back to the one-piece plan, no other maker's, and nothing the processor makes when a chip fails", () => {
    fillIn("nvidia", 250);
    fillIn("intel", 256);
    const makers = ["amd", "nvidia", "intel"] as const;
    expect(makers.filter(drawnInSegments)).toEqual(makers);
    // Processors to spare: were the processor's own exports ever drawn in segments, no maker's switch may touch those either.
    const spare = { processors: 64 };
    const before = makers.map((maker) => {
      const plan = build(maker, spare);
      return { maker, plan, text: textOf(plan), failed: textOf(rebuildOnProcessor(plan)) };
    });
    for (const off of CHIP_MAKERS) {
      __setExportFlag(SEGMENT_MAKER_ROWS[off].flag, false);
      for (const { maker, plan, text, failed } of before) {
        const what = `${maker}'s with ${off}'s switched off`;
        expect(textOf(build(maker, spare)), what).toBe(
          maker === off ? textOf(build(maker, { ...spare, segments: false })) : text,
        );
        expect(textOf(rebuildOnProcessor(plan)), `${what}, its chip failed`).toBe(failed);
      }
      __setExportFlag(SEGMENT_MAKER_ROWS[off].flag, true);
    }
  });

  it.each(["amd", "nvidia", "intel"] as const)(
    "%s: one segment at a time by its own row, each segment's decoders have the memory two would share; by another maker's, they have what they had",
    (maker) => {
      if (maker !== "amd") fillIn(maker, 250);
      const plan = build(maker);
      const ceilings = [3, 8, 32].map((free) => ceilingBytes(free * GIB));
      const stepsAt = (ceiling: number) => rebuildWithin(plan, ceiling)!.steps;
      const two = ceilings.map((ceiling) => ({
        same: stepsAt(ceiling),
        doubled: stepsAt(2 * ceiling),
      }));
      expect(
        two.some(({ same, doubled }) => JSON.stringify(same) !== JSON.stringify(doubled)),
        "the memory changes a segment's command at all",
      ).toBe(true);
      const rows = SEGMENT_MAKER_ROWS as Record<ChipMaker, { atOnce: number }>;
      const withOneAtOnce = (makers: readonly ChipMaker[]) => {
        const shipped = makers.map((one) => rows[one].atOnce);
        for (const one of makers) rows[one].atOnce = 1;
        try {
          return ceilings.map(stepsAt);
        } finally {
          for (const [at, one] of makers.entries()) rows[one].atOnce = shipped[at];
        }
      };
      expect(rows[maker].atOnce).toBe(2);
      expect(withOneAtOnce([maker])).toEqual(two.map(({ doubled }) => doubled));
      expect(withOneAtOnce(CHIP_MAKERS.filter((one) => one !== maker))).toEqual(
        two.map(({ same }) => same),
      );
    },
  );

  it("the Export dialog reads the runs of segments exactly where the plan draws them, for every maker, measured or not, switched off or not", () => {
    const readsSegments = (maker: ChipMaker): boolean => {
      const { workload } = build(maker);
      const output = deliveredPicture(workload, {});
      // The quality is read where the scratch is counted by it.
      const read = (dialogCalibrationEngine as Any)(
        workload,
        output,
        "fast",
        { chip: maker },
        "medium",
      );
      return read === "segments-v1";
    };
    const agree = (drawn: readonly ChipMaker[], what: string) => {
      expect(CHIP_MAKERS.filter(drawnInSegments), what).toEqual(drawn);
      expect(CHIP_MAKERS.filter(readsSegments), what).toEqual(drawn);
    };
    agree(["amd"], "as shipped");
    fillIn("nvidia", 250);
    fillIn("intel", 256);
    const all: readonly ChipMaker[] = ["amd", "nvidia", "intel"];
    agree(all, "filled in");
    for (const off of CHIP_MAKERS) {
      __setExportFlag(SEGMENT_MAKER_ROWS[off].flag, false);
      agree(
        all.filter((maker) => maker !== off),
        `${off} switched off`,
      );
      __setExportFlag(SEGMENT_MAKER_ROWS[off].flag, true);
    }
  });
});

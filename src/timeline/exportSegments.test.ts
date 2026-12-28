// Long exports in segments (art-daddy/backlog#474, phase 3, and the processor's in art-daddy/backlog#606): the rule that decides which exports
// are drawn in segments, the scratch they are counted at, and the list the join reads. Each is asserted as the rule, not as the arithmetic: an
// export is segmented exactly when every condition holds, any one condition failing keeps today's path and says which, more frames or a bigger
// picture never take less scratch, and the list gives every segment back with its own frames, in order, whatever their lengths, and starts
// each, as ffmpeg reads it, within half a microsecond of its first frame's time however many there are.
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { CHIP_MAKERS, ENCODER_IDS, type ExportEncoder } from "./exportEncoder";
import { STREAMED_PART_SECONDS, type ExportQuality } from "./exportOptions";
import {
  NATIVE_OUTPUT_HEADROOM_BYTES,
  NATIVE_SCRATCH_LIMIT_BYTES,
  NATIVE_SCRATCH_PAYLOAD_BYTES,
  SEGMENT_MAKERS,
  SEGMENT_SCRATCH_BYTES,
  SOUND_BYTES_PER_SECOND,
  segmentFile,
  segmentPrefix,
  segmentRefusal,
  segmentScratchBytes,
  segmentsConcat,
  type SegmentFacts,
  type SegmentRefusal,
} from "./exportSegments";

const QUALITIES: readonly ExportQuality[] = ["high", "medium", "low"];

/** L10 of the export research: a 10-minute vertical edit, 16 parts, with music, on an AMD chip. */
const L10: SegmentFacts = {
  policy: "auto",
  streamed: true,
  parts: 16,
  frugal: false,
  look: false,
  lean: "on",
  capped: false,
  switchedOff: false,
  encoder: "chip",
  maker: "amd",
  encoderId: "chip-amd",
  processors: 16,
  fps: 30,
  canvasFps: 30,
  outFps: 30,
  frames: 18_000,
  width: 1080,
  height: 1920,
  sound: true,
  quality: "medium",
};

/** The same edit made by the processor of a PC with 16 logical processors: x264 at the normal setting on the streamed engine's four threads
 *  (art-daddy/backlog#606). */
const X264: SegmentFacts = {
  ...L10,
  encoder: "processor",
  maker: null,
  encoderId: "x264-crf-threads4",
  processors: 16,
};

/** Each writer whose files the scratch is counted by, as an export's facts name it: the AMD chip, and the processor's x264 on four threads. */
const WRITERS = [
  { encoder: "chip", maker: "amd", encoderId: "chip-amd" },
  { encoder: "processor", maker: null, encoderId: "x264-crf-threads4" },
] as const satisfies ReadonlyArray<Pick<SegmentFacts, "encoder" | "maker" | "encoderId">>;

/** Every way one condition can fail, with the word the rule must give for it. */
const BREAKS: ReadonlyArray<[SegmentRefusal, Partial<SegmentFacts>]> = [
  ["switched_off", { switchedOff: true }],
  ["policy", { policy: "partition-pipes-v1" }],
  ["policy", { policy: "file-sequence-v1" }],
  ["look", { look: true }],
  ["frugal", { frugal: true }],
  ["capped", { capped: true }],
  ["not_lean", { lean: "none" }],
  ["plain", { lean: "plain" }],
  ["not_streamed", { streamed: false }],
  ["one_part", { parts: 1 }],
  ["one_part", { parts: 0 }],
  // A minute exactly, and 40 s the streamed engine draws in two parts for its many sources: not long.
  ["short", { frames: 1_800 }],
  ["short", { frames: 1_200, parts: 2 }],
  ["processor", { encoder: "processor", maker: null }],
  // Above 4096 x 4096 x264 is the processor's large picture (exportOptions.ts `finalEncoderKind`): the processor's too, never segmented.
  ["processor", { encoder: "processor-large", maker: null, width: 8192, height: 4096 }],
  ["maker", { maker: "nvidia" }],
  ["maker", { maker: "intel" }],
  ["maker", { maker: null }],
  ["frame_rate", { outFps: 25 }],
  ["frame_rate", { outFps: 60 }],
  ["frame_rate", { fps: 29.97, canvasFps: 29.97, outFps: 29.97 }],
  ["frame_rate", { fps: 0, canvasFps: 0, outFps: 0 }],
  // A project whose own rate is not whole: the render counts it at the rate cut to a whole number and delivers that (review of #170, S1).
  ["frame_rate", { canvasFps: 29.97, fps: 29, outFps: 29 }],
  ["frame_rate", { canvasFps: 59.94, fps: 59, outFps: 59 }],
  ["frame_rate", { canvasFps: 23.976, fps: 23, outFps: 23 }],
  // The render's clock and the project's rate disagreeing at all.
  ["frame_rate", { canvasFps: 25 }],
  // A slideshow: a long project below 4 frames a second, at a whole rate the render draws as it states (the owner's choice of 11 Dec 2026).
  ["slideshow", { fps: 3, canvasFps: 3, outFps: 3 }],
  ["slideshow", { fps: 2, canvasFps: 2, outFps: 2 }],
  ["slideshow", { fps: 1, canvasFps: 1, outFps: 1 }],
  // The chip smoke's 4K projects at one frame a second: two clips of 31 s in two parts, delivered at 480p.
  ["slideshow", { fps: 1, canvasFps: 1, outFps: 1, frames: 62, parts: 2, width: 854, height: 480 }],
  // Half an hour of 8K: past both counts of the scratch.
  ["scratch", { width: 7680, height: 4320, frames: 30 * 60 * 30 }],
  // Half an hour of 4K on Medium: within the measured count (9.5 GB), past 0.32.x's (18.2 GB), which for now is held too (review of #257
  // round 1, F2 and F3).
  ["scratch", { width: 3840, height: 2160, frames: 30 * 60 * 30 }],
  // 50 minutes of HD on High: within 0.32.x's count (9.3 GB), past the measured one (25.1 GB).
  ["scratch", { width: 1920, height: 1080, quality: "high", frames: 30 * 60 * 50 }],
];

/** Every way the processor's file fails a condition of its own (art-daddy/backlog#606), from X264, with the word the rule must give for it. */
const X264_BREAKS: ReadonlyArray<[SegmentRefusal, Partial<SegmentFacts>]> = [
  // Only x264 at the normal setting on the streamed engine's four threads: the encode whose join was measured. The threads before
  // art-daddy/backlog#596 (a frugal build, the switches of the four threads off, a start the app cannot repeat) and the faster setting are not.
  ["processor", { encoderId: "x264-crf" }],
  ["processor", { encoderId: "x264-crf-threads2" }],
  ["processor", { encoderId: "x264-fast" }],
  ["processor", { encoderId: "x264-fast-threads2" }],
  ["processor", { encoderId: "chip-amd" }],
  ["processor", { encoder: "processor-large", width: 8192, height: 4096 }],
  // Two encodes of four threads each need the processors the clips' decoders and the drawing run on beside them.
  ["processors", { processors: 15 }],
  ["processors", { processors: 12 }],
  ["processors", { processors: 8 }],
  ["processors", { processors: 4 }],
  ["processors", { processors: 0 }],
  ["processors", { processors: Number.NaN }],
  // Above 1080p's pixels the processor's join was not measured.
  ["picture", { width: 1920, height: 1088 }],
  ["picture", { width: 1088, height: 1920 }],
  ["picture", { width: 2560, height: 1440 }],
  ["picture", { width: 3840, height: 2160, frames: 6_000 }],
];

/** Any export at all: most of them refused for several reasons at once. */
const anyFactsArb: fc.Arbitrary<SegmentFacts> = fc.record({
  policy: fc.constantFrom("auto", "file-sequence-v1", "partition-pipes-v1"),
  streamed: fc.boolean(),
  parts: fc.integer({ min: 0, max: 200 }),
  frugal: fc.boolean(),
  look: fc.boolean(),
  lean: fc.constantFrom("none" as const, "plain" as const, "on" as const),
  capped: fc.boolean(),
  switchedOff: fc.boolean(),
  encoder: fc.constantFrom("chip" as const, "processor" as const, "processor-large" as const),
  maker: fc.constantFrom(null, ...CHIP_MAKERS),
  encoderId: fc.constantFrom<ExportEncoder>(...ENCODER_IDS),
  processors: fc.constantFrom(0, 1, 2, 4, 6, 8, 12, 15, 16, 20, 24, 32, 64, Number.NaN),
  fps: fc.constantFrom(0, 1, 2, 3, 4, 23.976, 24, 25, 29.97, 30, 50, 60, 120),
  canvasFps: fc.constantFrom(0, 1, 2, 3, 3.99, 4, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120),
  outFps: fc.constantFrom(1, 2, 3, 4, 24, 25, 30, 50, 60, 120),
  frames: fc.integer({ min: 1, max: 4 * 60 * 60 * 60 }),
  width: fc.integer({ min: 16, max: 7680 }),
  height: fc.integer({ min: 16, max: 4320 }),
  sound: fc.boolean(),
  quality: fc.constantFrom(...QUALITIES),
});

/** Whether 0.32.x's count of the scratch holds the export (staging 495cc387), written out: its picture once at 0.3 bits a delivered pixel and
 *  its lossless sound at 768,000 bytes a second, against 12 GB. Until a restart in one piece exports the version captured at Export and an
 *  export queued behind a segmented one cannot start with less room than its parts leave (review of #257 round 1, F2 and F3), an export is
 *  segmented only when this holds it too. */
function within032Count(facts: SegmentFacts): boolean {
  const picture = (facts.frames * facts.width * facts.height * 0.3) / 8;
  const sound = facts.sound ? (facts.frames / facts.fps) * 768_000 : 0;
  return Math.ceil(picture + sound) <= 12_000_000_000;
}

/** An export the design admits, of any whole rate from 4 frames a second, length over a minute, picture, number of parts, sound and quality:
 *  the AMD chip's file on any PC, or the processor's on four threads on a PC with 16 logical processors or more, at 1080p's pixels or fewer. */
const admittedArb: fc.Arbitrary<SegmentFacts> = fc
  .record({
    fps: fc.constantFrom(4, 5, 24, 25, 30, 50, 60, 120),
    minutes: fc.double({ min: 1.0001, max: 20, noNaN: true }),
    parts: fc.integer({ min: 2, max: 200 }),
    width: fc.integer({ min: 16, max: 1920 }),
    height: fc.integer({ min: 16, max: 1920 }),
    sound: fc.boolean(),
    quality: fc.constantFrom(...QUALITIES),
    made: fc.constantFrom("chip" as const, "processor" as const),
    cores: fc.integer({ min: 0, max: 240 }),
  })
  .map(({ fps, minutes, made, cores, ...rest }) => ({
    ...(made === "chip" ? L10 : X264),
    ...rest,
    processors: made === "chip" ? cores : 16 + cores,
    fps,
    canvasFps: fps,
    outFps: fps,
    frames: Math.floor(minutes * 60 * fps) + 1,
  }))
  .filter(
    (facts) =>
      segmentScratchBytes(facts) <= SEGMENT_SCRATCH_BYTES &&
      within032Count(facts) &&
      (facts.encoder === "chip" || facts.width * facts.height <= 1920 * 1080),
  );

const FIELDS = Object.keys(L10) as (keyof SegmentFacts)[];

/** An admitted export with up to three of its facts taken from any export: the exports at the rule's edges, admitted ones among them. */
const factsArb: fc.Arbitrary<SegmentFacts> = fc
  .tuple(admittedArb, anyFactsArb, fc.uniqueArray(fc.constantFrom(...FIELDS), { maxLength: 3 }))
  .map(
    ([good, any, changed]) =>
      Object.fromEntries(
        FIELDS.map((field) => [field, changed.includes(field) ? any[field] : good[field]]),
      ) as unknown as SegmentFacts,
  );

/** The rule written out as the conditions the design names, one by one, for the property below to hold the code to. */
function admitted(facts: SegmentFacts): boolean {
  return (
    !facts.switchedOff &&
    facts.policy === "auto" &&
    !facts.look &&
    !facts.frugal &&
    !facts.capped &&
    facts.lean === "on" &&
    facts.streamed &&
    facts.parts > 1 &&
    facts.frames > facts.fps * 60 &&
    // The AMD chip's file on any PC, or the processor's x264 at the normal setting on four threads, on a PC with 16 logical processors or more,
    // at 1920 x 1080's pixels or fewer (art-daddy/backlog#606).
    (facts.encoder === "chip"
      ? facts.maker === "amd"
      : facts.encoder === "processor" &&
        facts.encoderId === "x264-crf-threads4" &&
        facts.processors >= 16 &&
        facts.width * facts.height <= 1920 * 1080) &&
    Number.isInteger(facts.canvasFps) &&
    facts.canvasFps > 0 &&
    facts.fps === facts.canvasFps &&
    facts.outFps === facts.fps &&
    // Not a slideshow: 4 frames a second or more, as the project states its rate (the owner's choice of 11 Dec 2026).
    facts.canvasFps >= 4 &&
    segmentScratchBytes(facts) <= SEGMENT_SCRATCH_BYTES &&
    within032Count(facts)
  );
}

describe("which exports are drawn in segments", () => {
  it("takes the research's 10- and 60-minute edits on an AMD chip, and on the processor of a PC with 16 logical processors", () => {
    expect(segmentRefusal(L10)).toBeNull();
    expect(
      segmentRefusal({ ...L10, parts: 64, frames: 108_000, width: 1920, height: 1080 }),
    ).toBeNull();
    expect(segmentRefusal(X264)).toBeNull();
    expect(
      segmentRefusal({ ...X264, parts: 64, frames: 108_000, width: 1920, height: 1080 }),
    ).toBeNull();
    expect(segmentRefusal({ ...X264, processors: 32 })).toBeNull();
    // The chip's file does not ask how many processors the PC has.
    expect(segmentRefusal({ ...L10, processors: 0 })).toBeNull();
  });

  it("keeps today's path for each condition that fails, and names that condition", () => {
    for (const [word, change] of BREAKS)
      expect(segmentRefusal({ ...L10, ...change }), JSON.stringify(change)).toBe(word);
    for (const [word, change] of X264_BREAKS)
      expect(segmentRefusal({ ...X264, ...change }), `x264 ${JSON.stringify(change)}`).toBe(word);
    // Every condition that is not about the encoder or the scratch reads the processor's file as it reads the chip's.
    for (const [word, change] of BREAKS)
      if (word !== "processor" && word !== "maker" && word !== "scratch")
        expect(segmentRefusal({ ...X264, ...change }), `x264 ${JSON.stringify(change)}`).toBe(word);
  });

  it("segments exactly when every condition holds, for an export at the rule's edges and for any export", () => {
    let admittedRuns = 0;
    fc.assert(
      fc.property(factsArb, (facts) => {
        if (admitted(facts)) admittedRuns++;
        expect(segmentRefusal(facts) === null).toBe(admitted(facts));
      }),
      { numRuns: 2000 },
    );
    // The edges are walked from both sides: a good share of the exports drawn are admitted.
    expect(admittedRuns).toBeGreaterThan(100);
    fc.assert(
      fc.property(anyFactsArb, (facts) => {
        expect(segmentRefusal(facts) === null).toBe(admitted(facts));
      }),
      { numRuns: 2000 },
    );
  });

  it("segments nothing 0.32.x's count keeps in one piece, for now (review of #257 round 1, F2 and F3)", () => {
    for (const arb of [factsArb, anyFactsArb])
      fc.assert(
        fc.property(arb, (facts) => {
          if (segmentRefusal(facts) === null)
            expect(within032Count(facts), JSON.stringify(facts)).toBe(true);
        }),
        { numRuns: 2000 },
      );
  });

  it("never segments the processor's file off four threads, below 16 logical processors or above 1080p's pixels, a chip maker not measured, a frugal build, a look or an export of a minute or less, whatever else holds", () => {
    const others = ENCODER_IDS.filter((id) => id !== "x264-crf-threads4");
    fc.assert(
      fc.property(
        admittedArb,
        fc.integer({ min: 0, max: 15 }),
        fc.constantFrom(...others),
        (facts, few, other) => {
          expect(segmentRefusal(facts)).toBeNull();
          const minute = facts.fps * STREAMED_PART_SECONDS;
          const processor: SegmentFacts = {
            ...facts,
            encoder: "processor",
            maker: null,
            encoderId: "x264-crf-threads4",
            processors: Math.max(16, facts.processors),
          };
          const chip: SegmentFacts = { ...facts, encoder: "chip", encoderId: "chip-amd" };
          const named: ReadonlyArray<[SegmentRefusal, SegmentFacts]> = [
            ["processor", { ...facts, encoder: "processor-large" }],
            ["processor", { ...processor, encoderId: other }],
            ["processors", { ...processor, processors: few }],
            ["picture", { ...processor, width: 1920, height: 1088 }],
            ["maker", { ...chip, maker: "nvidia" }],
            ["maker", { ...chip, maker: "intel" }],
            ["maker", { ...chip, maker: "apple" }],
            ["maker", { ...chip, maker: null }],
          ];
          for (const [word, one] of named)
            expect(segmentRefusal(one), JSON.stringify(one)).toBe(word);
          const anyOf = [
            { ...facts, frugal: true },
            { ...facts, look: true },
            { ...facts, parts: 1 },
            { ...facts, lean: "plain" as const },
            { ...facts, frames: minute },
            { ...facts, frames: 1 + (facts.frames % minute) },
          ];
          for (const one of anyOf) expect(segmentRefusal(one), JSON.stringify(one)).not.toBeNull();
        },
      ),
      { numRuns: 500 },
    );
  });

  it("never segments a project whose own rate is not whole, though the render counts it at a whole rate and delivers that rate", () => {
    fc.assert(
      fc.property(
        admittedArb,
        fc.constantFrom(0.5, 1.5, 23.976, 29.97, 47.952, 59.94, 119.88),
        (facts, rate) => {
          const fps = Math.trunc(rate);
          const counted = { ...facts, canvasFps: rate, fps, outFps: fps };
          const refusal = segmentRefusal(counted);
          expect(refusal, JSON.stringify(counted)).not.toBeNull();
          // Long enough at the render's count: the rate is what refuses it.
          if (fps > 0 && counted.frames > fps * STREAMED_PART_SECONDS)
            expect(refusal, JSON.stringify(counted)).toBe("frame_rate");
        },
      ),
      { numRuns: 500 },
    );
  });

  it("never segments a slideshow, a long project below 4 frames a second at any rate, whole or not, and segments the same export at 4", () => {
    // The owner's choice of 11 Dec 2026 (art-daddy/backlog#474, option A with (c)): such an export keeps today's path whatever else holds.
    fc.assert(
      fc.property(
        admittedArb,
        fc.constantFrom(1, 2, 3),
        fc.constantFrom(0.5, 1.5, 2.997, 3.5, 3.99),
        (facts, whole, fractional) => {
          // The same export, as long, at another rate the project states: the render counts its whole part and delivers that.
          const seconds = facts.frames / facts.fps;
          const at = (rate: number): SegmentFacts => {
            const counted = Math.trunc(rate);
            return {
              ...facts,
              fps: counted,
              canvasFps: rate,
              outFps: counted,
              frames: Math.ceil(seconds * counted),
            };
          };
          expect(segmentRefusal(at(whole)), `${whole} a second`).toBe("slideshow");
          expect(segmentRefusal(at(fractional)), `${fractional} a second`).not.toBeNull();
          expect(segmentRefusal(at(4)), "4 a second").toBeNull();
        },
      ),
      { numRuns: 500 },
    );
  });

  it("measures only the makers whose joined picture was measured: AMD", () => {
    expect(SEGMENT_MAKERS).toEqual(["amd"]);
  });
});

describe("the scratch segments are counted at", () => {
  /** What the AMD chip wrote with the app's own arguments: on the lab PC on 20 Dec 2026 (the lab's bench footage, 30 s at 30 and 60 frames a
   *  second, at each quality the dialog offers), and the 0.31.0 export report's files on the same PC (Medium unless named). The bytes and
   *  frames are the files' own. */
  const FILES: ReadonlyArray<{
    name: string;
    width: number;
    height: number;
    fps: number;
    frames: number;
    quality: ExportQuality;
    bytes: number;
  }> = [
    ...(
      [
        ["4K30 talk", 3840, 2160, 30, 902, [160_936_525, 52_943_500, 21_070_329]],
        ["4K30 busy", 3840, 2160, 30, 1_801, [476_598_993, 208_373_459, 98_758_724]],
        ["4K60 busy", 3840, 2160, 60, 3_602, [790_959_593, 336_093_305, 154_440_460]],
        ["1080p30 busy", 1920, 1080, 30, 3_601, [361_038_700, 165_438_818, 76_498_828]],
        ["1080p30 still", 1920, 1080, 30, 3_601, [52_324_345, 13_285_714, 5_284_611]],
        ["1080p30 street", 1920, 1080, 30, 3_600, [330_280_302, 167_028_516, 77_909_508]],
        ["1080p60 street", 1920, 1080, 60, 7_200, [388_613_328, 191_916_126, 87_326_571]],
        ["1080x1920 at 30 busy", 1080, 1920, 30, 3_601, [269_867_030, 118_932_634, 56_326_977]],
        ["720p30 busy", 1280, 720, 30, 3_601, [220_218_447, 102_590_903, 45_558_538]],
      ] as const
    ).flatMap(([name, width, height, fps, frames, bytes]) =>
      QUALITIES.map((quality, at) => ({
        name,
        width,
        height,
        fps,
        frames,
        quality,
        bytes: bytes[at],
      })),
    ),
    {
      name: "K4L60",
      width: 3840,
      height: 2160,
      fps: 30,
      frames: 108_061,
      quality: "medium",
      bytes: 6_353_412_667,
    },
    {
      name: "K6L10",
      width: 3840,
      height: 2160,
      fps: 60,
      frames: 36_122,
      quality: "medium",
      bytes: 3_654_902_123,
    },
    {
      name: "H60",
      width: 1920,
      height: 1080,
      fps: 30,
      frames: 108_061,
      quality: "medium",
      bytes: 3_540_529_875,
    },
    {
      name: "E1",
      width: 3840,
      height: 2160,
      fps: 30,
      frames: 961,
      quality: "medium",
      bytes: 53_008_739,
    },
    {
      name: "E1",
      width: 3840,
      height: 2160,
      fps: 30,
      frames: 961,
      quality: "high",
      bytes: 159_989_367,
    },
    {
      name: "E4",
      width: 3840,
      height: 2160,
      fps: 60,
      frames: 1_322,
      quality: "medium",
      bytes: 104_380_580,
    },
    {
      name: "E4",
      width: 3840,
      height: 2160,
      fps: 60,
      frames: 1_322,
      quality: "high",
      bytes: 244_266_877,
    },
  ];

  /** The export of `file`'s own frames, drawn in segments. */
  const exportOf = (file: (typeof FILES)[number]): SegmentFacts => ({
    ...L10,
    fps: file.fps,
    canvasFps: file.fps,
    outFps: file.fps,
    frames: file.frames,
    width: file.width,
    height: file.height,
    sound: false,
    quality: file.quality,
  });

  it("counts every file the chip wrote twice, the segments and the joined file beside them, with a quarter to spare, but busy 4K at 30", () => {
    // Until the join's file is delivered, the segments and the joined file both sit in the scratch (jobs.rs: they share its payload).
    const short: string[] = [];
    for (const file of FILES) {
      const counted = segmentScratchBytes(exportOf(file));
      if (!(counted >= 2 * 1.25 * file.bytes)) short.push(`${file.name} ${file.quality}`);
    }
    // Busy 4K at 30 is counted at the calm 4K the report's hour is made of: its files take more than counted, and such an export restarts in
    // one piece when they fill the scratch (segmentsRestart.ts). Counting it in full would keep the report's hour of 4K from segments.
    expect(short).toEqual(["4K30 busy high", "4K30 busy medium", "4K30 busy low"]);
  });

  /** What the processor's x264 wrote with a segment's own command (ExportOptions `segmentPart`: libx264 at the dialog's CRF, its default
   *  preset, the final's four threads) on the lab PC on 23 Dec 2026, from the same bench footage (20 s, and 60 s of busy HD at Medium; the busy
   *  4K drawn at HD and at 720p for 60 frames a second), and the lab's 10-minute vertical edit and hour of HD of 20 Dec 2026 at Medium
   *  (art-daddy/backlog#606: of each edit's file in one piece and its pieces joined, the bigger). The bytes and frames are the files' own. */
  const X264_FILES: ReadonlyArray<(typeof FILES)[number]> = [
    ...(
      [
        ["1080p30 busy", 1920, 1080, 30, 601, "high", 28_631_739],
        ["1080p30 busy", 1920, 1080, 30, 1_801, "medium", 45_612_312],
        ["1080p30 busy", 1920, 1080, 30, 601, "low", 8_267_695],
        ["1080p30 still", 1920, 1080, 30, 601, "medium", 3_693_118],
        ["1080p30 street", 1920, 1080, 30, 600, "medium", 14_081_995],
        ["1080x1920 at 30 busy", 1080, 1920, 30, 601, "high", 25_862_257],
        ["1080x1920 at 30 busy", 1080, 1920, 30, 601, "medium", 13_411_226],
        ["1080x1920 at 30 busy", 1080, 1920, 30, 601, "low", 7_300_965],
        ["720p30 busy", 1280, 720, 30, 601, "high", 14_932_881],
        ["720p30 busy", 1280, 720, 30, 601, "medium", 7_784_777],
        ["720p30 busy", 1280, 720, 30, 601, "low", 4_205_260],
        ["1080p60 street", 1920, 1080, 60, 1_200, "high", 29_103_367],
        ["1080p60 street", 1920, 1080, 60, 1_200, "medium", 14_743_824],
        ["1080p60 street", 1920, 1080, 60, 1_200, "low", 7_519_103],
        ["1080p60 busy", 1920, 1080, 60, 1_200, "high", 33_470_518],
        ["1080p60 busy", 1920, 1080, 60, 1_200, "medium", 17_173_950],
        ["1080p60 busy", 1920, 1080, 60, 1_200, "low", 9_428_795],
        ["720p60 busy", 1280, 720, 60, 1_200, "high", 18_107_826],
        ["720p60 busy", 1280, 720, 60, 1_200, "medium", 9_162_068],
        ["720p60 busy", 1280, 720, 60, 1_200, "low", 4_867_998],
      ] as const
    ).map(([name, width, height, fps, frames, quality, bytes]) => ({
      name,
      width,
      height,
      fps,
      frames,
      quality,
      bytes,
    })),
    {
      name: "L10",
      width: 1080,
      height: 1920,
      fps: 30,
      frames: 18_000,
      quality: "medium",
      bytes: 388_888_128,
    },
    {
      name: "H60",
      width: 1920,
      height: 1080,
      fps: 30,
      frames: 108_000,
      quality: "medium",
      bytes: 1_979_398_802,
    },
  ];

  it("counts every file x264 wrote twice, the segments and the joined file beside them, with a quarter to spare", () => {
    const short: string[] = [];
    for (const file of X264_FILES) {
      const counted = segmentScratchBytes({
        ...exportOf(file),
        encoder: X264.encoder,
        maker: X264.maker,
        encoderId: X264.encoderId,
      });
      if (!(counted >= 2 * 1.25 * file.bytes)) short.push(`${file.name} ${file.quality}`);
    }
    expect(short).toEqual([]);
  });

  it("counts the report's hour of 4K at 30 and ten minutes of 4K at 60 on Medium within the scratch, and for now segments only the ten minutes, as 0.32.x does", () => {
    // K4L60 and K6L10: 6.35 GB and 3.65 GB on the AMD chip (art-daddy/backlog#604), no sound.
    const k4l60 = { ...L10, frames: 108_061, width: 3840, height: 2160, sound: false };
    const k6l10 = { ...k4l60, frames: 36_122, fps: 60, canvasFps: 60, outFps: 60 };
    expect(segmentScratchBytes(k4l60)).toBeLessThanOrEqual(SEGMENT_SCRATCH_BYTES);
    expect(segmentScratchBytes(k6l10)).toBeLessThanOrEqual(SEGMENT_SCRATCH_BYTES);
    // Their files, twice over (the segments and the joined file), fit the scratch the count is held to.
    expect(2 * 6_353_412_667).toBeLessThan(SEGMENT_SCRATCH_BYTES);
    expect(2 * 3_654_902_123).toBeLessThan(SEGMENT_SCRATCH_BYTES);
    // 0.32.x's count, held beside the measured one until F2 and F3 of #257's review are fixed, keeps the hour in one piece (33.6 GB) and
    // admits the ten minutes (11.2 GB), which 0.32.x draws in segments too.
    expect(segmentRefusal(k4l60)).toBe("scratch");
    expect(segmentRefusal(k6l10)).toBeNull();
  });

  it("keeps an hour of 1080p with sound inside the limit, and refuses an hour of 8K", () => {
    const hour = { ...L10, frames: 108_000, width: 1920, height: 1080 };
    expect(segmentScratchBytes(hour)).toBeLessThanOrEqual(SEGMENT_SCRATCH_BYTES);
    expect(segmentRefusal(hour)).toBeNull();
    expect(segmentRefusal({ ...hour, width: 7680, height: 4320 })).toBe("scratch");
  });

  it("admits 4K at 30 on Medium up to the frame 0.32.x's count fills its 12 GB at, and refuses the next one, which the measured count holds", () => {
    const at = (frames: number): SegmentFacts => ({ ...L10, frames, width: 3840, height: 2160 });
    let fits = 1_801;
    let past = 30 * 60 * 60 * 4;
    expect(segmentRefusal(at(fits))).toBeNull();
    expect(segmentRefusal(at(past))).toBe("scratch");
    while (past - fits > 1) {
      const middle = Math.floor((fits + past) / 2);
      if (segmentRefusal(at(middle)) === null) fits = middle;
      else past = middle;
    }
    expect(within032Count(at(fits))).toBe(true);
    expect(within032Count(at(past))).toBe(false);
    // The edge is the count held for now (review of #257 round 1, F2 and F3), not the measured one: about 20 minutes, not about 56.
    expect(segmentScratchBytes(at(past))).toBeLessThanOrEqual(SEGMENT_SCRATCH_BYTES);
  });

  it("counts sound at no less than today's lossless mix and the delivered AAC at its most", () => {
    // The mix is stereo at 48 kHz (render.ts MIX_FORMAT), written as 64-bit samples (pcm_f64le): 768,000 bytes a second. AAC takes at most
    // 6,144 bits a channel for each 1,024 samples: 72,000 bytes a second for two channels at 48 kHz.
    fc.assert(
      fc.property(admittedArb, (facts) => {
        const seconds = facts.frames / facts.fps;
        expect(
          segmentScratchBytes({ ...facts, sound: true }) -
            segmentScratchBytes({ ...facts, sound: false }),
        ).toBeGreaterThanOrEqual(Math.floor(seconds * (SOUND_BYTES_PER_SECOND + 72_000)));
      }),
    );
    expect(SOUND_BYTES_PER_SECOND).toBe(768_000);
  });

  it("never takes less for more frames, a bigger picture, more frames a second over the same length, a higher quality or sound", () => {
    const rank: Record<ExportQuality, number> = { low: 0, medium: 1, high: 2 };
    fc.assert(
      fc.property(
        anyFactsArb,
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 400 }),
        fc.constantFrom(...QUALITIES),
        fc.constantFrom(...WRITERS),
        (facts, more, wider, other, writer) => {
          const base = { ...facts, ...writer, fps: facts.fps > 0 ? facts.fps : 30 };
          const bytes = segmentScratchBytes(base);
          expect(Number.isFinite(bytes)).toBe(true);
          expect(
            segmentScratchBytes({ ...base, frames: base.frames + more }),
          ).toBeGreaterThanOrEqual(bytes);
          expect(
            segmentScratchBytes({ ...base, width: base.width + wider }),
          ).toBeGreaterThanOrEqual(bytes);
          expect(
            segmentScratchBytes({ ...base, height: base.height + wider }),
          ).toBeGreaterThanOrEqual(bytes);
          expect(segmentScratchBytes({ ...base, sound: true })).toBeGreaterThanOrEqual(
            segmentScratchBytes({ ...base, sound: false }),
          );
          const [lower, higher] =
            rank[other] < rank[base.quality] ? [other, base.quality] : [base.quality, other];
          expect(segmentScratchBytes({ ...base, quality: higher })).toBeGreaterThanOrEqual(
            segmentScratchBytes({ ...base, quality: lower }),
          );
        },
      ),
    );
    // The same whole seconds at any two rates, across the step from 30 to more frames a second.
    fc.assert(
      fc.property(
        anyFactsArb,
        fc.integer({ min: 1, max: 4 * 60 * 60 }),
        fc.constantFrom(1, 4, 24, 25, 30, 31, 48, 50, 60, 120),
        fc.constantFrom(1, 4, 24, 25, 30, 31, 48, 50, 60, 120),
        fc.constantFrom(...WRITERS),
        (facts, seconds, one, two, writer) => {
          const [slow, fast] = one < two ? [one, two] : [two, one];
          const at = (fps: number) =>
            segmentScratchBytes({ ...facts, ...writer, fps, frames: seconds * fps });
          expect(at(fast)).toBeGreaterThanOrEqual(at(slow));
        },
      ),
    );
  });

  it("counts nothing it has no number for: a maker or an x264 setting without measured files, no rate, no picture or no length", () => {
    for (const maker of [null, ...CHIP_MAKERS.filter((maker) => maker !== "amd")])
      expect(segmentScratchBytes({ ...L10, maker }), String(maker)).toBe(Infinity);
    for (const encoderId of ENCODER_IDS.filter((id) => id !== "x264-crf-threads4"))
      expect(segmentScratchBytes({ ...X264, encoderId }), encoderId).toBe(Infinity);
    expect(segmentScratchBytes({ ...X264, encoder: "processor-large" })).toBe(Infinity);
    for (const change of [
      { fps: 0 },
      { fps: Number.NaN },
      { fps: -30 },
      { width: 0 },
      { height: Number.NaN },
      // a picture of two negative sides has a positive area, and is still no picture (review of #257 round 1, gemini F1)
      { width: -L10.width, height: -L10.height },
      { width: -L10.width },
      { frames: Number.NaN },
      { frames: Infinity },
      { quality: "best" as unknown as ExportQuality },
    ])
      expect(segmentScratchBytes({ ...L10, ...change }), JSON.stringify(change)).toBe(Infinity);
  });

  it("counts against what the app gives one export's files: its scratch less the files' headroom, as jobs.rs sets them", () => {
    const source = readFileSync("src-tauri/src/jobs.rs", "utf8");
    const number = (text: string): number => Number(text.replaceAll("_", ""));
    const limit = /const EXPORT_SCRATCH_LIMIT_BYTES: u64 = ([\d_]+);/.exec(source);
    const payload =
      /const EXPORT_WORKSPACE_PAYLOAD_BYTES: u64 = EXPORT_SCRATCH_LIMIT_BYTES - ([\d_]+);/.exec(
        source,
      );
    const headroom = /const EXPORT_ADMISSION_HEADROOM_BYTES: u64 = (\d+) \* (\d+) \* (\d+);/.exec(
      source,
    );
    expect(
      limit && payload && headroom,
      "jobs.rs no longer sets the scratch as this reads it",
    ).toBeTruthy();
    expect(NATIVE_SCRATCH_LIMIT_BYTES).toBe(number(limit![1]));
    expect(NATIVE_SCRATCH_PAYLOAD_BYTES).toBe(number(limit![1]) - number(payload![1]));
    expect(NATIVE_OUTPUT_HEADROOM_BYTES).toBe(
      number(headroom![1]) * number(headroom![2]) * number(headroom![3]),
    );
    // The app's own supervisor gives an export that payload, and keeps the headroom from the export's file.
    expect(source).toContain(
      "Workspace::with_admission_headroom(EXPORT_WORKSPACE_PAYLOAD_BYTES, EXPORT_ADMISSION_HEADROOM_BYTES)",
    );
    expect(SEGMENT_SCRATCH_BYTES).toBeLessThan(
      NATIVE_SCRATCH_PAYLOAD_BYTES - NATIVE_OUTPUT_HEADROOM_BYTES,
    );
  });
});

describe("the list the join reads", () => {
  /** Reads a list back: each file with its length in frames at `fps`. */
  const read = (text: string, fps: number): { name: string; frames: number }[] => {
    const lines = text.split("\n");
    expect(lines[0]).toBe("ffconcat version 1.0");
    expect(lines[lines.length - 1]).toBe("");
    const out: { name: string; frames: number }[] = [];
    for (let at = 1; at < lines.length - 1; at += 2) {
      const file = /^file '([^']+)'$/.exec(lines[at]);
      const duration = /^duration (\d+\.\d{6})$/.exec(lines[at + 1]);
      expect(file, lines[at]).not.toBeNull();
      expect(duration, lines[at + 1]).not.toBeNull();
      out.push({ name: file![1], frames: Math.round(Number(duration![1]) * fps) });
    }
    return out;
  };

  /** Where ffmpeg's concat demuxer starts each file of a list, and where the last one ends, in microseconds: the sum of the durations before
   *  it, each read as av_parse_time reads one (whole microseconds; any further digits are dropped, not rounded). */
  const startsAsRead = (text: string): number[] => {
    const starts = [0];
    for (const [, whole, fraction = ""] of text.matchAll(/^duration (\d+)(?:\.(\d+))?$/gm))
      starts.push(
        starts[starts.length - 1] +
          Number(whole) * 1_000_000 +
          Number(fraction.slice(0, 6).padEnd(6, "0")),
      );
    return starts;
  };
  /** The segments (by index; the last index is the end of the list) whose start, as the join reads the list, is more than half a
   *  microsecond from its first frame's time, frame / fps. */
  const startsOff = (lengths: readonly number[], fps: number): number[] => {
    const list = segmentsConcat(
      lengths.map((frames, index) => ({ name: segmentFile(index), frames })),
      fps,
    );
    const off: number[] = [];
    let frame = 0;
    for (const [index, start] of startsAsRead(list).entries()) {
      // |start - frame * 1e6 / fps| <= 0.5 us, in whole numbers.
      if (Math.abs(start * fps - frame * 1_000_000) * 2 > fps) off.push(index);
      frame += lengths[index] ?? 0;
    }
    return off;
  };

  it("gives back every segment in order with its own frames, for any lengths and any whole rate", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 3_600 * 120 }), { minLength: 1, maxLength: 128 }),
        fc.integer({ min: 1, max: 120 }),
        (lengths, fps) => {
          const segments = lengths.map((frames, index) => ({ name: segmentFile(index), frames }));
          expect(read(segmentsConcat(segments, fps), fps)).toEqual(segments);
        },
      ),
    );
  });

  it("starts every segment, as ffmpeg reads the list, within half a microsecond of its first frame's time, however many there are", () => {
    // ffmpeg keeps whole microseconds of each duration and starts each file at their sum, so a loss on each segment would add up over a long
    // export (review of #170, P4 on LONG).
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 60 * 120 }), { minLength: 1, maxLength: 400 }),
        fc.integer({ min: 1, max: 120 }),
        (lengths, fps) => {
          expect(startsOff(lengths, fps), `${lengths.length} segments at ${fps}`).toEqual([]);
        },
      ),
    );
  });

  it("joins LONG's 64 segments with every frame at its own time, and any export of up to three hours at 24, 25, 30, 50 or 60", () => {
    // LONG, the research's hour at 30: the streamed engine halves it into 64 parts of 1,687 and 1,688 frames, the end card's 61 frames in
    // the last. With each length written to nine places its join put every frame from segment 17 one tick of the file's 1/61,440 s early
    // (two from segment 50), ended two ticks short and lost the sound's last AAC frame (P4, on the AMD chip): where each segment starts, as
    // the demuxer reads the list, rounded to that time base, must be its first frame's own tick (2,048 a frame at 30).
    const long = Array.from({ length: 64 }, (_, index) => (index % 2 === 0 ? 1_687 : 1_688));
    long[63] += 61;
    const list = segmentsConcat(
      long.map((frames, index) => ({ name: segmentFile(index), frames })),
      30,
    );
    const late: number[] = [];
    let frame = 0;
    for (const [index, start] of startsAsRead(list).entries()) {
      if (Math.round((start * 61_440) / 1_000_000) !== frame * 2_048) late.push(index);
      frame += long[index] ?? 0;
    }
    expect(frame, "LONG's frames").toBe(108_061);
    expect(late, "the segments that start off their first frame's tick").toEqual([]);
    // Any long export the rule takes at the usual whole rates (it refuses 23.976 and the like), cut as the streamed engine cuts it (halved
    // until a part is a minute or less), with a two-second end card in the last segment.
    const halve = (frames: number, fps: number): number[] =>
      frames > fps * STREAMED_PART_SECONDS
        ? [...halve(Math.floor(frames / 2), fps), ...halve(frames - Math.floor(frames / 2), fps)]
        : [frames];
    for (const fps of [24, 25, 30, 50, 60])
      for (const minutes of [1.5, 10, 37, 60, 180]) {
        const lengths = halve(Math.round(minutes * 60 * fps), fps);
        lengths[lengths.length - 1] += 2 * fps;
        expect(startsOff(lengths, fps), `${minutes} min at ${fps}`).toEqual([]);
      }
  });

  it("writes each length as the difference of its boundaries rounded to whole microseconds, to six places", () => {
    expect(
      segmentsConcat(
        [
          { name: "seg0.nut", frames: 1125 },
          { name: "seg1.nut", frames: 1 },
        ],
        30,
      ),
    ).toBe(
      "ffconcat version 1.0\nfile 'seg0.nut'\nduration 37.500000\nfile 'seg1.nut'\nduration 0.033333\n",
    );
    // 1,687 frames end at 56.2333333 s and 3,375 at 112.5 s: the second segment is 56.266667 s, not 56.266666.
    expect(
      segmentsConcat(
        [
          { name: "seg0.nut", frames: 1687 },
          { name: "seg1.nut", frames: 1688 },
        ],
        30,
      ),
    ).toBe(
      "ffconcat version 1.0\nfile 'seg0.nut'\nduration 56.233333\nfile 'seg1.nut'\nduration 56.266667\n",
    );
  });

  it("names each segment's file and its command's files apart from every other segment's and from today's parts", () => {
    const names = Array.from({ length: 200 }, (_, index) => segmentFile(index));
    expect(new Set(names).size).toBe(names.length);
    for (const [index, name] of names.entries()) {
      expect(name).toMatch(/^seg\d+\.nut$/);
      expect(segmentPrefix(index)).toBe(`seg${index}_`);
      expect(name.startsWith("part")).toBe(false);
    }
  });
});

// Long exports in segments (art-daddy/backlog#474, phase 3, and the processor's in art-daddy/backlog#606): the rule that decides which exports
// are drawn in segments, the scratch they are counted at, and the list the join reads. Each is asserted as the rule, not as the arithmetic: an
// export is segmented exactly when every condition holds, any one condition failing keeps today's path and says which, more frames or a bigger
// picture never take less scratch, and the list gives every segment back with its own frames, in order, whatever their lengths, and starts
// each, as ffmpeg reads it, within half a microsecond of its first frame's time however many there are.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CHIP_MAKERS, ENCODER_IDS, type ExportEncoder } from "./exportEncoder";
import { STREAMED_PART_SECONDS } from "./exportOptions";
import {
  SEGMENT_BITS_PER_PIXEL,
  SEGMENT_MAKERS,
  SEGMENT_SCRATCH_BYTES,
  segmentFile,
  segmentPrefix,
  segmentRefusal,
  segmentScratchBytes,
  segmentsConcat,
  type SegmentFacts,
  type SegmentRefusal,
} from "./exportSegments";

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
  ["scratch", { width: 7680, height: 4320, frames: 30 * 60 * 30 }],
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
});

/** An export the design admits, of any whole rate from 4 frames a second, length over a minute, picture, number of parts and sound: the AMD
 *  chip's file on any PC, or the processor's on four threads on a PC with 16 logical processors or more, at 1080p's pixels or fewer. */
const admittedArb: fc.Arbitrary<SegmentFacts> = fc
  .record({
    fps: fc.constantFrom(4, 5, 24, 25, 30, 50, 60, 120),
    minutes: fc.double({ min: 1.0001, max: 20, noNaN: true }),
    parts: fc.integer({ min: 2, max: 200 }),
    width: fc.integer({ min: 16, max: 1920 }),
    height: fc.integer({ min: 16, max: 1920 }),
    sound: fc.boolean(),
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
    segmentScratchBytes(facts) <= SEGMENT_SCRATCH_BYTES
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
  it("counts the picture at the bits a pixel and the sound at what today's lossless mix writes", () => {
    const picture = (18_000 * 1080 * 1920 * SEGMENT_BITS_PER_PIXEL) / 8;
    expect(segmentScratchBytes({ ...L10, sound: false })).toBe(Math.ceil(picture));
    // The mix is stereo at 48 kHz (render.ts MIX_FORMAT), written as 64-bit samples (pcm_f64le): 48,000 x 2 x 8 bytes a second, so an
    // hour of it is 2,764,800,000 bytes.
    const hour = { ...L10, frames: 108_000 };
    expect(
      segmentScratchBytes({ ...hour, sound: true }) -
        segmentScratchBytes({ ...hour, sound: false }),
    ).toBe(2_764_800_000);
  });

  it("admits an export whose segments and sound fill the limit exactly, and refuses one more frame", () => {
    // 320,000 frames of 1000 x 1000 at 0.3 bits a pixel: 12,000,000,000 bytes, no sound.
    const full = { ...L10, sound: false, width: 1000, height: 1000, frames: 320_000 };
    expect(segmentScratchBytes(full)).toBe(SEGMENT_SCRATCH_BYTES);
    expect(segmentRefusal(full)).toBeNull();
    expect(segmentRefusal({ ...full, frames: full.frames + 1 })).toBe("scratch");
  });

  it("never takes less for more frames, a bigger picture or sound", () => {
    fc.assert(
      fc.property(
        anyFactsArb,
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 400 }),
        (facts, more, wider) => {
          const fps = facts.fps > 0 ? facts.fps : 30;
          const base = { ...facts, fps };
          const bytes = segmentScratchBytes(base);
          expect(
            segmentScratchBytes({ ...base, frames: base.frames + more }),
          ).toBeGreaterThanOrEqual(bytes);
          expect(
            segmentScratchBytes({ ...base, width: base.width + wider }),
          ).toBeGreaterThanOrEqual(bytes);
          expect(segmentScratchBytes({ ...base, sound: true })).toBeGreaterThanOrEqual(
            segmentScratchBytes({ ...base, sound: false }),
          );
        },
      ),
    );
  });

  it("keeps an hour of 1080p with sound inside the limit, and refuses an hour of 8K", () => {
    const hour = { ...L10, frames: 108_000, width: 1920, height: 1080 };
    expect(segmentScratchBytes(hour)).toBeLessThanOrEqual(SEGMENT_SCRATCH_BYTES);
    expect(segmentRefusal(hour)).toBeNull();
    expect(segmentRefusal({ ...hour, width: 7680, height: 4320 })).toBe("scratch");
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

// A segment's key frames (keyframeGrid.ts, art-daddy/backlog#831): the options a segment's encode takes force an IDR on exactly the one-piece
// file's grid frames it holds, for any place a segment starts and any length it has, and the segments joined keep every key frame of the
// one-piece file. A command whose grid is not known gets nothing, so the export keeps its one-piece plan. The chip's own key frames are
// checked on real ffmpeg in exportSegments.smoke.e2e.ts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { asIfMeasured } from "../test/asIfMeasured";
import { parseAvExpr } from "../test/avExpr";
import { CHIP_MAKERS, chipVideoArgs, type ChipMaker, type Tier } from "./exportEncoder";
import { SEGMENT_MAKERS } from "./exportSegments";
import { keyframeInterval, segmentKeyframeArgs } from "./keyframeGrid";

/** The AMD chip's IDR period in its transcoding usage, as measured on an AMD laptop's chip (18 Dec 2026) and as AMD documents it. */
const CHIP_GRID = 240;

const TIER_SET: Record<Tier, true> = { high: true, medium: true, low: true };
const TIERS = Object.keys(TIER_SET) as Tier[];

/** An encode as render.ts builds one: its inputs, the chip's video options, then the output's. */
function command(
  maker: ChipMaker,
  tier: Tier = "medium",
  extra: readonly string[] = [],
  fps = 30,
): string[] {
  const chip = chipVideoArgs(maker, tier);
  return [
    "-y",
    "-i", "clip.mp4",
    "-i", "watermark.png",
    "-/filter_complex", "seg0_graph.ffgraph",
    "-map", "[vout]",
    "-c:v", chip.codec, "-pix_fmt", chip.pixFmt, "-r", String(fps),
    ...chip.rate,
    ...extra,
    "-an", "-frames:v", "1125", "-t", "37.500000000",
    "-f", "mp4", "seg0.nut",
  ]; // prettier-ignore
}

const AMD = command("amd");

/** The frames of a segment `length` frames long that its options force an IDR on (none when it has no options). */
function forced(options: readonly string[] | null, length: number): number[] {
  if (options === null) return [];
  const at = options.indexOf("-force_key_frames");
  expect(at, options.join(" ")).toBeGreaterThanOrEqual(0);
  const value = options[at + 1];
  expect(value.startsWith("expr:"), value).toBe(true);
  const expression = parseAvExpr(value.slice("expr:".length));
  return Array.from({ length }, (_, n) => n).filter((n) => expression.eval({ n }) !== 0);
}

/** The chip's key frames in one encode `length` frames long, as measured: its first frame, every frame forced as an IDR, and a frame
 *  `CHIP_GRID` after the last key frame, the chip counting its period again from each one. */
function chipKeys(force: readonly number[], length: number): number[] {
  const forcedSet = new Set(force);
  const keys: number[] = [];
  let last = -Infinity;
  for (let n = 0; n < length; n++)
    if (n === 0 || forcedSet.has(n) || n - last === CHIP_GRID) {
      keys.push(n);
      last = n;
    }
  return keys;
}

describe("a segment's encode keeps the one-piece file's key frame grid", () => {
  it("forces an IDR on exactly the frames of the one-piece grid the segment holds, wherever it starts and whatever its rate", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 2_000 }),
        fc.constantFrom(4, 24, 25, 30, 50, 60, 120),
        fc.constantFrom(...TIERS),
        (first, length, fps, tier) => {
          const options = segmentKeyframeArgs(
            command("amd", tier, [], fps),
            command("amd", tier, [], fps),
            first,
          );
          expect(options).not.toBeNull();
          const expected = Array.from({ length }, (_, n) => n).filter(
            (n) => (first + n) % CHIP_GRID === 0,
          );
          expect(forced(options, length)).toEqual(expected);
          // Forced as IDR pictures: an I picture the chip is only told to make is not a key frame, and the chip keeps its own count.
          expect(options!.slice(options!.indexOf("-force_key_frames") + 2)).toEqual([
            "-forced_idr",
            "1",
          ]);
          // The grid is counted in frames: the same options at every rate.
          expect(segmentKeyframeArgs(command("amd", tier), command("amd", tier), first)).toEqual(
            options,
          );
        },
      ),
    );
  });

  it("joined, the segments keep every key frame of the one-piece file and add none but their own first frames", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 8_000 }), { maxLength: 12 }),
        fc.integer({ min: 1, max: 3_000 }),
        (cuts, tail) => {
          const starts = [0, ...[...cuts].sort((a, b) => a - b)];
          const total = starts[starts.length - 1] + tail;
          const ends = [...starts.slice(1), total];
          const onePiece = chipKeys([], total);
          const joined = starts.flatMap((start, index) => {
            const length = ends[index] - start;
            const options = segmentKeyframeArgs(AMD, AMD, start);
            return chipKeys(forced(options, length), length).map((n) => start + n);
          });
          expect(onePiece).toEqual(
            Array.from({ length: Math.ceil(total / CHIP_GRID) }, (_, k) => k * CHIP_GRID),
          );
          const joinedSet = new Set(joined);
          expect(onePiece.filter((key) => !joinedSet.has(key))).toEqual([]);
          const allowed = new Set([...onePiece, ...starts]);
          expect(joined.filter((key) => !allowed.has(key))).toEqual([]);
        },
      ),
    );
  });

  it("the segments left alone (0.32.0) miss a one-piece key frame wherever a segment holds a grid frame off its own count", () => {
    // The model the property above leans on, checked against the case the door test failed: 16 parts of 1125 frames.
    const starts = Array.from({ length: 16 }, (_, index) => index * 1125);
    const alone = starts.flatMap((start) => chipKeys([], 1125).map((n) => start + n));
    const kept = new Set(
      starts.flatMap((start) =>
        chipKeys(forced(segmentKeyframeArgs(AMD, AMD, start), 1125), 1125).map((n) => start + n),
      ),
    );
    const onePiece = chipKeys([], 16 * 1125);
    expect(onePiece.filter((key) => !alone.includes(key))).toContain(1200);
    expect(onePiece.filter((key) => !kept.has(key))).toEqual([]);
  });

  it("knows the grid of every maker whose chip encodes segments, at every tier", () => {
    for (const maker of SEGMENT_MAKERS)
      for (const tier of TIERS)
        expect(
          segmentKeyframeArgs(command(maker, tier), command(maker, tier), 1125),
          `${maker} ${tier}`,
        ).not.toBeNull();
  });

  it("knows the grid of a part ffmpeg draws from its graph alone, with no input (a black gap with no watermark, review of #236)", () => {
    const noInput = AMD.filter((arg, at) => arg !== "-i" && AMD[at - 1] !== "-i");
    expect(noInput).not.toContain("-i");
    for (const first of [0, 1800, 2700])
      expect(segmentKeyframeArgs(AMD, noInput, first), String(first)).toEqual(
        segmentKeyframeArgs(AMD, AMD, first),
      );
    expect(segmentKeyframeArgs(noInput, noInput, 1800)).toEqual(
      segmentKeyframeArgs(AMD, AMD, 1800),
    );
  });

  it("reads the options of the output alone: any other option and value leaves the grid, one that could set the encoder, its usage or its key frames another way unknown", () => {
    const harmless = fc.constantFrom(
      ["-threads:v", "4"],
      ["-c:a", "aac"],
      ["-map", "[aout]"],
      ["-metadata", "comment=-g 1"],
      ["-frames:v", "900"],
      ["-movflags", "+faststart"],
      ["-tag:v", "avc1"],
      ["-qp_i", "-1"],
    );
    const names = [
      ...["g", "keyint_min", "sc_threshold", "force_key_frames", "forced_idr", "forced-idr"],
      ...["intra_refresh_mb", "preanalysis", "pa_scene_change_detection_enable", "frame_skipping"],
      ...["c", "codec", "vcodec", "usage"],
    ];
    const risky = fc
      .tuple(
        fc.constantFrom(...names),
        fc.constantFrom(null, "v", "V", "0", "v:0"),
        fc.boolean(),
        fc.constantFrom("libx264", "h264_amf", "lowlatency", "transcoding", "240", "1"),
      )
      .map(([name, stream, file, value]) => [
        `-${file ? "/" : ""}${name}${stream === null ? "" : `:${stream}`}`,
        value,
      ]);
    // The places an option can stand in the output's options: before any of them, and before its file.
    const places = (args: readonly string[], from: number): number[] =>
      args
        .flatMap((arg, at) => (at >= from && /^-[/A-Za-z]/.test(arg) ? [at] : []))
        .concat(args.length - 1);
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.nat(),
        harmless,
        risky,
        fc.integer({ min: 0, max: 5_000_000 }),
        (inputs, pick, safe, unsafe, first) => {
          const base = inputs ? AMD : AMD.filter((arg, at) => arg !== "-i" && AMD[at - 1] !== "-i");
          const at = places(base, inputs ? base.lastIndexOf("-i") + 2 : 0);
          const place = at[pick % at.length];
          const insert = (option: readonly string[]) => [
            ...base.slice(0, place),
            ...option,
            ...base.slice(place),
          ];
          const expected = segmentKeyframeArgs(AMD, AMD, first);
          expect(segmentKeyframeArgs(AMD, insert(safe), first), safe.join(" ")).toEqual(expected);
          expect(segmentKeyframeArgs(AMD, insert(unsafe), first), unsafe.join(" ")).toBeNull();
          expect(segmentKeyframeArgs(insert(unsafe), AMD, first), unsafe.join(" ")).toBeNull();
        },
      ),
    );
  });
});

describe("a command whose grid is not known gets no options, so the export keeps its one-piece plan", () => {
  it("another maker's chip, the processor, or a one-piece file and a segment made by different encoders", () => {
    for (const maker of CHIP_MAKERS.filter((one) => one !== "amd"))
      expect(segmentKeyframeArgs(command(maker), command(maker), 1125), maker).toBeNull();
    const x264 = AMD.map((arg) => (arg === "h264_amf" ? "libx264" : arg));
    expect(segmentKeyframeArgs(x264, x264, 1125)).toBeNull();
    expect(segmentKeyframeArgs(x264, AMD, 1125)).toBeNull();
    expect(segmentKeyframeArgs(AMD, x264, 1125)).toBeNull();
    expect(segmentKeyframeArgs(AMD, command("nvidia"), 1125)).toBeNull();
  });

  it("a usage whose period was not measured, or none", () => {
    const usage = (value: string) => AMD.map((arg, at) => (AMD[at - 1] === "-usage" ? value : arg));
    for (const value of ["lowlatency", "ultralowlatency", "webcam", "highquality", "hqll"])
      expect(segmentKeyframeArgs(usage(value), usage(value), 1125), value).toBeNull();
    const without = [...AMD];
    without.splice(without.indexOf("-usage"), 2);
    expect(segmentKeyframeArgs(without, without, 1125)).toBeNull();
    expect(segmentKeyframeArgs(AMD, usage("lowlatency"), 1125)).toBeNull();
    // The last usage given is the one the encoder takes.
    const twice = command("amd", "medium", ["-usage", "lowlatency"]);
    expect(segmentKeyframeArgs(twice, twice, 1125)).toBeNull();
  });

  it("a command that sets or moves key frames itself, in either command", () => {
    const settings = [
      ["-g", "240"],
      ["-g:v", "120"],
      ["-keyint_min", "240"],
      ["-sc_threshold", "0"],
      ["-force_key_frames", "expr:gte(t,n_forced*8)"],
      ["-forced_idr", "1"],
      ["-forced-idr", "1"],
      ["-intra_refresh_mb", "10"],
      ["-preanalysis", "1"],
      ["-pa_scene_change_detection_enable", "1"],
    ];
    for (const setting of settings) {
      const moved = command("amd", "medium", setting);
      expect(segmentKeyframeArgs(moved, moved, 1125), setting.join(" ")).toBeNull();
      expect(segmentKeyframeArgs(AMD, moved, 1125), setting.join(" ")).toBeNull();
      expect(segmentKeyframeArgs(moved, AMD, 1125), setting.join(" ")).toBeNull();
    }
  });

  it("a video codec or a usage named another way: for any stream, under another name, read from a file, or twice", () => {
    const overrides = [
      ["-vcodec", "libx264"],
      ["-codec:v", "libx264"],
      ["-c:v:0", "libx264"],
      ["-c:V", "libx264"],
      ["-c:0", "libx264"],
      ["-c", "libx264"],
      ["-codec", "libx264"],
      ["-codec:0", "libx264"],
      ["-/c:v", "codec.txt"],
      ["-c:v", "h264_amf"],
      ["-usage:v", "lowlatency"],
      ["-usage:0", "lowlatency"],
      ["-usage:v", "transcoding"],
      ["-/usage", "usage.txt"],
      ["-usage", "transcoding"],
      ["-/force_key_frames", "keys.txt"],
      ["-force_key_frames:v", "expr:gte(t,n_forced*8)"],
      ["-forced_idr:v:0", "1"],
      ["-frame_skipping", "1"],
    ];
    for (const override of overrides) {
      const other = command("amd", "medium", override);
      expect(segmentKeyframeArgs(other, other, 1125), override.join(" ")).toBeNull();
      expect(segmentKeyframeArgs(AMD, other, 1125), override.join(" ")).toBeNull();
    }
  });

  it("a first frame that is not a whole number of frames from the export's start", () => {
    for (const first of [-1, -240, 0.5, 1125.25, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(segmentKeyframeArgs(AMD, AMD, first), String(first)).toBeNull();
    expect(segmentKeyframeArgs(AMD, AMD, 0)).not.toBeNull();
    expect(segmentKeyframeArgs(AMD, AMD, Number.MAX_SAFE_INTEGER)).not.toBeNull();
  });

  it("reads only the options of the output, after the last input", () => {
    // Options before an input are that input's: a `-g` there moves nothing the chip makes.
    const before = ["-g", "240", ...AMD];
    expect(segmentKeyframeArgs(before, before, 1125)).not.toBeNull();
  });
});

describe("a maker not measured yet (art-daddy/backlog#603): its grid is unknown until its interval is filled in, and is then its own", () => {
  const IDR = { nvidia: ["-forced-idr", "1"], intel: ["-forced_idr", "1"] } as const;

  it("whatever the interval, its segments force an IDR on exactly the grid's frames, in its own encoder's words, and AMD's grid stays AMD's", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"nvidia" | "intel">("nvidia", "intel"),
        fc.constantFrom(...TIERS),
        fc.integer({ min: 1, max: 1_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 2_000 }),
        (maker, tier, interval, first, length) => {
          const encode = command(maker, tier);
          expect(segmentKeyframeArgs(encode, encode, first)).toBeNull();
          const undo = asIfMeasured(maker, interval);
          try {
            expect(keyframeInterval(encode)).toBe(interval);
            const options = segmentKeyframeArgs(encode, encode, first)!;
            expect(forced(options, length)).toEqual(
              Array.from({ length }, (_, n) => n).filter((n) => (first + n) % interval === 0),
            );
            expect(options.slice(options.indexOf("-force_key_frames") + 2)).toEqual(IDR[maker]);
            expect(keyframeInterval(AMD)).toBe(CHIP_GRID);
          } finally {
            undo();
          }
          expect(segmentKeyframeArgs(encode, encode, first)).toBeNull();
        },
      ),
    );
  });

  it("filled in, a command that names a usage or sets or moves its key frames in its encoder's own words is still unknown", () => {
    const settings = [
      ["-g", "250"],
      ["-usage", "transcoding"],
      ["-no-scenecut", "1"],
      ["-rc-lookahead", "20"],
      ["-intra-refresh", "1"],
      ["-single-slice-intra-refresh", "1"],
      ["-strict_gop", "1"],
      ["-idr_interval", "0"],
      ["-adaptive_i", "1"],
      ["-look_ahead", "1"],
      ["-look_ahead_depth", "40"],
      ["-int_ref_type", "1"],
    ];
    for (const maker of ["nvidia", "intel"] as const) {
      const undo = asIfMeasured(maker, 250);
      try {
        const encode = command(maker);
        expect(segmentKeyframeArgs(encode, encode, 1125), maker).not.toBeNull();
        for (const setting of settings) {
          const moved = command(maker, "medium", setting);
          const what = `${maker} ${setting.join(" ")}`;
          expect(segmentKeyframeArgs(moved, moved, 1125), what).toBeNull();
          expect(segmentKeyframeArgs(encode, moved, 1125), what).toBeNull();
          expect(segmentKeyframeArgs(moved, encode, 1125), what).toBeNull();
        }
      } finally {
        undo();
      }
    }
  });

  it("nothing is filled in by an interval that is no whole number of frames, nor for an encoder with no rule here", () => {
    const encode = command("nvidia");
    for (const interval of [0, -1, 1.5, Number.NaN, Infinity]) {
      expect(() => asIfMeasured("nvidia", interval), String(interval)).toThrow(/whole number/);
      expect(keyframeInterval(encode), String(interval)).toBeNull();
    }
    expect(() => asIfMeasured("apple", 250)).toThrow(/h264_videotoolbox/);
    expect(SEGMENT_MAKERS).toEqual(["amd"]);
  });
});

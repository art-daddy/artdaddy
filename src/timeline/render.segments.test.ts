// Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3): the plan a long export the AMD chip encodes gets, and since
// art-daddy/backlog#606 one the processor's x264 encodes on a PC with 16 logical processors, against today's streamed plan of the same export.
// The rules held here are the ones the owner's choice A keeps: the segments are today's parts, each drawn by its producer's own graph and
// finished by the streamed final's own chain; the chip's key frames are forced onto the streamed final's key frame grid, and its segments cut
// on that grid only where moving a join cannot change a picture (art-daddy/backlog#831, review of #236 round 2) by the colour read from the
// files during the export's own preparation (round 3), while x264's keep today's parts and their own key frames; the sound is today's command;
// the delivered file's frames, length and sound are the streamed final's; and every export outside the rule and a frugal build are today's
// plans. The frames themselves are compared on real ffmpeg in exportSegments.smoke.e2e.ts; the whole table of exports in the guard.
import { afterEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, exportFlag } from "../api/exportFlags";
import { parseAvExpr } from "../test/avExpr";
import type { CommandRunner } from "../tools/command";
import {
  DECODED_FRAME_FIELD,
  __resetDecodedFrames,
  noteDecodedFrames,
  parseFrameProbe,
} from "./decodedFrames";
import {
  DECODER_SHARE,
  FFMPEG_AUTO_THREADS,
  FRAMES_PER_THREAD,
  frameFactsOf,
  type DecodedFrameFacts,
} from "./decoderBudget";
import type { ChipMaker } from "./exportEncoder";
import { deliveredPicture, dialogCalibrationEngine } from "./exportOptions";
import { GIB, ceilingBytes } from "./exportPlan";
import { SEGMENTS_AT_ONCE } from "./exportSegments";
import type { Timeline } from "./model";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  calibrationEngineOf,
  ladderOf,
  rebuildAtRung,
  rebuildFrugal,
  rebuildOnProcessor,
  rebuildSwitchedOff,
  rebuildWithin,
  spendsExtraMemory,
  type RenderPlan,
} from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const VERTICAL = { width: 1080, height: 1920, fps: 30 };

/** `count` cuts of `each` seconds one after another on one track, from four sources, with music under them: the research's L10, shorter. */
function cuts(count: number, each: number, canvas = VERTICAL): Timeline {
  return {
    canvas,
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: Array.from({ length: count }, (_, index) => ({
          id: `cut${index}`,
          kind: "video",
          media_ref: `/clips/source${index % 4}.mp4`,
          source_in: 10 + index,
          source_out: 10 + index + each,
          timeline_in: index * each,
          timeline_out: (index + 1) * each,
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
            source_out: count * each,
            timeline_in: 0,
            timeline_out: count * each,
          },
        ],
      },
    ],
  } as Any as Timeline;
}

/** `count` clips of `seconds` each from sources of their own, one after the other, with no sound: the review of #236 round 2's projects of
 *  looks across a part's end. */
function inRow(
  count: number,
  seconds: number,
  canvas: { width: number; height: number; fps: number },
): Timeline {
  return {
    canvas,
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: Array.from({ length: count }, (_, index) => ({
          id: `look${index}`,
          kind: "video",
          media_ref: `/clips/look${index}.mp4`,
          source_in: 0,
          source_out: seconds,
          timeline_in: index * seconds,
          timeline_out: (index + 1) * seconds,
        })),
      },
    ],
  } as Any as Timeline;
}

/** Two clips of `seconds` each from two sources, one after the other, with no sound: the chip smoke's projects of two looks across a part's end
 *  (chipOnePass.smoke.e2e.ts `twoLooks`, two 31-second clips at one frame a second on a 4K canvas). */
const twoClips = (seconds: number, canvas: { width: number; height: number; fps: number }) =>
  inRow(2, seconds, canvas);

/** What the shipped ffprobe says of the chip smoke's looks (chipOnePass.smoke.e2e.ts `LOOKS`), as the export's probe asks it
 *  (decodedFrames.ts `readDecodedFrame`): BT.709 in standard range, BT.709 in full range, and 10-bit BT.2020 with PQ. */
const PROBED = {
  "bt709-tv": {
    pix_fmt: "yuv420p",
    color_range: "tv",
    color_space: "bt709",
    color_transfer: "bt709",
    color_primaries: "bt709",
    chroma_location: "left",
  },
  "bt709-pc": {
    pix_fmt: "yuvj420p",
    color_range: "pc",
    color_space: "bt709",
    color_transfer: "bt709",
    color_primaries: "bt709",
    chroma_location: "left",
  },
  hdr10: {
    pix_fmt: "yuv420p10le",
    color_range: "tv",
    color_space: "bt2020nc",
    color_transfer: "smpte2084",
    color_primaries: "bt2020",
    chroma_location: "left",
  },
} as const;
type Look = keyof typeof PROBED | Record<string, unknown> | null;

/** A copy of `timeline` whose video clips' sources the export's probe read, in turn, as `looks` says (null: not read, as a probe past its
 *  deadline leaves a clip), the way an export's load keeps them on its copy (render.ts `loadForRender`). */
function seen(timeline: Timeline, ...looks: Look[]): Timeline {
  const copy = structuredClone(timeline) as Any;
  let index = 0;
  for (const track of copy.tracks)
    for (const clip of track.clips) {
      if (clip.kind !== "video") continue;
      const look = looks[index++ % looks.length];
      if (look === null) continue;
      const stream = typeof look === "string" ? PROBED[look] : look;
      clip[DECODED_FRAME_FIELD] = parseFrameProbe(
        JSON.stringify({ streams: [{ width: 3840, height: 2160, ...stream }] }),
      );
    }
  return copy as Timeline;
}

/** 80 s of one clip, then `each` seconds of each of 40 clips from 80 s on, then 2 s of one clip, at 30 frames a second: the 40 clips are more
 *  sources than one producer reads, so the streamed engine cuts that part again. Of a fifth of a second they fill the 240 frames from 80 s on,
 *  one cell of the key frame grid; of two fifths, two cells. */
function cluster(each: number): Timeline {
  return {
    canvas: { width: 320, height: 180, fps: 30 },
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: [
          { media: 0, from: 0, to: 80 },
          ...Array.from({ length: 40 }, (_, index) => ({
            media: index % 4,
            from: 80 + index * each,
            to: 80 + (index + 1) * each,
          })),
          { media: 1, from: 80 + 40 * each, to: 82 + 40 * each },
        ].map(({ media, from, to }, index) => ({
          id: `clip${index}`,
          kind: "video",
          media_ref: `/clips/source${media}.mp4`,
          source_in: 10,
          source_out: 10 + to - from,
          timeline_in: from,
          timeline_out: to,
        })),
      },
    ],
  } as Any as Timeline;
}

/** `count` cuts of one second from four sources, one after the other from `start` seconds on, with nothing before them and no sound: the
 *  export of the review of #236 whose first part ffmpeg draws from its graph alone, a black gap with no input. */
function afterGap(
  count: number,
  start: number,
  canvas: { width: number; height: number; fps: number },
): Timeline {
  return {
    canvas,
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: Array.from({ length: count }, (_, index) => ({
          id: `cut${index}`,
          kind: "video",
          media_ref: `/clips/source${index % 4}.mp4`,
          source_in: 10 + index,
          source_out: 11 + index,
          timeline_in: start + index,
          timeline_out: start + index + 1,
        })),
      },
    ],
  } as Any as Timeline;
}

const BRAND = {
  watermark: "/brand/watermark.png",
  endcard: "/brand/endcard.mp4",
  endcardDuration: 2,
};
/** A deliverable from the Export dialog on a PC whose AMD chip passed its test: Automatic, Fast on the chip, the lean paths, branded. */
const DELIVERABLE = {
  engine: "auto",
  mode: "fast",
  chip: "amd",
  quality: "medium",
  lean: { zoom: true, fades: true, dip: true, stills: true, grade: true, decoders: true },
  branding: BRAND,
} as const;
/** 40 cuts of 2 s: 41 sources stream it, and 80 s of frames are two parts of 1,200. */
const LONG = cuts(40, 2);
/** The review of #236's export: 320 by 180 at 30 frames a second, 40 one-second cuts from 80 s to 120 s. */
const GAP = afterGap(40, 80, { width: 320, height: 180, fps: 30 });
/** Its deliverable with no watermark: with the end card, and with no branding at all. */
const UNMARKED: Array<[string, Any]> = [
  [
    "the end card, no watermark",
    {
      ...DELIVERABLE,
      branding: { endcard: BRAND.endcard, endcardDuration: BRAND.endcardDuration },
    },
  ],
  ["no branding", { ...DELIVERABLE, branding: undefined }],
];

/** What the async boundary of a deliverable reads again before the joins of its segments may move (render.ts `joinsMayMove`, decodedFrames.ts
 *  `readFramesNow`), for files unchanged since the export's load: the frame and colour the load kept on each source's first clip. */
function freshlyRead(timeline: Timeline): Map<string, DecodedFrameFacts> {
  const read = new Map<string, DecodedFrameFacts>();
  for (const track of timeline.tracks ?? [])
    for (const clip of (track.clips ?? []) as Any[]) {
      const facts = frameFactsOf(clip[DECODED_FRAME_FIELD]);
      if (facts && typeof clip.media_ref === "string" && !read.has(clip.media_ref))
        read.set(clip.media_ref, facts);
    }
  return read;
}

/** A deliverable's plan as its export builds it once the files are read again (`freshlyRead`), unless `options.lean` says what was read. */
const build = (timeline: Timeline, options: Any = DELIVERABLE): RenderPlan =>
  buildRenderCommand(
    timeline,
    "C:/out/film.partial",
    typeof options.lean === "object" &&
      options.lean !== null &&
      !options.lean.plain &&
      !("colour" in options.lean)
      ? { ...options, lean: { ...options.lean, colour: freshlyRead(timeline) } }
      : options,
  );
const streamedOf = (timeline: Timeline, options: Any = DELIVERABLE): RenderPlan =>
  build(timeline, { ...options, segments: false });

/** The review of #236 round 2's deliverable: its 4K projects delivered at 480p, with no branding. */
const WITNESS = { ...DELIVERABLE, resolution: "480p", branding: undefined };
/** The frames of each of the streamed plan's parts: today's parts, where the old cut cuts the segments. */
function todaysParts(timeline: Timeline, options: Any = DELIVERABLE): number[] {
  const streamed = streamedOf(timeline, options);
  return streamed.steps!.map((step) => Math.round(step.duration * streamed.output.fps));
}
/** The key frames each segment of a plan forces (keyframeGrid.ts `segmentKeyframeArgs`). */
const forcedKeys = (plan: RenderPlan): string[] =>
  plan
    .steps!.filter((step) => step.role === "segment")
    .map((step) => step.args[step.args.indexOf("-force_key_frames") + 1]);
/** The keys forced on the 240-frame grid by segments of these frames. */
const onTheGrid = (frames: number[]): string[] => {
  let start = 0;
  return frames.map((length) => {
    const key = `expr:eq(mod(n+${start % 240},240),0)`;
    start += length;
    return key;
  });
};

/** A staged command's filter graph: the file it reads it from (`-/filter_complex <name>`), else its inline graph. */
function graphOf(plan: RenderPlan, args: string[]): string {
  const file = args.indexOf("-/filter_complex");
  if (file >= 0) return plan.assFiles.find((one) => one.name === args[file + 1])!.content;
  return args[args.indexOf("-filter_complex") + 1];
}

/** The inputs of a command, each with the options before it. */
function inputsOf(args: string[]): string[][] {
  const out: string[][] = [];
  let start = 0;
  args.forEach((arg, index) => {
    if (arg !== "-i") return;
    out.push(args.slice(start, index + 2).filter((one) => !one.startsWith("-y")));
    start = index + 2;
  });
  return out;
}

/** The file names a command's graph names for its own files, the same for a part and the segment drawn over the same frames. */
const unprefixed = (text: string): string => text.replace(/\b(part|seg)(\d+)_/g, "K$2_");

const BOUNDARY =
  "scale=out_range=tv,format=yuv420p,setparams=range=tv:colorspace=unknown:color_primaries=unknown:color_trc=unknown:chroma_location=unspecified[intermediate]";

/** The same deliverable where the processor makes the file (no chip passed its test, or the Graphics chip set to Off): Quality, x264 at the
 *  normal setting on the streamed engine's four threads, on a PC with 16 logical processors (art-daddy/backlog#606). */
const DELIVERABLE_X264 = {
  ...DELIVERABLE,
  mode: "quality",
  chip: undefined,
  processors: 16,
} as const;

/** The encoders whose long exports are drawn in segments, each with the id its runs are kept under and the codec its segments are encoded with. */
const MADE_BY: Array<[string, Any, { encoder: string; codec: string }]> = [
  ["the AMD chip", DELIVERABLE, { encoder: "chip-amd", codec: "h264_amf" }],
  [
    "the processor of a PC with 16 logical processors",
    DELIVERABLE_X264,
    { encoder: "x264-crf-threads4", codec: "libx264" },
  ],
];

/** A command's video encoder and what it is told: from `-c:v` up to the sound's codec, or `-an` where it has none. */
function videoEncodeOf(args: string[]): string[] {
  const from = args.indexOf("-c:v");
  const to = args.findIndex((arg, index) => index > from && (arg === "-c:a" || arg === "-an"));
  return args.slice(from, to);
}

describe.each(MADE_BY)(
  "a long export %s encodes is drawn in segments",
  (_who, deliverable, made) => {
    it("cuts it at today's parts, a step of sound and one step per part, joined last, and says so on the plan", () => {
      const plan = build(LONG, deliverable);
      const streamed = streamedOf(LONG, deliverable);
      expect(streamed.transport).toBe("partition-pipes-v1");
      expect(streamed.steps?.length).toBe(2);
      expect(plan.transport).toBeUndefined();
      expect(plan.selection).toEqual({ ...streamed.selection, backend: "file-sequence-v1" });
      expect(plan.encoder).toBe(made.encoder);
      expect(streamed.encoder).toBe(made.encoder);
      expect(plan.steps?.map((step) => step.role)).toEqual(["audio", "segment", "segment"]);
      expect(plan.segments).toEqual({ count: 2, frames: [1200, 1200] });
      expect(plan.lean?.segmented).toBe(true);
      // Each part's frames are the segment's: the producers' own lengths.
      expect(streamed.steps?.map((step) => Math.round(step.duration * 30))).toEqual(
        plan.segments?.frames,
      );
    });

    it("delivers the streamed final's file: the same picture size, rate, length, frames and sound", () => {
      const plan = build(LONG, deliverable);
      const streamed = streamedOf(LONG, deliverable);
      expect(plan.segments?.count, "drawn in segments").toBe(2);
      for (const key of [
        "output",
        "duration",
        "audioExpected",
        "audioMustSpanVideo",
        "frame",
        "contractVersion",
        "sources",
        "dependencies",
        "stillImages",
        "warnings",
      ] as const)
        expect(plan[key], key).toEqual(streamed[key]);
      const framesOf = (args: string[]) => args[args.indexOf("-frames:v") + 1];
      const lengthOf = (args: string[]) => args[args.lastIndexOf("-t") + 1];
      expect(framesOf(plan.args)).toBe(framesOf(streamed.args));
      expect(lengthOf(plan.args)).toBe(lengthOf(streamed.args));
      expect(plan.args.slice(-3)).toEqual(["-f", "mp4", "C:/out/film.partial"]);
    });

    it("makes the sound with today's command, and finishes it with the streamed final's own chain", () => {
      const plan = build(LONG, deliverable);
      const streamed = streamedOf(LONG, deliverable);
      expect(plan.steps?.[0].args).toEqual(streamed.audio?.args);
      const graph = (name: string, of: RenderPlan) =>
        of.assFiles.find((one) => one.name === name)?.content;
      expect(graph("audio_graph.ffgraph", plan)).toBe(graph("audio_graph.ffgraph", streamed));
      // The final's sound: the same chains, in the same order, as the streamed final's (which also draws the picture).
      const sound = (text: string) =>
        text.split(";").filter((chain) => /\[a\w*\]$|asetpts|apad/.test(chain));
      expect(sound(plan.filterComplex)).toEqual(sound(graphOf(streamed, streamed.args)));
      expect(plan.args).toContain("audio.nut");
      expect(plan.args[plan.args.indexOf("-c:a") + 1]).toBe("aac");
    });

    it("copies the segments' video as their encoder made it, in order, each at its own frames over the rate", () => {
      const plan = build(LONG, deliverable);
      expect(plan.args[plan.args.indexOf("-c:v") + 1]).toBe("copy");
      expect(plan.args).toEqual(
        expect.arrayContaining(["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"]),
      );
      expect(plan.args).not.toContain(made.codec);
      const list = plan.assFiles.find((one) => one.name === "segments.ffconcat")?.content;
      expect(list).toBe(
        "ffconcat version 1.0\nfile 'seg0.nut'\nduration 40.000000\nfile 'seg1.nut'\nduration 40.000000\n",
      );
    });

    it("starts each of an hour's segments, as ffmpeg reads the plan's list, within half a microsecond of its first frame's time", () => {
      // An hour at 30 is cut as the research's LONG is, into 64 parts of 1,687 and 1,688 frames. The concat demuxer keeps whole microseconds
      // of each duration (av_parse_time drops the further digits) and starts each segment at their sum: with the lengths written to nine
      // places LONG's join drifted a tick of its time base by segment 17 (review of #170, P4).
      const plan = build(cuts(60, 60), deliverable);
      const frames = plan.segments!.frames;
      expect(frames).toHaveLength(64);
      const list = plan.assFiles.find((one) => one.name === "segments.ffconcat")!.content;
      const durations = [...list.matchAll(/^duration (\d+)(?:\.(\d+))?$/gm)].map(
        ([, whole, fraction = ""]) =>
          Number(whole) * 1_000_000 + Number(fraction.slice(0, 6).padEnd(6, "0")),
      );
      expect(durations).toHaveLength(64);
      const off: number[] = [];
      let start = 0;
      let frame = 0;
      for (let index = 0; index <= durations.length; index++) {
        if (Math.abs(start * 30 - frame * 1_000_000) * 2 > 30) off.push(index);
        start += durations[index] ?? 0;
        frame += frames[index] ?? 0;
      }
      expect(off, "the segments (and the end, 64) off their first frame's time").toEqual([]);
    });

    it("draws each segment with its producer's own graph and inputs, then finishes it with the final's chain and encodes it with the final's encoder", () => {
      const plan = build(LONG, deliverable);
      const streamed = streamedOf(LONG, deliverable);
      const segments = plan.steps!.filter((step) => step.role === "segment");
      expect(segments, "one segment for each of the streamed engine's parts").toHaveLength(
        streamed.steps!.length,
      );
      for (const [index, segment] of segments.entries()) {
        const producer = streamed.steps![index];
        const drawn = unprefixed(graphOf(streamed, producer.args)).split(";");
        const ours = unprefixed(graphOf(plan, segment.args)).split(";");
        // The producer's last chain puts its picture in standard range for the lossless intermediate; the segment's drops the tags the
        // intermediate drops (the step the one pass on the chip takes) and goes on as the final does.
        const last = drawn[drawn.length - 1];
        expect(last).toMatch(/scale=out_range=tv,format=yuv420p\[tv\]$/);
        expect(ours.slice(0, drawn.length - 1), `segment ${index}`).toEqual(drawn.slice(0, -1));
        expect(ours[drawn.length - 1]).toBe(
          last.replace("scale=out_range=tv,format=yuv420p[tv]", BOUNDARY),
        );
        // The same inputs with the same options, then the brand's.
        const producerInputs = inputsOf(producer.args).map((one) => unprefixed(one.join(" ")));
        const segmentInputs = inputsOf(segment.args).map((one) => unprefixed(one.join(" ")));
        expect(segmentInputs.slice(0, producerInputs.length)).toEqual(producerInputs);
        const brand = segmentInputs.slice(producerInputs.length).join(" ");
        expect(brand).toContain(BRAND.watermark);
        expect(brand.includes(BRAND.endcard), `segment ${index}`).toBe(
          index === segments.length - 1,
        );
        expect(segment.args[segment.args.indexOf("-c:v") + 1]).toBe(made.codec);
        // The streamed final's own encoder, told exactly what the final is told: the same codec, picture format, rate, threads and quality.
        expect(videoEncodeOf(segment.args), `segment ${index}`).toEqual(
          videoEncodeOf(streamed.args),
        );
        expect(segment.args.slice(-3)).toEqual(["-f", "nut", `seg${index}.nut`]);
        expect(segment.args).toContain("-an");
      }
    });

    it("segments a section of a long project over the section's own frames", () => {
      const plan = build(LONG, { ...deliverable, range: { from: 300, to: 2400 } });
      const streamed = streamedOf(LONG, { ...deliverable, range: { from: 300, to: 2400 } });
      expect(plan.segments?.frames.reduce((sum, frames) => sum + frames, 0)).toBe(2100);
      expect(plan.duration).toBe(streamed.duration);
      expect(plan.output).toEqual(streamed.output);
    });
  },
);

describe("a long export the AMD chip encodes is cut on the streamed final's key frame grid where its clips are read alike, and x264's keep their own key frames (art-daddy/backlog#831, art-daddy/backlog#606)", () => {
  it("starts each of an hour's segments cut on the grid, as ffmpeg reads the plan's list, within half a microsecond of its first frame's time", () => {
    // An hour of clips read alike is cut on the key frame grid of 240 frames into parts of at most a minute: at 30 frames a second 66 parts of
    // 960 and 1,680 frames, at 18 frames a second 78 of 480, 720 and 960, whose lengths (26.666... s) are no whole number of microseconds. The
    // concat demuxer keeps whole microseconds of each duration (av_parse_time drops the further digits) and starts each segment at their sum:
    // with the lengths written to nine places LONG's join drifted a tick of its time base by segment 17 (review of #170, P4).
    for (const [fps, count] of [
      [30, 66],
      [18, 78],
    ]) {
      const plan = build(seen(cuts(60, 60, { ...VERTICAL, fps }), "bt709-tv"));
      const frames = plan.segments!.frames;
      expect(frames, `${fps}`).toHaveLength(count);
      const list = plan.assFiles.find((one) => one.name === "segments.ffconcat")!.content;
      const durations = [...list.matchAll(/^duration (\d+)(?:\.(\d+))?$/gm)].map(
        ([, whole, fraction = ""]) =>
          Number(whole) * 1_000_000 + Number(fraction.slice(0, 6).padEnd(6, "0")),
      );
      expect(durations, `${fps}`).toHaveLength(count);
      const off: number[] = [];
      let start = 0;
      let frame = 0;
      for (let index = 0; index <= durations.length; index++) {
        if (Math.abs(start * fps - frame * 1_000_000) * 2 > fps) off.push(index);
        start += durations[index] ?? 0;
        frame += frames[index] ?? 0;
      }
      expect(off, `${fps}: the segments (and the end) off their first frame's time`).toEqual([]);
    }
  });

  it("cuts every segment of an export whose clips are read alike on the streamed final's key frame grid and forces its key frames onto it, so the segments joined have exactly its key frames (#831)", () => {
    // The AMD chip's IDR period in its transcoding usage, counted from the streamed final's first frame (keyframeGrid.ts).
    const grid = 240;
    const exports: Array<[string, Timeline, Any]> = [
      ["LONG at 30", LONG, DELIVERABLE],
      ["a section of LONG", LONG, { ...DELIVERABLE, range: { from: 300, to: 2400 } }],
      ["40 cuts at 25", cuts(40, 2, { ...VERTICAL, fps: 25 }), DELIVERABLE],
      ["40 cuts at 4", cuts(40, 2, { ...VERTICAL, fps: 4 }), DELIVERABLE],
      ["40 cuts at 60", cuts(40, 2, { ...VERTICAL, fps: 60 }), DELIVERABLE],
      ["an hour at 30", cuts(60, 60), DELIVERABLE],
      ["an hour at 18", cuts(60, 60, { ...VERTICAL, fps: 18 }), DELIVERABLE],
      ...UNMARKED.map(([label, options]): [string, Timeline, Any] => [
        `GAP, ${label}`,
        GAP,
        options,
      ]),
    ];
    const offTheGrid: string[] = [];
    // The exports whose streamed parts (today's) have a join off the grid: there the segments are not cut where today's parts are.
    const movedFromToday: string[] = [];
    for (const [label, unread, options] of exports) {
      // Every clip's source read by the export's probe as BT.709 in standard range.
      const timeline = seen(unread, "bt709-tv");
      const plan = build(timeline, options);
      expect(plan.segments?.count, label).toBeGreaterThanOrEqual(2);
      // The delivered file's frames: the video's, then the end card's, which the last segment draws; with no card, the segments'.
      const branded = plan.args.indexOf("-frames:v");
      const total =
        branded >= 0
          ? Number(plan.args[branded + 1])
          : plan.segments!.frames.reduce((sum, frames) => sum + frames, 0);
      const segments = plan.steps!.filter((step) => step.role === "segment");
      const forced = new Set<number>();
      let start = 0;
      for (const [index, segment] of segments.entries()) {
        const last = index === segments.length - 1;
        const length = last ? total - start : plan.segments!.frames[index];
        if (last && branded >= 0)
          expect(segment.args[segment.args.indexOf("-frames:v") + 1], label).toBe(String(length));
        const at = segment.args.indexOf("-force_key_frames");
        expect(at, `${label}, segment ${index}`).toBeGreaterThan(segment.args.lastIndexOf("-i"));
        expect(segment.args.slice(at + 2)).toEqual([
          "-forced_idr",
          "1",
          "-f",
          "nut",
          `seg${index}.nut`,
        ]);
        const expression = parseAvExpr(segment.args[at + 1].replace(/^expr:/, ""));
        for (let n = 0; n < length; n++) if (expression.eval({ n }) !== 0) forced.add(start + n);
        if (start % grid !== 0) offTheGrid.push(`${label}: ${start}`);
        start += length;
      }
      expect([...forced], label).toEqual(
        Array.from({ length: Math.ceil(total / grid) }, (_, k) => k * grid),
      );
      const fps = plan.output.fps;
      let join = 0;
      for (const step of streamedOf(timeline, options).steps!.slice(0, -1)) {
        join += Math.round(step.duration * fps);
        if (join % grid !== 0) {
          movedFromToday.push(label);
          break;
        }
      }
      // Its clips not read (a probe past its deadline, a project the load never probed), the same export keeps the old cut: today's parts,
      // their key frames forced onto the same grid.
      const old = build(unread, options);
      expect(old.segments?.frames, `${label}, not read`).toEqual(todaysParts(unread, options));
      expect(forcedKeys(old), `${label}, not read`).toEqual(onTheGrid(old.segments!.frames));
    }
    expect(offTheGrid, "joins off the grid").toEqual([]);
    expect(movedFromToday, "exports whose streamed parts join off the grid").toEqual(
      expect.arrayContaining(["a section of LONG", "an hour at 30", "an hour at 18"]),
    );
  });

  it("draws a part with no input in segments too, its key frames on the grid: 80 s of black before 40 one-second cuts, unmarked (review of #236)", () => {
    for (const [label, options] of UNMARKED) {
      // Today's parts are 1,800, 900 and 900 frames; with every clip read alike, cut on the grid, every segment starts on a grid frame. Not
      // read, the old cut: today's parts.
      expect(build(GAP, options).segments, `${label}, not read`).toEqual({
        count: 3,
        frames: [1800, 900, 900],
      });
      const plan = build(seen(GAP, "bt709-tv"), options);
      expect(plan.transport, label).toBeUndefined();
      expect(plan.encoder, label).toBe("chip-amd");
      expect(plan.segments, label).toEqual({ count: 3, frames: [1680, 960, 960] });
      const segments = plan.steps!.filter((step) => step.role === "segment");
      // The first part is 56 s of black ffmpeg draws from its graph alone, encoded on the chip like every other.
      expect(segments[0].args, label).not.toContain("-i");
      expect(
        segments.every((segment) => segment.args.includes("h264_amf")),
        label,
      ).toBe(true);
      expect(
        segments.map((segment) => segment.args[segment.args.indexOf("-force_key_frames") + 1]),
        label,
      ).toEqual(Array(3).fill("expr:eq(mod(n+0,240),0)"));
    }
  });

  it("keeps x264's segments at today's parts, each with x264's own key frames, where the chip's joins would move onto its grid (art-daddy/backlog#606)", () => {
    // x264 has no key frame grid (keyframeGrid.ts), so where every clip is read alike the chip's export of an hour is cut on the grid and
    // x264's keeps today's parts, no segment forcing a key frame: each is x264's own encode of its part, as the one-piece file is of the whole.
    const hour = cuts(60, 60);
    for (const [label, unread] of [
      ["LONG at 30", LONG],
      ["an hour at 30", hour],
    ] as Array<[string, Timeline]>) {
      const timeline = seen(unread, "bt709-tv");
      const plan = build(timeline, DELIVERABLE_X264);
      expect(plan.encoder, label).toBe("x264-crf-threads4");
      expect(plan.segments?.frames, label).toEqual(todaysParts(timeline, DELIVERABLE_X264));
      for (const segment of plan.steps!.filter((step) => step.role === "segment"))
        expect(segment.args, label).not.toContain("-force_key_frames");
    }
    const chip = build(seen(hour, "bt709-tv"));
    expect(chip.segments?.frames).toHaveLength(66);
    expect(chip.segments?.frames).not.toEqual(todaysParts(hour));
  });
});

describe("a join moves onto the grid only where no picture can change (review of #236 round 2)", () => {
  // ffmpeg settles one command's range, matrix and depth from the clips it draws, so a part drawn over other clips than today's may draw a
  // clip otherwise: in BT.709 full range then 10-bit BT.2020 PQ, 116 of 248 frames before the first join were not the one-piece file's. The
  // segments are cut on the grid only where every clip the export draws is read alike and drawn through nothing of its own; everywhere else
  // at today's parts (the old cut), their key frames still forced onto the grid. Here every file is unchanged since the export's load, so the
  // export's own read of it (`build`) finds what the load kept; a file changed since is the next block's. The frames are compared on real
  // ffmpeg in exportSegments.smoke.e2e.ts.
  const fourKAt4 = { width: 3840, height: 2160, fps: 4 };
  /** The review's first witness: 31 s of one look, then 31 s of another. */
  const ONE = twoClips(31, fourKAt4);
  /** Its second: four clips of 30.5 s, today's parts of 122 frames, on both sides of the grid's join at 240. */
  const TWO = inRow(4, 30.5, fourKAt4);
  /** The frames of a plan's segments and the key frames they force. */
  const cutOf = (timeline: Timeline, options: Any = WITNESS) => {
    const plan = build(timeline, options);
    return { frames: plan.segments?.frames, keys: plan.segments ? forcedKeys(plan) : undefined };
  };
  const at = (frames: number[]) => ({ frames, keys: onTheGrid(frames) });
  /** ONE read alike as BT.709 in standard range, then changed by `change` (its tracks and its second clip). */
  const changed = (change: (timeline: Any, clip: Any) => void): Timeline => {
    const timeline = seen(ONE, "bt709-tv") as Any;
    change(timeline, timeline.tracks[0].clips[1]);
    return timeline;
  };
  const withTitle = (timeline: Any, title: Any = {}) =>
    timeline.tracks.push({
      id: "titles",
      kind: "text",
      z: 4,
      clips: [
        { id: "title", kind: "text", text: "Hello", timeline_in: 2, timeline_out: 6, ...title },
      ],
    });
  const tv = PROBED["bt709-tv"];

  it("keeps the old cut for the review's two witnesses: BT.709 in full range then 10-bit BT.2020 PQ, and four clips of three looks across join 240", () => {
    expect(todaysParts(ONE, WITNESS)).toEqual([124, 124]);
    expect(cutOf(seen(ONE, "bt709-pc", "hdr10"))).toEqual(at([124, 124]));
    expect(todaysParts(TWO, WITNESS)).toEqual([122, 122, 122, 122]);
    expect(cutOf(seen(TWO, "bt709-tv", "bt709-pc", "bt709-pc", "hdr10"))).toEqual(
      at([122, 122, 122, 122]),
    );
  });

  it("moves the joins onto the grid where every clip is read with the same colour: each of the three looks alone", () => {
    for (const look of ["bt709-tv", "bt709-pc", "hdr10"] as const) {
      expect(cutOf(seen(ONE, look)), look).toEqual(at([240, 8]));
      expect(cutOf(seen(TWO, look)), look).toEqual(at([240, 240, 8]));
    }
  });

  it("keeps the old cut where a colour fact is not known for certain or two clips' differ", () => {
    const doubtful: Array<[string, Timeline]> = [
      ["no clip read", ONE],
      ["the second clip not read", seen(ONE, "bt709-tv", null)],
      ["no pixel format said", seen(ONE, { ...tv, pix_fmt: undefined })],
      ["no range said", seen(ONE, { ...tv, color_range: undefined })],
      ["no transfer said", seen(ONE, { ...tv, color_transfer: undefined })],
      ["the primaries unknown", seen(ONE, { ...tv, color_primaries: "unknown" })],
      ["the matrix reserved", seen(ONE, { ...tv, color_space: "reserved" })],
      ["the chroma siting unspecified", seen(ONE, { ...tv, chroma_location: "unspecified" })],
      ["the pixel formats apart", seen(ONE, "bt709-tv", { ...tv, pix_fmt: "yuv422p" })],
      ["the ranges apart", seen(ONE, "bt709-tv", { ...tv, color_range: "pc" })],
      ["the transfers apart", seen(ONE, "bt709-tv", { ...tv, color_transfer: "smpte2084" })],
      ["the chroma sitings apart", seen(ONE, "bt709-tv", { ...tv, chroma_location: "topleft" })],
    ];
    for (const [label, timeline] of doubtful)
      expect(cutOf(timeline), label).toEqual(at([124, 124]));
  });

  it("keeps the old cut where a clip is drawn through something of its own: a grade, a LUT, an effect, a glow, a blend, a zoom, a move, a still, a raw ASS caption", () => {
    const treated: Array<[string, Timeline]> = [
      ["a grade", changed((_, clip) => (clip.color = { saturation: 1.2 }))],
      ["a LUT", changed((_, clip) => (clip.color = { lut: "/luts/film.cube" }))],
      [
        "an effect",
        changed((_, clip) => (clip.effects = [{ type: "blur", params: { radius: 4 } }])),
      ],
      ["a glow", changed((_, clip) => (clip.glow = 40))],
      ["a blend", changed((_, clip) => (clip.blend = "screen"))],
      [
        "a zoom",
        changed(
          (_, clip) =>
            (clip.transform = {
              scale: [
                { t: 0, v: 1 },
                { t: 60, v: 1.3 },
              ],
            }),
        ),
      ],
      [
        "a move",
        changed(
          (_, clip) =>
            (clip.transform = {
              position: {
                x: [
                  { t: 0, v: 0.4 },
                  { t: 60, v: 0.6 },
                ],
                y: 0.5,
              },
            }),
        ),
      ],
      [
        "a still",
        changed((_, clip) => Object.assign(clip, { kind: "image", media_ref: "/s.png" })),
      ],
      ["a still stored as video", changed((_, clip) => (clip.media_ref = "/clips/still.jpg"))],
      ["a raw ASS caption", changed((timeline) => withTitle(timeline, { raw_ass: "{\\an5}Hi" }))],
    ];
    for (const [label, timeline] of treated) {
      expect(cutOf(timeline).frames, `${label}: drawn in segments`).toBeDefined();
      expect(cutOf(timeline), label).toEqual(at(todaysParts(timeline, WITNESS)));
    }
    // What the export does not draw changes nothing: an empty grade, no effects, a normal blend, a raw caption left blank (assCaption.ts draws
    // the clip's own text then), a glowing HDR clip disabled, a graded HDR clip on a hidden track.
    const hdr = (seen(ONE, "hdr10") as Any).tracks[0].clips[0];
    const unseen: Array<[string, Timeline]> = [
      ["an empty grade", changed((_, clip) => (clip.color = {}))],
      ["no effects", changed((_, clip) => (clip.effects = []))],
      ["a normal blend", changed((_, clip) => (clip.blend = "normal"))],
      ["a blank raw caption", changed((timeline) => withTitle(timeline, { raw_ass: "  " }))],
      [
        "a glowing HDR clip disabled",
        changed((timeline) =>
          timeline.tracks.push({
            id: "over",
            kind: "video",
            z: 2,
            clips: [{ ...hdr, id: "off", disabled: true, glow: 40 }],
          }),
        ),
      ],
      [
        "a graded HDR clip on a hidden track",
        changed((timeline) =>
          timeline.tracks.push({
            id: "hidden",
            kind: "video",
            z: 3,
            hidden: true,
            clips: [{ ...hdr, id: "graded", color: { saturation: 2 } }],
          }),
        ),
      ],
    ];
    for (const [label, timeline] of unseen) expect(cutOf(timeline), label).toEqual(at([240, 8]));
    // A transform that holds still is drawn alike in any part: on the grid.
    expect(
      cutOf(changed((_, clip) => (clip.transform = { scale: 0.8, position: { x: 0.4, y: 0.5 } }))),
      "a transform that holds still",
    ).toEqual(at([240, 8]));
  });

  it("moves the joins with a caption only where every frame of the export shows a clip under it", () => {
    // Over the two clips: on the grid.
    expect(cutOf(changed((timeline) => withTitle(timeline)))).toEqual(at([240, 8]));
    // GAP shows no clip for its first 80 s. Black is black however a part settles, so with no caption its joins move; a caption, though, is
    // drawn as the part it falls in settles, and a part with no clip may settle otherwise than one with clips: with a caption anywhere, over
    // the black or over the clips, the old cut.
    const options = UNMARKED[1][1];
    expect(cutOf(seen(GAP, "bt709-tv"), options)).toEqual(at([1680, 960, 960]));
    for (const [from, to] of [
      [10, 14],
      [90, 94],
    ]) {
      const titled = seen(GAP, "bt709-tv") as Any;
      withTitle(titled, { timeline_in: from, timeline_out: to });
      expect(todaysParts(titled, options), `${from} s`).toEqual([1800, 900, 900]);
      expect(cutOf(titled, options), `${from} s`).toEqual(at([1800, 900, 900]));
    }
  });

  it("takes the old cut where a part the grid cuts again holds no frame of it: 40 clips of a fifth of a second filling one cell of the grid", () => {
    // Of a fifth of a second the 40 clips fill the 240 frames from 80 s on, one cell of the grid, which the grid cannot cut: the export keeps
    // today's parts (round 2 kept today's streamed plan, which the Export dialog did not read). Of two fifths they fill two cells.
    for (const timeline of [cluster(0.2), seen(cluster(0.2), "bt709-tv")]) {
      const plan = build(timeline);
      expect(plan.encoder).toBe("chip-amd");
      expect(cutOf(timeline, DELIVERABLE)).toEqual(at(todaysParts(timeline)));
      expect(plan.segments!.frames.length).toBeGreaterThan(1);
    }
    expect(cutOf(seen(cluster(0.4), "bt709-tv"), DELIVERABLE)).toEqual(at([1440, 720, 480, 300]));
    expect(cutOf(cluster(0.4), DELIVERABLE)).toEqual(at(todaysParts(cluster(0.4))));
  });
});

describe("a join moves only by the colour read from the file during this export's preparation (review of #236 round 3)", () => {
  // The export's load keeps what it reads of each file for the next export while the file keeps its size (decodedFrames.ts), so a linked
  // file replaced in place by one of the same size, BT.709 by 10-bit BT.2020 PQ, kept the old file's answer: the joins moved by it, and 116
  // of 248 frames were not the one-piece file's. The load's answers only nominate now: where every clip is alike by them, the export's async
  // boundary reads those files again (`colourAsks`, decodedFrames.ts `readFramesNow`), and the joins move only by that read (`colour`). The
  // frames are compared on real ffmpeg in exportSegments.smoke.e2e.ts.
  afterEach(__resetDecodedFrames);
  const ONE = twoClips(31, { width: 3840, height: 2160, fps: 4 });
  const SOURCES = ["/clips/look0.mp4", "/clips/look1.mp4"];
  const [FIRST, SECOND] = SOURCES;
  const OUT = "C:/out/film.partial";
  const streamOf = (look: keyof typeof PROBED) => ({ width: 3840, height: 2160, ...PROBED[look] });
  const read = (look: keyof typeof PROBED): DecodedFrameFacts =>
    parseFrameProbe(JSON.stringify({ streams: [streamOf(look)] }))!;
  /** The review of #236 round 2's deliverable with what this export's preparation read of each file (`colour`; undefined: nothing read)
   *  and the list its builder asks on (`asks`; undefined: a caller that asks nothing). */
  const reading = (
    colour: Record<string, keyof typeof PROBED> | undefined,
    asks?: string[],
  ): Any => ({
    ...WITNESS,
    lean: {
      ...WITNESS.lean,
      colour: colour && new Map(Object.entries(colour).map(([path, look]) => [path, read(look)])),
      ...(asks ? { colourAsks: asks } : {}),
    },
  });
  const ALIKE = { [FIRST]: "bt709-tv", [SECOND]: "bt709-tv" } as const;
  const REPLACED = { [FIRST]: "bt709-tv", [SECOND]: "hdr10" } as const;
  const framesOf = (timeline: Timeline, options: Any) => build(timeline, options).segments?.frames;
  /** A PC whose ffprobe answers the frame probe of an export (decodedFrames.ts) with `files` (path -> look; another path fails), or keeps it
   *  unanswered until it is told to stop (`hold`), and fails every other command; `probes` lists the frame probes it was asked. */
  function pcWith(files: Record<string, keyof typeof PROBED>, hold = false) {
    const probes: string[] = [];
    const runner: CommandRunner = {
      run: (program, args, signal) => {
        const entries = args[args.indexOf("-show_entries") + 1] ?? "";
        if (program !== "ffprobe" || !entries.includes("color_transfer"))
          return Promise.resolve({ code: 1, stdout: "", stderr: "not on this PC" });
        const path = args[args.length - 1];
        probes.push(path);
        if (hold)
          return new Promise((resolve) =>
            signal?.addEventListener("abort", () =>
              resolve({ code: null, stdout: "", stderr: "stopped" }),
            ),
          );
        const look = files[path];
        return Promise.resolve(
          look
            ? { code: 0, stdout: JSON.stringify({ streams: [streamOf(look)] }), stderr: "" }
            : { code: 1, stdout: "", stderr: `${path}: No such file or directory` },
        );
      },
    };
    return { runner, probes };
  }
  const lean = (
    runner: CommandRunner,
    timeline: Timeline,
    signal?: AbortSignal,
    options: Any = WITNESS,
  ): Promise<RenderPlan> => buildLeanRenderCommand({ runner, signal }, timeline, OUT, options);

  it("keeps the old cut where only the load read the files, and asks for the files the joins would move by", () => {
    const asks: string[] = [];
    expect(framesOf(seen(ONE, "bt709-tv"), reading(undefined, asks))).toEqual([124, 124]);
    expect(asks).toEqual(SOURCES);
    expect(
      framesOf(seen(ONE, "bt709-tv"), reading(undefined)),
      "a caller that asks nothing",
    ).toEqual([124, 124]);
    // Where the load's answers already differ nothing is asked: the old cut, whatever a read would find.
    const none: string[] = [];
    expect(framesOf(seen(ONE, "bt709-tv", "hdr10"), reading(undefined, none))).toEqual([124, 124]);
    expect(none).toEqual([]);
  });

  it("moves the joins only where this export's read finds every file alike, whatever the load kept", () => {
    // The review's case: the load kept BT.709 for both files, and the second is 10-bit BT.2020 PQ now.
    expect(framesOf(seen(ONE, "bt709-tv"), reading(REPLACED))).toEqual([124, 124]);
    // A file this export could not read, or not in time, is not in its read: the old cut.
    expect(framesOf(seen(ONE, "bt709-tv"), reading({ [FIRST]: "bt709-tv" }))).toEqual([124, 124]);
    expect(framesOf(seen(ONE, "bt709-tv"), reading({}))).toEqual([124, 124]);
    // Read alike now: on the grid, whether the load read the files alike, apart or not at all.
    for (const [label, loaded] of [
      ["alike", seen(ONE, "bt709-tv")],
      ["apart", seen(ONE, "bt709-tv", "hdr10")],
      ["not read", ONE],
    ] as const)
      expect(framesOf(loaded, reading(ALIKE)), label).toEqual([240, 8]);
  });

  it("keeps the decision in every rebuild of the plan: within a memory ceiling, on a gentler rung", () => {
    for (const [colour, frames] of [
      [ALIKE, [240, 8]],
      [REPLACED, [124, 124]],
    ] as const) {
      const plan = build(seen(ONE, "bt709-tv"), reading(colour));
      expect(plan.segments?.frames).toEqual(frames);
      expect(rebuildWithin(plan, ceilingBytes(8 * GIB))?.segments?.frames).toEqual(frames);
      expect(rebuildAtRung(plan, 2)?.segments?.frames).toEqual(frames);
    }
  });

  it("the export's boundary reads each nominated file once and moves the joins only by that read", async () => {
    const same = pcWith(ALIKE);
    expect((await lean(same.runner, seen(ONE, "bt709-tv"))).segments?.frames).toEqual([240, 8]);
    expect([...same.probes].sort()).toEqual(SOURCES);
    const replaced = pcWith(REPLACED);
    expect((await lean(replaced.runner, seen(ONE, "bt709-tv"))).segments?.frames).toEqual([
      124, 124,
    ]);
    const gone = pcWith({ [FIRST]: "bt709-tv" });
    expect((await lean(gone.runner, seen(ONE, "bt709-tv"))).segments?.frames).toEqual([124, 124]);
    // The load's answers apart, or a plan the chip does not encode in segments: nothing is read again.
    const apart = pcWith(ALIKE);
    expect((await lean(apart.runner, seen(ONE, "bt709-tv", "hdr10"))).segments?.frames).toEqual([
      124, 124,
    ]);
    const processor = pcWith(ALIKE);
    const onTheProcessor = { ...WITNESS, mode: "quality", chip: undefined };
    expect(
      (await lean(processor.runner, seen(ONE, "bt709-tv"), undefined, onTheProcessor)).segments,
    ).toBeUndefined();
    expect([...apart.probes, ...processor.probes]).toEqual([]);
  });

  it("keeps the old cut when the export is cancelled during the read", async () => {
    const held = pcWith(ALIKE, true);
    const cancel = new AbortController();
    const planned = lean(held.runner, seen(ONE, "bt709-tv"), cancel.signal);
    await vi.waitFor(() => expect(held.probes).toHaveLength(2));
    cancel.abort();
    expect((await planned).segments?.frames).toEqual([124, 124]);
  });

  it("the review's case end to end: the load answers from its cache for a file replaced in place by one of the same size", async () => {
    const files: Record<string, keyof typeof PROBED> = { ...ALIKE };
    const { runner, probes } = pcWith(files);
    const store = { byteSize: async () => 1_780_166 } as Any;
    const load = async (): Promise<Timeline> => {
      const copy = structuredClone(ONE);
      await noteDecodedFrames({ store, runner }, copy, {
        deadline: new AbortController().signal,
        cancel: undefined,
      });
      return copy;
    };
    expect((await lean(runner, await load())).segments?.frames, "before").toEqual([240, 8]);
    files[SECOND] = "hdr10";
    probes.length = 0;
    const loaded = await load();
    expect(probes, "the load asked nothing: the size is the same").toEqual([]);
    expect(frameFactsOf(loaded.tracks[0].clips![1][DECODED_FRAME_FIELD])?.transfer).toBe("bt709");
    expect((await lean(runner, loaded)).segments?.frames, "after").toEqual([124, 124]);
    expect([...probes].sort(), "the export read both files again").toEqual(SOURCES);
  });
});

describe("everything outside the rule keeps today's plan", () => {
  const today = (timeline: Timeline, options: Any) => {
    const plan = build(timeline, options);
    expect(plan.segments, JSON.stringify(options)).toBeUndefined();
    expect(JSON.stringify(plan), JSON.stringify(options)).toBe(
      JSON.stringify(build(timeline, { ...options, segments: false })),
    );
    return plan;
  };

  it("the processor on a PC that has not said it has 16 logical processors, the other makers, a frugal or plain or capped build, no lean paths, a hand-picked engine, a frame-rate change, the switch off", () => {
    const variants: Any[] = [
      { ...DELIVERABLE, mode: "quality", chip: undefined },
      { ...DELIVERABLE_X264, processors: 8 },
      { ...DELIVERABLE, chip: "nvidia" },
      { ...DELIVERABLE, chip: "intel" },
      { ...DELIVERABLE, frugal: true },
      { ...DELIVERABLE, lean: { ...DELIVERABLE.lean, plain: true } },
      { ...DELIVERABLE, lean: undefined },
      { ...DELIVERABLE, maxDurationSec: 70 },
      { ...DELIVERABLE, engine: "partition-pipes-v1" },
      { ...DELIVERABLE, fps: 25 },
    ];
    for (const options of variants) today(LONG, options);
    expect(today(LONG, { ...DELIVERABLE, segments: false }).transport).toBe("partition-pipes-v1");
  });

  it("the processor's export on 16 logical processors where x264 is not told the four threads, on fewer, past 1080p's pixels, or with the switches of the four threads off (art-daddy/backlog#606)", () => {
    // The PC's count: fewer than 16, or one it could not read (absent, 0 or not a number), keeps today's plan.
    for (const processors of [15, 12, 8, 4, 1, 0, Number.NaN, undefined]) {
      const plan = today(LONG, { ...DELIVERABLE_X264, processors });
      expect(plan.transport, `${processors}`).toBe("partition-pipes-v1");
      expect(plan.encoder, `${processors}`).toBe("x264-crf-threads4");
    }
    // x264 told anything but the normal setting on the four threads: the faster setting, the threads before art-daddy/backlog#596, built frugal.
    for (const change of [{ faster: true }, { threadsBefore: true }, { frugal: true }]) {
      const plan = today(LONG, { ...DELIVERABLE_X264, ...change });
      expect(plan.encoder, JSON.stringify(change)).not.toBe("x264-crf-threads4");
    }
    // A picture above 1080p's pixels: 1440p and 4K as they are, and 4K delivered at 1440p.
    const fourK = cuts(10, 8, { width: 3840, height: 2160, fps: 30 });
    const qhd = cuts(40, 2, { width: 2560, height: 1440, fps: 30 });
    for (const [timeline, options] of [
      [fourK, DELIVERABLE_X264],
      [qhd, DELIVERABLE_X264],
      [fourK, { ...DELIVERABLE_X264, resolution: "1440p" }],
    ] as Array<[Timeline, Any]>) {
      const plan = today(timeline, options);
      expect(plan.transport).toBe("partition-pipes-v1");
      expect(plan.encoder).toBe("x264-crf-threads4");
    }
    // The same 4K project delivered at 1080p is drawn in segments: the picture x264 encodes is what the rule reads.
    const delivered = build(fourK, { ...DELIVERABLE_X264, resolution: "1080p" });
    expect(delivered.output).toMatchObject({ width: 1920, height: 1080 });
    expect(delivered.segments?.count).toBeGreaterThan(1);
    // The switches of the four threads off: x264 runs the threads before, as an export started with them off does.
    for (const name of ["auto_restart", "memory_restart"] as const) {
      const was = exportFlag(name);
      try {
        __setExportFlag(name, false);
        const plan = today(LONG, DELIVERABLE_X264);
        expect(plan.encoder, name).toBe("x264-crf");
      } finally {
        __setExportFlag(name, was);
      }
    }
    expect(build(LONG, { ...DELIVERABLE_X264, processors: 32 }).segments?.count).toBe(2);
  });

  it("an export the streamed engine draws in one part, a minute or less it draws in two, and one it does not stream", () => {
    // Ten 4 s cuts of a 4K picture: more clips than the chip's one pass takes, so the picture streams it, in one part of 40 s.
    const onePart = today(cuts(10, 4, { width: 3840, height: 2160, fps: 30 }), DELIVERABLE);
    expect(onePart.transport).toBe("partition-pipes-v1");
    expect(onePart.steps).toHaveLength(1);
    // Forty 1 s cuts: more sources than one producer reads, so two parts of 20 s; not a long export.
    const short = today(cuts(40, 1), DELIVERABLE);
    expect(short.transport).toBe("partition-pipes-v1");
    expect(short.steps).toHaveLength(2);
    expect(today(cuts(10, 20), DELIVERABLE).transport).toBeUndefined();
  });

  it("a long project whose own rate is not whole (29.97, 59.94, 23.976), whatever the render counts it at and whatever rate is asked", () => {
    // The render counts the canvas's rate cut to a whole number (29 at 29.97), and the delivered rate follows that count, so the frames a
    // second the rule would read off the render's clock are whole and equal: the project's own rate is what is not (review of #170, S1).
    const rates: Array<[number, number]> = [
      [29.97, 30],
      [59.94, 60],
      [23.976, 24],
    ];
    for (const [fps, whole] of rates)
      for (const canvas of [
        { ...VERTICAL, fps },
        { width: 3840, height: 2160, fps },
      ]) {
        const project = cuts(40, 2, canvas);
        // The same project at the whole rate is drawn in segments: the rate alone keeps it on today's plan.
        expect(
          build(cuts(40, 2, { ...canvas, fps: whole })).segments?.count,
          `${canvas.width} x ${canvas.height} at ${whole}: drawn in segments`,
        ).toBeGreaterThan(1);
        for (const options of [
          DELIVERABLE,
          { ...DELIVERABLE, fps: Math.trunc(fps) },
          { ...DELIVERABLE, fps: whole },
        ]) {
          const plan = today(project, options);
          expect(plan.transport, `${canvas.width} x ${canvas.height} at ${fps}: streamed`).toBe(
            "partition-pipes-v1",
          );
          expect(plan.steps!.length, `${fps}: in more than one part`).toBeGreaterThan(1);
          expect(plan.encoder, `${fps}: on the chip`).toBe("chip-amd");
        }
      }
  });

  it("a long slideshow below 4 frames a second (1, 2, 3 and 3.99), with the switch on, the chip smoke's 4K projects at one a second among them", () => {
    // The owner's choice of 11 Dec 2026 (art-daddy/backlog#474, option A with (c)): an export below 4 frames a second, as the project states
    // its rate, keeps today's path whatever the switch and the rest of the rule say. The same projects at 4 a second are drawn in segments, so
    // the rate alone keeps these on today's plan.
    const fourK = (fps: number) => ({ width: 3840, height: 2160, fps });
    const projects: Array<[string, (fps: number) => Timeline, Any]> = [
      ["HD, 41 sources, 80 s", (fps) => cuts(40, 2, { ...VERTICAL, fps }), DELIVERABLE],
      ["4K, 11 sources, 80 s", (fps) => cuts(10, 8, fourK(fps)), DELIVERABLE],
      [
        "4K, two clips of 31 s, to 480p",
        (fps) => twoClips(31, fourK(fps)),
        { ...DELIVERABLE, resolution: "480p" },
      ],
    ];
    for (const [name, at, options] of projects) {
      expect(
        build(at(4), options).segments?.count,
        `${name} at 4: drawn in segments`,
      ).toBeGreaterThan(1);
      for (const fps of [1, 2, 3, 3.99])
        for (const switched of [options, { ...options, segments: true }]) {
          const plan = today(at(fps), switched);
          expect(plan.transport, `${name} at ${fps}: streamed`).toBe("partition-pipes-v1");
          expect(plan.steps!.length, `${name} at ${fps}: in more than one part`).toBeGreaterThan(1);
          expect(plan.encoder, `${name} at ${fps}: on the chip`).toBe("chip-amd");
        }
    }
  });
});

describe("the ways back from a segmented export are today's commands", () => {
  it("its frugal build is today's streamed lean command, so a stop at the memory cap starts it again there", () => {
    const plan = build(LONG);
    expect(plan.segments?.count, "drawn in segments").toBe(2);
    const frugal = rebuildFrugal(plan)!;
    expect(frugal.transport).toBe("partition-pipes-v1");
    expect(frugal.segments).toBeUndefined();
    expect(JSON.stringify(frugal)).toBe(
      JSON.stringify(build(LONG, { ...DELIVERABLE, frugal: true })),
    );
    expect(spendsExtraMemory(plan)).toBe(true);
  });

  it("its rebuild on the processor, after a chip failure, is today's streamed x264 command", () => {
    const plan = build(LONG);
    expect(plan.segments?.count, "drawn in segments").toBe(2);
    const back = rebuildOnProcessor(plan)!;
    expect(back.transport).toBe("partition-pipes-v1");
    expect(back.segments).toBeUndefined();
    expect(back.encoder).toMatch(/^x264/);
    expect(JSON.stringify(back)).toBe(JSON.stringify(rebuildOnProcessor(streamedOf(LONG))));
  });

  it("a gentler rung is still segmented, at today's parts", () => {
    const gentle = rebuildAtRung(build(LONG), 2)!;
    expect(gentle.segments).toEqual({ count: 2, frames: [1200, 1200] });
  });

  it("where the processor encodes it, its frugal build and its build with the switches of the four threads off are today's streamed commands on the threads before (art-daddy/backlog#606)", () => {
    const plan = build(LONG, DELIVERABLE_X264);
    expect(plan.segments?.count, "drawn in segments").toBe(2);
    expect(plan.encoder).toBe("x264-crf-threads4");
    const frugal = rebuildFrugal(plan)!;
    expect(frugal.transport).toBe("partition-pipes-v1");
    expect(frugal.segments).toBeUndefined();
    expect(frugal.encoder).toBe("x264-crf");
    expect(JSON.stringify(frugal)).toBe(
      JSON.stringify(build(LONG, { ...DELIVERABLE_X264, frugal: true })),
    );
    expect(spendsExtraMemory(plan)).toBe(true);
    const off = rebuildSwitchedOff(plan)!;
    expect(off.transport).toBe("partition-pipes-v1");
    expect(off.segments).toBeUndefined();
    expect(off.encoder).toBe("x264-crf");
    expect(JSON.stringify(off)).toBe(
      JSON.stringify(build(LONG, { ...DELIVERABLE_X264, threadsBefore: true })),
    );
  });

  it("a chip's rebuild on the processor of a PC with 16 logical processors is the processor's own segmented export", () => {
    const chip = build(LONG, { ...DELIVERABLE, processors: 16 });
    expect(chip.encoder).toBe("chip-amd");
    const back = rebuildOnProcessor(chip)!;
    expect(back.segments).toEqual({ count: 2, frames: [1200, 1200] });
    expect(back.encoder).toBe("x264-crf-threads4");
    expect(JSON.stringify(back)).toBe(JSON.stringify(build(LONG, DELIVERABLE_X264)));
  });

  it("where the processor encodes it, no memory ceiling and no gentler rung reach its segments: x264 paces them, and their clips keep one decoder thread", () => {
    const plan = build(LONG, DELIVERABLE_X264);
    expect(plan.segments?.count, "drawn in segments").toBe(2);
    for (const free of [64, 32, 8, 3])
      expect(rebuildWithin(plan, ceilingBytes(free * GIB)), `${free} GiB free`).toBe(plan);
    expect(ladderOf(plan)).toEqual([0]);
  });

  it("under a memory ceiling only its segments' clip decoders take more threads, so many segments at once within one command's share, and the ways back stay today's", () => {
    // The clips' sources described as the export's load describes them, so the decoder budget (fix 3) has frames to count.
    const FRAME = { width: 1080, height: 1920, pixFmt: "yuv420p" };
    const described = structuredClone(LONG) as Any;
    for (const clip of described.tracks[0].clips) clip[DECODED_FRAME_FIELD] = FRAME;
    const plan = build(described);
    expect(plan.segments?.count, "drawn in segments").toBe(2);
    const clipPaths = new Set(
      described.tracks[0].clips.map((clip: Any) => clip.media_ref as string),
    );
    /** Each input of a command with its decoder threads (null: none named) and its other options. */
    const decoders = (args: string[]) =>
      inputsOf(args).map((input) => {
        const options = input.slice(0, -2);
        const at = options.lastIndexOf("-threads:v");
        return {
          path: input[input.length - 1],
          threads: at >= 0 ? Number(options[at + 1]) : null,
          rest: at >= 0 ? [...options.slice(0, at), ...options.slice(at + 2)] : options,
        };
      });
    const roomiest: number[] = [];
    for (const free of [64, 32, 8, 3]) {
      const ceiling = ceilingBytes(free * GIB);
      const what = `${free} GiB free`;
      const within = rebuildWithin(plan, ceiling)!;
      // The sound, the join, the graphs and every list are the plan's; so are the segments but for their clips' decoder threads.
      expect(within.args, what).toEqual(plan.args);
      expect(within.steps![0], what).toEqual(plan.steps![0]);
      expect(within.assFiles, what).toEqual(plan.assFiles);
      expect(within.segments, what).toEqual(plan.segments);
      let held = 0;
      for (const [index, step] of within.steps!.entries()) {
        if (step.role !== "segment") continue;
        const before = decoders(plan.steps![index].args);
        const after = decoders(step.args);
        expect(
          after.map((one) => [one.path, one.rest]),
          `${what}: segment ${index}`,
        ).toEqual(before.map((one) => [one.path, one.rest]));
        expect(
          step.args.slice(step.args.lastIndexOf("-i") + 2),
          `${what}: segment ${index}`,
        ).toEqual(plan.steps![index].args.slice(plan.steps![index].args.lastIndexOf("-i") + 2));
        let segmentHeld = 0;
        after.forEach((input, at) => {
          if (!clipPaths.has(input.path)) {
            expect(input.threads, `${what}: ${input.path} is not a clip's video`).toBe(
              before[at].threads,
            );
            return;
          }
          // Never fewer than the producer's one thread; ffmpeg's own count (none named) is at most its sixteen.
          const threads = input.threads ?? FFMPEG_AUTO_THREADS;
          expect(threads, `${what}: ${input.path}`).toBeGreaterThanOrEqual(1);
          segmentHeld += threads * FRAME.width * FRAME.height * 1.5 * FRAMES_PER_THREAD;
          if (free === 64) roomiest.push(threads);
        });
        held = Math.max(held, segmentHeld);
      }
      // As many segments as may run at once hold no more decoded frames than one command may (decoderBudget.ts).
      expect(held * SEGMENTS_AT_ONCE, what).toBeLessThanOrEqual(DECODER_SHARE * ceiling);
      // The ways back are today's: its frugal build is today's streamed lean command, and it spends extra memory.
      expect(JSON.stringify(rebuildFrugal(within)), what).toBe(
        JSON.stringify(build(described, { ...DELIVERABLE, frugal: true })),
      );
      expect(spendsExtraMemory(within), what).toBe(true);
    }
    // A PC with room gives the clips more than one thread, and a gentler rung gives them fewer again.
    expect(Math.min(...roomiest)).toBeGreaterThan(1);
    const roomy = rebuildWithin(plan, ceilingBytes(64 * GIB))!;
    expect(ladderOf(roomy).length).toBeGreaterThan(1);
    // Without a ceiling, the producer's one thread a clip, and no gentler rung.
    for (const step of plan.steps!.filter((one) => one.role === "segment"))
      for (const input of decoders(step.args))
        if (clipPaths.has(input.path)) expect(input.threads).toBe(1);
    expect(ladderOf(plan)).toEqual([0]);
  });
});

describe("the Export dialog reads a segmented export's own runs exactly where the planner draws it in segments", () => {
  // Every row is a project and the options the dialog can see (the maker, the mode, the delivered size and rate). Not here: what it cannot see
  // (a frugal build, a plain Try again, a cap, a command too long), which keeps the plan's own population apart from the dialog's reading.
  const fourK = (fps: number) => ({ width: 3840, height: 2160, fps });
  /** The same project with its music cut into `count` clips one after another: each a source of its own. */
  const songs = (timeline: Timeline, count: number): Timeline => {
    const [video, music] = (timeline as Any).tracks;
    const song = music.clips[0];
    const each = (song.timeline_out - song.timeline_in) / count;
    const clips = Array.from({ length: count }, (_, index) => ({
      ...song,
      id: `song${index}`,
      source_in: index * each,
      source_out: (index + 1) * each,
      timeline_in: index * each,
      timeline_out: (index + 1) * each,
    }));
    return { ...timeline, tracks: [video, { ...music, clips }] } as Any as Timeline;
  };
  /** The same project without its music: no sound clip plays, so its export has no sound. */
  const silent = (timeline: Timeline): Timeline =>
    ({ ...timeline, tracks: [(timeline as Any).tracks[0]] }) as Any as Timeline;
  const rows: Array<[string, Timeline, Any]> = [
    ["HD, 41 sources, 80 s, AMD", LONG, DELIVERABLE],
    ["HD, 41 sources, 80 s, NVIDIA", LONG, { ...DELIVERABLE, chip: "nvidia" }],
    ["HD, 41 sources, 80 s, processor", LONG, { ...DELIVERABLE, mode: "quality", chip: undefined }],
    // The processor's x264 on a PC with 16 logical processors, up to 1080p's pixels (art-daddy/backlog#606).
    ["HD, 41 sources, 80 s, processor on 16", LONG, DELIVERABLE_X264],
    ["HD, 41 sources, 80 s, processor on 8", LONG, { ...DELIVERABLE_X264, processors: 8 }],
    ["4K, 11 sources, 80 s, processor on 16", cuts(10, 8, fourK(30)), DELIVERABLE_X264],
    [
      "4K, 11 sources, 80 s, processor on 16, to 1080p",
      cuts(10, 8, fourK(30)),
      { ...DELIVERABLE_X264, resolution: "1080p" },
    ],
    ["HD, 41 sources, 80 s, AMD at 25", LONG, { ...DELIVERABLE, fps: 25 }],
    ["HD, 41 sources, 40 s, AMD", cuts(40, 1), DELIVERABLE],
    ["HD, 31 sources, 90 s, AMD (one pass)", cuts(30, 3), DELIVERABLE],
    // The planner streams an export for its sources past STREAMED_SOURCE_INPUTS, its sound's clips among them.
    ["HD, 32 sources, 62 s, AMD (one pass)", cuts(31, 2), DELIVERABLE],
    ["HD, 33 sources, 64 s, AMD", cuts(32, 2), DELIVERABLE],
    ["HD, 30 cuts and 3 songs, 90 s, AMD", songs(cuts(30, 3), 3), DELIVERABLE],
    ["HD, 41 sources, 80 s at 29.97, AMD", cuts(40, 2, { ...VERTICAL, fps: 29.97 }), DELIVERABLE],
    ["4K, 11 sources, 80 s, AMD", cuts(10, 8, fourK(30)), DELIVERABLE],
    [
      "4K, 11 sources, 80 s, AMD, to 480p",
      cuts(10, 8, fourK(30)),
      { ...DELIVERABLE, resolution: "480p" },
    ],
    ["4K, 11 sources, 80 s at 59.94, AMD", cuts(10, 8, fourK(59.94)), DELIVERABLE],
    ["4K, 5 sources, 40 s, AMD", cuts(4, 10, fourK(30)), DELIVERABLE],
    // An hour of 4K: its segments alone fit the measured scratch, with its sound they do not (exportSegments.ts `segmentScratchBytes`).
    [
      "4K, 11 sources, 60 min, AMD (past the scratch with its sound)",
      cuts(10, 360, fourK(30)),
      DELIVERABLE,
    ],
    // The same hour without its sound: within the measured scratch (confirm review of #178, N1), but past 0.32.x's count (33.6 GB),
    // which is held too for now (review of #257 round 1, F2 and F3): streamed whole, as 0.32.x streams it.
    [
      "4K, 10 sources, 60 min without sound, AMD (past 0.32.x's count)",
      silent(cuts(10, 360, fourK(30))),
      DELIVERABLE,
    ],
    // 20 minutes and a half of 4K: with its sound past 0.32.x's count (12.4 GB), without it within both counts (11.5 GB), so drawn in
    // segments.
    [
      "4K, 11 sources, 20.5 min, AMD (past the scratch with its sound)",
      cuts(10, 123, fourK(30)),
      DELIVERABLE,
    ],
    [
      "4K, 10 sources, 20.5 min without sound, AMD (within the scratch)",
      silent(cuts(10, 123, fourK(30))),
      DELIVERABLE,
    ],
    // A slideshow below 4 frames a second keeps today's path (the owner's choice of 11 Dec 2026); at 4 the same project is drawn in segments.
    [
      "HD, 41 sources, 80 s at 3, AMD (a slideshow)",
      cuts(40, 2, { ...VERTICAL, fps: 3 }),
      DELIVERABLE,
    ],
    [
      "HD, 41 sources, 80 s at 3.99, AMD (a slideshow)",
      cuts(40, 2, { ...VERTICAL, fps: 3.99 }),
      DELIVERABLE,
    ],
    ["HD, 41 sources, 80 s at 4, AMD", cuts(40, 2, { ...VERTICAL, fps: 4 }), DELIVERABLE],
    ["4K, 11 sources, 80 s at 1, AMD (a slideshow)", cuts(10, 8, fourK(1)), DELIVERABLE],
    [
      "4K, two clips of 31 s at 1, AMD, to 480p (a slideshow)",
      twoClips(31, fourK(1)),
      { ...DELIVERABLE, resolution: "480p" },
    ],
    [
      "4K, two clips of 31 s at 4, AMD, to 480p",
      twoClips(31, fourK(4)),
      { ...DELIVERABLE, resolution: "480p" },
    ],
    // 40 of its 42 clips fill one cell of the key frame grid, which the grid cannot cut: drawn in segments at today's parts, which the dialog
    // reads as it reads every segmented export (round 2 streamed it whole while the dialog read the segments' runs).
    ["320 by 180, 42 sources, 82 s, 40 in one cell of the grid, AMD", cluster(0.2), DELIVERABLE],
  ];

  it.each(rows)("%s", (_name, timeline, options) => {
    const plan = build(timeline, options);
    const output = deliveredPicture(plan.workload, {
      resolution: options.resolution,
      fps: options.fps ?? null,
    });
    const read = dialogCalibrationEngine(
      plan.workload,
      output,
      options.mode ?? "quality",
      { chip: options.chip, processors: options.processors },
      options.quality,
    );
    expect(read === "segments-v1", "the dialog reads the segmented runs").toBe(
      plan.segments !== undefined,
    );
  });

  it("covers both answers: some of the rows are drawn in segments and some are not", () => {
    const segmented = rows.filter(([, timeline, options]) => build(timeline, options).segments);
    expect(segmented.length).toBeGreaterThanOrEqual(3);
    expect(segmented.length).toBeLessThan(rows.length - 3);
  });

  it("holds the edges on the side their rows name: 32 sources one pass, 33 and three songs streamed in segments, an hour of 4K streamed whole with its sound and, for now, without it", () => {
    const of = (name: string) =>
      build(...(rows.find(([row]) => row === name)!.slice(1) as [Timeline, Any]));
    const thirtyTwo = of("HD, 32 sources, 62 s, AMD (one pass)");
    expect(thirtyTwo.sources).toHaveLength(32);
    expect(thirtyTwo.transport).toBeUndefined();
    for (const name of ["HD, 33 sources, 64 s, AMD", "HD, 30 cuts and 3 songs, 90 s, AMD"]) {
      expect(of(name).sources, name).toHaveLength(33);
      expect(of(name).segments, name).toBeDefined();
    }
    const hour = of("4K, 11 sources, 60 min, AMD (past the scratch with its sound)");
    expect(hour.transport).toBe("partition-pipes-v1");
    expect(hour.segments).toBeUndefined();
    // 0.32.x's count keeps the hour without its sound in one piece too, as 0.32.x does (review of #257 round 1, F2 and F3).
    const silentHour = of("4K, 10 sources, 60 min without sound, AMD (past 0.32.x's count)");
    expect(silentHour.transport).toBe("partition-pipes-v1");
    expect(silentHour.segments).toBeUndefined();
  });

  it("counts the sound in the scratch where the planner counts it: 20 minutes and a half of 4K without sound drawn in segments and with its sound streamed whole, each read by the dialog as its plan's own population (confirm review of #178, N1)", () => {
    const of = (name: string) => {
      const [, timeline, options] = rows.find(([row]) => row === name)!;
      const plan = build(timeline, options);
      const output = deliveredPicture(plan.workload, {
        resolution: options.resolution,
        fps: options.fps ?? null,
      });
      const read = dialogCalibrationEngine(
        plan.workload,
        output,
        options.mode,
        { chip: options.chip, processors: options.processors },
        options.quality,
      );
      return { plan, read };
    };
    const without = of("4K, 10 sources, 20.5 min without sound, AMD (within the scratch)");
    const withSound = of("4K, 11 sources, 20.5 min, AMD (past the scratch with its sound)");
    // The same picture, rate, length and layers, told apart only by the sound: the planner draws the one without it in segments, and the one
    // with it is past the scratch (exportSegments.ts `segmentRefusal`: 0.32.x's count, held beside the measured one for now).
    expect({ ...without.plan.workload, audioClips: 1 }).toEqual(withSound.plan.workload);
    expect(without.plan.workload.audioClips).toBe(0);
    expect(without.plan.segments, "without sound: drawn in segments").toBeDefined();
    expect(withSound.plan.segments, "with its sound: not in segments").toBeUndefined();
    expect(withSound.plan.transport, "with its sound: today's streamed export").toBe(
      "partition-pipes-v1",
    );
    // Each is read by the dialog as the population its plan's run is measured under (render.ts `calibrationEngineOf`: the segments' own where
    // it is drawn in segments, else its selection's backend).
    for (const [name, { plan, read }] of [
      ["without sound", without],
      ["with its sound", withSound],
    ] as const)
      expect(read, `${name}: the plan's own population`).toBe(
        plan.segments ? "segments-v1" : plan.selection?.backend,
      );
  });

  it("holds a slideshow below 4 frames a second on today's streamed export, read by the dialog as any export outside the rule, and the same project at 4 in segments", () => {
    const sides: Array<[string, boolean]> = [
      ["HD, 41 sources, 80 s at 3, AMD (a slideshow)", false],
      ["HD, 41 sources, 80 s at 3.99, AMD (a slideshow)", false],
      ["4K, 11 sources, 80 s at 1, AMD (a slideshow)", false],
      ["4K, two clips of 31 s at 1, AMD, to 480p (a slideshow)", false],
      ["HD, 41 sources, 80 s at 4, AMD", true],
      ["4K, two clips of 31 s at 4, AMD, to 480p", true],
    ];
    /** What the dialog reads for a row's project on a maker's chip, and the plan the planner makes of it. */
    const of = (name: string) => {
      const [, timeline, options] = rows.find(([row]) => row === name)!;
      const plan = build(timeline, options);
      const output = deliveredPicture(plan.workload, {
        resolution: options.resolution,
        fps: options.fps ?? null,
      });
      const read = (chip: ChipMaker) =>
        dialogCalibrationEngine(plan.workload, output, options.mode, { chip }, options.quality);
      return { plan, read };
    };
    for (const [name, segmented] of sides) {
      const { plan, read } = of(name);
      expect(plan.segments !== undefined, `${name}: drawn in segments`).toBe(segmented);
      expect(plan.transport, `${name}: today's streamed export`).toBe(
        segmented ? undefined : "partition-pipes-v1",
      );
      expect(read("amd") === "segments-v1", `${name}: the dialog reads segmented runs`).toBe(
        segmented,
      );
      // Outside the rule the dialog reads what it reads for the same project on a maker segments are not measured on (exportOptions.ts
      // `dialogCalibrationEngine`): the streamed export for one streamed for its picture, one pass for one streamed only for its many
      // sources, as before phase 3.
      if (!segmented) expect(read("amd"), `${name}: as outside the rule`).toBe(read("nvidia"));
    }
    // The 4K slideshows, streamed for their picture: the dialog reads the streamed export the planner makes of them.
    for (const name of [
      "4K, 11 sources, 80 s at 1, AMD (a slideshow)",
      "4K, two clips of 31 s at 1, AMD, to 480p (a slideshow)",
    ])
      expect(of(name).read("amd"), name).toBe(of(name).plan.selection?.backend);
  });

  it("reads the streamed export the door builds while the server switches segments off, for every project drawn in segments while the switch is on", () => {
    // The door adds `segments: false` to an export's options while the switch is off (render.ts `exportTimelineTool`), so the plan it builds is
    // today's streamed one (`streamedOf`; exportQueue.segmentJobs.test.ts holds the job it hands over byte for byte), and the dialog reads the
    // same switch (exportOptions.ts `dialogCalibrationEngine`).
    const read = (timeline: Timeline, options: Any, chip: ChipMaker = options.chip) => {
      const plan = build(timeline, options);
      const output = deliveredPicture(plan.workload, {
        resolution: options.resolution,
        fps: options.fps ?? null,
      });
      return dialogCalibrationEngine(
        plan.workload,
        output,
        options.mode,
        { chip, processors: options.processors },
        options.quality,
      );
    };
    // The rows drawn in segments while the switch is on, by why the planner streams them: their picture, which the dialog sees, or only their
    // many sources, which it counts for the segments alone and otherwise reads as one pass, as before phase 3.
    const byPicture = [
      "4K, 11 sources, 80 s, AMD",
      "4K, 11 sources, 80 s, AMD, to 480p",
      "4K, 10 sources, 20.5 min without sound, AMD (within the scratch)",
      "4K, two clips of 31 s at 4, AMD, to 480p",
      "4K, 11 sources, 80 s, processor on 16, to 1080p",
    ];
    const bySources = [
      "HD, 41 sources, 80 s, AMD",
      "HD, 33 sources, 64 s, AMD",
      "HD, 30 cuts and 3 songs, 90 s, AMD",
      "HD, 41 sources, 80 s at 4, AMD",
      "320 by 180, 42 sources, 82 s, 40 in one cell of the grid, AMD",
      "HD, 41 sources, 80 s, processor on 16",
    ];
    const segmented = rows.filter(([, timeline, options]) => build(timeline, options).segments);
    expect(segmented.map(([name]) => name).sort()).toEqual([...byPicture, ...bySources].sort());
    for (const [name, timeline, options] of segmented)
      expect(read(timeline, options), `${name}: switch on`).toBe("segments-v1");
    const was = exportFlag("segments");
    try {
      __setExportFlag("segments", false);
      // Soft, so that a failure tells every row it reaches, of both kinds.
      for (const [name, timeline, options] of segmented) {
        const door = streamedOf(timeline, options);
        expect(door.segments, `${name}: the door's plan`).toBeUndefined();
        expect(door.transport, `${name}: today's streamed export`).toBe("partition-pipes-v1");
        // Where the dialog sees why the door streams the export, its picture: the streamed job's own population.
        if (byPicture.includes(name))
          expect
            .soft(read(timeline, options), `${name}: the door's plan's own population`)
            .toBe(calibrationEngineOf(door));
        // Read as any export outside the rule is: as the same project on a maker segments are not drawn for.
        expect
          .soft(read(timeline, options), `${name}: as outside the rule`)
          .toBe(read(timeline, options, "nvidia"));
      }
    } finally {
      __setExportFlag("segments", was);
    }
  });
});

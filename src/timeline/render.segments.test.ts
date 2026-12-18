// Long exports in segments (exportSegments.ts, art-daddy/backlog#474 phase 3): the plan a long export the AMD chip encodes gets, against
// today's streamed plan of the same export. The rules held here are the ones the owner's choice A keeps: the segments are today's parts, cut on
// the streamed final's key frame grid (art-daddy/backlog#831), each drawn by its producer's own graph and finished by the streamed final's own
// chain; the sound is today's command; the delivered file's frames, length and sound are the streamed final's; and every export outside the
// rule, a frugal build and a rebuild on the processor are today's plans. The frames themselves are compared on real ffmpeg in
// exportSegments.smoke.e2e.ts; the whole table of exports in the guard.
import { describe, expect, it } from "vitest";

import { __setExportFlag, exportFlag } from "../api/exportFlags";
import { parseAvExpr } from "../test/avExpr";
import { DECODED_FRAME_FIELD } from "./decodedFrames";
import { DECODER_SHARE, FFMPEG_AUTO_THREADS, FRAMES_PER_THREAD } from "./decoderBudget";
import type { ChipMaker } from "./exportEncoder";
import { deliveredPicture, dialogCalibrationEngine } from "./exportOptions";
import { GIB, ceilingBytes } from "./exportPlan";
import { SEGMENTS_AT_ONCE } from "./exportSegments";
import type { Timeline } from "./model";
import {
  buildRenderCommand,
  calibrationEngineOf,
  ladderOf,
  rebuildAtRung,
  rebuildFrugal,
  rebuildOnProcessor,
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

/** Two clips of `seconds` each from two sources, one after the other, with no sound: the chip smoke's projects of two looks across a part's end
 *  (chipOnePass.smoke.e2e.ts `twoLooks`, two 31-second clips at one frame a second on a 4K canvas). */
function twoClips(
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
        clips: [0, 1].map((index) => ({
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

const build = (timeline: Timeline, options: Any = DELIVERABLE): RenderPlan =>
  buildRenderCommand(timeline, "C:/out/film.partial", options);
const streamedOf = (timeline: Timeline, options: Any = DELIVERABLE): RenderPlan =>
  build(timeline, { ...options, segments: false });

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

describe("a long export the AMD chip encodes is drawn in segments", () => {
  it("cuts it at today's parts, a step of sound and one step per part, joined last, and says so on the plan", () => {
    const plan = build(LONG);
    const streamed = streamedOf(LONG);
    expect(streamed.transport).toBe("partition-pipes-v1");
    expect(streamed.steps?.length).toBe(2);
    expect(plan.transport).toBeUndefined();
    expect(plan.selection).toEqual({ ...streamed.selection, backend: "file-sequence-v1" });
    expect(plan.encoder).toBe("chip-amd");
    expect(plan.steps?.map((step) => step.role)).toEqual(["audio", "segment", "segment"]);
    expect(plan.segments).toEqual({ count: 2, frames: [1200, 1200] });
    expect(plan.lean?.segmented).toBe(true);
    // Each part's frames are the segment's: the producers' own lengths.
    expect(streamed.steps?.map((step) => Math.round(step.duration * 30))).toEqual(
      plan.segments?.frames,
    );
  });

  it("delivers the streamed final's file: the same picture size, rate, length, frames and sound", () => {
    const plan = build(LONG);
    const streamed = streamedOf(LONG);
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
    const plan = build(LONG);
    const streamed = streamedOf(LONG);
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

  it("copies the segments' video as the chip made it, in order, each at its own frames over the rate", () => {
    const plan = build(LONG);
    expect(plan.args[plan.args.indexOf("-c:v") + 1]).toBe("copy");
    expect(plan.args).toEqual(
      expect.arrayContaining(["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"]),
    );
    expect(plan.args).not.toContain("h264_amf");
    const list = plan.assFiles.find((one) => one.name === "segments.ffconcat")?.content;
    expect(list).toBe(
      "ffconcat version 1.0\nfile 'seg0.nut'\nduration 40.000000\nfile 'seg1.nut'\nduration 40.000000\n",
    );
  });

  it("starts each of an hour's segments, as ffmpeg reads the plan's list, within half a microsecond of its first frame's time", () => {
    // An hour is cut on the key frame grid of 240 frames into parts of at most a minute: at 30 frames a second 66 parts of 960 and 1,680
    // frames, at 18 frames a second 78 of 480, 720 and 960, whose lengths (26.666... s) are no whole number of microseconds. The concat
    // demuxer keeps whole microseconds of each duration (av_parse_time drops the further digits) and starts each segment at their sum: with
    // the lengths written to nine places LONG's join drifted a tick of its time base by segment 17 (review of #170, P4).
    for (const [fps, count] of [
      [30, 66],
      [18, 78],
    ]) {
      const plan = build(cuts(60, 60, { ...VERTICAL, fps }));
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

  it("draws each segment with its producer's own graph and inputs, then finishes it with the final's chain and encodes it on the chip", () => {
    const plan = build(LONG);
    const streamed = streamedOf(LONG);
    const segments = plan.steps!.filter((step) => step.role === "segment");
    expect(segments, "one segment for each of the streamed engine's parts").toHaveLength(
      streamed.steps!.length,
    );
    for (const [index, segment] of segments.entries()) {
      const producer = streamed.steps![index];
      const drawn = unprefixed(graphOf(streamed, producer.args)).split(";");
      const made = unprefixed(graphOf(plan, segment.args)).split(";");
      // The producer's last chain puts its picture in standard range for the lossless intermediate; the segment's drops the tags the
      // intermediate drops (the step the one pass on the chip takes) and goes on as the final does.
      const last = drawn[drawn.length - 1];
      expect(last).toMatch(/scale=out_range=tv,format=yuv420p\[tv\]$/);
      expect(made.slice(0, drawn.length - 1), `segment ${index}`).toEqual(drawn.slice(0, -1));
      expect(made[drawn.length - 1]).toBe(
        last.replace("scale=out_range=tv,format=yuv420p[tv]", BOUNDARY),
      );
      // The same inputs with the same options, then the brand's.
      const producerInputs = inputsOf(producer.args).map((one) => unprefixed(one.join(" ")));
      const segmentInputs = inputsOf(segment.args).map((one) => unprefixed(one.join(" ")));
      expect(segmentInputs.slice(0, producerInputs.length)).toEqual(producerInputs);
      const brand = segmentInputs.slice(producerInputs.length).join(" ");
      expect(brand).toContain(BRAND.watermark);
      expect(brand.includes(BRAND.endcard), `segment ${index}`).toBe(index === segments.length - 1);
      expect(segment.args[segment.args.indexOf("-c:v") + 1]).toBe("h264_amf");
      expect(segment.args.slice(-3)).toEqual(["-f", "nut", `seg${index}.nut`]);
      expect(segment.args).toContain("-an");
    }
  });

  it("segments a section of a long project over the section's own frames", () => {
    const plan = build(LONG, { ...DELIVERABLE, range: { from: 300, to: 2400 } });
    const streamed = streamedOf(LONG, { ...DELIVERABLE, range: { from: 300, to: 2400 } });
    expect(plan.segments?.frames.reduce((sum, frames) => sum + frames, 0)).toBe(2100);
    expect(plan.duration).toBe(streamed.duration);
    expect(plan.output).toEqual(streamed.output);
  });

  it("cuts every segment on the streamed final's key frame grid and forces its key frames onto it, so the segments joined have exactly its key frames (#831)", () => {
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
    for (const [label, timeline, options] of exports) {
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
    }
    expect(offTheGrid, "joins off the grid").toEqual([]);
    expect(movedFromToday, "exports whose streamed parts join off the grid").toEqual(
      expect.arrayContaining(["a section of LONG", "an hour at 30", "an hour at 18"]),
    );
  });

  it("draws a part with no input in segments too, its key frames on the grid: 80 s of black before 40 one-second cuts, unmarked (review of #236)", () => {
    for (const [label, options] of UNMARKED) {
      const plan = build(GAP, options);
      expect(plan.transport, label).toBeUndefined();
      expect(plan.encoder, label).toBe("chip-amd");
      // Today's parts are 1,800, 900 and 900 frames; cut on the grid, every segment starts on a grid frame.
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

  it("the processor, the other makers, a frugal or plain or capped build, no lean paths, a hand-picked engine, a frame-rate change, the switch off", () => {
    const variants: Any[] = [
      { ...DELIVERABLE, mode: "quality", chip: undefined },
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

  it("a part it must cut again that holds no frame of the key frame grid: 40 clips of a fifth of a second filling one cell of the grid", () => {
    // 80 s of one clip, then `each` seconds of each of 40 clips from 80 s on, then 2 s of one clip, at 30 frames a second: the 40 clips are
    // more sources than one producer reads. Of a fifth of a second they fill the 240 frames from 80 s on, one cell of the grid, which cannot
    // be cut on the grid, so the export keeps today's streamed plan; of two fifths they fill two cells, and the export is drawn in segments.
    const cluster = (each: number): Timeline =>
      ({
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
      }) as Any as Timeline;
    const refused = today(cluster(0.2), DELIVERABLE);
    expect(refused.transport).toBe("partition-pipes-v1");
    expect(refused.encoder).toBe("chip-amd");
    expect(build(cluster(0.4)).segments).toEqual({ count: 4, frames: [1440, 720, 480, 300] });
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
    // Twenty minutes of 4K: its segments alone fit the scratch, with its sound they do not (exportSegments.ts `segmentScratchBytes`).
    [
      "4K, 11 sources, 20 min, AMD (past the scratch with its sound)",
      cuts(10, 120, fourK(30)),
      DELIVERABLE,
    ],
    // The same twenty minutes without its sound: within the scratch, so drawn in segments (confirm review of #178, N1).
    [
      "4K, 10 sources, 20 min without sound, AMD (within the scratch)",
      silent(cuts(10, 120, fourK(30))),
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
  ];

  it.each(rows)("%s", (_name, timeline, options) => {
    const plan = build(timeline, options);
    const output = deliveredPicture(plan.workload, {
      resolution: options.resolution,
      fps: options.fps ?? null,
    });
    const read = dialogCalibrationEngine(plan.workload, output, options.mode ?? "quality", {
      chip: options.chip,
    });
    expect(read === "segments-v1", "the dialog reads the segmented runs").toBe(
      plan.segments !== undefined,
    );
  });

  it("covers both answers: some of the rows are drawn in segments and some are not", () => {
    const segmented = rows.filter(([, timeline, options]) => build(timeline, options).segments);
    expect(segmented.length).toBeGreaterThanOrEqual(3);
    expect(segmented.length).toBeLessThan(rows.length - 3);
  });

  it("holds the edges on the side their rows name: 32 sources one pass, 33 and three songs streamed in segments, 20 min of 4K streamed whole", () => {
    const of = (name: string) =>
      build(...(rows.find(([row]) => row === name)!.slice(1) as [Timeline, Any]));
    const thirtyTwo = of("HD, 32 sources, 62 s, AMD (one pass)");
    expect(thirtyTwo.sources).toHaveLength(32);
    expect(thirtyTwo.transport).toBeUndefined();
    for (const name of ["HD, 33 sources, 64 s, AMD", "HD, 30 cuts and 3 songs, 90 s, AMD"]) {
      expect(of(name).sources, name).toHaveLength(33);
      expect(of(name).segments, name).toBeDefined();
    }
    const twenty = of("4K, 11 sources, 20 min, AMD (past the scratch with its sound)");
    expect(twenty.transport).toBe("partition-pipes-v1");
    expect(twenty.segments).toBeUndefined();
  });

  it("counts the sound in the scratch where the planner counts it: twenty minutes of 4K without sound drawn in segments and with its sound streamed whole, each read by the dialog as its plan's own population (confirm review of #178, N1)", () => {
    const of = (name: string) => {
      const [, timeline, options] = rows.find(([row]) => row === name)!;
      const plan = build(timeline, options);
      const output = deliveredPicture(plan.workload, {
        resolution: options.resolution,
        fps: options.fps ?? null,
      });
      const read = dialogCalibrationEngine(plan.workload, output, options.mode, {
        chip: options.chip,
      });
      return { plan, read };
    };
    const without = of("4K, 10 sources, 20 min without sound, AMD (within the scratch)");
    const withSound = of("4K, 11 sources, 20 min, AMD (past the scratch with its sound)");
    // The same picture, rate, length and layers, told apart only by the sound: the planner draws the one without it in segments, and the one
    // with it is past the scratch (exportSegments.ts `segmentScratchBytes`).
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
        dialogCalibrationEngine(plan.workload, output, options.mode, { chip });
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
      return dialogCalibrationEngine(plan.workload, output, options.mode, { chip });
    };
    // The rows drawn in segments while the switch is on, by why the planner streams them: their picture, which the dialog sees, or only their
    // many sources, which it counts for the segments alone and otherwise reads as one pass, as before phase 3.
    const byPicture = [
      "4K, 11 sources, 80 s, AMD",
      "4K, 11 sources, 80 s, AMD, to 480p",
      "4K, 10 sources, 20 min without sound, AMD (within the scratch)",
      "4K, two clips of 31 s at 4, AMD, to 480p",
    ];
    const bySources = [
      "HD, 41 sources, 80 s, AMD",
      "HD, 33 sources, 64 s, AMD",
      "HD, 30 cuts and 3 songs, 90 s, AMD",
      "HD, 41 sources, 80 s at 4, AMD",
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

import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import {
  MemFs,
  makeRunner,
  registerTestDocument,
  resetTestDocuments,
  seededCtx,
} from "../test/timelineKit";
import { ensureTimeline, loadTimeline } from "./engine";
import * as chipTest from "./chipTest";
import type { ChipVerdict } from "./chipTest";
import { __resetDecodedFrames } from "./decodedFrames";
import type { Timeline } from "./model";
import { addClipsTool, addTextClipsTool } from "./placement";
import {
  buildAudioRenderCommand,
  buildLeanRenderCommand,
  buildRenderCommand,
  canvasDuration,
  exportDestination,
  exportFolder,
  exportProgressReporter,
  exportStem,
  exportTimelineTool,
  movedArgs,
  rebuildAtRung,
  rebuildFrugal,
  rebuildOnProcessor,
  rebuildWithin,
  gentlestRung,
  ladderOf,
  renderTimelineTool,
  resolveClipSources,
  runRenderPlan,
  seekMarginFor,
  spendsExtraMemory,
  type RenderPlan,
} from "./render";
import { readLeanFlags } from "./leanOptions";
import { gradeFilters } from "./lookFormula";
import { joinPath, ProjectStoreAccess, type FsLike } from "../tools/store";
import { buildScene } from "../preview/scene";
import {
  __resetExportQueue,
  listExportRecords,
  retryExport,
  whenExportsSettle,
} from "./exportQueue";
import { __resetJobNotes, pendingJobNotes } from "../store/jobNotes";
import { useExportJob } from "../store/exportJob";
import {
  CHIP_ONE_PASS_MAX_CLIPS,
  EXPORT_SPEED_REVISION,
  STREAMED_PART_SECONDS,
  estimateForDialog,
  exceedsOnePass,
  finalEncoderPolicy,
} from "./exportOptions";
import { __setExportFlag } from "../api/exportFlags";
import { savedBesideNote } from "./exportWords";
import { estimate } from "./estimator";
import { summarizeRenderWorkload } from "./renderPlan";
import * as host from "../platform/host";
import type { ClientToolContext } from "../tools/context";
import { inspectTimelineTool } from "../tools/inspect";
import { createLookDecoder } from "../tools/lookDecode";
import { proxyRel } from "../preview/proxyPaths";
import { BUNDLED_FACES } from "./fontMetrics.data";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** Each [V4+ Styles] row as {family, em}: libass's Fontsize is the face's Windows ascent + descent,
 *  so the em it draws is Fontsize over that ratio, read from the font's own numbers (UJ-032). */
function styleEms(ass: string): Array<{ family: string; em: number }> {
  return ass
    .split("\n")
    .filter((l) => l.startsWith("Style:"))
    .map((l) => {
      const [, family, size] = l.split(",");
      const f = BUNDLED_FACES[family];
      return { family, em: Number(size) / ((f.winAscent + f.winDescent) / f.upm) };
    });
}

// seededCtx installs a per-project open-document resolver; reset it between tests so the bare-store
// suites below (which seed timeline.json on disk and expect the no-document read path) don't pick up
// a prior test's in-memory document.
afterEach(resetTestDocuments);
// Both are module-level: a destination left reserved would make the NEXT test's export refuse.
afterEach(async () => {
  await whenExportsSettle();
  __resetExportQueue();
  __resetJobNotes();
});

// A seconds-view timeline (what buildRenderCommand consumes).
function tl(clips: Any[], canvas = { width: 1920, height: 1080, fps: 30 }): Timeline {
  const tracks: Any[] = [];
  clips.forEach((c, i) =>
    tracks.push({
      id: c.kind === "audio" ? `a${i}` : `v${i}`,
      kind: c.kind ?? "video",
      z: i,
      clips: [c],
    }),
  );
  return { canvas, tracks } as Timeline;
}

/** One entry per `-i` of a command: the input, and the options between the previous input and it (its own input options). */
function optionsBeforeEachInput(args: string[]): { input: string; options: string[] }[] {
  const entries: { input: string; options: string[] }[] = [];
  let start = 0;
  args.forEach((arg, index) => {
    if (arg !== "-i") return;
    entries.push({ input: args[index + 1], options: args.slice(start, index) });
    start = index + 2;
  });
  return entries;
}

/** The decoder thread count among an input's own options, or null when it carries none. */
function decoderThreadsOfInput(options: string[]): number | null {
  const at = options.indexOf("-threads:v");
  return at >= 0 ? Number(options[at + 1]) : null;
}

/** Every input of a command with the decoder thread count it carries (null: none). */
function decoderFlags(args: string[]): { input: string; threads: number | null }[] {
  return optionsBeforeEachInput(args).map((entry) => ({
    input: entry.input,
    threads: decoderThreadsOfInput(entry.options),
  }));
}

describe("combined-workload preparation", () => {
  it("refuses irreducible experimental reader overages instead of bypassing the partition rail", () => {
    const make = (count: number) =>
      tl(
        Array.from({ length: count }, (_, index) => ({
          id: `simultaneous-${index}`,
          media_ref: `/source-${index}.mp4`,
          source_in: 0,
          source_out: 1 / 30,
          timeline_in: 0,
          timeline_out: 1 / 30,
        })),
      );
    expect(() =>
      buildRenderCommand(make(32), "/accepted.mp4", { engine: "partition-pipes-v1" }),
    ).not.toThrow();
    expect(() =>
      buildRenderCommand(make(33), "/refused.mp4", { engine: "partition-pipes-v1" }),
    ).toThrow("native reader budget");
  });

  it("prepares two hours of 4K60 with5000clips and16simultaneous sources inside native receipt bounds", () => {
    const frames = 2 * 60 * 60 * 60;
    const model: Timeline = {
      units: "frames",
      canvas: { width: 3840, height: 2160, fps: 60 },
      tracks: [],
    };
    for (let layer = 0; layer < 16; layer++) {
      const count = 312 + (layer < 8 ? 1 : 0);
      model.tracks.push({
        id: `layer-${layer}`,
        kind: "video",
        z: layer,
        clips: Array.from({ length: count }, (_, index) => {
          const start = Math.floor((index * frames) / count);
          const end = Math.floor(((index + 1) * frames) / count);
          return {
            id: `layer-${layer}-${index}`,
            kind: "video",
            media_ref: `C:/export-qualification/source-${layer}.mp4`,
            source_in: 0,
            source_out: end - start,
            timeline_in: start,
            timeline_out: end,
            transform: {
              position: { x: ((layer % 4) + 0.5) / 4, y: (Math.floor(layer / 4) + 0.5) / 4 },
              scale: 0.25,
            },
          };
        }),
      });
    }
    model.tracks.push({
      id: "music",
      kind: "audio",
      z: 0,
      clips: [
        {
          id: "score",
          kind: "audio",
          media_ref: "C:/export-qualification/stereo-score.wav",
          source_in: 0,
          source_out: frames,
          timeline_in: 0,
          timeline_out: frames,
          fade: { in: 60, out: 60 },
        },
      ],
    });
    const started = performance.now();
    const plan = buildRenderCommand(model, "C:/export-qualification/.stage.partial", {
      engine: "partition-pipes-v1",
    });
    const elapsedMs = performance.now() - started;
    expect(plan.duration).toBe(7200);
    expect(plan.steps!.reduce((sum, step) => sum + Math.round(step.duration * 60), 0)).toBe(frames);
    expect(plan.steps!.length).toBeLessThanOrEqual(4096);
    const native = {
      id: "qualification",
      lane: "export",
      program: "ffmpeg",
      args: plan.steps![0].args,
      steps: [...plan.steps!.slice(1).map((step) => step.args), plan.args],
      cwd: "C:/owned-app/work/qualification",
      meta: {
        kind: "export",
        renderTransport: plan.transport,
        plan: { sources: plan.sources, output: plan.output, duration: plan.duration },
      },
    };
    const receiptBytes = new TextEncoder().encode(JSON.stringify(native)).length;
    const stagedBytes = plan.assFiles.reduce(
      (sum, file) => sum + new TextEncoder().encode(file.content).length,
      0,
    );
    const maxInputs = Math.max(
      ...plan.steps!.map((step) => step.args.filter((argument) => argument === "-i").length),
    );
    console.log(
      JSON.stringify({
        qualificationPreparationOnly: true,
        visualClips: 5000,
        simultaneousVideoSources: 16,
        frames,
        partitions: plan.steps!.length,
        elapsedMs,
        receiptBytes,
        stagedBytes,
        maxInputs,
        mediaRendered: false,
      }),
    );
    expect(
      maxInputs,
      "experimental partitions must bound video decoder fan-in to32 plus the single score input",
    ).toBeLessThanOrEqual(33);
    expect(
      receiptBytes,
      "native request alone must fit the retained receipt byte budget",
    ).toBeLessThan(8 * 1024 * 1024);
  }, 120_000);
});

describe("canvasDuration", () => {
  it("is the max timeline_out", () => {
    expect(
      canvasDuration(
        tl([{ media_ref: "a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 }]),
      ),
    ).toBe(2);
    expect(
      canvasDuration({ canvas: { width: 1, height: 1, fps: 30 }, tracks: [] } as Timeline),
    ).toBe(0);
  });

  // A hidden track never reaches the picture, but it used to set the LENGTH: a 15.8s cut exported
  // as a 40.8s file with 25 seconds of black on the end, and the only workaround was to delete the
  // track instead of hiding it. The rule is that the length and the content are decided by the same
  // gate ΓÇö stated here as an outcome, so it survives a rewrite of how the gate is asked.
  const twoTracks = (flag: Record<string, unknown>): Timeline =>
    ({
      canvas: { width: 16, height: 16, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "keep",
              media_ref: "a.mp4",
              kind: "video",
              source_in: 0,
              source_out: 2,
              timeline_in: 0,
              timeline_out: 2,
            },
          ],
        },
        {
          id: "v2",
          kind: "video",
          z: 1,
          ...flag,
          clips: [
            {
              id: "long",
              media_ref: "b.mp4",
              kind: "video",
              source_in: 0,
              source_out: 9,
              timeline_in: 0,
              timeline_out: 9,
            },
          ],
        },
      ],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

  it("ignores a HIDDEN track's length, because the picture ignores its pixels", () => {
    expect(canvasDuration(twoTracks({}))).toBe(9); // control: visible, so it counts
    expect(canvasDuration(twoTracks({ hidden: true }))).toBe(2);
  });

  it("ignores a MUTED audio track's length for the same reason", () => {
    const audio = (flag: Record<string, unknown>): Timeline =>
      ({
        canvas: { width: 16, height: 16, fps: 30 },
        tracks: [
          {
            id: "v1",
            kind: "video",
            z: 0,
            clips: [
              {
                id: "keep",
                media_ref: "a.mp4",
                kind: "video",
                source_in: 0,
                source_out: 2,
                timeline_in: 0,
                timeline_out: 2,
              },
            ],
          },
          {
            id: "a1",
            kind: "audio",
            z: 1,
            ...flag,
            clips: [
              {
                id: "bed",
                media_ref: "m.mp3",
                kind: "audio",
                source_in: 0,
                source_out: 9,
                timeline_in: 0,
                timeline_out: 9,
              },
            ],
          },
        ],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any;
    expect(canvasDuration(audio({}))).toBe(9);
    expect(canvasDuration(audio({ mute: true }))).toBe(2);
  });

  // NOT covered on purpose: a user-DISABLED clip still sets the length. `suppressClip` writes the
  // same flag for a technical reason (a source with no audio stream), so reading it here made a
  // perfectly normal export report zero seconds. Named residual, not an oversight.
  it("a disabled clip still counts, because `disabled` has two meanings today", () => {
    const t = twoTracks({});
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (t.tracks[1].clips as any)[0].disabled = true;
    expect(canvasDuration(t)).toBe(9);
  });
});

describe("buildRenderCommand — one frame (UJ-012)", () => {
  // A look at one frame used to encode the timeline from frame 0 to it: 14 minutes of encode for
  // six frames. The pixels are proven equal to the export in frameWindow.smoke.e2e.ts; these pin
  // the COST, which is what the users paid: what gets opened, and how far into it decoding starts.
  const inputsOf = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === "-i");
  const seekOf = (args: string[], file: string): number =>
    Number(args[args.lastIndexOf("-ss", args.indexOf(file)) + 1]);
  /** Fifty 10-second clips back to back: a 500 s timeline. */
  const fifty = (): Timeline =>
    ({
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: Array.from({ length: 50 }, (_, i) => ({
            media_ref: `/c${i}.mp4`,
            source_in: 0,
            source_out: 10,
            timeline_in: i * 10,
            timeline_out: i * 10 + 10,
          })),
        },
      ],
    }) as Timeline;

  it("opens only the clip on screen, however long the timeline", () => {
    const plan = buildRenderCommand(fifty(), "/f.png", {}, { frame: 30 * 255 });
    expect(inputsOf(plan.args)).toEqual(["/c25.mp4"]);
    // the export of the same timeline opens all fifty
    expect(inputsOf(buildRenderCommand(fifty(), "/o.mp4").args)).toHaveLength(50);
  });

  it("at a cut opens both sides of it and nothing else", () => {
    expect(inputsOf(buildRenderCommand(fifty(), "/f.png", {}, { frame: 30 * 260 }).args)).toEqual([
      "/c25.mp4",
      "/c26.mp4",
    ]);
  });

  it("starts decoding a few seconds before the frame, nine minutes in", () => {
    const tenMinutes = tl([
      { media_ref: "/long.mp4", source_in: 0, source_out: 600, timeline_in: 0, timeline_out: 600 },
    ]);
    const seek = seekOf(
      buildRenderCommand(tenMinutes, "/f.png", {}, { frame: 30 * 540 }).args,
      "/long.mp4",
    );
    // two seconds early on purpose, so a gap in a screen recording is filled like the export fills it
    expect(seek).toBeGreaterThan(537);
    expect(seek).toBeLessThanOrEqual(540);
    // the same clip in an export still starts at its source_in
    expect(seekOf(buildRenderCommand(tenMinutes, "/o.mp4").args, "/long.mp4")).toBe(0);
  });

  // art-daddy/backlog#273: the two seconds are for a source with gaps in its frames. A source a look's probe says has none
  // needs only the fps filter's frames before the window, so its seek lands one second early; nothing a look can ask
  // makes it land later than one second or earlier than two.
  it("lands one second early for a source the look says has no gaps, two otherwise, and never outside that", () => {
    const tenMinutes = tl([
      { media_ref: "/long.mp4", source_in: 0, source_out: 600, timeline_in: 0, timeline_out: 600 },
    ]);
    const seek = (margin?: (path: string) => number): number =>
      seekOf(
        buildRenderCommand(
          tenMinutes,
          "/f.png",
          {},
          { frame: 30 * 540, ...(margin ? { seekMargin: margin } : {}) },
        ).args,
        "/long.mp4",
      );
    expect(seek()).toBe(538);
    expect(seek(() => 2)).toBe(538);
    expect(seek(() => 1)).toBe(539);
    for (const asked of [0, 0.5, -3, Number.NaN, 1.9, 5, 99, Infinity])
      expect([538, 539], `seekMargin ${asked}`).toContain(seek(() => asked));
    // the graph moves the clock back by exactly what the seek moved
    const graph = (margin: number): string => {
      const args = buildRenderCommand(
        tenMinutes,
        "/f.png",
        {},
        { frame: 30 * 540, seekMargin: () => margin },
      ).args;
      return args[args.indexOf("-filter_complex") + 1];
    };
    expect(graph(1)).toContain("setpts=PTS-1/TB");
    expect(graph(2)).toContain("setpts=PTS-2/TB");
  });

  // art-daddy/backlog#273: a window that seeked early decoded up to two seconds of frames before its own, and one that did
  // not (a frame under a second into its clip, the incoming clip of a transition) decoded every frame from the clip's
  // start; each of them was cropped, flipped and scaled to its box (the canvas, for a full-screen layer), graded and
  // blurred before the overlay threw it away. In a window, a video layer now runs the fps filter, its pads and its place
  // on the timeline first, then trims every frame before the window, and only then works on pixels. An export keeps its
  // order.
  it("cuts a window's layer to the frames it can show before any work on their pixels; an export keeps its order", () => {
    const clip = (extra = {}) => ({
      media_ref: "/long.mp4",
      source_in: 0,
      source_out: 600,
      timeline_in: 0,
      timeline_out: 600,
      fit: "cover",
      crop: { left: 0.1, right: 0.1 },
      flip: { h: true },
      transform: { scale: 0.8 },
      color: { contrast: 1.2 },
      effects: [{ type: "blur", params: { radius: 8 } }],
      ...extra,
    });
    const chainOf = (args: string[]): string => {
      const graph = args[args.indexOf("-filter_complex") + 1];
      return graph.split(";").find((part) => part.startsWith("[0:v]")) ?? "";
    };
    const firstAt = (chain: string, filters: string[]): number =>
      Math.min(
        ...filters.map((f) => chain.indexOf(f)).filter((i) => i >= 0),
        Number.POSITIVE_INFINITY,
      );
    const pixelWork = ["crop=", "hflip", "vflip", "scale=", "pad=", "lutrgb=", "gblur="];
    const trimOf = (chain: string): number => Number(/trim=start_pts=(\d+)/.exec(chain)?.[1]);
    for (const [frame, seeked] of [
      [30 * 540, true], // deep in: seeked, two seconds early
      [12, false], // under a second in: not seeked
    ] as const) {
      const look = chainOf(buildRenderCommand(tl([clip()]), "/f.png", {}, { frame }).args);
      expect(/setpts=PTS-\d+\/TB/.test(look), `frame ${frame}`).toBe(seeked);
      const firstPixels = firstAt(look, pixelWork);
      expect(look.indexOf("fps=fps=30")).toBeGreaterThan(-1);
      expect(look.indexOf("fps=fps=30")).toBeLessThan(firstPixels);
      expect(look.indexOf("trim=start_pts=")).toBeLessThan(firstPixels);
      // every frame before the window goes, but the last one stamped before it (the overlay may draw that one)
      expect(trimOf(look)).toBe(frame - 2);
      // the same filters, the same once each: only the order moved
      expect(look.match(/fps=fps=/g)).toHaveLength(1);
    }
    const exported = chainOf(buildRenderCommand(tl([clip()]), "/o.mp4").args);
    expect(exported.indexOf("fps=fps=30")).toBeGreaterThan(firstAt(exported, ["crop=", "scale="]));
    expect(exported).not.toContain("trim=start_pts=");
    // a temporal effect keeps the frames it needs before the one shown, and slow motion the last frame stamped before it
    const motion = chainOf(
      buildRenderCommand(
        tl([clip({ effects: [{ type: "motion", params: { frames: 6 } }] })]),
        "/f.png",
        {},
        { frame: 30 * 540 },
      ).args,
    );
    expect(trimOf(motion)).toBe(30 * 540 - 7 - 2);
    const slow = chainOf(
      buildRenderCommand(
        tl([clip({ speed: 0.25, source_out: 150 })]),
        "/f.png",
        {},
        { frame: 30 * 540 },
      ).args,
    );
    expect(trimOf(slow)).toBe(30 * 540 - 4 - 1);
  });

  // art-daddy/backlog#273, 16 Dec 2026: a look's report tells decoding from compositing by the first frame each layer
  // logs past its cut (tools/lookPhases.ts). Only a window that asks carries the mark, and it passes the frames through
  // as they are; an export's command never carries it.
  it("marks each of a window's video layers right after its cut when the look asks, and never an export's", () => {
    const layers = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [0, 1].map((z) => ({
        id: `t${z}`,
        kind: "video",
        z,
        clips: [
          {
            media_ref: `/v${z}.mp4`,
            source_in: 0,
            source_out: 600,
            timeline_in: 0,
            timeline_out: 600,
            color: { contrast: 1.2 },
          },
        ],
      })),
    } as Timeline;
    const graphOf = (args: string[]): string => args[args.indexOf("-filter_complex") + 1];
    const marked = graphOf(
      buildRenderCommand(layers, "/f.png", {}, { frame: 300, marks: true }).args,
    );
    for (const i of [0, 1]) {
      const chain = marked.split(";").find((part) => part.startsWith(`[${i}:v]`)) ?? "";
      expect(chain, `layer ${i}`).toMatch(/trim=start_pts=\d+,showinfo=checksum=0,/);
    }
    expect(marked.match(/showinfo/g)).toHaveLength(2);
    expect(graphOf(buildRenderCommand(layers, "/f.png", {}, { frame: 300 }).args)).not.toContain(
      "showinfo",
    );
    expect(graphOf(buildRenderCommand(layers, "/o.mp4").args)).not.toContain("showinfo");
  });

  // art-daddy/backlog#273: a look's command brings its share of the PC's decoder threads (tools/lookPool.ts); each of its
  // video inputs decodes on at most that share and never on more than today's count; without one it keeps today's count.
  it("caps each of a window's video inputs at the look's thread share, never above today's count, and keeps today's count without one", () => {
    const layers = (n: number) =>
      ({
        canvas: { width: 1920, height: 1080, fps: 30 },
        tracks: Array.from({ length: n }, (_, z) => ({
          id: `t${z}`,
          kind: "video",
          z,
          clips: [
            {
              media_ref: `/v${z}.mp4`,
              source_in: 0,
              source_out: 60,
              timeline_in: 0,
              timeline_out: 60,
              transform: { scale: 0.5 },
            },
          ],
        })),
      }) as Timeline;
    const threadsOf = (args: string[]): (number | null)[] =>
      optionsBeforeEachInput(args).map((e) => {
        const at = e.options.indexOf("-threads:v");
        return at < 0 ? null : Number(e.options[at + 1]);
      });
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 32 }), (n, share) => {
        const today = threadsOf(buildRenderCommand(layers(n), "/f.png", {}, { frame: 30 }).args);
        const look = threadsOf(
          buildRenderCommand(layers(n), "/f.png", {}, { frame: 30, threads: share }).args,
        );
        expect(look).toHaveLength(n);
        look.forEach((threads, i) => {
          expect(threads).not.toBeNull();
          expect(threads!).toBeGreaterThanOrEqual(1);
          expect(threads!).toBeLessThanOrEqual(share);
          // the share is each input's, not split between them: a look with room decodes as fast as today
          expect(threads).toBe(today[i] === null ? share : Math.min(share, today[i]!));
        });
      }),
    );
    expect(threadsOf(buildRenderCommand(layers(3), "/f.png", {}, { frame: 30 }).args)).toEqual([
      8, 8, 8,
    ]); // decoderThreads' own count for three inputs
    expect(
      threadsOf(buildRenderCommand(layers(3), "/f.png", {}, { frame: 30, threads: 4 }).args),
    ).toEqual([4, 4, 4]);
    expect(
      threadsOf(buildRenderCommand(layers(2), "/f.png", {}, { frame: 30, threads: 4 }).args),
    ).toEqual([4, 4]); // ffmpeg's own choice today, the share in a look
  });

  it("asks for the one-second margin only when a probe says the frames come at one constant rate", () => {
    fc.assert(
      fc.property(fc.double({ min: 1, max: 240, noNaN: true }), (rate) => {
        expect(seekMarginFor({ fps: rate, avg_fps: rate })).toBe(1);
        // an average below the nominal rate means frames are missing somewhere: a gap to bridge
        expect(seekMarginFor({ fps: rate, avg_fps: rate * 0.99 })).toBe(2);
        expect(seekMarginFor({ fps: rate, avg_fps: rate * 1.01 })).toBe(2);
      }),
    );
    // 29.97 is one constant rate whichever way it is written
    expect(seekMarginFor({ fps: 30000 / 1001, avg_fps: 2997 / 100 })).toBe(1);
    for (const video of [
      null,
      undefined,
      {},
      { fps: 30 },
      { avg_fps: 30 },
      { fps: 0, avg_fps: 0 },
      { fps: -30, avg_fps: -30 },
      { fps: Number.NaN, avg_fps: 30 },
      { fps: "30/1", avg_fps: "30/1" },
      { fps: Infinity, avg_fps: Infinity },
    ])
      expect(seekMarginFor(video as Any), JSON.stringify(video)).toBe(2);
  });

  // art-daddy/backlog#273, the look switch (tools/lookLean.ts, on as it ships): a look may composite at its own size.
  // The renderer stays the export's; the canvas, every box and every size in pixels shrink by one factor, and text keeps
  // the canvas as its script's coordinates so libass scales it with the picture.
  describe("composited at the look's own size", () => {
    const portrait = (): Timeline =>
      ({
        canvas: { width: 1080, height: 1920, fps: 30 },
        tracks: [
          {
            id: "v",
            kind: "video",
            z: 0,
            clips: [
              {
                media_ref: "/clip.mp4",
                source_in: 0,
                source_out: 60,
                timeline_in: 0,
                timeline_out: 60,
                fit: "cover",
                transform: { position: { x: 0.25, y: 0.5 }, scale: 0.5 },
                glow: 50,
                effects: [
                  { type: "blur", params: { radius: 18 } },
                  { type: "sharpen", params: { sharpness: 1 } },
                  { type: "clarity", params: { clarity: 0.5 } },
                  { type: "denoise", params: { strength: 4 } },
                ],
              },
            ],
          },
          {
            id: "t",
            kind: "text",
            z: 1,
            clips: [{ kind: "text", text: "Caption", timeline_in: 0, timeline_out: 60 }],
          },
        ],
      }) as Timeline;
    const graphOf = (plan: RenderPlan): string =>
      plan.args[plan.args.indexOf("-filter_complex") + 1];
    const look = (composite?: { w: number; h: number }) =>
      buildRenderCommand(
        portrait(),
        "/f.png",
        {},
        { frame: 30, ...(composite ? { composite } : {}) },
      );
    const number = (graph: string, re: RegExp): number[] =>
      [...graph.matchAll(re)].map((m) => Number(m[1]));

    it("draws the canvas and every box at the smaller size", () => {
      const full = graphOf(look());
      const small = graphOf(look({ w: 432, h: 768 }));
      expect(full).toContain("s=1080x1920");
      expect(small).toContain("s=432x768");
      expect(small).not.toContain("1080x1920");
      // the half-size box at a quarter of the width: 540x960 at the canvas, 216x384 at 0.4
      expect(full).toContain("scale=540:960");
      expect(small).toContain("scale=216:384");
    });

    it("scales every size in pixels by the same factor: blur, glow, sharpen and clarity kernels, denoise's spatial strengths", () => {
      const full = graphOf(look());
      const small = graphOf(look({ w: 432, h: 768 }));
      const sigmas = (g: string) => number(g, /gblur=sigma=([0-9.]+)/g);
      // the blur effect's and the glow's
      expect(sigmas(full)).toEqual([18, 7]);
      expect(sigmas(small).map((s) => Math.round(s * 1000) / 1000)).toEqual([7.2, 2.8]);
      expect(number(full, /luma_msize_x=(\d+)/g)).toEqual([5, 7]);
      for (const k of number(small, /luma_msize_x=(\d+)/g)) {
        expect(k % 2, "an unsharp kernel is odd").toBe(1);
        expect(k).toBeGreaterThanOrEqual(3);
      }
      expect(full).toContain("hqdn3d=4.0000");
      expect(small).toContain(
        "hqdn3d=luma_spatial=1.6000:chroma_spatial=1.2000:luma_tmp=6.0000:chroma_tmp=4.5000",
      );
    });

    it("keeps the canvas as the text's script coordinates, so libass scales the text with the picture", () => {
      const small = look({ w: 432, h: 768 });
      const script = small.assFiles.find((f) => f.name.includes("cap_band"))!.content;
      expect(script).toContain("PlayResX: 1080");
      expect(script).toContain("PlayResY: 1920");
      expect(script).toEqual(look().assFiles.find((f) => f.name.includes("cap_band"))!.content);
    });

    it("is the export's window when the size is not smaller, or not asked; an export never has one", () => {
      for (const composite of [
        { w: 1080, h: 1920 },
        { w: 2160, h: 3840 },
        { w: Number.NaN, h: 768 },
      ])
        expect(look(composite).args, JSON.stringify(composite)).toEqual(look().args);
      expect(graphOf(buildRenderCommand(portrait(), "/o.mp4"))).toContain("s=1080x1920");
    });
  });

  // ...and may read a layer from the file's preview copy: the same graph and seek, another file after `-i`.
  it("reads a video input from the file a look names, and still names the input by its own path", () => {
    const timeline = tl([
      { media_ref: "/clip.mp4", source_in: 0, source_out: 600, timeline_in: 0, timeline_out: 600 },
      { media_ref: "/other.mp4", source_in: 0, source_out: 600, timeline_in: 0, timeline_out: 600 },
    ]);
    const window = { frame: 30 * 540 };
    const plain = buildRenderCommand(timeline, "/f.png", {}, window);
    const copied = buildRenderCommand(
      timeline,
      "/f.png",
      {},
      {
        ...window,
        input: (p) => (p === "/clip.mp4" ? "C:/proj/internals/cache/proxies/c.r4.mp4" : p),
      },
    );
    expect(inputsOf(copied.args)).toEqual([
      "C:/proj/internals/cache/proxies/c.r4.mp4",
      "/other.mp4",
    ]);
    // nothing but the file changed: the same seek, the same graph
    expect(
      copied.args.map((a) => (a === "C:/proj/internals/cache/proxies/c.r4.mp4" ? "/clip.mp4" : a)),
    ).toEqual(plain.args);
    expect(copied.sources.map((s) => s.path)).toEqual(["/clip.mp4", "/other.mp4"]);
  });

  it("gives each VIDEO input the decoder options a look asks for, before its own -i, and nothing else changes", () => {
    const hw = ["-hwaccel", "d3d11va"];
    const timeline = tl([
      { media_ref: "/clip.mp4", source_in: 0, source_out: 10, timeline_in: 0, timeline_out: 10 },
      { media_ref: "/pic.png", timeline_in: 0, timeline_out: 10 },
    ]);
    const asked: string[] = [];
    const plain = buildRenderCommand(timeline, "/f.png", {}, { frame: 30 });
    const withHw = buildRenderCommand(
      timeline,
      "/f.png",
      {},
      {
        frame: 30,
        decode: (path) => {
          asked.push(path);
          return hw;
        },
      },
    );
    const byInput = (args: string[]) =>
      Object.fromEntries(optionsBeforeEachInput(args).map((e) => [e.input, e.options]));
    const got = byInput(withHw.args);
    expect(got["/clip.mp4"]).toEqual(expect.arrayContaining(hw));
    // a picture has nothing to decode in hardware, and is not even asked about
    expect(got["/pic.png"]).not.toContain("-hwaccel");
    expect(asked).toEqual(["/clip.mp4"]);
    // taking the options out gives back exactly the command the window always made
    expect(
      withHw.args.filter((a, i, all) => !(a === "-hwaccel" || all[i - 1] === "-hwaccel")),
    ).toEqual(plain.args);
    // asking for nothing changes nothing, and an export has no window to ask in
    expect(
      buildRenderCommand(timeline, "/f.png", {}, { frame: 30, decode: () => [] }).args,
    ).toEqual(plain.args);
    expect(buildRenderCommand(timeline, "/o.mp4").args).not.toContain("-hwaccel");
  });

  it("writes one frame and no sound, and a still's loop is cut to the window", () => {
    const plan = buildRenderCommand(
      tl([
        { media_ref: "/bg.png", timeline_in: 0, timeline_out: 600 },
        {
          kind: "audio",
          media_ref: "/m.wav",
          source_in: 0,
          source_out: 600,
          timeline_in: 0,
          timeline_out: 600,
        },
      ]),
      "/f.png",
      {},
      { frame: 30 * 590 },
    );
    expect(plan.args.slice(-4)).toEqual(["-frames:v", "1", "-an", "/f.png"]);
    expect(inputsOf(plan.args)).toEqual(["/bg.png"]); // the music is never opened
    const loop = Number(plan.args[plan.args.indexOf("/bg.png") - 2]);
    expect(loop).toBeLessThan(11); // ~10 s of a 600 s still, not all of it
  });

  it("never moves the progress bar of an export that is running", async () => {
    const job = useExportJob.getState();
    job.begin(null);
    job.update({ phase: "rendering", fraction: 0.5 });
    const ctx: ClientToolContext = {
      store: new ProjectStoreAccess("C:/proj", new MemFs()),
      runner: {
        run: async (_p, _a, _s, _cwd, onOutput) => {
          onOutput?.("frame=1\nout_time_us=2900000\nprogress=end\n");
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    };
    const clip = [
      { media_ref: "/v.mp4", source_in: 0, source_out: 3, timeline_in: 0, timeline_out: 3 },
    ];
    await runRenderPlan(ctx, buildRenderCommand(tl(clip), "/f.png", {}, { frame: 10 }));
    expect(useExportJob.getState().fraction).toBe(0.5);
    // control: the same report from an export render does move it
    await runRenderPlan(ctx, buildRenderCommand(tl(clip), "/o.mp4"));
    expect(useExportJob.getState().fraction).not.toBe(0.5);
    job.reset();
  });
});

// What a running export publishes for the chat card, which belongs to the queue and not to the Export
// dialog: the numbers must arrive even when nobody began the dialog's job (an assistant's export).
describe("the progress an export publishes", () => {
  it("reaches the live feed of an export the menu did not start, with the part it is on", () => {
    const store = useExportJob.getState();
    store.reset();
    store.beginLive("j1");
    try {
      const read = exportProgressReporter({ duration: 10, stepDurations: [2, 3, 5] });
      read("artdaddy_step=1\n");
      read("frame=45\nfps=30\nout_time_us=1500000\nspeed=1.5x\nprogress=continue\n");
      const live = useExportJob.getState().live!;
      expect(live).toMatchObject({ step: 1, steps: 3, frame: 45, speed: 1.5 });
      // Part 1 starts where part 0 ended (2 s): cumulative 3.5 s of 10 s.
      expect(live.fraction).toBeCloseTo(0.35);
      expect(useExportJob.getState().phase).toBe("idle");
    } finally {
      store.endLive("j1");
    }
  });

  it("counts the share made in pictures against the file's own, the end card included, not in the furthest stream's time", () => {
    // A 48 s section and its 2.033 s end card at 30 fps: 1,501 pictures in all. At the timeline's last picture (1,440) the sound has run
    // on to 49 s: the share is 1,440 of 1,501, and the end card's 61 pictures are what is left of it.
    const store = useExportJob.getState();
    store.reset();
    store.beginLive("j5");
    try {
      const read = exportProgressReporter({ duration: 1501 / 30, output: { fps: 30 } });
      read("frame=1440\nfps=30\nout_time_us=49000000\nspeed=1.0x\nprogress=continue\n");
      expect(useExportJob.getState().live!.fraction).toBeCloseTo(1440 / 1501, 6);
      read("frame=1501\nfps=30\nout_time_us=50033333\nspeed=1.0x\nprogress=continue\n");
      expect(useExportJob.getState().live!.fraction).toBe(1);
    } finally {
      store.endLive("j5");
    }
    // Without the frame rate the output time is all there is.
    store.beginLive("j6");
    try {
      exportProgressReporter({ duration: 1501 / 30 })(
        "frame=1440\nfps=30\nout_time_us=49000000\nspeed=1.0x\nprogress=continue\n",
      );
      expect(useExportJob.getState().live!.fraction).toBeCloseTo(49 / (1501 / 30), 6);
    } finally {
      store.endLive("j6");
    }
  });

  it("counts nothing made before the first picture, however far the sound has taken the output time, and the bar never goes back when the first picture lands", () => {
    // QA's slow PC of 2 Dec: 301 pictures (8 s and the end card); before the first picture ffmpeg's output time ran ahead with the sound
    // and the bar read 3, 11 and 16 %, then 2 % at the first picture (6 of 301).
    const store = useExportJob.getState();
    store.reset();
    store.beginLive("j7");
    try {
      const read = exportProgressReporter({ duration: 301 / 30, output: { fps: 30 } });
      const shares: number[] = [];
      for (const [frame, outMs] of [
        [0, 256],
        [0, 1084],
        [0, 1555],
        [6, 1800],
        [14, 2070],
      ]) {
        read(
          `frame=${frame}\nfps=0.5\nout_time_us=${outMs * 1000}\nspeed=0.05x\nprogress=continue\n`,
        );
        shares.push(useExportJob.getState().live!.fraction!);
      }
      expect(shares.slice(0, 3)).toEqual([0, 0, 0]);
      expect(shares[3]).toBeCloseTo(6 / 301, 9);
      expect(shares[4]).toBeCloseTo(14 / 301, 9);
      // A feed that reports less than it has made (a part started again, a stray block) does not take the bar back.
      read("frame=3\nfps=0.5\nout_time_us=900000\nspeed=0.05x\nprogress=continue\n");
      expect(useExportJob.getState().live!.fraction).toBeCloseTo(14 / 301, 9);
    } finally {
      store.endLive("j7");
    }
  });

  it("leaves the part out for a render made in one process", () => {
    const store = useExportJob.getState();
    store.reset();
    store.beginLive("j2");
    try {
      exportProgressReporter({ duration: 10 })(
        "frame=30\nfps=30\nout_time_us=1000000\nspeed=1.0x\nprogress=continue\n",
      );
      expect(useExportJob.getState().live).toMatchObject({ step: null, steps: null, frame: 30 });
    } finally {
      store.endLive("j2");
    }
  });
});

describe("buildRenderCommand", () => {
  it("range readers obey the shared half-open visibility bounds at both cut edges", () => {
    const authored = tl(
      Array.from({ length: 3 }, (_, index) => ({
        media_ref: `/cut-${index}.mp4`,
        source_in: 0,
        source_out: 1,
        timeline_in: index,
        timeline_out: index + 1,
      })),
    );
    const inputsOf = (args: string[]) => args.filter((_, index) => args[index - 1] === "-i");
    expect(
      inputsOf(buildRenderCommand(authored, "/middle.mp4", { range: { from: 30, to: 60 } }).args),
    ).toEqual(["/cut-1.mp4"]);
    expect(
      inputsOf(buildRenderCommand(authored, "/first.mp4", { range: { from: 0, to: 30 } }).args),
    ).toEqual(["/cut-0.mp4"]);
    expect(
      inputsOf(buildRenderCommand(authored, "/last.mp4", { range: { from: 60, to: 90 } }).args),
    ).toEqual(["/cut-2.mp4"]);
  });

  // art-daddy/backlog#1100: ffmpeg rebuilt the graph where a video's picture size changed, and could then wait for ever. Such a video keeps its
  // first graph only where every filter after it takes the new size (`takesNewSizes`; leanTransitions.smoke.e2e.ts renders it). Elsewhere, and
  // for a file not read as stored (decodedFrames.ts `parseAsStored`), the command is today's.
  const zoom = {
    scale: [
      { t: 0, v: 1 },
      { t: 1, v: 1.5 },
    ],
  };
  it.each([
    ["fitted inside its box", {}, true, true],
    ["turned and faded", { rotate: 10, fade: { in: 5 } }, true, true],
    [
      "stretched, graded and glowing",
      { fit: "stretch", color: { exposure: 0.2 }, glow: 40 },
      true,
      true,
    ],
    ["zooming", { transform: zoom }, true, true],
    ["covering its box", { fit: "cover" }, true, false],
    ["cropped", { crop: { left: 0.1 } }, true, false],
    ["mirrored", { flip: { h: true } }, true, false],
    ["flipped upside down", { flip: { v: true } }, true, false],
    ["stretched and flipped upside down", { fit: "stretch", flip: { v: true } }, true, false],
    ["fitted and graded", { color: { exposure: 0.2 } }, true, false],
    ["fitted and glowing", { glow: 40 }, true, false],
    ["zooming and turned", { transform: zoom, rotate: 10 }, true, false],
    ["zooming and faded", { transform: zoom, fade: { in: 5 } }, true, false],
    ["not read as stored by the load", {}, false, false],
  ])(
    "a video %s keeps its first graph when its size changes: %#",
    (_name, extra, stored, keeps) => {
      const clip = {
        media_ref: "/v.mp4",
        source_in: 0,
        source_out: 2,
        timeline_in: 0,
        timeline_out: 2,
        decoded_frame: { width: 1920, height: 1080, pixFmt: "yuv420p" },
        ...(stored ? { decoded_as_stored: true } : {}),
        ...extra,
      };
      const { args } = buildRenderCommand(tl([clip]), "/o.mp4");
      const [first] = optionsBeforeEachInput(args);
      expect(first.options.join(" ").includes("-reinit_filter:v 0")).toBe(keeps);
    },
  );

  // The whole exporter works in seconds. Before this was normalised inside buildRenderCommand, a
  // caller that forgot toSecondsView got a silently 30x-long render plan instead of an error, and
  // the eval oracle's Tier-0 render check had been compiling exactly that plan for every scenario.
  // The rule is stated as "both views compile to the SAME plan", which survives a rewrite of how
  // the conversion happens.
  it("compiles a frames-view timeline to the same plan as its seconds equivalent", () => {
    // `fade` is deliberately NOT in COORD_KEYS ΓÇö it is frames in BOTH views and the exporter
    // divides by fps itself ΓÇö so it carries the same number through either path. Including it
    // here pins that asymmetry, which is the part most likely to be "tidied up" wrongly.
    const clips = (scale: number): Any[] => [
      {
        media_ref: "/v.mp4",
        kind: "video",
        source_in: 0,
        source_out: 2 * scale,
        timeline_in: 0,
        timeline_out: 2 * scale,
        fade: { in: 15, out: 15 },
      },
    ];
    const canvas = { width: 640, height: 360, fps: 30 };
    const seconds = buildRenderCommand(tl(clips(1), canvas), "/o.mp4");
    const frames = buildRenderCommand(
      { ...tl(clips(30), canvas), units: "frames" } as Any,
      "/o.mp4",
    );
    expect(frames.filterComplex).toBe(seconds.filterComplex);
    expect(frames.args).toEqual(seconds.args);
    expect(frames.duration).toBe(2);
  });

  it("automatically selects a backend from captured input pressure without changing safe defaults", () => {
    const small = tl([
      { media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
    ]);
    const many = tl(
      Array.from({ length: 98 }, (_, index) => ({
        media_ref: `/video-${index}.mp4`,
        source_in: 0,
        source_out: 1 / 30,
        timeline_in: index / 30,
        timeline_out: (index + 1) / 30,
      })),
    );
    expect(buildRenderCommand(small, "/small.mp4", { engine: "auto" }).selection).toMatchObject({
      backend: "file-sequence-v1",
      reason: "bounded-single-pass",
    });
    const automatic = buildRenderCommand(many, "/many.mp4", { engine: "auto" });
    expect(automatic.selection).toMatchObject({
      backend: "partition-pipes-v1",
      reason: "input-pressure",
      sourceInputs: 98,
    });
    expect(automatic.transport).toBe("partition-pipes-v1");
    expect(buildRenderCommand(many, "/safe.mp4").selection).toMatchObject({
      backend: "file-sequence-v1",
      reason: "standard-policy",
    });
    const frame = buildRenderCommand(small, "/frame.png", { engine: "auto" }, { frame: 0 });
    expect(frame.selection).toMatchObject({ backend: "file-sequence-v1", reason: "frame" });
    expect(frame.transport).toBeUndefined();
  });

  it("shares a fixed budget of decoder threads between the inputs of a many-input one-pass command, and leaves small commands exactly as they were", () => {
    const sequence = (count: number) =>
      tl(
        Array.from({ length: count }, (_, index) => ({
          media_ref: `/clip-${index}.mp4`,
          source_in: 0,
          source_out: 1,
          timeline_in: index,
          timeline_out: index + 1,
        })),
      );
    // One entry per `-i`: the decoder thread count its own input options carry, or null when it has none.
    const decoderThreadsOf = (args: string[]) => decoderFlags(args).map((entry) => entry.threads);
    for (const engine of [undefined, "file-sequence-v1", "auto"] as const) {
      for (let count = 1; count <= 32; count++) {
        const plan = buildRenderCommand(sequence(count), "/out.mp4", engine ? { engine } : {});
        const label = `${engine} ${count} clips`;
        const threads = decoderThreadsOf(plan.args);
        expect(plan.selection?.backend, label).toBe("file-sequence-v1");
        expect(threads, label).toHaveLength(count);
        if (count <= 2) {
          // The commands of small projects are exactly what they were: no decoder flag at all.
          expect(plan.args, label).not.toContain("-threads:v");
        } else {
          // Every input gets the same allowance, at least one thread, and the command's total stays inside the budget of 24;
          // with room for more than one thread each (up to 12 inputs) it does not hand out just one.
          const each = threads[0] as number;
          expect(
            threads.every((entry) => entry === each),
            label,
          ).toBe(true);
          expect(each, label).toBeGreaterThanOrEqual(1);
          expect(each * count, label).toBeLessThanOrEqual(Math.max(24, count));
          if (count <= 12) expect(each, label).toBeGreaterThanOrEqual(2);
          else expect(each, label).toBe(1);
        }
        // A thread flag after the codec would be the encoder's: the one-pass engine leaves its encoder alone either way.
        expect(plan.args.indexOf("-threads:v", plan.args.lastIndexOf("-c:v")), label).toBe(-1);
      }
    }
    // The streamed engine gave every input one thread before this policy existed, even a single one, and still does.
    const streamed = buildRenderCommand(sequence(1), "/out.mp4", { engine: "partition-pipes-v1" });
    expect(streamed.steps!.length).toBeGreaterThan(0);
    for (const step of streamed.steps!) {
      expect(decoderThreadsOf(step.args).length).toBeGreaterThan(0);
      expect(decoderThreadsOf(step.args).every((entry) => entry === 1)).toBe(true);
    }
    // Beyond 32 sources the automatic policy streams, and its producers decode every input on one thread as well. Its final decodes no
    // clip: it reads the producers' lossless intermediate, on one thread when the processor encodes (its command as before #474), and on as
    // many threads as they cut it into slices when the graphics chip encodes.
    const crowded = buildRenderCommand(sequence(40), "/out.mp4", { engine: "auto" });
    expect(crowded.selection?.backend).toBe("partition-pipes-v1");
    for (const step of crowded.steps!)
      expect(decoderThreadsOf(step.args).every((entry) => entry === 1)).toBe(true);
    expect(decoderFlags(crowded.args)).toEqual([{ input: "segments.ffconcat", threads: 1 }]);
    const crowdedChip = buildRenderCommand(sequence(40), "/out.mp4", {
      engine: "auto",
      mode: "fast",
      chip: "amd",
    });
    expect(crowdedChip.selection?.backend).toBe("partition-pipes-v1");
    const producer = crowdedChip.steps![0].args;
    const slices = Number(producer[producer.indexOf("-slices") + 1]);
    expect(slices).toBeGreaterThan(1);
    expect(decoderFlags(crowdedChip.args)).toEqual([
      { input: "segments.ffconcat", threads: slices },
    ]);
  });

  it("counts only the inputs that decode video: stills and sound do not take a clip over the threshold", () => {
    const video = (index: number) => ({
      media_ref: `/clip-${index}.mp4`,
      source_in: 0,
      source_out: 1,
      timeline_in: index,
      timeline_out: index + 1,
    });
    const stills = Array.from({ length: 6 }, (_, index) => ({
      media_ref: `/still-${index}.png`,
      timeline_in: index,
      timeline_out: index + 1,
    }));
    const sound = Array.from({ length: 4 }, (_, index) => ({
      kind: "audio",
      media_ref: `/sound-${index}.wav`,
      source_in: 0,
      source_out: 1,
      timeline_in: index,
      timeline_out: index + 1,
    }));
    const two = buildRenderCommand(tl([video(0), video(1), ...stills, ...sound]), "/two.mp4");
    expect(two.args).not.toContain("-threads:v");
    const three = buildRenderCommand(
      tl([video(0), video(1), video(2), ...stills, ...sound]),
      "/three.mp4",
    );
    expect(three.args).toContain("-threads:v");
    // The budget belongs to the video inputs only: a still, which decodes one frame, and sound keep the rule they always had (no flag on
    // the one-pass engine), and the three clips share the budget (floor(24 / 3) = 8 each), not ten more inputs' worth.
    const flags = decoderFlags(three.args);
    const of = (extension: string) =>
      flags.filter((entry) => entry.input.endsWith(extension)).map((entry) => entry.threads);
    expect(of(".mp4")).toEqual([8, 8, 8]);
    expect(of(".png")).toEqual(Array(6).fill(null));
    expect(of(".wav")).toEqual(Array(4).fill(null));
    // On the streamed engine every input, a still included, has always been flagged with one thread and still is.
    const streamed = buildRenderCommand(tl([video(0), video(1), video(2), ...stills]), "/s.mp4", {
      engine: "partition-pipes-v1",
    });
    for (const step of streamed.steps!)
      for (const entry of decoderFlags(step.args)) expect(entry.threads, entry.input).toBe(1);
    // No decoder flag in the audio-only pass of the same project, whichever engine plans it: sound has no frame threads to bound.
    for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const)
      expect(
        buildAudioRenderCommand(tl([video(0), video(1), video(2), ...sound]), "/sound.m4a", {
          engine,
        }).args,
        engine,
      ).not.toContain("-threads:v");
  });

  it("leaves the branding inputs and the concat input of a segmented one-pass plan on the rule they had", () => {
    const sequence = (count: number) =>
      tl(
        Array.from({ length: count }, (_, index) => ({
          media_ref: `/clip-${index}.mp4`,
          source_in: 0,
          source_out: 1,
          timeline_in: index,
          timeline_out: index + 1,
        })),
      );
    const branding = { watermark: "/wm.png", endcard: "/card.mp4", endcardDuration: 1 };
    // One pass: the six clips share the budget (floor(24 / 6) = 4 each); the watermark and the end card are not clips and carry none.
    const branded = decoderFlags(
      buildRenderCommand(sequence(6), "/branded.mp4", { branding }).args,
    );
    expect(
      branded.filter((entry) => entry.input.startsWith("/clip-")).map((entry) => entry.threads),
    ).toEqual(Array(6).fill(4));
    expect(branded.filter((entry) => !entry.input.startsWith("/clip-"))).toEqual([
      { input: "/wm.png", threads: null },
      { input: "/card.mp4", threads: null },
    ]);
    // Streamed: every input of the final command, the branding included, has always carried one thread, and still does when the processor
    // encodes; when the graphics chip encodes, its read of the producers' lossless intermediate carries as many threads as the producers cut
    // it into slices (art-daddy/backlog#474).
    for (const chip of [false, true]) {
      const streamed = buildRenderCommand(sequence(3), "/streamed.mp4", {
        engine: "partition-pipes-v1",
        branding,
        ...(chip ? { mode: "fast" as const, chip: "amd" as const } : {}),
      });
      const producer = streamed.steps![0].args;
      const slices = Number(producer[producer.indexOf("-slices") + 1]);
      expect(slices).toBeGreaterThan(1);
      const finalInputs = decoderFlags(streamed.args);
      expect(finalInputs.map((entry) => entry.input)).toEqual(
        expect.arrayContaining(["segments.ffconcat", "/wm.png", "/card.mp4"]),
      );
      for (const entry of finalInputs)
        if (entry.input !== "audio.nut")
          expect(entry.threads, `${entry.input}, chip ${chip}`).toBe(
            chip && entry.input === "segments.ffconcat" ? slices : 1,
          );
    }
    // A one-pass plan too long for one command is cut into steps: the concat input of its final command is not a clip and carries no
    // flag, and each step is its own command that shares the budget between its own video inputs.
    const segmented = buildRenderCommand(
      tl(
        Array.from({ length: 349 }, (_, index) => ({
          media_ref: `/long-original-directory-${"source-".repeat(25)}/${index}.mp4`,
          source_in: 0,
          source_out: 1 / 30,
          timeline_in: index / 30,
          timeline_out: (index + 1) / 30,
        })),
      ),
      "/segmented.mp4",
    );
    expect(segmented.selection?.backend).toBe("file-sequence-v1");
    expect(segmented.steps!.length).toBeGreaterThan(1);
    expect(
      decoderFlags(segmented.args).find((entry) => entry.input === "segments.ffconcat"),
    ).toEqual({
      input: "segments.ffconcat",
      threads: null,
    });
    for (const step of segmented.steps!) {
      const stepFlags = decoderFlags(step.args);
      expect(stepFlags.length, step.args.join(" ")).toBeGreaterThan(0);
      const each = stepFlags[0].threads;
      for (const entry of stepFlags) expect(entry.threads, entry.input).toBe(each);
      if (stepFlags.length <= 2) expect(each).toBeNull();
      else {
        expect(each).toBeGreaterThanOrEqual(1);
        expect((each as number) * stepFlags.length).toBeLessThanOrEqual(
          Math.max(24, stepFlags.length),
        );
      }
    }
  });

  it("reads a streamed export's intermediate on as many threads as its producers cut it into slices when the chip encodes, and on one otherwise", () => {
    // Every producer's `-slices` is what a final the graphics chip encodes reads in parallel: one source, read from the producers' own
    // commands, on canvases on both sides of the slicing window (the tiny one and 8K are not sliced), with a delivery preset, with sound and
    // over several parts. A final the processor encodes (x264) reads on one thread whatever the slices: x264 is its slowest stage, and the
    // four-thread read made the 4K x264 export slower in the real app (art-daddy/backlog#474, QA of art-daddy/artdaddy#140).
    const sliceCount = (args: string[]): number => {
      const at = args.indexOf("-slices");
      return at < 0 ? 0 : Number(args[at + 1]);
    };
    const cases: { label: string; canvas: { width: number; height: number }; options: Any }[] = [
      { label: "1080p", canvas: { width: 1920, height: 1080 }, options: {} },
      { label: "vertical", canvas: { width: 1080, height: 1920 }, options: {} },
      {
        label: "4K to 1080p",
        canvas: { width: 3840, height: 2160 },
        options: { resolution: "1080p" },
      },
      { label: "tiny", canvas: { width: 62, height: 62 }, options: {} },
      { label: "8K", canvas: { width: 7680, height: 4320 }, options: {} },
    ];
    const encoders: { encoder: string; options: Any; parallel: boolean }[] = [
      { encoder: "x264", options: {}, parallel: false },
      { encoder: "x264 faster", options: { faster: true }, parallel: false },
      {
        encoder: "x264 for a fast request without a chip",
        options: { mode: "fast" },
        parallel: false,
      },
      { encoder: "chip amd", options: { mode: "fast", chip: "amd" }, parallel: true },
      {
        encoder: "chip nvidia, high",
        options: { mode: "fast", chip: "nvidia", quality: "high" },
        parallel: true,
      },
    ];
    for (const { label, canvas, options } of cases)
      for (const { encoder, options: encoderOptions, parallel } of encoders)
        for (const seconds of [2, 130]) {
          const timeline = tl(
            [
              {
                media_ref: "/video.mp4",
                source_in: 0,
                source_out: seconds,
                timeline_in: 0,
                timeline_out: seconds,
              },
              {
                kind: "audio",
                media_ref: "/a.wav",
                source_in: 0,
                source_out: seconds,
                timeline_in: 0,
                timeline_out: seconds,
              },
            ],
            { ...canvas, fps: 30 },
          );
          const plan = buildRenderCommand(timeline, "/out.mp4", {
            engine: "partition-pipes-v1",
            ...options,
            ...encoderOptions,
          });
          const what = `${label}, ${encoder}, ${seconds} s`;
          expect(plan.transport, what).toBe("partition-pipes-v1");
          if (seconds > 60) expect(plan.steps!.length, what).toBeGreaterThan(1);
          const slices = plan.steps!.map((step) => sliceCount(step.args));
          expect(new Set(slices).size, `${what}: every part is cut alike`).toBe(1);
          expect(slices[0] > 1, what).toBe(label !== "tiny" && label !== "8K");
          // Each producer's lossless encode runs on as many threads as it cuts slices (one when it cuts none): ffv1, or raw above
          // 4096x4096 (8K here, art-daddy/backlog#599).
          for (const step of plan.steps!) {
            const codec = step.args.indexOf("-c:v");
            expect(step.args[codec + 1], what).toBe(label === "8K" ? "rawvideo" : "ffv1");
            expect(
              step.args[step.args.indexOf("-threads:v", codec) + 1],
              `${what}: the producer's encode`,
            ).toBe(String(Math.max(1, sliceCount(step.args))));
          }
          // The encoder the final really runs decides, not the request: the chip's codec, or x264.
          const codec = plan.args[plan.args.lastIndexOf("-c:v") + 1];
          expect(codec === "libx264", `${what}: ${codec}`).toBe(!parallel);
          const read = decoderFlags(plan.args).find((entry) => entry.input === "segments.ffconcat");
          expect(read, what).toEqual({
            input: "segments.ffconcat",
            threads: parallel ? Math.max(1, slices[0]) : 1,
          });
        }
  });

  it("builds today's proven command when asked frugal, the producers' 4 slices on as many threads, the read on one thread and the final x264 on today's threads and nothing else, and says an export spends extra memory exactly where those differ: every streamed export with a sliced intermediate, whichever encoder the final runs, and every one whose final x264 runs more threads than today's (art-daddy/backlog#474, art-daddy/backlog#596)", () => {
    const CONCAT = ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"];
    const readAt = (args: string[]): number =>
      args.findIndex((_, index) =>
        CONCAT.every((token, offset) => args[index + offset] === token),
      ) - 1;
    /** Each producer's slices and its lossless encode's threads (the `-threads:v` after its `-c:v`), for every producer that slices. */
    const encodesOf = (plan: { steps?: { args: string[] }[] }) =>
      (plan.steps ?? [])
        .filter((step) => step.args.includes("-slices"))
        .map((step) => ({
          slices: step.args[step.args.indexOf("-slices") + 1],
          threads: step.args[step.args.indexOf("-threads:v", step.args.indexOf("-c:v")) + 1],
        }));
    /** Where the final's own encoder threads sit (the `-threads:v` after its last `-c:v`), or -1 where it names none (the chip). */
    const finalThreadsAt = (args: string[]): number => {
      const at = args.indexOf("-threads:v", args.lastIndexOf("-c:v"));
      return at < 0 ? -1 : at + 1;
    };
    // Today's lean command: the 4 slices staging's producers cut before #148 made the count 8, encoded on as many threads. Written out here,
    // not read from render.ts: a frugal build is held to what staging ran.
    const LEAN = { slices: "4", threads: "4" };
    // The final x264's threads, the export's and its frugal build's: four up to DCI 4K and above it the count staging ran (art-daddy/backlog#596),
    // where staging ran one up to 1080p, two above and one above 4096x4096 (art-daddy/backlog#599). The 4K export is delivered at 1080p, so its
    // final encodes 1080p.
    const X264: Record<string, [string, string]> = {
      "1080p": ["4", "1"],
      "4K to 1080p": ["4", "1"],
      tiny: ["4", "1"],
      "8K": ["1", "1"],
    };
    const cases: { label: string; canvas: { width: number; height: number }; options: Any }[] = [
      { label: "1080p", canvas: { width: 1920, height: 1080 }, options: {} },
      {
        label: "4K to 1080p",
        canvas: { width: 3840, height: 2160 },
        options: { resolution: "1080p", quality: "high" },
      },
      { label: "tiny", canvas: { width: 62, height: 62 }, options: {} },
      { label: "8K", canvas: { width: 7680, height: 4320 }, options: {} },
      { label: "one pass", canvas: { width: 1920, height: 1080 }, options: {} },
    ];
    // The read on the producers' slices is the chip's (#140's round 2): a final x264 encodes reads on one thread, today's command already.
    const encoders: { name: string; options: Any }[] = [
      { name: "the chip", options: { mode: "fast", chip: "amd" } },
      { name: "the processor", options: {} },
    ];
    let spent = 0;
    for (const { label, canvas, options: shape } of cases)
      for (const { name, options: encoder } of encoders)
        for (const seconds of [2, 130]) {
          const options = { ...shape, ...encoder };
          const timeline = tl(
            [
              {
                media_ref: "/video.mp4",
                source_in: 0,
                source_out: seconds,
                timeline_in: 0,
                timeline_out: seconds,
              },
              {
                kind: "audio",
                media_ref: "/a.wav",
                source_in: 0,
                source_out: seconds,
                timeline_in: 0,
                timeline_out: seconds,
              },
            ],
            { ...canvas, fps: 30 },
          );
          const engine = label === "one pass" ? "file-sequence-v1" : "partition-pipes-v1";
          const what = `${label}, ${name}, ${seconds} s`;
          const plan = buildRenderCommand(timeline, "/out.mp4", { engine, ...options });
          const frugal = buildRenderCommand(timeline, "/out.mp4", {
            engine,
            ...options,
            frugal: true,
          });
          expect(rebuildFrugal(plan), what).toEqual(frugal);
          expect(spendsExtraMemory(frugal), `${what}: a frugal plan spends nothing extra`).toBe(
            false,
          );
          const at = readAt(plan.args);
          if (at < 0) {
            // nothing of today's command spends extra memory in one pass: the frugal build is the same command
            expect(engine, what).toBe("file-sequence-v1");
            expect(frugal, what).toEqual(plan);
            expect(spendsExtraMemory(plan), what).toBe(false);
            continue;
          }
          // the frugal read is today's (one thread), and so are the frugal producers' slices (4, on as many threads)
          expect(frugal.args[at], what).toBe("1");
          const own = encodesOf(plan);
          const lean = encodesOf(frugal);
          expect(lean.length, what).toBe(own.length);
          for (const encode of lean) expect(encode, `${what}: a frugal producer`).toEqual(LEAN);
          const sliced = own.length > 0;
          expect(sliced, what).toBe(label === "1080p" || label === "4K to 1080p");
          // the chip reads on the producers' slices, the processor on one thread (#140's round 2)
          expect(plan.args[at], what).toBe(sliced && name === "the chip" ? own[0].slices : "1");
          // the final x264 runs the export's threads, and its frugal build today's; the chip names none
          const threadsAt = finalThreadsAt(plan.args);
          const x264 = name === "the processor";
          expect(threadsAt >= 0, what).toBe(x264);
          const [threads, frugalThreads] = x264 ? X264[label] : [null, null];
          if (x264) {
            expect(plan.args[threadsAt], `${what}: the final x264`).toBe(threads);
            expect(
              frugal.args[finalThreadsAt(frugal.args)],
              `${what}: frugal, the final x264`,
            ).toBe(frugalThreads);
            // the id the export is remembered under names the threads it ran (exportEncoder.ts `encoderIdFor`)
            for (const [built, count] of [
              [plan, threads],
              [frugal, frugalThreads],
            ] as const)
              expect(built.encoder, what).toBe(
                count === "1" ? "x264-crf" : `x264-crf-threads${count}`,
              );
          }
          // putting the export's own read, slices, final threads and the id it is remembered under back gives the export's own plan, whole
          const back = structuredClone(frugal);
          back.args[at] = plan.args[at];
          for (const step of back.steps ?? [])
            if (step.args.includes("-slices")) {
              step.args[step.args.indexOf("-slices") + 1] = own[0].slices;
              step.args[step.args.indexOf("-threads:v", step.args.indexOf("-c:v")) + 1] =
                own[0].threads;
            }
          if (x264) back.args[finalThreadsAt(back.args)] = plan.args[threadsAt];
          back.encoder = plan.encoder;
          expect(back, what).toEqual(plan);
          const moreThreads = threads !== frugalThreads;
          expect(spendsExtraMemory(plan), what).toBe(sliced || moreThreads);
          if (sliced || moreThreads) spent++;
        }
    // 1080p and 4K to 1080p slice on either encoder (8), and the tiny export's final x264 runs four threads where it ran one (2)
    expect(spent).toBe(10);
    // a plan nothing here made has no frugal build, and spends nothing it could leave out
    const one = tl(
      [{ media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 }],
      { width: 1920, height: 1080, fps: 30 },
    );
    const foreign = { ...buildRenderCommand(one, "/x.mp4", { engine: "partition-pipes-v1" }) };
    expect(rebuildFrugal(foreign)).toBeNull();
    expect(spendsExtraMemory(foreign)).toBe(false);
  });

  it("hands a picture above 4096x4096 from the producers to the final raw, and encodes it on one x264 thread looking at most 10 frames ahead, on the streamed engine only and in its frugal build alike (art-daddy/backlog#599)", () => {
    // Above 4096x4096 the streamed engine's ffv1 producers and two-thread x264 final held more than the 4 GiB a 16 GB PC gives an export,
    // and every 8K export of the 0.31.0 study stopped on one (exportOptions.ts LARGE_PICTURE_PIXELS). Each stage follows the picture it
    // handles: the producers the canvas, the final the delivered size. Written out here, not read from render.ts.
    const LARGE = 4096 * 4096;
    const after = (args: string[], flag: string, from: number): string | null => {
      const at = args.indexOf(flag, from);
      return at < 0 ? null : args[at + 1];
    };
    const sizes: {
      label: string;
      canvas: { width: number; height: number };
      out: number;
      options: Any;
    }[] = [
      { label: "HD", canvas: { width: 1920, height: 1080 }, out: 1920 * 1080, options: {} },
      { label: "4K", canvas: { width: 3840, height: 2160 }, out: 3840 * 2160, options: {} },
      { label: "5K", canvas: { width: 5120, height: 2880 }, out: 5120 * 2880, options: {} },
      { label: "4096x4096", canvas: { width: 4096, height: 4096 }, out: LARGE, options: {} },
      { label: "4098x4096", canvas: { width: 4098, height: 4096 }, out: 4098 * 4096, options: {} },
      { label: "6K", canvas: { width: 6144, height: 3456 }, out: 6144 * 3456, options: {} },
      { label: "8K", canvas: { width: 7680, height: 4320 }, out: 7680 * 4320, options: {} },
      { label: "8192x4096", canvas: { width: 8192, height: 4096 }, out: 8192 * 4096, options: {} },
      {
        label: "8K delivered at 4K",
        canvas: { width: 7680, height: 4320 },
        out: 3840 * 2160,
        options: { resolution: "2160p" },
      },
    ];
    // x264's own lookahead at each setting (its presets): the normal setting is its default, medium.
    const encoders: { name: string; options: Any; lookahead: number }[] = [
      { name: "the normal setting", options: {}, lookahead: 40 },
      { name: "high quality", options: { quality: "high" }, lookahead: 40 },
      { name: "the faster setting", options: { faster: true }, lookahead: 10 },
      { name: "a slow preset", options: { preset: "slow" }, lookahead: 50 },
      { name: "an ultrafast preset", options: { preset: "ultrafast" }, lookahead: 0 },
    ];
    let raw = 0;
    let capped = 0;
    let fours = 0;
    for (const { label, canvas, out, options } of sizes)
      for (const { name, options: encoder, lookahead } of encoders)
        for (const engine of ["partition-pipes-v1", "file-sequence-v1"] as const)
          for (const seconds of [2, 130]) {
            const timeline = tl(
              [
                {
                  media_ref: "/video.mp4",
                  source_in: 0,
                  source_out: seconds,
                  timeline_in: 0,
                  timeline_out: seconds,
                },
                {
                  kind: "audio",
                  media_ref: "/a.wav",
                  source_in: 0,
                  source_out: seconds,
                  timeline_in: 0,
                  timeline_out: seconds,
                },
              ],
              { ...canvas, fps: 30 },
            );
            const what = `${label}, ${name}, ${engine}, ${seconds} s`;
            const streamed = engine === "partition-pipes-v1";
            const plan = buildRenderCommand(timeline, "/out.mp4", {
              engine,
              ...options,
              ...encoder,
            });
            const intermediates = (plan.steps ?? []).map(
              (step) => step.args[step.args.indexOf("-c:v") + 1],
            );
            const large = streamed && canvas.width * canvas.height > LARGE;
            if (streamed) {
              expect(plan.transport, what).toBe("partition-pipes-v1");
              expect(intermediates.length, what).toBeGreaterThan(0);
              for (const codec of intermediates)
                expect(codec, what).toBe(large ? "rawvideo" : "ffv1");
            } else expect(intermediates, what).not.toContain("rawvideo");
            if (large) raw++;
            const final = plan.args.lastIndexOf("-c:v");
            expect(plan.args[final + 1], what).toBe("libx264");
            // Four threads at the normal setting up to DCI 4K (art-daddy/backlog#596); else the count before it, one above 4096x4096.
            const four = streamed && !encoder.faster && out <= 4096 * 2160;
            if (streamed)
              expect(after(plan.args, "-threads:v", final), what).toBe(
                four ? "4" : out > 1920 * 1080 && out <= LARGE ? "2" : "1",
              );
            const bounded = streamed && out > LARGE && lookahead > 10;
            expect(after(plan.args, "-rc-lookahead", final), what).toBe(bounded ? "10" : null);
            if (bounded) capped++;
            if (large) {
              // A frugal build is the same command but for the final's four threads (an 8K canvas delivered at 4K): a hungrier one would be
              // what a memory stop restarts with.
              const frugal = buildRenderCommand(timeline, "/out.mp4", {
                engine,
                ...options,
                ...encoder,
                frugal: true,
              });
              const back = structuredClone(frugal);
              const threadsAt = back.args.indexOf("-threads:v", back.args.lastIndexOf("-c:v")) + 1;
              expect(back.args[threadsAt], what).toBe(
                four ? "2" : after(plan.args, "-threads:v", final),
              );
              back.args[threadsAt] = after(plan.args, "-threads:v", final)!;
              back.encoder = plan.encoder;
              expect(back, what).toEqual(plan);
              expect(spendsExtraMemory(plan), what).toBe(four);
              if (four) fours++;
            }
          }
    expect(raw).toBe(5 * 5 * 2);
    expect(capped).toBe(4 * 3 * 2);
    // the 8K canvas delivered at 4K, at the four settings that are not the faster one, for either length
    expect(fours).toBe(4 * 2);
  });

  it("says a watermarked export spends extra memory exactly where the same export unbranded does: the mark made once is not one of those settings, and the frugal build reads the mark for every frame (art-daddy/backlog#474)", () => {
    // A frugal build is today's proven command, so it draws the mark as staging 0a8cffaf did (read, decoded and scaled for every frame) where
    // every other build makes it once. That difference spends no memory (the repeat holds the one frame the read for every frame decoded
    // again), so it must not make an export one that "spent extra memory": a memory stop of one is started again frugal at the same rung
    // instead of a gentler one (exportRestart.ts, the rows `memory_short` and `extra_memory`), and its peaks teach the plan the frugal build.
    const branding = { watermark: "/wm.png", endcard: "/card.mp4", endcardDuration: 2 };
    // The mark's own input options: what stands between the `-i` before it and its `-i`.
    const markInput = (args: string[]) => {
      const at = args.indexOf("/wm.png");
      return at < 0 ? null : args.slice(args.lastIndexOf("-i", at - 2) + 2, at - 1);
    };
    const looped = (args: string[]) => markInput(args)?.includes("-loop") === true;
    let compared = 0;
    let spent = 0;
    for (const canvas of [
      { width: 1920, height: 1080 },
      { width: 3840, height: 2160 },
      { width: 1080, height: 1920 },
    ])
      for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const)
        for (const encoder of [{}, { mode: "fast" as const, chip: "amd" as const }])
          for (const mark of [branding, { ...branding, endcard: null, endcardDuration: 0 }]) {
            const timeline = tl(
              [
                {
                  media_ref: "/video.mp4",
                  source_in: 0,
                  source_out: 4,
                  timeline_in: 0,
                  timeline_out: 4,
                },
              ],
              { ...canvas, fps: 30 },
            );
            const what = `${canvas.width}x${canvas.height}, ${engine}, ${JSON.stringify(encoder)}, ${mark.endcard ? "the mark and the card" : "the mark alone"}`;
            const plain = buildRenderCommand(timeline, "/out.mp4", { engine, ...encoder });
            const plan = buildRenderCommand(timeline, "/out.mp4", {
              engine,
              ...encoder,
              branding: mark,
            });
            const frugal = rebuildFrugal(plan)!;
            const own = markInput(plan.args);
            expect(own, `${what}: the mark is drawn`).not.toBeNull();
            expect(own, `${what}: the mark is made once`).not.toContain("-loop");
            expect(looped(frugal.args), `${what}: the frugal build reads it for every frame`).toBe(
              true,
            );
            expect(spendsExtraMemory(plan), what).toBe(spendsExtraMemory(plain));
            expect(spendsExtraMemory(frugal), `${what}: a frugal plan spends nothing extra`).toBe(
              false,
            );
            // Under a ceiling a one-pass command the chip encodes gives its decoders more threads: that does spend extra memory, mark or not.
            const within = rebuildWithin(plan, 8 * 2 ** 30)!;
            expect(spendsExtraMemory(within), `${what}: under a ceiling`).toBe(
              spendsExtraMemory(rebuildWithin(plain, 8 * 2 ** 30)!),
            );
            compared++;
            if (spendsExtraMemory(plan)) spent++;
          }
    expect(compared).toBe(24);
    // The streamed exports of a sliced intermediate spend extra memory (the 1080p and the vertical canvases), branded or not.
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThan(compared);
  });

  // Fix 4 (joinSpans.ts) joins a span that is one layer's own picture instead of laying it over the black picture. Its command is not today's,
  // so it is left out of a frugal build like the faster read: the app's restart after a memory stop and a start the plan knows will not fit
  // run today's command byte for byte. It spends less memory than the overlays, not more, so it makes no export one that spends extra memory:
  // a joined export is classed as the same export drawn is, and its memory stop takes the same row (exportAutoRestart.test.ts).
  it("joins nothing in a frugal build: a joined export's frugal build, and its restart built frugal through the boundary, are today's command and ask nothing about the sources; and a joined export spends extra memory exactly when the same export drawn does (art-daddy/backlog#474, fix 4)", async () => {
    const asked: string[][] = [];
    // The app's reader of a source (sourceFacts.ts) is told by ffprobe that it decodes without see-through areas.
    const runner = makeRunner((program, args) => {
      asked.push([program, ...args]);
      return {
        code: 0,
        stdout: JSON.stringify({
          streams: [
            {
              codec_type: "video",
              codec_name: "h264",
              pix_fmt: "yuv420p",
              width: 1920,
              height: 1080,
              avg_frame_rate: "30/1",
              duration: "130",
            },
          ],
          format: { duration: "130" },
        }),
        stderr: "",
      };
    });
    const joins = (plan: RenderPlan): boolean =>
      [plan.filterComplex, ...plan.assFiles.map((file) => file.content)].some((graph) =>
        graph.includes("[joined]"),
      );
    const timeline = tl(
      [
        {
          media_ref: "/video.mp4",
          source_in: 0,
          source_out: 130,
          timeline_in: 0,
          timeline_out: 130,
        },
        {
          kind: "audio",
          media_ref: "/a.wav",
          source_in: 0,
          source_out: 130,
          timeline_in: 0,
          timeline_out: 130,
        },
      ],
      { width: 1920, height: 1080, fps: 30 },
    );
    // The graphics chip's streamed export also reads its intermediate on its slices: a frugal build leaves both out.
    const encoders: { name: string; options: Any }[] = [
      { name: "the processor", options: {} },
      { name: "the chip", options: { mode: "fast", chip: "amd" } },
    ];
    for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const)
      for (const { name, options: encoder } of encoders) {
        const what = `${engine}, ${name}`;
        const options = { engine, ...encoder };
        // Today's command: the export as it is built when nothing is known about its sources (drawn), and that built frugal.
        const drawn = buildRenderCommand(timeline, "/out.mp4", {
          ...options,
          lean: readLeanFlags(),
        });
        const today = buildRenderCommand(timeline, "/out.mp4", {
          ...options,
          lean: readLeanFlags(),
          frugal: true,
        });
        expect(joins(drawn) || joins(today), what).toBe(false);
        // A streamed export with a sliced intermediate spends extra memory whichever encoder the final runs: its producers' 8 slices, and on the
        // chip the read on them too (the test above, art-daddy/artdaddy#148). A one-pass export spends none.
        const hungry = engine === "partition-pipes-v1";
        expect(spendsExtraMemory(drawn), what).toBe(hungry);

        asked.length = 0;
        const joined = await buildLeanRenderCommand({ runner }, timeline, "/out.mp4", options);
        expect(joins(joined), `${what}: the export joins its span`).toBe(true);
        expect(asked.length, `${what}: the export asked the reader`).toBeGreaterThan(0);
        expect(rebuildFrugal(joined), `${what}: the joined export built frugal`).toEqual(today);
        expect(spendsExtraMemory(joined), `${what}: as the same export drawn`).toBe(hungry);

        asked.length = 0;
        const restart = await buildLeanRenderCommand({ runner }, timeline, "/out.mp4", {
          ...options,
          frugal: true,
        });
        expect(restart, `${what}: the restart after a memory stop`).toEqual(today);
        expect(asked, `${what}: a frugal build asks nothing about its sources`).toEqual([]);
        expect(spendsExtraMemory(restart), what).toBe(false);
      }
  });

  it("classes a joined export that draws the watermark as the same export drawn: neither the joined spans nor the mark made once spend extra memory (art-daddy/backlog#474)", async () => {
    // Both are left out of a frugal build so that it stays today's command, and both spend less memory than what they replace, so a memory stop
    // of such an export takes the row the same export drawn and unbranded takes (exportRestart.ts): the two exceptions together.
    const runner = makeRunner(() => ({
      code: 0,
      stdout: JSON.stringify({
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            pix_fmt: "yuv420p",
            width: 1920,
            height: 1080,
            avg_frame_rate: "30/1",
            duration: "130",
          },
        ],
        format: { duration: "130" },
      }),
      stderr: "",
    }));
    const joins = (plan: RenderPlan): boolean =>
      [plan.filterComplex, ...plan.assFiles.map((file) => file.content)].some((graph) =>
        graph.includes("[joined]"),
      );
    const markInput = (args: string[]) => {
      const at = args.indexOf("/wm.png");
      return at < 0 ? null : args.slice(args.lastIndexOf("-i", at - 2) + 2, at - 1);
    };
    const branding = { watermark: "/wm.png", endcard: "/card.mp4", endcardDuration: 2 };
    const timeline = tl(
      [
        {
          media_ref: "/video.mp4",
          source_in: 0,
          source_out: 130,
          timeline_in: 0,
          timeline_out: 130,
        },
        {
          kind: "audio",
          media_ref: "/a.wav",
          source_in: 0,
          source_out: 130,
          timeline_in: 0,
          timeline_out: 130,
        },
      ],
      { width: 1920, height: 1080, fps: 30 },
    );
    for (const engine of ["file-sequence-v1", "partition-pipes-v1"] as const)
      for (const encoder of [{}, { mode: "fast" as const, chip: "amd" as const }]) {
        const what = `${engine}, ${JSON.stringify(encoder)}`;
        const drawn = buildRenderCommand(timeline, "/out.mp4", {
          engine,
          ...encoder,
          lean: readLeanFlags(),
        });
        const joined = await buildLeanRenderCommand({ runner }, timeline, "/out.mp4", {
          engine,
          ...encoder,
          branding,
        });
        expect(joins(joined), `${what}: the export joins its span`).toBe(true);
        expect(markInput(joined.args), `${what}: the mark is made once`).not.toContain("-loop");
        expect(markInput(rebuildFrugal(joined)!.args), `${what}: frugal`).toContain("-loop");
        expect(spendsExtraMemory(joined), what).toBe(spendsExtraMemory(drawn));
      }
  });

  it("keeps a 4K canvas on the streamed engine for a range export and for a lower delivery resolution", () => {
    const authored = tl(
      [{ media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 }],
      { width: 3840, height: 2160, fps: 30 },
    );
    const ranged = buildRenderCommand(authored, "/range.mp4", {
      engine: "auto",
      range: { from: 0, to: 30 },
    });
    expect(ranged.selection?.backend).toBe("partition-pipes-v1");
    // The delivered picture is smaller, but the decoders and the composite still work at the canvas's size.
    const smaller = buildRenderCommand(authored, "/small.mp4", {
      engine: "auto",
      resolution: "1080p",
    });
    expect(smaller.selection?.backend).toBe("partition-pipes-v1");
    expect(smaller.output.width * smaller.output.height).toBe(1920 * 1080);
  });

  it("streams every canvas above 1440p up to 4096 x 4096 under the Automatic policy, however few layers it has, nothing at or below 1440p, and draws a picture above 4096 x 4096 in one pass (art-daddy/backlog#599)", () => {
    const oneClip = [
      { media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
    ];
    // Above 4096 x 4096 x264 runs on one thread looking at most 10 frames ahead on either engine, so the streamed engine only adds its
    // producer and the raw frames between it and the final: one command draws such an export as the streamed engine draws it, the same file.
    const LARGE = 4096 * 4096;
    const cases: [number, number, boolean][] = [
      [1280, 720, false],
      [1920, 1080, false],
      [1080, 1920, false],
      [2560, 1440, false],
      [1440, 2560, false],
      // An odd authored size composites at the next even one: 2561 x 1439 is 3,685,279 pixels authored and 3,689,280 composited.
      [2561, 1439, true],
      [2559, 1439, false],
      [2560, 1441, true],
      [2562, 1440, true],
      [2560, 1600, true],
      [3440, 1440, true],
      [3840, 2160, true],
      [2160, 3840, true],
      [4096, 2160, true],
      [5120, 2880, true],
      [4096, 4096, true],
      [4098, 4096, true],
      [6144, 3456, true],
      [7680, 4320, true],
      [8192, 4096, true],
      [4096, 8192, true],
    ];
    let large = 0;
    for (const [width, height, aboveOnePass] of cases) {
      const label = `${width}x${height}`;
      const onePassOfLarge = width * height > LARGE;
      if (onePassOfLarge) large++;
      const streamed = aboveOnePass && !onePassOfLarge;
      const authored = tl(oneClip, { width, height, fps: 30 });
      const automatic = buildRenderCommand(authored, "/auto.mp4", { engine: "auto" });
      expect(automatic.selection?.backend, label).toBe(
        streamed ? "partition-pipes-v1" : "file-sequence-v1",
      );
      expect(automatic.selection?.reason, label).toBe(
        streamed ? "resource-pressure" : "bounded-single-pass",
      );
      expect(automatic.transport, label).toBe(streamed ? "partition-pipes-v1" : undefined);
      // The other ways in are untouched: an explicit one-pass policy, the default, and a single frame never change engine.
      expect(
        buildRenderCommand(authored, "/one-pass.mp4", { engine: "file-sequence-v1" }).selection
          ?.backend,
        label,
      ).toBe("file-sequence-v1");
      expect(buildRenderCommand(authored, "/default.mp4").selection?.backend, label).toBe(
        "file-sequence-v1",
      );
      expect(
        buildRenderCommand(authored, "/frame.png", { engine: "auto" }, { frame: 0 }).selection,
        label,
      ).toMatchObject({ backend: "file-sequence-v1", reason: "frame" });
      // Whatever the engine, the delivered picture is the canvas's.
      expect(automatic.output, label).toEqual(buildRenderCommand(authored, "/standard.mp4").output);
    }
    expect(large).toBe(5);
  });

  // art-daddy/backlog#474, fix 2: the streamed engine exists to bound x264's frame and lookahead memory above 2560 x 1440. A file the
  // graphics chip encodes keeps no such buffers on the processor, so a picture the chip encodes is drawn and encoded in one command,
  // with the streamed engine's thread limits (its producer's drawing straight into the chip's encoder, no lossless intermediate).
  describe("a picture above 1440p that the graphics chip encodes", () => {
    /** Three cuts of one source, one after another, and music under them: one picture layer at a time. */
    const cuts = (canvas: { width: number; height: number; fps: number }, count = 3): Timeline =>
      tl(
        [
          ...Array.from({ length: count }, (_, index) => ({
            media_ref: "/video.mp4",
            source_in: index,
            source_out: index + 1,
            timeline_in: index,
            timeline_out: index + 1,
          })),
          {
            kind: "audio",
            media_ref: "/music.wav",
            source_in: 0,
            source_out: count,
            timeline_in: 0,
            timeline_out: count,
          },
        ],
        canvas,
      );
    const onChip = { engine: "auto", mode: "fast", chip: "amd" } as const;
    const lean = (plan: { args: string[] }) => ({
      // Every input on one decoder thread and the graph on one thread: the streamed engine's limits.
      inputs: decoderFlags(plan.args).every((entry) => entry.threads === 1),
      graph: plan.args.includes("-filter_complex_threads"),
    });

    it("is one command on the chip, with every input and the graph on one thread, for every canvas above 1440p a size class stands for", () => {
      const canvases: [number, number, number][] = [
        [2561, 1439, 30],
        [2560, 1441, 30],
        [2560, 1600, 30],
        [3440, 1440, 30],
        [3840, 2160, 30],
        [2160, 3840, 30],
        [3840, 2160, 60],
        [3840, 2160, 24],
      ];
      for (const [width, height, fps] of canvases) {
        const label = `${width}x${height}@${fps}`;
        const timeline = cuts({ width, height, fps });
        const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(plan.selection, label).toMatchObject({
          policy: "auto",
          backend: "file-sequence-v1",
          reason: "bounded-single-pass",
        });
        expect(plan.transport, label).toBeUndefined();
        expect(plan.steps, label).toBeUndefined();
        expect(plan.encoder, label).toBe("chip-amd");
        expect(plan.args[plan.args.lastIndexOf("-c:v") + 1], label).toBe("h264_amf");
        expect(lean(plan), label).toEqual({ inputs: true, graph: true });
        // The processor (x264) keeps the streamed engine for the same project, as before.
        const x264 = buildRenderCommand(timeline, "/x264.mp4", { engine: "auto" });
        expect(x264.selection?.backend, label).toBe("partition-pipes-v1");
        // What is delivered does not depend on the engine: the same picture, length and sound as the streamed export on the chip.
        const streamed = buildRenderCommand(timeline, "/streamed.mp4", {
          ...onChip,
          engine: "partition-pipes-v1",
        });
        expect(plan.output, label).toEqual(streamed.output);
        expect(plan.duration, label).toBe(streamed.duration);
        expect(plan.audioExpected, label).toBe(streamed.audioExpected);
        expect(plan.sources, label).toEqual(streamed.sources);
      }
    });

    it("streams where the chip's size classes stand for no delivered picture, where the layers are many, and where the clips or sources are many", () => {
      const uhd = { width: 3840, height: 2160, fps: 30 };
      const streamedOnChip = (timeline: Timeline, options: Any = {}): string | undefined =>
        buildRenderCommand(timeline, "/chip.mp4", { ...onChip, ...options }).selection?.backend;
      // 8K delivered at its own size: no size class, so the processor's rule, which draws a picture above 4096 x 4096 in one pass
      // (art-daddy/backlog#599; the describe below).
      expect(streamedOnChip(cuts({ width: 7680, height: 4320, fps: 30 }))).toBe("file-sequence-v1");
      // 4K at 120 frames a second: no size class either.
      expect(streamedOnChip(cuts({ ...uhd, fps: 120 }))).toBe("partition-pipes-v1");
      // The same 8K project delivered at 2160p: the chip encodes a 4K picture, so one pass.
      expect(
        streamedOnChip(cuts({ width: 7680, height: 4320, fps: 30 }), { resolution: "2160p" }),
      ).toBe("file-sequence-v1");
      // Two pictures at once above 1080p (here a clip over another), or five layers: streamed on the chip too.
      const stacked = tl(
        [
          { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
          { media_ref: "/b.mp4", source_in: 0, source_out: 2, timeline_in: 1, timeline_out: 3 },
        ],
        uhd,
      );
      expect(streamedOnChip(stacked)).toBe("partition-pipes-v1");
      // One command opens every input at once: eight cuts on the chip run in one pass, a ninth keeps the streamed engine (which opens one
      // part's inputs at a time), with the processor's reason.
      expect(streamedOnChip(cuts(uhd, CHIP_ONE_PASS_MAX_CLIPS))).toBe("file-sequence-v1");
      expect(
        buildRenderCommand(cuts(uhd, CHIP_ONE_PASS_MAX_CLIPS + 1), "/nine.mp4", onChip).selection,
      ).toMatchObject({ backend: "partition-pipes-v1", reason: "resource-pressure" });
      // More than 32 sources (one clip and 32 sounds under it): the streamed engine's reader limit, whatever the encoder, with today's reason.
      const many = tl(
        [
          { media_ref: "/video.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
          ...Array.from({ length: 32 }, (_, index) => ({
            kind: "audio",
            media_ref: `/sound-${index}.wav`,
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
          })),
        ],
        uhd,
      );
      const manyPlan = buildRenderCommand(many, "/many.mp4", onChip);
      expect(manyPlan.sources.length).toBeGreaterThan(32);
      expect(manyPlan.selection).toMatchObject({
        backend: "partition-pipes-v1",
        reason: "resource-pressure",
      });
      // Quality, a Fast request with no chip, and the chip named without Fast: the processor encodes, so the streamed engine.
      for (const options of [
        { engine: "auto", mode: "quality", chip: "amd" },
        { engine: "auto", mode: "fast" },
        { engine: "auto", chip: "amd" },
      ] as Any[])
        expect(buildRenderCommand(cuts(uhd), "/x264.mp4", options).selection?.backend).toBe(
          "partition-pipes-v1",
        );
    });

    it("streams, as today, an export the streamed engine draws in more than one part: one command over several parts' sources is not their pictures", () => {
      // Two clips, one on either side of the end of the streamed engine's first part (a part is at most STREAMED_PART_SECONDS of frames).
      const halves = (seconds: number, fps: number): Timeline =>
        tl(
          [
            {
              media_ref: "/limited.mp4",
              source_in: 0,
              source_out: seconds / 2,
              timeline_in: 0,
              timeline_out: seconds / 2,
            },
            {
              media_ref: "/full.mp4",
              source_in: 0,
              source_out: seconds / 2,
              timeline_in: seconds / 2,
              timeline_out: seconds,
            },
          ],
          { width: 3840, height: 2160, fps },
        );
      for (const [seconds, fps] of [
        [62, 1],
        [62, 30],
        [61, 60],
        [130, 24],
      ] as const) {
        const label = `${seconds} s at ${fps} fps`;
        const timeline = halves(seconds, fps);
        const streamed = buildRenderCommand(timeline, "/chip.mp4", {
          ...onChip,
          engine: "partition-pipes-v1",
        });
        expect(streamed.steps!.length, `${label}: the streamed engine's producers`).toBeGreaterThan(
          1,
        );
        const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(plan.selection, label).toMatchObject({
          policy: "auto",
          backend: "partition-pipes-v1",
          reason: "resource-pressure",
        });
        expect(plan.transport, label).toBe("partition-pipes-v1");
        // The streamed engine's command, part by part, as the engine chosen by hand builds it.
        expect([plan.args, plan.steps, plan.audio, plan.filterComplex], label).toEqual([
          streamed.args,
          streamed.steps,
          streamed.audio,
          streamed.filterComplex,
        ]);
      }
      // Up to the part's span, one producer: one pass.
      const minute = halves(STREAMED_PART_SECONDS, 30);
      expect(
        buildRenderCommand(minute, "/s.mp4", { ...onChip, engine: "partition-pipes-v1" }).steps,
      ).toHaveLength(1);
      expect(buildRenderCommand(minute, "/chip.mp4", onChip).transport).toBeUndefined();
    });

    it("keeps the one pass only where the streamed engine draws the export with one producer, read on the streamed build itself, and at a whole frame rate, at every length, frame rate and range", () => {
      const uhd = { width: 3840, height: 2160 };
      let onePasses = 0;
      let cut = 0;
      for (const fps of [1, 23.976, 24, 25, 29.97, 30, 59.94, 60]) {
        const span = Math.trunc(fps) * STREAMED_PART_SECONDS;
        const cases: { seconds: number; range?: { from: number; to: number } }[] = [
          2, 30, 57.5, 58, 58.2, 59, 59.99, 60, 60.01, 60.04, 61, 90, 121,
        ].map((seconds) => ({ seconds }));
        // A section of a longer export: its frames, at the canvas's rate.
        for (const [from, to] of [
          [0, span - 1],
          [0, span],
          [0, span + 1],
          [0, Math.round(STREAMED_PART_SECONDS * fps)],
          [Math.round(10 * fps), Math.round(10 * fps) + span + 1],
        ])
          cases.push({ seconds: 125, range: { from, to } });
        for (const { seconds, range } of cases) {
          const label = `${seconds} s at ${fps} fps${range ? ` frames ${range.from}-${range.to}` : ""}`;
          // On the frame grid, as an app document's positions are (they are frames).
          const length = Math.round(seconds * fps) / fps;
          const timeline = tl(
            [
              {
                media_ref: "/video.mp4",
                source_in: 0,
                source_out: length,
                timeline_in: 0,
                timeline_out: length,
              },
            ],
            { ...uhd, fps },
          );
          const producers =
            buildRenderCommand(timeline, "/s.mp4", {
              ...onChip,
              engine: "partition-pipes-v1",
              ...(range ? { range } : {}),
            }).steps?.length ?? 0;
          const plan = buildRenderCommand(timeline, "/chip.mp4", {
            ...onChip,
            ...(range ? { range } : {}),
          });
          const onePass = plan.transport === undefined;
          // Never one pass where the streamed engine draws more than one part, nor at a rate that is not whole (its window of the
          // timeline is then its own count of frames); at a whole rate, exactly where it draws one part.
          if (onePass) expect(producers, label).toBe(1);
          if (Number.isInteger(fps)) expect(onePass, label).toBe(producers === 1);
          else expect(onePass, label).toBe(false);
          // The export dialog reads the same rule from the export's length (exportOptions.ts `exceedsOnePass`).
          expect(exceedsOnePass(plan.workload!, uhd, "chip"), label).toBe(!onePass);
          if (onePass) onePasses++;
          if (producers > 1) cut++;
        }
      }
      expect(onePasses, "the walk reaches exports kept in one pass").toBeGreaterThan(0);
      expect(cut, "the walk reaches exports the streamed engine cuts").toBeGreaterThan(0);
    });

    it("streams, as today, at a frame rate that is not whole: the streamed engine's window of the timeline is its own count of frames; at the whole rate the same frames are one pass", () => {
      for (const [fps, whole] of [
        [29.97, 30],
        [59.94, 60],
        [23.976, 24],
      ] as const) {
        // A second of the canvas's frames on one clip (30 at 29.97 is the narrow check's project: the end card came one frame later).
        const project = (rate: number): Timeline =>
          tl(
            [
              {
                media_ref: "/video.mp4",
                source_in: 0,
                source_out: whole / rate,
                timeline_in: 0,
                timeline_out: whole / rate,
              },
            ],
            { width: 3840, height: 2160, fps: rate },
          );
        const label = `${whole} frames at ${fps} fps`;
        const timeline = project(fps);
        const streamed = buildRenderCommand(timeline, "/chip.mp4", {
          ...onChip,
          engine: "partition-pipes-v1",
        });
        const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(plan.selection, label).toMatchObject({
          policy: "auto",
          backend: "partition-pipes-v1",
          reason: "resource-pressure",
        });
        expect([plan.args, plan.steps, plan.audio, plan.filterComplex], label).toEqual([
          streamed.args,
          streamed.steps,
          streamed.audio,
          streamed.filterComplex,
        ]);
        expect(
          buildRenderCommand(project(whole), "/chip.mp4", onChip).transport,
          `${whole} frames at ${whole} fps`,
        ).toBeUndefined();
      }
    });

    it("draws a timeline whose length ends between two of its frames (a timeline in seconds; an app document's positions are frames) over the streamed engine's window of it: in one pass, the one pass of that window as a section, with the streamed export's length", () => {
      const at = (seconds: number, fps: number): Timeline =>
        tl(
          [
            {
              media_ref: "/video.mp4",
              source_in: 0,
              source_out: seconds,
              timeline_in: 0,
              timeline_out: seconds,
            },
          ],
          { width: 3840, height: 2160, fps },
        );
      // [seconds, frames a second, the frames the streamed engine draws]. 1.000001 s at one frame a second is the narrow check's project (under
      // a millionth of a frame off the grid; drawn as it is, the end card came a frame later), and 2 s and a hundred-millionth at 30 is as
      // near on either side; 2.02 s and 1.02 s at 25 are half a frame off, which the streamed engine rounds up (to 51 and 26 frames).
      for (const [seconds, fps, frames] of [
        [1.000001, 1, 1],
        [2 + 1e-8, 30, 60],
        [2 - 1e-8, 30, 60],
        [2.02, 25, 51],
        [1.02, 25, 26],
      ] as const) {
        const label = `${seconds} s at ${fps} fps`;
        const timeline = at(seconds, fps);
        const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(plan.selection, label).toMatchObject({
          backend: "file-sequence-v1",
          reason: "bounded-single-pass",
        });
        expect(plan.transport, label).toBeUndefined();
        // The section the streamed engine's one producer draws, in one pass: byte for byte that section's own one pass.
        const section = buildRenderCommand(timeline, "/chip.mp4", {
          ...onChip,
          range: { from: 0, to: frames },
        });
        expect([plan.args, plan.filterComplex, plan.assFiles], label).toEqual([
          section.args,
          section.filterComplex,
          section.assFiles,
        ]);
        // The streamed export's length, to the last bit.
        const streamed = buildRenderCommand(timeline, "/streamed.mp4", {
          ...onChip,
          engine: "partition-pipes-v1",
        });
        expect(plan.duration, label).toBe(streamed.duration);
        expect(plan.duration, label).toBe(frames / fps);
      }
    });

    it("gives every length, on the frame grid or between two frames, the streamed export's length, and keeps the one pass exactly where the streamed engine draws one part, as the export dialog's rule reads it", () => {
      const uhd = { width: 3840, height: 2160 };
      let onePasses = 0;
      let between = 0;
      let cut = 0;
      for (const fps of [1, 24, 25, 30, 60]) {
        const part = STREAMED_PART_SECONDS * fps;
        for (const whole of [1, 2, 25, 26, part - 1, part])
          for (const off of [-0.5, -0.4, -1e-7, 0, 1e-7, 0.4, 0.5]) {
            const seconds = (whole + off) / fps;
            const label = `${whole} ${off < 0 ? "-" : "+"} ${Math.abs(off)} frames at ${fps} fps`;
            const timeline = tl(
              [
                {
                  media_ref: "/video.mp4",
                  source_in: 0,
                  source_out: seconds,
                  timeline_in: 0,
                  timeline_out: seconds,
                },
              ],
              { ...uhd, fps },
            );
            const streamed = buildRenderCommand(timeline, "/s.mp4", {
              ...onChip,
              engine: "partition-pipes-v1",
            });
            const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
            const onePass = plan.transport === undefined;
            const producers = streamed.steps?.length ?? 0;
            // One pass exactly where the streamed engine draws one part; the export dialog reads the same rule from the export's length.
            expect(onePass, label).toBe(producers === 1);
            expect(exceedsOnePass(plan.workload!, uhd, "chip"), label).toBe(!onePass);
            // The streamed export's window of the timeline: its length, to the last bit, whichever engine draws it.
            expect(plan.duration, label).toBe(streamed.duration);
            if (onePass) onePasses++;
            if (onePass && off !== 0) between++;
            if (producers > 1) cut++;
          }
      }
      expect(onePasses, "the walk reaches exports kept in one pass").toBeGreaterThan(0);
      expect(between, "the walk reaches one passes of lengths off the grid").toBeGreaterThan(0);
      expect(cut, "the walk reaches exports the streamed engine cuts").toBeGreaterThan(0);
    });

    it("chooses one engine in the export dialog, the held estimator and the planner for a timeline in seconds of 1.02 s at 25 frames a second (between two frames: the narrow check of #154)", () => {
      const timeline = tl(
        [
          {
            media_ref: "/video.mp4",
            source_in: 0,
            source_out: 1.02,
            timeline_in: 0,
            timeline_out: 1.02,
          },
        ],
        { width: 3840, height: 2160, fps: 25 },
      );
      const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
      // What the export dialog is given (MenuBar: the open timeline's summary) is the plan's own summary.
      const workload = summarizeRenderWorkload(timeline);
      expect(workload).toEqual(plan.workload);
      // A measurement under each engine, told apart by its time: each reader's estimate reads the one its engine is.
      const sample = (engine: "file-sequence-v1" | "partition-pipes-v1", seconds: number) => ({
        workload,
        output: plan.output,
        quality: "medium" as const,
        engine,
        encoder: finalEncoderPolicy(plan.output, engine, "fast", { chip: "amd" }).encoder,
        revision: EXPORT_SPEED_REVISION,
        elapsedSeconds: seconds,
        finalBytes: 1_000_000,
        memoryBytes: null,
        temporaryBytes: null,
      });
      // Three of each, so the time a person reads is what they say too (FEW_EXPORTS, art-daddy/backlog#366).
      const history = [111, 111, 111].flatMap((one) => [
        sample("file-sequence-v1", one),
        sample("partition-pipes-v1", one * 2),
      ]);
      const said = plan.selection!.backend === "partition-pipes-v1" ? 222 : 111;
      const dialog = estimateForDialog(
        workload,
        { resolution: "source", quality: "medium", fps: null, mode: "fast" },
        history,
        { chip: "amd" },
      );
      const held = estimate({
        workload,
        shape: null,
        output: { ...plan.output, quality: "medium" },
        route: { family: "chip", faster: false, chipMaker: "amd", quick: false },
        pace: null,
        correction: null,
        history,
        flags: { estimate_v2: false, pc_check: false },
      });
      expect(dialog.seconds, "the export dialog").toBe(said);
      expect(held?.seconds, "the held estimator").toBe(said);
      // The engine they agree on: one pass, over the streamed engine's 26 frames.
      expect(plan.transport).toBeUndefined();
      expect(plan.duration).toBe(26 / 25);
    });

    it("leaves the explicit engines, a look at one frame and every picture at or below 1440p as they were", () => {
      const uhd = cuts({ width: 3840, height: 2160, fps: 30 });
      const explicitOnePass = buildRenderCommand(uhd, "/one.mp4", {
        ...onChip,
        engine: "file-sequence-v1",
      });
      expect(explicitOnePass.selection?.reason).toBe("standard-policy");
      // The one-pass engine's own threads (ffmpeg's defaults for a few inputs), not the streamed engine's.
      expect(lean(explicitOnePass)).toEqual({ inputs: false, graph: false });
      expect(
        buildRenderCommand(uhd, "/streamed.mp4", { ...onChip, engine: "partition-pipes-v1" })
          .transport,
      ).toBe("partition-pipes-v1");
      const frame = buildRenderCommand(uhd, "/frame.png", onChip, { frame: 0 });
      expect(frame.selection).toMatchObject({ backend: "file-sequence-v1", reason: "frame" });
      expect(lean(frame)).toEqual({ inputs: false, graph: false });
      for (const canvas of [
        { width: 2560, height: 1440, fps: 30 },
        { width: 1920, height: 1080, fps: 60 },
        { width: 1080, height: 1920, fps: 30 },
      ]) {
        const timeline = cuts(canvas);
        const before = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(lean(before), JSON.stringify(canvas)).toEqual({ inputs: false, graph: false });
        expect(before.selection?.reason).toBe("bounded-single-pass");
      }
    });

    it("starts again on the processor on the streamed engine, and has no gentler rung of its own", () => {
      const timeline = cuts({ width: 3840, height: 2160, fps: 30 });
      const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
      expect(plan.transport).toBeUndefined();
      // What the chip's automatic restart, a Try again after a chip failure and the hand-over check all build (the processor's own encoder).
      const processor = rebuildOnProcessor(plan)!;
      expect(processor.selection).toMatchObject({
        backend: "partition-pipes-v1",
        reason: "resource-pressure",
      });
      expect(processor.transport).toBe("partition-pipes-v1");
      expect(processor.encoder).toBe("x264-crf-threads4");
      expect(processor.args[processor.args.lastIndexOf("-c:v") + 1]).toBe("libx264");
      expect(processor.args[processor.args.lastIndexOf("-threads:v") + 1]).toBe("4");
      // Byte for byte the command the processor gets when it was chosen in the first place.
      const chosen = buildRenderCommand(timeline, "/chip.mp4", { ...onChip, mode: "quality" });
      expect([processor.args, processor.steps]).toEqual([chosen.args, chosen.steps]);
      // Its decoders and graph already run on one thread: the gentler rungs would be the same command.
      expect(ladderOf(plan)).toEqual([0]);
      expect(rebuildAtRung(plan, 2)!.args).toEqual(plan.args);
      // The streamed engine has no gentler rung either: its final keeps its threads, which only its frugal build gives back (art-daddy/backlog#596).
      expect(ladderOf(processor)).toEqual([0]);
      expect(rebuildAtRung(processor, 2)!.args).toEqual(processor.args);
    });

    it("is never the one pass for a frugal build: the start again after a stop at the memory cap is the streamed command", () => {
      for (const canvas of [
        { width: 3840, height: 2160, fps: 30 },
        { width: 3840, height: 2160, fps: 60 },
        { width: 2560, height: 1600, fps: 30 },
      ]) {
        const label = `${canvas.width}x${canvas.height}@${canvas.fps}`;
        const timeline = cuts(canvas);
        const plan = buildRenderCommand(timeline, "/chip.mp4", onChip);
        expect(plan.transport, label).toBeUndefined();
        // By the retry's own reading the one pass spends memory for speed: its frugal build is another command.
        expect(spendsExtraMemory(plan), label).toBe(true);
        const frugal = rebuildFrugal(plan)!;
        expect(frugal.selection, label).toMatchObject({
          backend: "partition-pipes-v1",
          reason: "resource-pressure",
        });
        expect(frugal.transport, label).toBe("partition-pipes-v1");
        // The command a frugal build of the same export gets with the streamed engine chosen by hand, byte for byte.
        const streamed = buildRenderCommand(timeline, "/chip.mp4", {
          ...onChip,
          engine: "partition-pipes-v1",
          frugal: true,
        });
        expect([frugal.args, frugal.steps, frugal.audio], label).toEqual([
          streamed.args,
          streamed.steps,
          streamed.audio,
        ]);
        expect(spendsExtraMemory(frugal), label).toBe(false);
      }
    });
  });

  // art-daddy/backlog#599: above 4096 x 4096 x264 runs on one thread and looks at most 10 frames ahead on either engine, so the streamed engine
  // spends memory on nothing but its producer and the raw frames queued between it and the final, and with the end card, the watermark and sound
  // that put 2 s of 8K over the least resident limit a 16 GB PC gets. Where the streamed engine draws such an export with one producer, the
  // Automatic policy draws it in one command as the streamed engine draws it, x264 with the streamed final's own options: the same file.
  describe("a picture above 4096 x 4096 that x264 delivers", () => {
    /** One clip with music under it: one picture layer, and one part of the streamed engine at up to a minute. */
    const clip = (canvas: { width: number; height: number; fps: number }, seconds = 2): Timeline =>
      tl(
        [
          {
            media_ref: "/video.mp4",
            source_in: 0,
            source_out: seconds,
            timeline_in: 0,
            timeline_out: seconds,
          },
          {
            kind: "audio",
            media_ref: "/music.wav",
            source_in: 0,
            source_out: seconds,
            timeline_in: 0,
            timeline_out: seconds,
          },
        ],
        canvas,
      );
    /** x264's own options in a command: from its `-c:v libx264` up to the sound's encoder. */
    const x264Options = (args: readonly string[]): string[] => {
      const at = args.lastIndexOf("-c:v");
      expect(args[at + 1]).toBe("libx264");
      const end = args.findIndex((arg, index) => index > at && (arg === "-c:a" || arg === "-an"));
      return args.slice(at, end);
    };
    const after = (args: readonly string[], flag: string): string | null => {
      const at = args.indexOf(flag);
      return at < 0 ? null : args[at + 1];
    };

    it("is one command drawn as the streamed engine draws it, x264 with the streamed final's options (one thread, at most 10 frames ahead), and a frugal build is the same command", () => {
      const canvases: [number, number, number][] = [
        [4098, 4096, 30],
        [6144, 3456, 30],
        [7680, 4320, 30],
        [8192, 4096, 30],
        [4096, 8192, 30],
        [7680, 4320, 24],
        [7680, 4320, 25],
        [7680, 4320, 60],
      ];
      const settings: { name: string; options: Any; bounded: boolean }[] = [
        { name: "the normal setting", options: {}, bounded: true },
        { name: "high quality", options: { quality: "high" }, bounded: true },
        { name: "the faster setting", options: { faster: true }, bounded: false },
      ];
      for (const [width, height, fps] of canvases)
        for (const { name, options, bounded } of settings) {
          const label = `${width}x${height}@${fps}, ${name}`;
          const timeline = clip({ width, height, fps });
          const plan = buildRenderCommand(timeline, "/large.mp4", { engine: "auto", ...options });
          expect(plan.selection, label).toMatchObject({
            policy: "auto",
            backend: "file-sequence-v1",
            reason: "bounded-single-pass",
          });
          expect(plan.transport, label).toBeUndefined();
          expect(plan.steps, label).toBeUndefined();
          expect(plan.encoder, label).toBe(options.faster ? "x264-fast" : "x264-crf");
          // Every input on one decoder thread and the graph on one thread: the streamed engine's producer's limits.
          expect(
            decoderFlags(plan.args).every((entry) => entry.threads === 1),
            label,
          ).toBe(true);
          expect(after(plan.args, "-filter_complex_threads"), label).toBe("1");
          // x264 runs as the streamed final runs it for the same export: one thread, at most 10 frames ahead where its setting looks further.
          const x264 = x264Options(plan.args);
          expect(after(x264, "-threads:v"), label).toBe("1");
          expect(after(x264, "-rc-lookahead"), label).toBe(bounded ? "10" : null);
          const streamed = buildRenderCommand(timeline, "/large.mp4", {
            engine: "partition-pipes-v1",
            ...options,
          });
          expect(streamed.transport, label).toBe("partition-pipes-v1");
          expect(streamed.steps?.length, label).toBe(1);
          expect(x264, label).toEqual(x264Options(streamed.args));
          // The same picture, length and sound as the streamed export.
          expect(plan.output, label).toEqual(streamed.output);
          expect(plan.output.width * plan.output.height, label).toBeGreaterThan(4096 * 4096);
          expect(plan.duration, label).toBe(streamed.duration);
          expect(plan.audioExpected, label).toBe(streamed.audioExpected);
          expect(plan.sources, label).toEqual(streamed.sources);
          // The one pass is the leaner command, so the frugal build (a restart after a memory stop, a start known to be short of memory) is it
          // too, and it spends no extra memory by the retry's own reading.
          expect(
            buildRenderCommand(timeline, "/large.mp4", {
              engine: "auto",
              ...options,
              frugal: true,
            }),
            label,
          ).toEqual(plan);
          expect(rebuildFrugal(plan)?.args, label).toEqual(plan.args);
          expect(spendsExtraMemory(plan), label).toBe(false);
        }
    });

    it("keeps the streamed engine at and below 4096 x 4096, for a large canvas delivered at or below it, and where one command would not draw the streamed engine's picture or would open too much at once", () => {
      const eightK = { width: 7680, height: 4320, fps: 30 };
      const selection = (timeline: Timeline, options: Any = {}) =>
        buildRenderCommand(timeline, "/large.mp4", { engine: "auto", ...options }).selection;
      const streamedAsBefore = { backend: "partition-pipes-v1", reason: "resource-pressure" };
      // At 4096 x 4096 x264 runs on two threads in the streamed final, with its own lookahead.
      expect(selection(clip({ width: 4096, height: 4096, fps: 30 }))).toMatchObject(
        streamedAsBefore,
      );
      // An 8K canvas delivered at 2160p: x264 delivers a 4K picture on two threads, the producers draw 8K.
      expect(selection(clip(eightK), { resolution: "2160p" })).toMatchObject(streamedAsBefore);
      // Two minutes: the streamed engine draws it in two parts (one command over two parts' sources is not always their pictures).
      expect(selection(clip(eightK, 120))).toMatchObject(streamedAsBefore);
      // A frame rate that is not whole: the streamed engine's window of the timeline is not the canvas's.
      expect(selection(clip({ ...eightK, fps: 29.97 }))).toMatchObject(streamedAsBefore);
      // More clips than one command may open at once.
      const many = tl(
        Array.from({ length: CHIP_ONE_PASS_MAX_CLIPS + 1 }, (_, index) => ({
          media_ref: "/video.mp4",
          source_in: index,
          source_out: index + 1,
          timeline_in: index,
          timeline_out: index + 1,
        })),
        eightK,
      );
      expect(selection(many)).toMatchObject(streamedAsBefore);
      // Two pictures at once (a clip over another).
      const stacked = tl(
        [
          { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
          { media_ref: "/b.mp4", source_in: 0, source_out: 2, timeline_in: 1, timeline_out: 3 },
        ],
        eightK,
      );
      expect(selection(stacked)).toMatchObject(streamedAsBefore);
      // The engines chosen by hand are untouched.
      expect(
        buildRenderCommand(clip(eightK), "/large.mp4", { engine: "partition-pipes-v1" }).transport,
      ).toBe("partition-pipes-v1");
      expect(
        buildRenderCommand(clip(eightK), "/large.mp4", { engine: "file-sequence-v1" }).selection,
      ).toMatchObject({ backend: "file-sequence-v1", reason: "standard-policy" });
      // A frugal build of an export that streams streams too.
      expect(selection(clip(eightK, 120), { frugal: true })).toMatchObject(streamedAsBefore);
    });
  });

  it("assumes in the export dialog's estimate the engine the planner chooses, for every canvas, layer count, clip count and encoder (one rule)", () => {
    const encoders: { label: string; mode: "quality" | "fast"; chip?: "amd" }[] = [
      { label: "x264", mode: "quality" },
      { label: "chip", mode: "fast", chip: "amd" },
      { label: "fast without a chip", mode: "fast" },
    ];
    const canvases = [
      { width: 1920, height: 1080, fps: 30 },
      { width: 2560, height: 1440, fps: 30 },
      { width: 3840, height: 2160, fps: 30 },
      { width: 3840, height: 2160, fps: 60 },
      { width: 2160, height: 3840, fps: 30 },
      { width: 7680, height: 4320, fps: 30 },
    ];
    const resolutions = ["source", "1080p", "2160p"] as const;
    // Clips on top of each other over the same two seconds (`layers`), or one after another (`cuts`, one picture at a time); no captions, no sound.
    const shapes = [
      { label: "1 layer", layers: 1, cuts: 1 },
      { label: "2 layers", layers: 2, cuts: 1 },
      { label: "5 layers", layers: 5, cuts: 1 },
      { label: "8 cuts", layers: 1, cuts: 8 },
      { label: "9 cuts", layers: 1, cuts: 9 },
    ];
    for (const canvas of canvases)
      for (const shape of shapes)
        for (const resolution of resolutions)
          for (const { label, mode, chip } of encoders) {
            const what = `${canvas.width}x${canvas.height}@${canvas.fps} ${shape.label} ${resolution} ${label}`;
            const timeline = tl(
              Array.from({ length: shape.layers * shape.cuts }, (_, index) => {
                const at = Math.floor(index / shape.layers) * 2;
                return {
                  media_ref: `/clip-${index}.mp4`,
                  source_in: 0,
                  source_out: 2,
                  timeline_in: at,
                  timeline_out: at + 2,
                };
              }),
              canvas,
            );
            const plan = buildRenderCommand(timeline, "/out.mp4", {
              engine: "auto",
              mode,
              ...(chip ? { chip } : {}),
              resolution,
            });
            const engine = plan.selection!.backend;
            // A measurement under each engine, told apart by its time: the dialog's estimate reads the one its rule assumes.
            const sample = (under: "file-sequence-v1" | "partition-pipes-v1", seconds: number) => ({
              workload: plan.workload,
              output: plan.output,
              quality: "medium",
              engine: under,
              encoder: finalEncoderPolicy(plan.output, under, mode, { chip }).encoder,
              revision: EXPORT_SPEED_REVISION,
              elapsedSeconds: seconds,
              finalBytes: 1_000_000,
              memoryBytes: null,
              temporaryBytes: null,
            });
            // Three of each, so the time a person reads is what they say too (FEW_EXPORTS, art-daddy/backlog#366).
            const shown = estimateForDialog(
              plan.workload,
              { resolution, quality: "medium", fps: null, mode },
              [111, 111, 111].flatMap((one) => [
                sample("file-sequence-v1", one),
                sample("partition-pipes-v1", one * 2),
              ]),
              chip ? { chip } : {},
            );
            expect(shown.seconds, what).toBe(engine === "partition-pipes-v1" ? 222 : 111);
          }
  });

  it("compiles one persistent audio producer rather than an audio mix per video partition", () => {
    const plan = buildRenderCommand(
      tl([
        ...Array.from({ length: 98 }, (_, index) => ({
          media_ref: "/video.mp4",
          source_in: 0,
          source_out: 1 / 30,
          timeline_in: index / 30,
          timeline_out: (index + 1) / 30,
        })),
        {
          kind: "audio",
          media_ref: "/score.wav",
          source_in: 0,
          source_out: 98 / 30,
          timeline_in: 0,
          timeline_out: 98 / 30,
          audio_effects: [{ type: "reverb", params: { room: 0.4 } }],
        },
      ]),
      "/continuous.mp4",
      { engine: "partition-pipes-v1" },
    );
    expect(plan.steps!.length).toBeGreaterThan(1);
    expect(plan.audio?.args).toContain("/score.wav");
    expect(plan.steps!.every((step) => !step.args.includes("/score.wav"))).toBe(true);
    expect(plan.steps!.every((step) => step.args.includes("-an"))).toBe(true);
    expect(plan.steps!.every((step) => step.args.includes("-threads:v"))).toBe(true);
    expect(plan.audio!.duration).toBe(plan.duration);
    expect(plan.args).toContain("audio.nut");
  });

  it("declares the capped output duration instead of the unrendered timeline tail", () => {
    const plan = buildRenderCommand(
      tl([{ media_ref: "/v.mp4", source_in: 0, source_out: 10, timeline_in: 0, timeline_out: 10 }]),
      "/capped.mp4",
      { maxDurationSec: 2 },
    );
    expect(plan.duration, "the artifact contract must describe the delivered span").toBe(2);
    const range = buildRenderCommand(
      tl([{ media_ref: "/v.mp4", source_in: 0, source_out: 10, timeline_in: 0, timeline_out: 10 }]),
      "/capped-range.mp4",
      { range: { from: 30, to: 150 }, maxDurationSec: 2 },
    );
    expect(range.duration).toBe(2);
    const branded = buildRenderCommand(
      tl([{ media_ref: "/v.mp4", source_in: 0, source_out: 10, timeline_in: 0, timeline_out: 10 }]),
      "/capped-card.mp4",
      {
        maxDurationSec: 2,
        branding: { watermark: null, endcard: "/prepared-card.mp4", endcardDuration: 1 },
      },
    );
    expect(branded.duration).toBe(3);
    const segmented = buildRenderCommand(
      tl(
        Array.from({ length: 349 }, (_, index) => ({
          media_ref: `/long-original-directory-${"source-".repeat(25)}/${index}.mp4`,
          source_in: 0,
          source_out: 1 / 30,
          timeline_in: index / 30,
          timeline_out: (index + 1) / 30,
        })),
      ),
      "/capped-sequence.mp4",
      { maxDurationSec: 2 },
    );
    expect(segmented.steps?.length).toBeGreaterThan(0);
    expect(segmented.steps!.reduce((sum, step) => sum + step.duration, 0)).toBe(2);
    expect(segmented.duration).toBe(2);
  });

  it("does not mistake a seconds timeline for frames", () => {
    // The failure direction: normalising unconditionally would divide every already-correct
    // caller's times by the fps.
    const plan = buildRenderCommand(
      tl([{ media_ref: "/v.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 }]),
      "/o.mp4",
    );
    expect(plan.duration).toBe(2);
  });

  it("golden: snapshots the filter_complex for a multi-feature timeline", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/v.mp4",
          kind: "video",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: { position: { x: 0.6, y: 0.4 }, scale: 0.5 },
          opacity: 0.8,
          rotate: 15,
          crop: { left: 0.1, right: 0.1 },
          effects: [{ type: "blur", params: { radius: 5 } }],
          color: { brightness: 0.2, contrast: 1.2 },
        },
        {
          media_ref: "/a.mp3",
          kind: "audio",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          volume: 0.7,
          fade: { in: 0.5, out: 0.5 },
        },
      ]),
      "/out.mp4",
    );
    const filename = "src/timeline/__snapshots__/render.test.ts.snap";
    expect(createHash("sha256").update(readFileSync(filename)).digest("hex")).toBe(
      "f060dadeaff174004343fcbbeb5c8f25ae365db4498ff6bed70deb5954295bf2",
    );
    const baselines = createRequire(`${process.cwd()}/package.json`)(`./${filename}`) as Record<
      string,
      string
    >;
    const legacy = JSON.parse(
      baselines[
        "buildRenderCommand > golden: snapshots the filter_complex for a multi-feature timeline 1"
      ],
    ) as string;
    expect(legacy).toMatchSnapshot();
    const seam = "[1:a]asetpts=PTS-STARTPTS,adelay=0|0";
    expect(legacy.split(seam)).toHaveLength(2);
    const normalized =
      "[1:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,adelay=0|0";
    // art-daddy/backlog#771: the contained, graded clip gets its transparent bars (the same pad) after its grade and blur,
    // in a format with alpha (a list: ffmpeg keeps the one the filters around it agree on), copied into the pad's frame.
    const bars = ",pad=960:540:(ow-iw)/2:(oh-ih)/2:color=black@0";
    expect(legacy.split(bars)).toHaveLength(2);
    const barsAfter =
      ",format=pix_fmts=yuva420p|yuva422p|yuva444p|gbrap|rgba|bgra|argb|abgr|ya8|yuva420p9le|yuva422p9le|yuva444p9le|" +
      "yuva420p10le|yuva422p10le|yuva444p10le|yuva422p12le|yuva444p12le|yuva420p16le|yuva422p16le|yuva444p16le|" +
      `gbrap16le|ya16le,copy${bars}`;
    const expected = legacy
      .replace(seam, normalized)
      .replace("[a0];", "[a0];[a0]aresample=48000[amix_rate];")
      .replace(
        "rotate=a='(15.000000)*PI/180':c=black@0:ow=iw:oh=ih,colorchannelmixer=aa=0.8000",
        "colorchannelmixer=aa=0.8000,rotate=a='(15.000000)*PI/180':c=black@0:ow='ceil(hypot(iw,ih)/2)*2':oh=ow",
      )
      .replace(
        "overlay=x=672:y=162:",
        "overlay=x='round((672.000000)+((960)-overlay_w)/2)':y='round((162.000000)+((540)-overlay_h)/2)':",
      )
      .replace(bars, "")
      .replace("gblur=sigma=5.0000", `gblur=sigma=5.0000${barsAfter}`)
      // art-daddy/backlog#116: the grade is the preview's, so its filters are lookFormula.ts's.
      .replace(
        "eq=brightness=0.2000:contrast=1.2000:saturation=1.0000:gamma=1.0000",
        gradeFilters({ brightness: 0.2, contrast: 1.2 }, "0").join(","),
      );
    expect(
      plan.filterComplex,
      "reviewed audio normalization, mix-rate boundary, centre-preserving unclipped rotation, the preview's grade and bars after it",
    ).toBe(expected);
  });

  it("golden: is deterministic ΓÇö the same timeline builds an identical graph", () => {
    const make = (): { fc: string; args: string[] } => {
      const p = buildRenderCommand(
        tl([
          {
            media_ref: "/v.mp4",
            kind: "video",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
            transform: { position: { x: 0.6, y: 0.4 }, scale: 0.5 },
            opacity: 0.8,
            rotate: 15,
            crop: { left: 0.1, right: 0.1 },
          },
          {
            media_ref: "/a.mp3",
            kind: "audio",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
            volume: 0.7,
            fade: { in: 0.5, out: 0.5 },
          },
        ]),
        "/out.mp4",
      );
      return { fc: p.filterComplex, args: p.args };
    };
    const a = make();
    const b = make();
    expect(a.fc).toBe(b.fc); // byte-identical filter graph
    expect(a.args).toEqual(b.args);
  });

  it("crop/flip resolved in the shared plan: hflip/vflip + crop edge mapping reach the exporter", () => {
    // crop + flip are resolved ONCE in renderPlan (pc.media) and consumed by BOTH backends. Assert the
    // exporter reads the plan's strict-boolean flip + clamped crop: an h<->v or left<->right/top swap,
    // or a dropped flag, fails HERE (the golden snapshot's clip has no flip, so this is the flip gate).
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/v.mp4",
          kind: "video",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          flip: { h: true, v: true },
          crop: { left: 0.2, top: 0.05 },
        },
      ]),
      "/out.mp4",
    );
    expect(plan.filterComplex).toContain("hflip");
    expect(plan.filterComplex).toContain("vflip");
    // crop edge mapping: left=0.2 -> x offset iw*0.200000 + width iw*0.800000; top=0.05 -> y ih*0.050000.
    expect(plan.filterComplex).toContain("crop=iw*0.800000:ih*0.950000:iw*0.200000:ih*0.050000");
  });

  it("golden: a speeded audio clip uses pitch-preserving atempo (not asetrate)", () => {
    // source span (2s) != timeline span (1s) -> the audio fills the slot via atempo,
    // which changes tempo at the SAME pitch (asetrate would chipmunk it).
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp3",
          kind: "audio",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 1,
          speed: 2,
        },
      ]),
      "/out.mp4",
    );
    expect(plan.filterComplex).toContain("atempo");
    expect(plan.filterComplex).not.toContain("asetrate");
  });

  it("builds a base canvas, a scaled overlay, and an audio mix", () => {
    const plan = buildRenderCommand(
      tl([
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          volume: 0.5,
          audio_effects: [
            { type: "loudnorm", params: { target: -16 } },
            { type: "compressor", params: { threshold: -20, ratio: 3 } },
            { type: "denoise", params: { reduction_db: 8 } },
          ],
        },
      ]),
      "/out.mp4",
    );
    expect(plan.duration).toBe(2);
    expect(plan.filterComplex).toContain("color=c=black:s=1920x1080:r=30:d=2.000000[base]");
    expect(plan.filterComplex).toContain("scale=1920:1080:force_original_aspect_ratio=decrease");
    // UJ-026: the gate sits half a frame (1/60 s at 30 fps) inside each boundary.
    expect(plan.filterComplex).toContain("overlay=x=0:y=0:enable='between(t,-0.016667,1.983333)'");
    expect(plan.filterComplex).toContain("adelay=0|0,volume=0.5000");
    // Audio effects render as afilters after volume, in canonical order.
    expect(plan.filterComplex).toContain("afftdn=nr=8.00");
    expect(plan.filterComplex).toContain("acompressor=threshold=0.100000:ratio=3.00");
    expect(plan.filterComplex).toContain("loudnorm=I=-16.0");
    expect(plan.args).toContain("-ss");
    expect(plan.args).toContain("/a.mp4");
    expect(plan.args.join(" ")).toContain("-map [amix_rate]");
    expect(plan.args).toContain("-c:a");
    expect(plan.args.slice(-3)).toEqual(["-t", "2.000000", "/out.mp4"]);
  });

  it("a KEYFRAMED volume renders as a per-frame envelope, not a flat level", () => {
    // It used to be `isNum(clip.volume) ? clip.volume : 1` ΓÇö a curve fell through to full
    // level, so "duck the music under the voice" exported at full volume and the tool that
    // set it reported success. The preview had its own wrong answer (it played key[0] flat).
    const plan = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          volume: [
            { t: 0, v: 1 },
            { t: 30, v: 0.2 },
          ],
        },
      ]),
      "/out.mp4",
    );
    const vol = /volume=('[^']*'|[0-9.]+)/.exec(plan.filterComplex)?.[1] ?? "";
    expect(vol).toMatch(/^'/); // an expression, not a constant
    expect(vol).toContain("0.200000"); // ...that actually reaches the second key's value
    expect(plan.filterComplex).toContain("eval=frame"); // ...and is re-evaluated over time
  });

  it("loops an audio clip to fill a longer slot (aloop + atrim, no 'not rendered' warning)", () => {
    const plan = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 4,
          timeline_in: 0,
          timeline_out: 10,
          loop: true,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("aloop=loop=-1:size=192000"); // 4s * 48000
    expect(plan.filterComplex).toContain("atrim=duration=10.000000");
    expect(plan.warnings.some((w) => w.includes("loop"))).toBe(false);
  });

  it("applies speed to a looped audio clip via atempo before the slot trim (preview/export parity)", () => {
    // loop + speed:2 ΓÇö preview loops at playbackRate 2, so export must atempo the repeated
    // stream (not leave it at 1x). atempo must land BETWEEN aloop and atrim, else the trim
    // would cut the pre-speed stream and fill only half the slot.
    const plan = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 4,
          timeline_in: 0,
          timeline_out: 10,
          loop: true,
          speed: 2,
        },
      ]),
      "/o.mp4",
    );
    const fc = plan.filterComplex;
    expect(fc).toContain("aloop=loop=-1:size=192000");
    expect(fc).toContain("atempo=2.000000");
    expect(fc.indexOf("aloop")).toBeLessThan(fc.indexOf("atempo=2.000000"));
    expect(fc.indexOf("atempo=2.000000")).toBeLessThan(fc.indexOf("atrim=duration=10.000000"));
  });

  it("derives a source_out-less audio clip's window from its timeline span (no `-ss 0 -to 0` silence)", () => {
    // audio is valid WITHOUT a source window (model + validator); the exporter must derive
    // source_out = source_in + timeline-span instead of emitting a zero-length input.
    const plan = buildRenderCommand(
      tl([{ kind: "audio", media_ref: "/a.mp3", timeline_in: 0, timeline_out: 2 }]),
      "/o.mp4",
    );
    const i = plan.args.indexOf("/a.mp3");
    expect(plan.args.slice(i - 5, i)).toEqual(["-ss", "0.000000", "-to", "2.000000", "-i"]);
  });

  it("derives a source_out-less audio clip's window at the clip's speed (atempo, no preview/export drift)", () => {
    // speed 2 + no source window: derive source_out = source_in + span*speed so the export reads
    // 4 source seconds and applies atempo (was deriving 2s @ 1x -> lost the speed + drifted from preview).
    const plan = buildRenderCommand(
      tl([{ kind: "audio", media_ref: "/a.mp3", timeline_in: 0, timeline_out: 2, speed: 2 }]),
      "/o.mp4",
    );
    const i = plan.args.indexOf("/a.mp3");
    expect(plan.args.slice(i - 5, i)).toEqual(["-ss", "0.000000", "-to", "4.000000", "-i"]);
    expect(plan.filterComplex).toContain("atempo");
  });

  // Speed changes how fast a still's animation plays, never how long the still is on screen
  // (animatedStills.smoke.e2e.ts proves it on the delivered file): its input must last as long as
  // its slot consumes at that speed, or a 2x still runs out halfway through its own slot.
  it("reads as much of a retimed still as its slot consumes", () => {
    const length = (speed: number, reader = "gif") => {
      const a = buildRenderCommand(
        tl([{ media_ref: "/s.gif", timeline_in: 0, timeline_out: 3, speed, still_reader: reader }]),
        "/o.mp4",
      ).args;
      return Number(a[a.indexOf("/s.gif") - 2]);
    };
    for (const speed of [0.5, 1, 1.15, 2, 4]) {
      expect(length(speed)).toBeCloseTo(3 * speed, 5);
      expect(length(speed, "picture")).toBeCloseTo(3 * speed, 5);
    }
  });

  it("loops every still with an option its own reader accepts", () => {
    // `-loop 1` is the image-sequence reader's; a GIF or AVIF opens with its own reader, which
    // rejected it, and every export containing one failed. exportInputs.smoke.e2e.ts is the proof.
    const opts = (ref: string) => {
      const a = buildRenderCommand(
        tl([{ media_ref: ref, timeline_in: 0, timeline_out: 3 }]),
        "/o.mp4",
      ).args;
      return a.slice(a.indexOf("-progress") + 2, a.indexOf(ref));
    };
    for (const ref of ["/p.png", "/p.jpg", "/p.webp", "/p.bmp", "/p.tiff"])
      expect(opts(ref)).toEqual(["-loop", "1", "-framerate", "30", "-t", "3.000000", "-i"]);
    for (const ref of ["/p.gif", "/P.GIF", "/p.avif"])
      expect(opts(ref)).toEqual(["-stream_loop", "-1", "-t", "3.000000", "-i"]);
  });

  // ffmpeg picks a reader by CONTENT, and each takes a different loop option (stillReader.ts,
  // measured): the reader resolveClipSources found in the file decides, whatever it is called.
  it("loops a still the way the reader found in its content takes it", () => {
    const opts = (ref: string, still_reader?: string, still_facts?: Record<string, unknown>) => {
      const a = buildRenderCommand(
        tl([{ media_ref: ref, timeline_in: 0, timeline_out: 3, still_reader, still_facts }]),
        "/o.mp4",
      ).args;
      return a.slice(a.indexOf("-progress") + 2, a.indexOf(ref));
    };
    expect(opts("/sticker.webp", "webp_anim")).toEqual([
      "-ignore_loop",
      "0",
      "-t",
      "3.000000",
      "-i",
    ]);
    // `-stream_loop -1` HANGS on every APNG of 1 to 8 frames, and its reader's own loop loses the
    // file's timing after ~5 s: an APNG is read once and looped in the graph (stillReader.ts).
    expect(
      opts("/sticker.png", "apng", { known: true, plays: 0, frames: 6, width: 200, height: 200 }),
    ).toEqual(["-t", "3.000000", "-i"]);
    expect(opts("/sticker.png", "apng")).toEqual(["-t", "3.000000", "-i"]);
    expect(opts("/meme.png", "gif")).toEqual(["-stream_loop", "-1", "-t", "3.000000", "-i"]);
    // A GIF's own count, as a browser plays it: none once, N N+1 times.
    expect(opts("/meme.png", "gif", { known: true, plays: null })).toEqual([
      "-t",
      "3.000000",
      "-i",
    ]);
    expect(opts("/meme.png", "gif", { known: true, plays: 2 })).toEqual([
      "-stream_loop",
      "2",
      "-t",
      "3.000000",
      "-i",
    ]);
    // Facts nobody marked as read are not facts: the still loops, as every still did before.
    expect(opts("/meme.png", "gif", { plays: null })).toEqual([
      "-stream_loop",
      "-1",
      "-t",
      "3.000000",
      "-i",
    ]);
    // A JPEG saved as .gif: -stream_loop would HANG on it, so the content must win.
    expect(opts("/photo.gif", "picture")).toEqual([
      "-loop",
      "1",
      "-framerate",
      "30",
      "-t",
      "3.000000",
      "-i",
    ]);
  });

  // The graph loop holds one decoded pass, so where it runs is what it costs: before the fit a
  // 200 px sticker holds 200 px frames however big it is drawn; a 4K one drawn small holds its
  // drawn-size frames, after the fit.
  it("loops an APNG's pass where its frames are smallest, and cuts it to its span", () => {
    const fc = (width: number, height: number, transform?: Record<string, unknown>) =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/s.png",
            timeline_in: 0,
            timeline_out: 3,
            speed: 2,
            still_reader: "apng",
            still_facts: { known: true, plays: 0, frames: 6, width, height },
            ...(transform ? { transform } : {}),
          },
        ]),
        "/o.mp4",
      ).filterComplex;
    const LOOP = "loop=loop=-1:size=32767:start=0,trim=duration=6.000000,";
    expect(fc(200, 200)).toContain(`[0:v]setsar=1,${LOOP}`);
    const small4k = fc(3840, 2160, { scale: 0.25 });
    expect(small4k).toContain(`color=black@0,${LOOP}fps=fps=30`);
    expect(small4k).not.toContain(`setsar=1,${LOOP}`);
  });

  // A still that plays its own count (a GIF, an APNG, a WebP) can end before its clip; the overlay
  // passes an ended clip through, and it would vanish.
  it("holds the last frame of a still whose animation ends before its clip", () => {
    const fc = (still_reader: string, plays?: number | null) =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/s.webp",
            timeline_in: 0,
            timeline_out: 3,
            still_reader,
            ...(plays === undefined
              ? {}
              : { still_facts: { known: true, plays, frames: 6, width: 200, height: 200 } }),
          },
        ]),
        "/o.mp4",
      ).filterComplex;
    const HOLD = "tpad=stop_mode=clone:stop_duration=3.000000";
    expect(fc("webp_anim")).toContain(HOLD); // count unknown: held, harmless if it loops
    expect(fc("webp_anim", 1)).toContain(HOLD);
    expect(fc("webp_anim", 2)).toContain(HOLD);
    expect(fc("apng", 1)).toContain(HOLD);
    expect(fc("apng", 3)).toContain(HOLD);
    expect(fc("gif", null)).toContain(HOLD); // no loop extension: plays once
    expect(fc("gif", 1)).toContain(HOLD);
    expect(fc("webp_anim", 0)).not.toContain("tpad"); // loops for the whole clip
    expect(fc("apng", 0)).not.toContain("tpad");
    expect(fc("gif", 0)).not.toContain("tpad");
    expect(fc("gif")).not.toContain("tpad");
    expect(fc("picture")).not.toContain("tpad");
  });

  it("never shortens an animated still in a frame window, so the look shows the export's frame", () => {
    const tenMinutes = (still_reader?: string) =>
      buildRenderCommand(
        tl([{ media_ref: "/s.gif", timeline_in: 0, timeline_out: 600, still_reader }]),
        "/f.png",
        {},
        { frame: 30 * 540 },
      ).args;
    const lengthOf = (a: string[]) => a[a.indexOf("/s.gif") - 2];
    expect(lengthOf(tenMinutes("gif"))).toBe("600.000000"); // plays from the clip's start, as exported
    expect(Number(lengthOf(tenMinutes("picture")))).toBeLessThan(600); // a single picture may skip ahead
  });

  // With its timing read (inspect looks), an animated still shows the export's frame at the window
  // directly: nine minutes in, it decodes one pass, not 5400 of them. Ten 10 cs frames at 30 fps:
  // frame i starts 3i ticks into a pass (rounded), and a pass is 30 ticks.
  it("shows an animated still in a frame window as the one frame the export shows there", () => {
    const timing = {
      den: 100,
      pts: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90],
      period: 100,
      passes: Infinity,
    };
    const look = (frame: number, extra: Record<string, unknown> = {}) =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/s.gif",
            timeline_in: 0,
            timeline_out: 600,
            still_reader: "gif",
            still_timing: timing,
            ...extra,
          },
        ]),
        "/f.png",
        {},
        { frame },
      );
    const at = look(30 * 540 + 5);
    expect(at.args.slice(at.args.indexOf("-progress") + 2, at.args.indexOf("/s.gif"))).toEqual([
      "-i",
    ]);
    expect(at.filterComplex).toContain("select='eq(n,1)',loop=loop=-1:size=1:start=0,");
    const length = Number(/select[^;]*trim=duration=([\d.]+)/.exec(at.filterComplex)?.[1]);
    expect(length).toBeGreaterThan(0);
    expect(length).toBeLessThan(600); // skips ahead, as a picture does
    expect(look(30 * 540 + 29).filterComplex).toContain("select='eq(n,9)'");
    expect(look(30 * 540 + 30).filterComplex).toContain("select='eq(n,0)'");
    // Played once: after its pass it shows its last frame for the rest of its clip.
    expect(look(30 * 540, { still_timing: { ...timing, passes: 1 } }).filterComplex).toContain(
      "select='eq(n,9)'",
    );
    // A temporal effect needs the frames before the window: the replay stays.
    const blurred = look(30 * 540 + 5, { effects: [{ type: "motion" }] });
    expect(blurred.filterComplex).not.toContain("select='eq(n");
  });

  it("loops images, honours a cover layout, opacity, and speed", () => {
    const img = buildRenderCommand(
      tl([{ media_ref: "/p.png", timeline_in: 0, timeline_out: 3 }]),
      "/o.mp4",
    );
    expect(img.args).toContain("-loop");
    expect(img.args.join(" ")).toContain("-an"); // no audio

    const cover = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          opacity: 0.5,
          transform: {
            position: { x: 60 / 1920, y: 70 / 1080 },
            scale_x: 100 / 1920,
            scale_y: 100 / 1080,
          },
          fit: "cover",
        },
      ]),
      "/o.mp4",
    );
    expect(cover.filterComplex).toContain("force_original_aspect_ratio=increase");
    expect(cover.filterComplex).toContain("crop=100:100");
    expect(cover.filterComplex).toContain("colorchannelmixer=aa=0.5000");
    expect(cover.filterComplex).toContain("overlay=x=10:y=20");

    const fast = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 4,
          timeline_in: 0,
          timeline_out: 2,
          speed: 2,
        },
      ]),
      "/o.mp4",
    );
    expect(fast.filterComplex).toContain("setpts=ceil((PTS-STARTPTS+1)/2.000000-0.000001)-1+0");
  });

  it("emits source crop + flip filters (no longer deferred)", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          crop: { left: 0.1, right: 0.1 },
          flip: { h: true, v: true },
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("crop=iw*0.800000:ih*1.000000:iw*0.100000:ih*0.000000");
    expect(plan.filterComplex).toContain("hflip");
    expect(plan.filterComplex).toContain("vflip");
    expect(plan.warnings.some((w) => w.includes("crop") || w.includes("flip"))).toBe(false);
  });

  it("emits a constant rotate filter (no longer deferred)", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          rotate: 90,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("format=yuva420p");
    expect(plan.filterComplex).toContain(
      "rotate=a='(90.000000)*PI/180':c=black@0:ow='ceil(hypot(iw,ih)/2)*2':oh=ow",
    );
    expect(plan.warnings.some((w) => w.includes("rotate"))).toBe(false);
  });

  it("emits per-frame expressions for keyframed position and rotate", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          rotate: [
            { t: 0, v: 0 },
            { t: 2, v: 90 },
          ],
          transform: {
            position: {
              x: [
                { t: 0, v: 0.1 },
                { t: 2, v: 0.5 },
              ],
              y: 0.5,
            },
            scale_x: 0.5,
            scale_y: 0.5,
          },
        },
      ]),
      "/o.mp4",
    );
    // Centre-based overlay: posX(t) - overlay_w/2, with a per-frame position expr.
    expect(plan.filterComplex).toContain("overlay=x='round((");
    expect(plan.filterComplex).toContain("-overlay_w/2)");
    expect(plan.filterComplex).toContain("if(lt(t,");
    expect(plan.filterComplex).toContain("rotate=a='(if(lt(t,");
    expect(plan.warnings.some((w) => w.includes("rotate"))).toBe(false);
  });

  it("emits an aspect-preserving eval=frame scale + centered overlay for keyframed scale", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: {
            position: { x: 0.5, y: 0.5 },
            scale: [
              { t: 0, v: 0.5 },
              { t: 2, v: 1 },
            ],
          },
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("scale=w='max(2,round((");
    expect(plan.filterComplex).toContain("eval=frame");
    // Aspect preserved (no stretch) - contain fits the source inside the box.
    expect(plan.filterComplex).toContain("force_original_aspect_ratio=decrease");
    expect(plan.filterComplex).toContain("force_divisible_by=2");
    // The aspect-preserved clip is re-centered via overlay_w/overlay_h.
    expect(plan.filterComplex).toContain("-overlay_w/2)");
    expect(plan.filterComplex).toContain("-overlay_h/2)");
  });

  it("cover-fits and centers a keyframed-scale clip (Ken Burns zoom)", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transform: {
            position: {
              x: [
                { t: 0, v: 0.5 },
                { t: 2, v: 0.55 },
              ],
              y: 0.5,
            },
            scale: [
              { t: 0, v: 1 },
              { t: 2, v: 1.2 },
            ],
          },
          fit: "cover",
        },
      ]),
      "/o.mp4",
    );
    // Cover keeps aspect (scale up + crop overflow), animated -> eval=frame; centre via overlay_w.
    expect(plan.filterComplex).toContain("force_original_aspect_ratio=increase");
    expect(plan.filterComplex).toContain("eval=frame");
    expect(plan.filterComplex).toContain("-overlay_w/2)");
  });

  // UJ-007: the per-frame zoom resized every frame BEFORE the grade, effects, glow and rotate, which
  // size their state on the frame they were configured with, and the export died (0xC0000005).
  it("a size-animated clip changes size only in its LAST filter, after every look", () => {
    const fx = (type: string) => ({ type });
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/p.jpg",
          timeline_in: 1,
          timeline_out: 3,
          fit: "cover",
          transform: {
            position: { x: 0.5, y: 0.5 },
            scale: [
              { t: 0, v: 1.6 },
              { t: 2, v: 1.8 },
            ],
          },
          rotate: 12,
          opacity: [
            { t: 0, v: 0.3 },
            { t: 2, v: 1 },
          ],
          fade: { in: 0.2, out: 0.2 },
          color: { contrast: 1.2 },
          effects: [
            "vignette",
            "sharpen",
            "denoise",
            "clarity",
            "blur",
            "grain",
            "motion",
            "chroma",
            "glow",
          ].map(fx),
        },
      ]),
      "/o.mp4",
    );
    const g = plan.filterComplex;
    const perFrame = [...g.matchAll(/eval=frame/g)].map((m) => m.index!);
    expect(perFrame).toHaveLength(2);
    expect(g.slice(perFrame[0])).toMatch(/^eval=frame\[fitted0\];/);
    expect(g.slice(perFrame[1])).toMatch(/^eval=frame\[v0\];/);
    // art-daddy/backlog#276: no branch of the graph ends in a sink of its own (scale2ref's reference output went to a nullsink,
    // and ffmpeg rendered the clip's frames ahead of time for it).
    expect(g).not.toMatch(/nullsink|scale2ref/);
    const looks = [
      "lutrgb=",
      "vignette",
      "unsharp",
      "hqdn3d",
      "gblur",
      "noise=",
      "tmix",
      "chromakey",
    ];
    for (const f of [...looks, "split=2[g0a]", "rotate=", "geq="]) {
      expect(g.indexOf(f), f).toBeGreaterThan(-1);
      expect(g.indexOf(f), `${f} runs before the size changes`).toBeLessThan(perFrame[0]);
    }
    // ...and they run at ONE size: a fixed scale comes first.
    const first = g.split(";").find((c) => c.startsWith("[0:v]"))!;
    expect(first).toMatch(/scale=w=\d+:h=\d+/);
    expect(first.indexOf("scale=w=")).toBeLessThan(first.indexOf("lutrgb="));
  });

  it("the looks run at the LARGEST size the zoom reaches, so the zoom only ever shrinks them", () => {
    const g = buildRenderCommand(
      tl([
        {
          media_ref: "/p.jpg",
          timeline_in: 0,
          timeline_out: 3,
          transform: {
            scale: [
              { t: 0, v: 1.2 },
              { t: 1, v: 1.9, ease: "ease-in-out" },
              { t: 3, v: 1.4 },
            ],
          },
          effects: [{ type: "sharpen" }],
        },
      ]),
      "/o.mp4",
    ).filterComplex;
    // 1.9 x 1920x1080, neither the first keyframe nor the last.
    expect(g).toContain("scale=w=3648:h=2052:");
  });

  it("the per-frame zoom keeps the timeline clock, so speed does not change when it happens", () => {
    const at = (speed: number) =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/a.mp4",
            source_in: 0,
            source_out: 2 * speed,
            timeline_in: 1,
            timeline_out: 3,
            speed,
            transform: {
              scale: [
                { t: 0, v: 1 },
                { t: 2, v: 2 },
              ],
            },
          },
        ]),
        "/o.mp4",
      ).filterComplex;
    const zoom = (g: string) => /scale=w='([^']*)'[^;]*eval=frame/.exec(g)?.[1];
    expect(zoom(at(1))).toContain("(t-1.000000)");
    expect(zoom(at(2))).toBe(zoom(at(1)));
  });

  it("emits colour grade + effect filters (no longer deferred)", () => {
    const color = {
      brightness: 0.1,
      contrast: 1.2,
      saturation: 0.8,
      gamma: 1.1,
      temperature: 5000,
    };
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          color,
          effects: [
            { type: "blur", params: { radius: 4 } },
            { type: "grain", params: { grain: 10 } },
          ],
        },
      ]),
      "/o.mp4",
    );
    // The grade whole (what its filters do to the colours is lookFormula.smoke.e2e.ts's), then the effects in their order.
    expect(plan.filterComplex).toContain(
      `,${gradeFilters(color, "0").join(",")},gblur=sigma=4.0000,noise=alls=10.0000:allf=t`,
    );
    expect(plan.warnings.some((w) => w.includes("color") || w.includes("effects"))).toBe(false);
  });

  it("normalizes sparse source timestamps to project CFR before compositing", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/screen-recording.mov",
          source_in: 0,
          source_out: 3,
          timeline_in: 0,
          timeline_out: 3,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("fps=fps=30:start_time=0:round=near:eof_action=round");
  });

  // The knob once ran BACKWARDS on export while the preview and the docs both said "higher is warmer" (ffmpeg's own
  // colortemperature models the light source, so a bigger number cools). Asserting the filter's text restates whatever the code
  // does and cannot catch a flip. This asserts the RULE on the gains the filter gives, and holds them to the preview's.
  it("grades warmer as temperature RISES, agreeing with the preview", () => {
    const graphOf = (color?: Any): string =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/a.mp4",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
            ...(color ? { color } : {}),
          },
        ]),
        "/o.mp4",
      ).filterComplex;
    const exported = (kelvin: number): { red: number; blue: number } => {
      const graph = graphOf({ temperature: kelvin });
      const gain = (channel: string): number => {
        const found = new RegExp(
          `[=:]${channel}='[^']*clip\\(1\\*([\\d.]+)\\*ld\\(0\\)\\+0,0,1\\)`,
        );
        expect(graph, `${kelvin} K, ${channel}`).toMatch(found);
        return Number(found.exec(graph)![1]);
      };
      return { red: gain("r"), blue: gain("b") };
    };
    const previewed = (kelvin: number): number[] =>
      buildScene(
        tl([
          { media_ref: "a.png", timeline_in: 0, timeline_out: 30, color: { temperature: kelvin } },
        ]),
        0,
        new Map() as Any,
      ).layers[0].wb;
    // The contract's whole range. The knob keeps resolving to its end: a linear reflection once bottomed out at 12000 K, so every
    // setting above it exported an identical frame while the UI still moved.
    const steps = [1000, 4000, 6400, 9000, 12000, 16000, 20000, 28000, 40000];
    const gains = steps.map(exported);
    steps.forEach((kelvin, i) => {
      const [red, , blue] = previewed(kelvin);
      expect(gains[i].red, `${kelvin} K, red`).toBeCloseTo(red, 6);
      expect(gains[i].blue, `${kelvin} K, blue`).toBeCloseTo(blue, 6);
      if (i === 0) return;
      expect(gains[i].red, `${kelvin} K is redder than ${steps[i - 1]} K`).toBeGreaterThan(
        gains[i - 1].red,
      );
      expect(gains[i].blue, `${kelvin} K is less blue than ${steps[i - 1]} K`).toBeLessThan(
        gains[i - 1].blue,
      );
    });
    // Neutral stays neutral, or every ungraded-but-present clip picks up a tint.
    expect(graphOf({ temperature: 6500 })).toBe(graphOf());
  });

  it("emits extra colour knobs and effect types (denoise/sharpen/custom)", () => {
    const color = { exposure: 0.5, tint: 0.2, vibrance: 0.3 };
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          color: { ...color, lut: "/luts/film.cube" },
          effects: [
            { type: "denoise" },
            { type: "sharpen" },
            { type: "vignette", params: { vignette: 0.5 } },
            { type: "motion", params: { frames: 5 } },
            { type: "custom", params: { expr: "hflip" } },
            { type: "bogus" },
          ],
        },
      ]),
      "/o.mp4",
    );
    // The LUT takes the graded colours, and the effects follow. A custom effect's text gets RGB after a LUT, as it always did.
    const graded = gradeFilters(color, "0", ["lut3d=file=/luts/film.cube"], true);
    expect(graded.at(-1)).toBe("lut3d=file=/luts/film.cube");
    expect(plan.filterComplex).toContain(`,${graded.join(",")},hqdn3d=4.0000`);
    expect(plan.filterComplex).toContain("unsharp=luma_msize_x=5");
    expect(plan.filterComplex).toContain("vignette=angle=0.7854");
    expect(plan.filterComplex).toContain("tmix=frames=5");
    expect(plan.filterComplex).toContain("hflip");
    expect(plan.warnings.some((w) => w.includes("custom effect"))).toBe(true);
    expect(plan.warnings.some((w) => w.includes("unknown effect"))).toBe(true);
  });

  // art-daddy/backlog#771, reviewed four times: a contained clip's bars go in just before its first `custom` effect. An
  // effect after the custom that reads around each pixel must read the picture's edges in the bars, not their black, as far
  // as it reads; a clip with no such effect keeps the plain pad it had before. The pixels are containBars.smoke.e2e.ts's.
  describe("a contained clip's bars before a custom effect (art-daddy/backlog#771)", () => {
    const BEFORE_CUSTOM =
      "format=pix_fmts=yuva420p|yuva422p|yuva444p|gbrap|rgba|bgra|argb|abgr|ya8|yuva420p9le|yuva422p9le|yuva444p9le|" +
      "yuva420p10le|yuva422p10le|yuva444p10le|yuva422p12le|yuva444p12le|yuva420p16le|yuva422p16le|yuva444p16le|" +
      "gbrap16le|ya16le|gbrap10le|gbrap12le|gbrap14le|vuya|ayuv|uyva";
    const PAD = "pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black@0";
    const custom = { type: "custom", params: { expr: "hue=s=1" } };
    const graphOf = (fields: Any): string =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/v.mp4",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
            fit: "contain",
            ...fields,
          },
        ]),
        "/o.mp4",
      ).filterComplex;

    it("with no effect after the custom that reads around each pixel, its bars are the plain pad", () => {
      const cases: Array<[name: string, fields: Any, bars: string]> = [
        ["the custom alone", { effects: [custom] }, `${BEFORE_CUSTOM},${PAD},`],
        [
          "a vignette after it",
          { effects: [custom, { type: "vignette", params: { vignette: 0.5 } }] },
          `${BEFORE_CUSTOM},${PAD},`,
        ],
        [
          "a blur before it",
          { effects: [{ type: "blur", params: { radius: 4 } }, custom] },
          `gblur=sigma=4.0000,${BEFORE_CUSTOM},copy,${PAD},hue=s=1`,
        ],
        [
          "a grade before it and grain after it",
          { color: { vibrance: 0.5 }, effects: [custom, { type: "grain", params: { grain: 20 } }] },
          `${BEFORE_CUSTOM},copy,${PAD},hue=s=1,`,
        ],
      ];
      for (const [name, fields, bars] of cases) {
        const graph = graphOf(fields);
        expect(graph, `${name}: the plain pad`).toContain(bars);
        expect(graph, `${name}: nothing repeated into the bars`).not.toContain("fillborders");
      }
    });

    it("an effect after the custom that reads around each pixel reads the picture's edges in the bars, as far as it reads", () => {
      // How far each one's filter reads from a pixel: a blur three sigmas, sharpening and clarity half their kernel.
      // Denoise's filter is recursive, with no fixed reach: its bars are filled, that is all this asks.
      const cases: Array<[name: string, effect: Any, reads: number]> = [
        ["a faint blur", { type: "blur", params: { radius: 0.1 } }, 0.3],
        ["a blur", { type: "blur", params: { radius: 6 } }, 18],
        ["sharpening", { type: "sharpen" }, 2],
        ["clarity", { type: "clarity", params: { clarity: 0.4 } }, 3],
        ["denoise", { type: "denoise" }, 1],
      ];
      const sites: Array<[site: string, fields: Any]> = [
        ["the custom first", {}],
        ["after a grade", { color: { vibrance: 0.5 } }],
      ];
      for (const [name, effect, reads] of cases)
        for (const [site, fields] of sites) {
          const what = `${name}, ${site}`;
          const graph = graphOf({ ...fields, effects: [custom, effect] });
          const filled =
            /,pad=(\d+):(\d+):\(ow-iw\)\/2:\(oh-ih\)\/2:color=black@0,crop=1920:1080:(\d+):(\d+),/.exec(
              graph,
            );
          expect(filled, `${what}: the box, edges and all, cropped to its bars`).not.toBeNull();
          const [wide, high, left, top] = filled!.slice(1).map(Number);
          expect([wide, high], `${what}: the picture's place in its box is the pad's`).toEqual([
            1920 + 2 * left,
            1080 + 2 * top,
          ]);
          expect(left, `${what}: the edges repeat as far as it reads`).toBeGreaterThanOrEqual(
            reads,
          );
          expect(graph, `${what}: not the plain pad`).not.toContain(PAD);
        }
    });
  });

  it("emits levels, colour wheels, and tone curves", () => {
    const color = {
      blacks: 0.4,
      whites: 0.2,
      shadows: 0.3,
      highlights: -0.2,
      shadowsHue: 210,
      shadowsAmount: 0.5,
      masterCurve: [
        [0, 0.05],
        [1, 0.95],
      ],
    };
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          color,
        },
      ]),
      "/o.mp4",
    );
    // The highlights and shadows take a branch of the graph; the grade's filters stay together around it, in their order.
    expect(plan.filterComplex).toContain(`,${gradeFilters(color, "0").join(",")}`);
    expect(plan.filterComplex).toContain("colorbalance=rs=-0.25:gs=0:bs=0.25:rm=0:");
  });

  it("renders chroma-key, clarity, and glow-as-effect", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          effects: [
            { type: "chroma", params: { color: "#00FF00", similarity: 0.4 } },
            { type: "clarity", params: { clarity: 0.5, dehaze: 0.3 } },
            { type: "glow", params: { intensity: 50 } },
          ],
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("chromakey=0x00FF00:0.4000:0.1000");
    expect(plan.filterComplex).toContain("unsharp=luma_msize_x=7");
    expect(plan.filterComplex).toContain("eq=contrast=1.0900");
    expect(plan.filterComplex).toContain("split=2"); // glow bloom sub-graph, driven from effects[]
  });

  it("renders glow as a split/blur/screen sub-graph", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          glow: 50,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("split=2");
    expect(plan.filterComplex).toContain("lutyuv=y='if(gt(val,200),val,16)'");
    expect(plan.filterComplex).toContain("gblur=sigma=7.0000"); // 50/100 * 14
    expect(plan.filterComplex).toContain("blend=c0_mode=screen:c0_opacity=");
  });

  // art-daddy/backlog#869 (glowAfterGrade.smoke.e2e.ts measures the pixels): after a filter not known to keep YUV, or a grade,
  // the glow blooms in YUV, and a custom effect's text cannot hide an RGB filter behind a YUV one; after YUV filters alone, or
  // none, the glow keeps the graph it had.
  it("blooms in YUV after any filter not known to keep YUV, and keeps its graph after the YUV ones", () => {
    const glowGraph = (fields: Record<string, unknown>): string =>
      buildRenderCommand(
        tl([
          {
            media_ref: "/a.mp4",
            source_in: 0,
            source_out: 2,
            timeline_in: 0,
            timeline_out: 2,
            glow: 50,
            ...fields,
          },
        ]),
        "/o.mp4",
      ).filterComplex;
    const custom = (expr: string) => ({ effects: [{ type: "custom", params: { expr } }] });
    for (const fields of [
      { color: { vibrance: 0.3 } },
      { color: { exposure: 0.1, brightness: 0.1 } },
      { color: { brightness: 0.1, contrast: 1.1 } },
      custom("colorchannelmixer=rr=1"),
      custom("eq=contrast=1.1,colorchannelmixer=rr=1"),
      custom("eq=contrast=1.1[x];[x]lutrgb=r=val"),
    ])
      expect(glowGraph(fields), JSON.stringify(fields)).toContain(
        ",format=pix_fmts=yuv420p|yuva420p[g0];",
      );
    for (const fields of [
      {},
      { color: { brightness: 0, contrast: 1, exposure: 0, vibrance: 0 } }, // a grade at rest is none
      { effects: [{ type: "blur", params: { radius: 4 } }] },
      custom("eq=contrast='1.1'"),
    ]) {
      const graph = glowGraph(fields);
      expect(graph, JSON.stringify(fields)).toContain("[g0]split=2[g0a]");
      expect(graph, JSON.stringify(fields)).not.toContain("format=pix_fmts=yuv420p|yuva420p[g0]");
    }
  });

  it("renders a non-normal blend as a masked-blend sub-graph", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          blend: "multiply",
        },
      ]),
      "/o.mp4",
    );
    // The three colour planes in the mode and the layer's alpha passed on. `all_mode` would put the alpha through the mode as well.
    expect(plan.filterComplex).toContain(
      "blend=c0_mode=multiply:c1_mode=multiply:c2_mode=multiply:c3_mode=normal:c3_opacity=0:shortest=1",
    );
    expect(plan.filterComplex).not.toContain("all_mode");
  });

  it("renders a crossfade transition centered on the cut", () => {
    // Two clips on ONE track so the outgoing/incoming pair share the cut.
    const oneTrack = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "v0",
          kind: "video",
          z: 0,
          clips: [
            { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
            {
              media_ref: "/b.mp4",
              source_in: 0,
              source_out: 2,
              timeline_in: 2,
              timeline_out: 4,
              transition_in: { kind: "crossfade", duration: 0.5 },
            },
          ],
        },
      ],
    } as Timeline;
    const plan = buildRenderCommand(oneTrack, "/o.mp4");
    // Incoming fades in over the CENTERED window [cut-dur/2, cut+dur/2] = [1.75, 2.25].
    expect(plan.filterComplex).toContain("a='alpha(X,Y)*clip((T-1.750000)/0.500000,0,1)'");
    // Outgoing (A) holds its last frame for the second half (dur/2 = 0.25s).
    expect(plan.filterComplex).toContain("tpad=stop_mode=clone:stop_duration=0.250000");
    // Incoming (B) freezes its first frame for the first half (lead-in).
    expect(plan.filterComplex).toContain("tpad=start_mode=clone:start_duration=0.250000");
    expect(plan.warnings.some((w) => w.includes("transition"))).toBe(false);
  });

  it("renders wipe / whip / dip transitions centered on the cut (C2a)", () => {
    // Same abutting pair as the crossfade case; B carries the transition. Each kind emits a distinct
    // alpha over the SAME centred window [1.75, 2.25] the preview reads ΓÇö none is "approximated" now.
    const build = (kind: string) =>
      buildRenderCommand(
        {
          canvas: { width: 1920, height: 1080, fps: 30 },
          tracks: [
            {
              id: "v0",
              kind: "video",
              z: 0,
              clips: [
                {
                  media_ref: "/a.mp4",
                  source_in: 0,
                  source_out: 2,
                  timeline_in: 0,
                  timeline_out: 2,
                },
                {
                  media_ref: "/b.mp4",
                  source_in: 0,
                  source_out: 2,
                  timeline_in: 2,
                  timeline_out: 4,
                  transition_in: { kind, duration: 0.5 },
                },
              ],
            },
          ],
        } as Timeline,
        "/o.mp4",
      );
    const p = "clip((T-1.750000)/0.500000,0,1)"; // the shared 0->1 progress over the centred window
    // wipe-l keeps the LEFT fraction p (the preview shader discards x>p); wipe-r keeps the right.
    expect(build("wipe-l").filterComplex).toContain(`a='alpha(X,Y)*lt(X,W*${p})'`);
    expect(build("wipe-r").filterComplex).toContain(`a='alpha(X,Y)*gt(X,W*(1-${p}))'`);
    // whip = soft (0.12) left wipe: smoothstep(x-0.12, x, p) = t*t*(3-2t).
    expect(build("whip").filterComplex).toContain(`(3-2*(clip((${p}-X/W+0.12)/0.12,0,1)))`);
    // dip: incoming fades in over the SECOND half (2p-1); a full-canvas colour flash (alpha 2p) is
    // overlaid BETWEEN outgoing and incoming ΓÇö black for dip-to-black, white for dip-to-white.
    expect(build("dip-to-black").filterComplex).toContain(`a='alpha(X,Y)*clip(2*${p}-1,0,1)'`);
    expect(build("dip-to-black").filterComplex).toContain(
      "geq=r='0':g='0':b='0':a='255*clip(2*(T-1.750000)/0.500000,0,1)'",
    );
    expect(build("dip-to-white").filterComplex).toContain(
      "geq=r='255':g='255':b='255':a='255*clip(2*(T-1.750000)/0.500000,0,1)'",
    );
    for (const kind of ["wipe-l", "wipe-r", "whip", "dip-to-black", "dip-to-white"]) {
      expect(build(kind).warnings.some((w) => w.includes("transition"))).toBe(false);
    }
  });

  it("warns that a custom transition's expr is not evaluated (rendered as a crossfade)", () => {
    // `custom` carries a raw xfade expr; we render it as a plain crossfade and deliberately do NOT
    // evaluate the expr (an ffmpeg-injection surface). The downgrade must be VISIBLE, not silent.
    const plan = buildRenderCommand(
      {
        canvas: { width: 100, height: 100, fps: 30 },
        tracks: [
          {
            id: "v",
            kind: "video",
            z: 0,
            clips: [
              { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
              {
                media_ref: "/b.mp4",
                source_in: 0,
                source_out: 2,
                timeline_in: 2,
                timeline_out: 4,
                transition_in: { kind: "custom", duration: 0.5, expr: "A*B" },
              },
            ],
          },
        ],
      } as Timeline,
      "/o.mp4",
    );
    expect(plan.warnings.some((w) => w.includes("custom expr not evaluated"))).toBe(true);
    // The raw expr never reaches the graph; custom renders as the linear crossfade dissolve.
    expect(plan.filterComplex).not.toContain("A*B");
    expect(plan.filterComplex).toContain("a='alpha(X,Y)*clip((T-1.750000)/0.500000,0,1)'");
  });

  it("renders audio fade and stretch", () => {
    const plan = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 4,
          timeline_in: 0,
          timeline_out: 2,
          fade: { in: 15, out: 15 },
          stretch: true,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("afade=t=in:st=0.000000:d=0.500000"); // 15 frames / 30 fps
    expect(plan.filterComplex).toContain("afade=t=out:st=1.500000:d=0.500000");
    expect(plan.filterComplex).toContain("atempo=2.000000"); // srcSpan 4 / tlSpan 2
  });

  it("renders a visual (alpha) fade on a video clip ΓÇö the twin of afade", () => {
    const plan = buildRenderCommand(
      tl([
        {
          kind: "video",
          media_ref: "/v.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          fade: { in: 15, out: 15 },
        },
      ]),
      "/o.mp4",
    );
    // Same `fade` field as audio, but on video it ramps the ALPHA plane (15f/30 = 0.5s each).
    expect(plan.filterComplex).toContain("format=yuva420p");
    expect(plan.filterComplex).toContain("a='alpha(X,Y)*(min(");
    expect(plan.filterComplex).toContain("clip((T-0.000000)/0.500000,0,1)"); // fade-in ramp
    expect(plan.filterComplex).toContain("clip((2.000000-T)/0.500000,0,1)"); // fade-out ramp
  });

  it("renders a text clip as a libass caption band", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "Hello: World",
            timeline_in: 0,
            timeline_out: 2,
            style: { fontsize: 64, color: "yellow" },
            transform: { position: { x: 0.5, y: 0.5 } },
          },
        ],
        { width: 200, height: 100, fps: 30 },
      ),
      "/o.mp4",
    );
    // Captions burn in via a libass `ass` filter applied DIRECTLY to the accumulated stream ΓÇö libass
    // doesn't write an alpha plane, so the old "draw on a transparent layer then overlay" composited nothing.
    expect(plan.filterComplex).toContain("[base]ass=f=cap_band0.ass:fontsdir=fonts");
    expect(plan.filterComplex).not.toContain("format=rgba,ass="); // no transparent caption layer
    expect(plan.filterComplex).not.toContain("drawtext");
    expect(plan.assFiles).toHaveLength(1);
    expect(plan.assFiles[0].name).toBe("cap_band0.ass");
    const ass = plan.assFiles[0].content;
    expect(ass).toContain("PlayResX: 200");
    expect(ass).toContain("PlayResY: 100");
    // The static look (Poppins default family, authored 64px) lives in the named [V4+ Styles] row.
    expect(styleEms(ass)).toEqual([{ family: "Poppins", em: expect.closeTo(64, 1) }]);
    // Safe margin insets the wrap box per EDGE: MarginL=MarginR=round(200*0.05)=10 (was 0,0 ΓÇö edge-touching).
    expect(ass).toContain(",10,10,0,,");
    // Centred (an5) at the canvas midpoint; the static marks moved to the style, so the inline override
    // is position-only and the text passes through.
    expect(ass).toContain("{\\an5\\pos(100,50)}Hello: World");
    expect(ass).toContain("0:00:00.00,0:00:02.00"); // start,end timing
    expect(plan.warnings.some((w) => w.includes("text"))).toBe(false);
  });

  it("clamps a caption's vertical centre into the title-safe band (Fix #2)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "Low",
            timeline_in: 0,
            timeline_out: 2,
            style: { color: "white" },
            transform: { position: { x: 0.5, y: 0.99 } },
          },
        ],
        { width: 200, height: 100, fps: 30 },
      ),
      "/o.mp4",
    );
    // y=0.99 would place the centre at 99px on a 100px canvas (in the outer 5%); it clamps to
    // ch - round(ch*0.05) = 95, so the caption can't be anchored inside the bottom margin.
    expect(plan.assFiles[0].content).toContain("\\pos(100,95)");
  });

  it("resolves static caption styling (bold / upper-case / spacing / weight) into the ASS style (C1)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi there",
            timeline_in: 0,
            timeline_out: 2,
            style: { bold: true, case: "upper", spacing: 8, color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const ass = plan.assFiles[0].content;
    const style = ass.split("\n").find((l) => l.startsWith("Style:"))!;
    expect(style).toContain(",-1,"); // Bold field = -1
    expect(style).toContain("100,100,8,"); // ScaleX,ScaleY,Spacing = 8 (letter spacing)
    expect(ass).toContain("}HI THERE"); // case applied in the PLAN, so both backends draw the identical string
    expect(ass).not.toContain("hi there");
    // A numeric weight lands in the Bold field verbatim (overrides the bold flag).
    const heavy = buildRenderCommand(
      tl([{ kind: "text", text: "x", timeline_in: 0, timeline_out: 2, style: { weight: 700 } }], {
        width: 400,
        height: 200,
        fps: 30,
      }),
      "/o.mp4",
    );
    expect(heavy.assFiles[0].content.split("\n").find((l) => l.startsWith("Style:"))!).toContain(
      ",700,",
    );
  });

  it("resolves outline / shadow / box painted decorations into the ASS style (C1)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "X",
            timeline_in: 0,
            timeline_out: 2,
            style: {
              outline: { color: "#ffffff", width: 3 },
              shadow: { color: "#000000", depth: 2 },
            },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const style = plan.assFiles[0].content.split("\n").find((l) => l.startsWith("Style:"))!;
    // outline width 3 + shadow depth 2 -> BorderStyle=1, Outline=3, Shadow=2 (all style-line fields now).
    expect(style).toContain(",1,3,2,");
    // A box WINS over an outline: the caption uses BorderStyle=3 with the box padding, not the outline width.
    const boxed = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "Y",
            timeline_in: 0,
            timeline_out: 2,
            style: {
              outline: { color: "#fff", width: 5 },
              box: { color: "#000000", opacity: 0.6, padding: 10 },
            },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const boxStyle = boxed.assFiles[0].content.split("\n").find((l) => l.startsWith("Style:"))!;
    expect(boxStyle).toContain(",3,10,"); // BorderStyle=3 (opaque box), Outline = padding 10
    expect(boxed.assFiles[0].content).not.toContain("\\bord"); // border is never an inline tag now
  });

  it("applies a style preset, with explicit fields overriding it (C5)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            style: { preset: "clean-white" },
          },
        ],
        { width: 1080, height: 1920, fps: 30 },
      ),
      "/o.mp4",
    );
    const style = plan.assFiles[0].content.split("\n").find((l) => l.startsWith("Style:"))!;
    expect(styleEms(style)).toEqual([{ family: "Poppins", em: expect.closeTo(92, 1) }]); // preset font + size seeded
    expect(style).toContain(",-1,"); // preset bold
    // Explicit fields override the preset.
    const over = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            style: { preset: "clean-white", size: 50, color: "#ff0000" },
          },
        ],
        { width: 1080, height: 1920, fps: 30 },
      ),
      "/o.mp4",
    );
    const os = over.assFiles[0].content.split("\n").find((l) => l.startsWith("Style:"))!;
    expect(styleEms(os)).toEqual([{ family: "Poppins", em: expect.closeTo(50, 1) }]); // size overridden
    expect(os).toContain("&H000000FF"); // colour overridden to red (Primary, ARGB BGR order)
    // A preset that forces upper-case cases the text in the plan.
    const punchy = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "loud",
            timeline_in: 0,
            timeline_out: 2,
            style: { preset: "punchy" },
          },
        ],
        { width: 1080, height: 1920, fps: 30 },
      ),
      "/o.mp4",
    );
    expect(punchy.assFiles[0].content).toContain("}LOUD");
  });

  it("expands a phrase-chunks caption into ONE timed Dialogue per chunk (Fix #3B)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [
              { text: "first", t_in: 0, t_out: 1 },
              { text: "second", t_in: 1, t_out: 2 },
            ],
            timeline_in: 0,
            timeline_out: 2,
            animation: { build: "phrase-chunks", timing: "explicit" },
            style: { color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const dialogues = plan.assFiles[0].content.split("\n").filter((l) => l.startsWith("Dialogue:"));
    expect(dialogues).toHaveLength(2);
    expect(dialogues[0]).toContain("0:00:00.00,0:00:01.00");
    expect(dialogues[0]).toContain("}first");
    expect(dialogues[1]).toContain("0:00:01.00,0:00:02.00");
    expect(dialogues[1]).toContain("}second");
  });

  it("splits phrase-chunks evenly across the clip when timing isn't explicit", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [{ text: "a" }, { text: "b" }],
            timeline_in: 0,
            timeline_out: 2,
            animation: { build: "phrase-chunks" },
            style: { color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const dialogues = plan.assFiles[0].content.split("\n").filter((l) => l.startsWith("Dialogue:"));
    expect(dialogues).toHaveLength(2);
    expect(dialogues[0]).toContain("0:00:00.00,0:00:01.00"); // 2s / 2 chunks
    expect(dialogues[1]).toContain("0:00:01.00,0:00:02.00");
  });

  it("resolves entrance/exit fade into a \\fad tag (Fix #3B)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            animation: { entrance: "fade", exit: "fade", entrance_ms: 500, exit_ms: 200 },
            style: { color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    expect(plan.assFiles[0].content).toContain("\\fad(500,200)");
    // A 'fade' with no explicit duration defaults to 300ms; a missing side is 0.
    const def = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            animation: { entrance: "fade" },
            style: { color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    expect(def.assFiles[0].content).toContain("\\fad(300,0)");
  });

  it("applies emphasis to hero chunks ΓÇö recolour (colour kinds) and pop (scale) (Fix #3B)", () => {
    const colorPlan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [{ text: "plain" }, { text: "hero", emphasis: true }],
            timeline_in: 0,
            timeline_out: 2,
            animation: {
              build: "phrase-chunks",
              timing: "even",
              emphasis: { kind: "color", color: "#ff0000" },
            },
            style: { color: "#ffffff" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const cd = colorPlan.assFiles[0].content;
    const d = cd.split("\n").filter((l) => l.startsWith("Dialogue:"));
    const styles = cd.split("\n").filter((l) => l.startsWith("Style:"));
    // The recolour now manifests as a DISTINCT named style (Primary colour), not an inline \1c: plain
    // white vs hero red are two styles, and each chunk references its own.
    expect(styles.length).toBeGreaterThanOrEqual(2);
    expect(cd).toContain("&H000000FF"); // hero red Primary (full ARGB, BGR byte order)
    expect(d[0]).toContain("}plain");
    expect(d[1]).toContain("}hero");
    expect(d[0].split(",")[3]).not.toBe(d[1].split(",")[3]); // plain + hero reference different styles

    const popPlan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [{ text: "a" }, { text: "b", emphasis: true }],
            timeline_in: 0,
            timeline_out: 2,
            animation: {
              build: "phrase-chunks",
              timing: "even",
              emphasis: { kind: "pop", scale: 1.5 },
            },
            style: { color: "#ffffff" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const p = popPlan.assFiles[0].content.split("\n").filter((l) => l.startsWith("Dialogue:"));
    expect(p[0]).not.toContain("\\fscx"); // plain chunk: no scale
    expect(p[1]).toContain("\\fscx150\\fscy150"); // hero chunk popped to 150%
  });

  it("highlight / box-invert emphasis boxes the hero chunk (BorderStyle=3), not a recolour (Slice A)", () => {
    const heroStyles = (kind: string) => {
      const ass = buildRenderCommand(
        tl(
          [
            {
              kind: "text",
              content: [{ text: "a" }, { text: "b", emphasis: true }],
              timeline_in: 0,
              timeline_out: 2,
              animation: {
                build: "phrase-chunks",
                timing: "even",
                emphasis: { kind, color: "#ffff00" },
              },
              style: { color: "#ffffff" },
            },
          ],
          { width: 400, height: 200, fps: 30 },
        ),
        "/o.mp4",
      ).assFiles[0].content;
      // The hero chunk's style carries the emphasis-colour box (&H0000FFFF = yellow, ARGB BGR order).
      return ass.split("\n").filter((l) => l.startsWith("Style:") && l.includes("&H0000FFFF"));
    };
    const hi = heroStyles("highlight");
    expect(hi).toHaveLength(1); // exactly the hero chunk's box style, in the emphasis colour
    expect(hi[0]).toMatch(/,3,\d/); // BorderStyle=3 (opaque box), not the recolour of before
    expect(hi[0]).toContain("&H00FFFFFF"); // highlight keeps the base white text (Primary)
    const inv = heroStyles("box-invert");
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatch(/,3,\d/);
    expect(inv[0]).toContain("&H00000000"); // box-invert inverts the text to black (Primary)
  });

  it("emits \\t for a pop entrance and \\move for a slide entrance (Fix #3B)", () => {
    const pop = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            animation: { entrance: "pop", entrance_ms: 400 },
            style: { color: "white" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    expect(pop.assFiles[0].content).toContain("\\fscx60\\fscy60\\t(0,400,\\fscx100\\fscy100)");
    const slide = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            animation: { entrance: "slide-up", entrance_ms: 400 },
            style: { color: "white" },
            transform: { position: { x: 0.5, y: 0.5 } },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    // slide-up animates position via \move (ending at the final pos) instead of a static \pos.
    expect(slide.assFiles[0].content).toContain("\\move(200,");
    expect(slide.assFiles[0].content).not.toContain("\\pos(200,100)");
  });

  it("builds a \\k karaoke line for word-highlight (Fix #3B)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [
              { text: "one", t_in: 0, t_out: 1 },
              { text: "two", t_in: 1, t_out: 2 },
            ],
            timeline_in: 0,
            timeline_out: 2,
            animation: {
              build: "word-highlight",
              timing: "explicit",
              emphasis: { kind: "color", color: "#00ff00" },
            },
            style: { color: "#ffffff" },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    const line = plan.assFiles[0].content.split("\n").find((l) => l.startsWith("Dialogue:"))!;
    expect(line).toContain("\\1c&H00FF00&"); // highlight = emphasis green (Primary)
    expect(line).toContain("\\2c&HFFFFFF&\\2a&H80&"); // unspoken = dim base white (Secondary)
    expect(line).toContain("{\\k100}one {\\k100}two"); // one \k per word, 100cs each
    // A word-highlight caption is ONE Dialogue (not one per word).
    expect(
      plan.assFiles[0].content.split("\n").filter((l) => l.startsWith("Dialogue:")),
    ).toHaveLength(1);
  });

  it("renders word-by-word / append / typewriter as a stepped REVEAL (C3)", () => {
    for (const build of ["word-by-word", "append", "typewriter"]) {
      const plan = buildRenderCommand(
        tl(
          [
            {
              kind: "text",
              content: [
                { text: "one", t_in: 0, t_out: 1 },
                { text: "two", t_in: 1, t_out: 2 },
              ],
              timeline_in: 0,
              timeline_out: 2,
              animation: { build, timing: "explicit" },
              style: { color: "#ffffff" },
            },
          ],
          { width: 400, height: 200, fps: 30 },
        ),
        "/o.mp4",
      );
      const lines = plan.assFiles[0].content.split("\n").filter((l) => l.startsWith("Dialogue:"));
      // One line PER STEP, not one \k line for the whole caption: a single \k line can only swap the
      // fill, which leaves the outline of a word that has not been spoken yet painted on screen.
      expect(lines, build).toHaveLength(2);
      expect(lines[0], build).toContain("{\\alpha&HFF&}two"); // "two" not due yet -> fully hidden
      expect(lines[1], build).not.toContain("\\alpha"); // both words are due -> nothing hidden
      // The reveal boundary follows the explicit word timing, not an even split.
      expect(lines[1], build).toContain("0:00:01.00");
    }
  });

  it("clamps each caption's font to a BUNDLED family (unknown -> Poppins, never a system fallback)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "Hi",
            timeline_in: 0,
            timeline_out: 2,
            style: { font: "Anton", fontsize: 40, color: "white" },
          },
          {
            kind: "text",
            text: "Yo",
            timeline_in: 0,
            timeline_out: 2,
            style: { font: "Nonesuch", fontsize: 40, color: "white" },
          },
        ],
        { width: 200, height: 100, fps: 30 },
      ),
      "/o.mp4",
    );
    // Two text clips, no video between -> one shared band; each distinct font family gets its own named style.
    expect(plan.assFiles).toHaveLength(1);
    const ass = plan.assFiles[0].content;
    const ems = styleEms(ass);
    expect(ems).toContainEqual({ family: "Anton", em: expect.closeTo(40, 1) }); // known family kept
    expect(ems).toContainEqual({ family: "Poppins", em: expect.closeTo(40, 1) }); // "Nonesuch" clamped to the bundled default
    expect(ass).not.toContain("Nonesuch"); // never emitted -> no per-machine system-font fallback
    expect(plan.fonts.length).toBeGreaterThan(0); // both families bundled -> their ttfs are staged
    // No drawtext fontfile path anymore ΓÇö glyphs resolve by family from the staged fontsdir at render.
    expect(plan.filterComplex).not.toContain("fontfile");
    expect(plan.filterComplex).toContain("ass=f=cap_band0.ass:fontsdir=fonts");
  });

  it("scales text size by transform.scale (fold-in: sizePx * scale)", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            text: "hi",
            timeline_in: 0,
            timeline_out: 2,
            style: { size: 40 },
            transform: { scale: 2 },
          },
        ],
        { width: 400, height: 200, fps: 30 },
      ),
      "/o.mp4",
    );
    expect(styleEms(plan.assFiles[0].content)).toEqual([
      { family: "Poppins", em: expect.closeTo(80, 1) }, // 40 * 2
    ]);
  });

  it("reads text from a content array and skips empty text clips", () => {
    const plan = buildRenderCommand(
      tl(
        [
          {
            kind: "text",
            content: [{ text: "Line A" }, { text: "Line B" }],
            timeline_in: 0,
            timeline_out: 2,
            style: { size: 30 },
          },
          { kind: "text", text: "", timeline_in: 0, timeline_out: 2 },
        ],
        { width: 200, height: 100, fps: 30 },
      ),
      "/o.mp4",
    );
    // The content array joins into one caption; the empty clip emits no Dialogue (single band, one line).
    expect(plan.assFiles).toHaveLength(1);
    const ass = plan.assFiles[0].content;
    expect(styleEms(ass)).toEqual([{ family: "Poppins", em: expect.closeTo(30, 1) }]); // authored size 30 in the named style
    expect(ass).toContain("}Line A Line B");
    expect((ass.match(/^Dialogue:/gm) ?? []).length).toBe(1); // empty clip skipped
  });

  it("covers glow object form, screen blend, and the audio duck warning", () => {
    const g = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          glow: { amount: 100, opacity: 0.4 },
          blend: "screen",
        },
      ]),
      "/o.mp4",
    );
    expect(g.filterComplex).toContain("blend=c0_mode=screen:c0_opacity=0.4000");
    expect(g.filterComplex).toContain("blend=c0_mode=screen:c1_mode=screen:c2_mode=screen:");
    const a = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          duck: { against: "x" },
          loop: true,
        },
      ]),
      "/o.mp4",
    );
    expect(a.warnings.some((w) => w.includes("no audio to key off"))).toBe(true);
    expect(a.warnings.some((w) => w.includes("loop"))).toBe(false); // loop now fills (aloop), no warning
  });

  // `duck` was accepted, persisted, clamped and PREVIEWED, while the exporter emitted
  // "duck not rendered (scoped)" ΓÇö so the agent truthfully reported a ducked mix the delivered file
  // did not contain (measured: score -13.7 LUFS against a -21.3 LUFS voiceover, narration buried).
  describe("duck reaches the graph", () => {
    const voiceAndMusic = (duck: Record<string, unknown>) =>
      buildRenderCommand(
        {
          canvas: { width: 16, height: 16, fps: 30 },
          tracks: [
            {
              id: "vo",
              kind: "audio",
              z: 0,
              clips: [
                {
                  id: "speech",
                  kind: "audio",
                  media_ref: "/v.wav",
                  source_in: 0,
                  source_out: 2,
                  timeline_in: 0,
                  timeline_out: 2,
                },
              ],
            },
            {
              id: "music",
              kind: "audio",
              z: 1,
              clips: [
                {
                  id: "bed",
                  kind: "audio",
                  media_ref: "/m.mp3",
                  source_in: 0,
                  source_out: 2,
                  timeline_in: 0,
                  timeline_out: 2,
                  duck,
                },
              ],
            },
          ],
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        "/o.mp4",
      );

    it("keys the ducked clip off the named track and stops warning", () => {
      const p = voiceAndMusic({ against: "vo" });
      expect(p.filterComplex).toContain("sidechaincompress");
      expect(p.warnings.some((w) => w.includes("duck"))).toBe(false);
    });

    it("still mixes the key track into the output rather than spending it on the sidechain", () => {
      // An ffmpeg pad is consumed once. Without an asplit the voice would key the duck and then be
      // MISSING from the mix ΓÇö a silent voiceover, which is worse than no ducking at all.
      const p = voiceAndMusic({ against: "vo" });
      expect(p.filterComplex).toContain("asplit");
      const mix = p.filterComplex.split("amix=inputs=2")[0].split(";").at(-1) ?? "";
      expect(mix).toMatch(/\[k0m\]/); // the voice's mix tap, not its sidechain tap
    });

    it("carries the caller's ratio and threshold, and defaults them otherwise", () => {
      expect(voiceAndMusic({ against: "vo", ratio: 12, threshold: 0.2 }).filterComplex).toContain(
        "threshold=0.2:ratio=12",
      );
      expect(voiceAndMusic({ against: "vo" }).filterComplex).toContain("threshold=0.03:ratio=8");
    });

    // The failure direction: a clip must not key off itself (it would gate on its own level and
    // duck nothing), and an unknown track must be reported rather than silently ignored.
    it("refuses to key a clip off its own track, and says so", () => {
      const p = voiceAndMusic({ against: "music" });
      expect(p.filterComplex).not.toContain("sidechaincompress");
      expect(p.warnings.some((w) => w.includes("no audio to key off"))).toBe(true);
    });
  });

  it("emits a per-frame geq alpha for keyframed opacity (no longer deferred)", () => {
    const plan = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          opacity: [
            { t: 0, v: 0 },
            { t: 2, v: 1 },
          ],
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("format=yuva420p");
    expect(plan.filterComplex).toContain("geq=lum='lum(X,Y)'");
    expect(plan.filterComplex).toContain("a='alpha(X,Y)*clip(");
    expect(plan.warnings.some((w) => w.includes("opacity"))).toBe(false);
  });

  it("mixes two audio clips and warns on deferred features", () => {
    const twoAudio = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
        },
        {
          kind: "audio",
          media_ref: "/n.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
        },
      ]),
      "/o.mp4",
    );
    expect(twoAudio.filterComplex).toContain("amix=inputs=2:normalize=0");

    const warned = buildRenderCommand(
      tl([
        {
          media_ref: "/a.mp4",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          transition_in: { kind: "wipe-l", duration: 15 },
        },
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
          duck: { against: "x" },
        },
      ]),
      "/o.mp4",
    );
    // wipe-l is now RENDERED as a spatially-masked geq (C2a), not "approximated as none", so it must
    // NOT warn; a `duck` against a track that carries no audio must. (Positive render coverage for
    // every transition kind lives in render.corpus.test.ts.)
    expect(warned.filterComplex).toContain("a='alpha(X,Y)*lt(X,W*");
    expect(warned.warnings.some((w) => w.includes("transition"))).toBe(false);
    expect(warned.warnings.some((w) => w.includes("duck"))).toBe(true);
  });

  it("renders audio over a black canvas when there is no video", () => {
    const plan = buildRenderCommand(
      tl([
        {
          kind: "audio",
          media_ref: "/m.mp3",
          source_in: 0,
          source_out: 2,
          timeline_in: 0,
          timeline_out: 2,
        },
      ]),
      "/o.mp4",
    );
    expect(plan.filterComplex).toContain("[base]scale=out_range=tv,format=yuv420p[tv]");
    expect(plan.args.join(" ")).toContain("-map [tv]");
    expect(plan.args.join(" ")).toContain("-map [amix_rate]");
  });
});

describe("exportTimelineTool (format contract)", () => {
  it("rejects fcpxml as deferred and accepts mp4/mov/video past the format gate", async () => {
    const { ctx } = await seededCtx(); // empty starter timeline
    const bad = (await exportTimelineTool({ format: "fcpxml" }, ctx)) as Any;
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toMatch(/fcpxml|deferred|unsupported/i); // NLE interchange is deferred
    // Supported formats clear the format gate ΓÇö they fail LATER on the empty
    // timeline, NOT with an 'unsupported format' error.
    for (const format of ["mp4", "mov", "video"]) {
      const r = (await exportTimelineTool({ format }, ctx)) as Any;
      expect(r.ok).toBe(false);
      expect(String(r.error)).not.toMatch(/unsupported/i);
    }
    expect(((await exportTimelineTool({}, null)) as Any).ok).toBe(false); // no context
  });
});

async function renderCtx(
  ffmpeg: (path: string) => { code: number; stderr: string },
): Promise<{ ctx: ClientToolContext; fs: MemFs }> {
  const fs = new MemFs();
  Object.assign(fs, {
    rename: async (from: string, to: string) => {
      const content = fs.files.get(joinPath(from));
      if (content === undefined) throw new Error(`ENOENT ${from}`);
      fs.files.set(joinPath(to), content);
      fs.files.delete(joinPath(from));
    },
    readBytes: async (file: string) => new TextEncoder().encode(await fs.readTextFile(file)),
    probeMedia: async (file: string, headBytes: number) => {
      const bytes = new TextEncoder().encode(await fs.readTextFile(file));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      return {
        id12: sha256.slice(0, 12),
        sha256,
        size: bytes.length,
        head: bytes.slice(0, headBytes),
      };
    },
  });
  const store = new ProjectStoreAccess("C:/proj", fs);
  registerTestDocument("C:/proj"); // back the store with an open document so addClipsTool commits
  await ensureTimeline(store);
  await fs.writeTextFile("C:/proj/a.mp4", "present source media");
  const runner = {
    run: async (program: string, args: string[]) => {
      if (program === "ffmpeg") {
        const r = ffmpeg(args[args.length - 1]);
        if (r.code === 0) await fs.writeTextFile(args[args.length - 1], "video");
        return { code: r.code, stdout: "", stderr: r.stderr };
      }
      if (
        program === "ffprobe" &&
        args.includes("-select_streams") &&
        !args.includes("-count_packets")
      )
        return { code: 0, stdout: "1", stderr: "" };
      if (program === "ffprobe" && args.includes("-show_entries")) {
        const plan = buildRenderCommand(await loadTimeline(store), args[args.length - 1]);
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: plan.output.width,
                height: plan.output.height,
                avg_frame_rate: `${plan.output.fps}/1`,
                duration: String(plan.duration),
                nb_read_frames: String(Math.ceil(plan.duration * plan.output.fps - 1e-6)),
                nb_read_packets: String(Math.ceil(plan.duration * plan.output.fps - 1e-6)),
              },
              ...(plan.audioExpected
                ? [{ codec_type: "audio", duration: String(plan.duration) }]
                : []),
            ],
            format: { duration: String(plan.duration) },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { ctx: { store, runner }, fs };
}

/** A timeline whose one video clip (`v1c`) reads /media/gone.mp4, with an ffmpeg that fails the way
 *  it would: ENOENT when the file is missing, an unrelated filter error when it is there. */
async function goneMediaCtx(o: { present: boolean }): Promise<{ ctx: ClientToolContext }> {
  const fs = new MemFs();
  if (o.present) await fs.writeTextFile("/media/gone.mp4", "media");
  const store = new ProjectStoreAccess("C:/proj", fs);
  await store.writeText(
    "C:/proj/internals/timeline.json",
    JSON.stringify({
      units: "frames",
      canvas: { width: 100, height: 100, fps: 30 },
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "v1c",
              kind: "video",
              media_ref: "/media/gone.mp4",
              source_in: 0,
              source_out: 30,
              timeline_in: 0,
              timeline_out: 30,
            },
          ],
        },
      ],
    }),
  );
  const runner = makeRunner((program) =>
    program !== "ffmpeg"
      ? { code: 0, stdout: "", stderr: "" }
      : o.present
        ? { code: 1, stdout: "", stderr: "boom filter error" }
        : { code: -2, stdout: "", stderr: "/media/gone.mp4: No such file or directory" },
  );
  return { ctx: { store, runner } };
}

describe("resolveClipSources ΓÇö lut hardening", () => {
  it("drops an absolute lut and resolves a contained project-relative lut", async () => {
    // An agent-supplied LUT must be a library asset, never a raw system path fed to ffmpeg's
    // lut3d=file=. An absolute lut is dropped (grade still applies); a contained ref resolves.
    const fs = new MemFs();
    await fs.writeTextFile("C:/proj/luts/film.cube", "LUT"); // a contained project asset
    const store = new ProjectStoreAccess("C:/proj", fs);
    const ctx: ClientToolContext = { store, runner: makeRunner() };
    const timeline = tl([
      { media_ref: "a.mp4", color: { lut: "/etc/evil.cube" } }, // absolute -> dropped
      { media_ref: "b.mp4", color: { lut: "luts/film.cube" } }, // contained -> resolved to absolute
    ]);
    await resolveClipSources(ctx, timeline);
    expect((timeline.tracks[0].clips![0].color as Any).lut).toBe(""); // no arbitrary-file lut3d reaches ffmpeg
    expect((timeline.tracks[1].clips![0].color as Any).lut).toBe(
      joinPath("C:/proj/luts/film.cube"),
    );
  });
});

class BytesFs extends MemFs {
  bin = new Map<string, Uint8Array>();
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.bin.get(joinPath(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
}

/** A PNG header at an arbitrary size ΓÇö enough for the decodability check, no pixels needed. */
function pngHeader(w: number, h: number): Uint8Array {
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    0x49,
    0x48,
    0x44,
    0x52,
    ...[24, 16, 8, 0].map((s) => (w >>> s) & 255),
    ...[24, 16, 8, 0].map((s) => (h >>> s) & 255),
  ]);
}

describe("resolveClipSources: the reader each still opens with", () => {
  const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 10, 0, 10, 0, 0, 0, 0]);
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
  const ctxWith = (files: Record<string, Uint8Array>, runner = makeRunner()) => {
    const fs = new (class extends BytesFs {
      async exists(p: string): Promise<boolean> {
        return this.bin.has(joinPath(p)) || super.exists(p);
      }
    })();
    for (const [p, b] of Object.entries(files)) fs.bin.set(joinPath(`C:/proj/${p}`), b);
    return { store: new ProjectStoreAccess("C:/proj", fs), runner } as ClientToolContext;
  };
  /** ffprobe as the shipped one answers for a GIF: its loop count on stderr at debug level, and its
   *  packet timing as JSON. */
  const gifProbe = (loopCount: number | null) =>
    makeRunner((p, a) => {
      if (p !== "ffprobe") return { code: 0, stdout: "", stderr: "" };
      if (a.includes("debug"))
        return {
          code: 0,
          stdout: "1\n",
          stderr: loopCount === null ? "" : `[gif @ 0x1] Loop count is ${loopCount}\n`,
        };
      const packets = [0, 10, 20].map((pts) => ({ pts, duration: 10 }));
      return {
        code: 0,
        stdout: JSON.stringify({
          streams: [{ width: 10, height: 10, time_base: "1/100", nb_frames: "3" }],
          packets,
        }),
        stderr: "",
      };
    });

  it("records the reader found in each still's own bytes, whatever the file is called", async () => {
    const ctx = ctxWith({ "library/meme.png": GIF, "library/photo.gif": JPEG }, gifProbe(0));
    const timeline = tl([
      { media_ref: "library/meme.png", timeline_in: 0, timeline_out: 3 },
      { media_ref: "library/photo.gif", timeline_in: 0, timeline_out: 3 },
    ]);
    await resolveClipSources(ctx, timeline);
    expect(timeline.tracks[0].clips![0].still_reader).toBe("gif");
    expect(timeline.tracks[1].clips![0].still_reader).toBe("picture");
    // ...and the render follows the content: the JPEG named .gif is never given -stream_loop.
    const args = buildRenderCommand(timeline, "/o.mp4").args;
    const opts = (p: string) => {
      const i = args.indexOf(joinPath(`C:/proj/${p}`));
      return args.slice(i - 7, i);
    };
    expect(opts("library/photo.gif")).toEqual([
      "-loop",
      "1",
      "-framerate",
      "30",
      "-t",
      "3.000000",
      "-i",
    ]);
    expect(opts("library/meme.png").slice(-5)).toEqual([
      "-stream_loop",
      "-1",
      "-t",
      "3.000000",
      "-i",
    ]);
  });

  // A GIF plays as many times as its file says, as a browser plays it (owner decision: honour the
  // file): no loop extension once, then held; count N, N+1 times.
  it("records a GIF's own count, and the render plays it", async () => {
    const render = async (loopCount: number | null) => {
      const timeline = tl([{ media_ref: "library/meme.gif", timeline_in: 0, timeline_out: 3 }]);
      await resolveClipSources(ctxWith({ "library/meme.gif": GIF }, gifProbe(loopCount)), timeline);
      const plan = buildRenderCommand(timeline, "/o.mp4");
      const i = plan.args.indexOf(joinPath("C:/proj/library/meme.gif"));
      return {
        before: plan.args.slice(i - 5, i),
        held: plan.filterComplex.includes("tpad=stop_mode=clone"),
      };
    };
    const once = await render(null);
    expect(once.before.slice(-3)).toEqual(["-t", "3.000000", "-i"]);
    expect(once.before).not.toContain("-stream_loop");
    expect(once.held).toBe(true);
    expect(await render(2)).toEqual({
      before: ["-stream_loop", "2", "-t", "3.000000", "-i"],
      held: true,
    });
    expect(await render(0)).toEqual({
      before: ["-stream_loop", "-1", "-t", "3.000000", "-i"],
      held: false,
    });
  });

  // An inspect look reads the timing too, once per file; an export never pays for it.
  it("reads an animated still's timing only for a frame window", async () => {
    const probes: string[] = [];
    const base = gifProbe(0);
    const runner = {
      run: async (p: string, a: string[], s?: AbortSignal) => (
        probes.push(a.join(" ")),
        base.run(p, a, s)
      ),
    };
    const timeline = () =>
      tl([
        { media_ref: "library/meme.gif", timeline_in: 0, timeline_out: 3 },
        { media_ref: "library/meme.gif", timeline_in: 3, timeline_out: 6 },
      ]);
    const forExport = timeline();
    await resolveClipSources(ctxWith({ "library/meme.gif": GIF }, runner), forExport);
    expect(forExport.tracks[0].clips![0].still_timing).toBeUndefined();
    expect(probes.filter((a) => a.includes("packet="))).toHaveLength(0);
    const forLook = timeline();
    await resolveClipSources(ctxWith({ "library/meme.gif": GIF }, runner), forLook, {
      stillTiming: true,
    });
    expect(forLook.tracks[0].clips![0].still_timing).toEqual({
      den: 100,
      pts: [0, 10, 20],
      period: 30,
      passes: Infinity,
    });
    expect(forLook.tracks[1].clips![0].still_timing).toEqual(
      forLook.tracks[0].clips![0].still_timing,
    );
    expect(probes.filter((a) => a.includes("packet="))).toHaveLength(1);
  });

  // An APNG's own facts decide how the export loops it and whether it holds: read from the same
  // bytes as its reader, on the copy the render uses.
  it("records an APNG's own facts, and the render follows them", async () => {
    const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const chunk = (type: string, data: number[]) => [
      ...be(data.length),
      ...[...type].map((c) => c.charCodeAt(0)),
      ...data,
      0,
      0,
      0,
      0,
    ];
    const apng = (plays: number) =>
      new Uint8Array([
        0x89,
        0x50,
        0x4e,
        0x47,
        0x0d,
        0x0a,
        0x1a,
        0x0a,
        ...chunk("IHDR", [...be(40), ...be(40), 8, 6, 0, 0, 0]),
        ...chunk("acTL", [...be(6), ...be(plays)]),
        ...chunk("IDAT", [0, 0, 0, 0]),
      ]);
    const ctx = ctxWith({ "library/once.png": apng(1), "library/loops.png": apng(0) });
    const timeline = tl([
      { media_ref: "library/once.png", timeline_in: 0, timeline_out: 3 },
      { media_ref: "library/loops.png", timeline_in: 0, timeline_out: 3 },
    ]);
    await resolveClipSources(ctx, timeline);
    expect(timeline.tracks[0].clips![0]).toMatchObject({
      still_reader: "apng",
      still_facts: { known: true, plays: 1, frames: 6, width: 40, height: 40 },
    });
    expect(timeline.tracks[1].clips![0]).toMatchObject({
      still_reader: "apng",
      still_facts: { plays: 0 },
    });
    const plan = buildRenderCommand(timeline, "/o.mp4");
    const before = (p: string) => {
      const i = plan.args.indexOf(joinPath(`C:/proj/${p}`));
      return plan.args.slice(i - 3, i);
    };
    // Neither is given an input loop: one plays its single pass, the other loops in the graph.
    expect(before("library/once.png")).toEqual(["-t", "3.000000", "-i"]);
    expect(before("library/loops.png")).toEqual(["-t", "3.000000", "-i"]);
    expect(plan.filterComplex).toContain("loop=loop=-1:size=32767:start=0");
    expect(plan.filterComplex.match(/tpad=stop_mode=clone/g)?.length).toBe(1); // only the play-once one
  });

  it("records nothing for a still it cannot read, leaving the name's rule", async () => {
    const ctx = ctxWith({});
    const timeline = tl([{ media_ref: "library/gone.png", timeline_in: 0, timeline_out: 3 }]);
    await resolveClipSources(ctx, timeline);
    expect(timeline.tracks[0].clips![0].still_reader).toBeUndefined();
  });

  it("asks nothing of a video clip", async () => {
    const ctx = ctxWith({ "library/a.mp4": GIF });
    const timeline = tl([
      {
        kind: "video",
        media_ref: "library/a.mp4",
        source_in: 0,
        source_out: 3,
        timeline_in: 0,
        timeline_out: 3,
      },
    ]);
    await resolveClipSources(ctx, timeline);
    expect(timeline.tracks[0].clips![0].still_reader).toBeUndefined();
  });
});

describe("runRenderPlan ΓÇö undecodable still backstop", () => {
  // The import fence stops NEW media, but a library authored before it ΓÇö or a linked file that
  // changed on disk ΓÇö still reaches here. ffmpeg answers an oversized still under `-loop 1` by
  // retrying forever (29 minutes of CPU, no output, no error), so the only observable proof is
  // that ffmpeg is never spawned at all.
  function planFor(size: Uint8Array): {
    plan: ReturnType<typeof buildRenderCommand>;
    ctx: ClientToolContext;
    spawned: string[];
  } {
    const fs = new BytesFs();
    fs.bin.set(joinPath("C:/proj/library/shot.png"), size);
    const spawned: string[] = [];
    const ctx: ClientToolContext = {
      store: new ProjectStoreAccess("C:/proj", fs),
      runner: makeRunner((program) => {
        spawned.push(program);
        return { code: 0, stdout: "", stderr: "" };
      }),
    };
    const plan = buildRenderCommand(
      tl([{ media_ref: "C:/proj/library/shot.png", timeline_in: 0, timeline_out: 3 }]),
      "C:/proj/out.mp4",
    );
    return { plan, ctx, spawned };
  }

  it("refuses to launch ffmpeg on a still it cannot decode, and says which file", async () => {
    const { plan, ctx, spawned } = planFor(pngHeader(6864, 41754));
    const r = await runRenderPlan(ctx, plan);
    expect(spawned).toEqual([]); // the hang can only be prevented BEFORE the spawn
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("shot.png");
    expect(r.stderr).toMatch(/6864x41754/);
    expect(r.stderr).not.toContain("C:/proj"); // absolute paths stay internal
  });

  it("runs normally when the same still is decodable (the guard is not blanket)", async () => {
    const { plan, ctx, spawned } = planFor(pngHeader(3000, 2000));
    expect((await runRenderPlan(ctx, plan)).code).toBe(0);
    expect(spawned).toEqual(["ffmpeg"]);
  });

  // resolveClipSources hands the renderer the PNG drawn from every SVG it can draw (art-daddy/backlog#338). One still
  // named here as an SVG could not be drawn, and ffmpeg must not be handed it: the macOS ffmpeg cannot read SVG at all.
  it("refuses to launch ffmpeg on an SVG whose picture could not be drawn, and says which file", async () => {
    const fs = new BytesFs();
    fs.bin.set(joinPath("C:/proj/library/logo.svg"), new TextEncoder().encode("<svg"));
    const spawned: string[] = [];
    const ctx: ClientToolContext = {
      store: new ProjectStoreAccess("C:/proj", fs),
      runner: makeRunner((program) => {
        spawned.push(program);
        return { code: 0, stdout: "", stderr: "" };
      }),
    };
    const plan = buildRenderCommand(
      tl([{ media_ref: "C:/proj/library/logo.svg", timeline_in: 0, timeline_out: 3 }]),
      "C:/proj/out.mp4",
    );
    expect(plan.stillImages).toEqual(["C:/proj/library/logo.svg"]);
    const r = await runRenderPlan(ctx, plan);
    expect(spawned).toEqual([]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("'logo.svg' could not be drawn into a picture");
    expect(r.stderr).not.toContain("C:/proj");
  });

  it("still spawns when the still is unreadable ΓÇö ffmpeg names a missing file better", async () => {
    const spawned: string[] = [];
    const ctx: ClientToolContext = {
      store: new ProjectStoreAccess("C:/proj", new BytesFs()), // nothing registered: readBytes throws
      runner: makeRunner((program) => {
        spawned.push(program);
        return { code: 1, stdout: "", stderr: "No such file" };
      }),
    };
    const plan = buildRenderCommand(
      tl([{ media_ref: "C:/proj/library/gone.png", timeline_in: 0, timeline_out: 3 }]),
      "C:/proj/out.mp4",
    );
    await runRenderPlan(ctx, plan);
    expect(spawned).toEqual(["ffmpeg"]);
  });

  it("carries every still onto the plan ΓÇö a video-only render lists none", () => {
    // Without this the guard above is inert: it can only check what buildRenderCommand hands it.
    const mixed = buildRenderCommand(
      tl([
        { media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 },
        { media_ref: "/p.png", timeline_in: 0, timeline_out: 2 },
        { media_ref: "/q.jpg", timeline_in: 0, timeline_out: 2 },
      ]),
      "/o.mp4",
    );
    expect(mixed.stillImages).toEqual(["/p.png", "/q.jpg"]);
    expect(
      buildRenderCommand(
        tl([{ media_ref: "/a.mp4", source_in: 0, source_out: 2, timeline_in: 0, timeline_out: 2 }]),
        "/o.mp4",
      ).stillImages,
    ).toEqual([]);
  });
});

/** A minimal in-memory FsLike that (unlike MemFs) implements recursive `remove` and prefix-aware
 *  `exists`, so a caption-lifecycle test can PROVE the per-render scratch DIR and its .ass files are
 *  gone afterwards ΓÇö MemFs tracks only exact file keys and has no remove, so it can't observe cleanup. */
class CapFs implements FsLike {
  files = new Map<string, string>();
  async exists(p: string): Promise<boolean> {
    const k = joinPath(p);
    if (this.files.has(k)) return true;
    const prefix = k.endsWith("/") ? k : `${k}/`;
    for (const f of this.files.keys()) if (f.startsWith(prefix)) return true; // a dir with children
    return false;
  }
  async readTextFile(p: string): Promise<string> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return v;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.files.set(joinPath(p), c);
  }
  async mkdir(): Promise<void> {}
  async remove(p: string): Promise<void> {
    const k = joinPath(p);
    const prefix = k.endsWith("/") ? k : `${k}/`;
    for (const f of [...this.files.keys()])
      if (f === k || f.startsWith(prefix)) this.files.delete(f);
  }
}

/** Author a one-caption timeline through the REAL producer (addTextClipsTool) so it's guaranteed
 *  valid, then run renderTimelineTool with a runner that records ffmpeg's cwd + whether the caption
 *  .ass was staged there at run time. */
async function captionRenderCtx(
  ffmpeg: () => { code: number; stderr: string },
): Promise<{ ctx: ClientToolContext; fs: CapFs; seen: { cwd?: string; assStaged: boolean } }> {
  const fs = new CapFs();
  const store = new ProjectStoreAccess("C:/proj", fs);
  registerTestDocument("C:/proj");
  await ensureTimeline(store);
  const seen: { cwd?: string; assStaged: boolean } = { assStaged: false };
  const runner = {
    run: async (program: string, args: string[], _signal?: AbortSignal, cwd?: string) => {
      if (program === "ffmpeg") {
        seen.cwd = cwd;
        // The .ass the graph references by BARE name must already sit in the cwd at run time.
        seen.assStaged = cwd != null && (await fs.exists(joinPath(cwd, "cap_band0.ass")));
        const r = ffmpeg();
        if (r.code === 0) await fs.writeTextFile(args[args.length - 1], "video");
        return { code: r.code, stdout: "", stderr: r.stderr };
      }
      if (program === "ffprobe" && args.includes("-show_entries")) {
        const plan = buildRenderCommand(await loadTimeline(store), args[args.length - 1]);
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: plan.output.width,
                height: plan.output.height,
                avg_frame_rate: `${plan.output.fps}/1`,
                duration: String(plan.duration),
                nb_read_frames: String(Math.ceil(plan.duration * plan.output.fps - 1e-6)),
                nb_read_packets: String(Math.ceil(plan.duration * plan.output.fps - 1e-6)),
              },
              ...(plan.audioExpected
                ? [{ codec_type: "audio", duration: String(plan.duration) }]
                : []),
            ],
            format: { duration: String(plan.duration) },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  const ctx: ClientToolContext = { store, runner };
  await addTextClipsTool(
    { entries: [{ content: "Hello", timeline_in: 0, timeline_out: 60 }] },
    ctx,
  );
  return { ctx, fs, seen };
}

describe("renderTimelineTool", () => {
  it("errors without ctx and when the timeline is empty", async () => {
    expect(((await renderTimelineTool({}, null)) as Any).ok).toBe(false);
    const { ctx } = await seededCtx();
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("empty");
  });

  it("renders a placed clip to an mp4", async () => {
    const { ctx } = await renderCtx(() => ({ code: 0, stderr: "" }));
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(String(r.final_mp4)).toContain("renderer/final.mp4");
    expect(r.duration_s).toBe(2);
  });

  it("surfaces an ffmpeg failure", async () => {
    const { ctx } = await renderCtx(() => ({ code: 1, stderr: "boom filter error" }));
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.stderr_tail)).toContain("boom");
    // The reason must be IN the message, not in a sibling field: the export path throws
    // `new Error(res.error)` and drops everything else, so every export failure reached the user
    // as "ffmpeg render failed (code=-22). Read stderr_tail." with no stderr_tail anywhere.
    expect(String(r.error)).toContain("boom");
    expect(String(r.error)).not.toMatch(/Read stderr_tail/i);
  });

  // art-daddy/backlog#591: a streamed render's text ends with the app process's own account of the failure that happened first
  // (src-tauri/src/jobs/stream.rs), whose start says which worker failed and how, and which carries that worker's last ten
  // lines. What every worker printed before it can be long, and the account can be longer than the end a plain cut keeps.
  it("keeps the app's own account of a failed render whole, after however much the workers printed", async () => {
    const workers = "[h264 @ 000001f9078079c0] mmco: unref short failure\n".repeat(60);
    // A worker whose output pipe went away, as artdaddy-ffmpeg 7.1 says it (captured 13 Dec 2026), after three warnings.
    const account =
      "native streaming render failed: producer 1 failed: worker exited with exit code: 0xffffffea; stderr: " +
      [
        "[h264 @ 000001f9078079c0] mmco: unref short failure",
        "[h264 @ 000001f9078079c0] mmco: unref short failure",
        "[h264 @ 000001f9078079c0] mmco: unref short failure",
        "[aost#0:1/aac @ 0000029bc4fe3b00] Error submitting a packet to the muxer: Invalid argument",
        "Last message repeated 1 times",
        "[out#0/nut @ 0000029bc3285140] Error muxing a packet",
        "[out#0/nut @ 0000029bc3285140] Task finished with error: Invalid argument",
        "[out#0/nut @ 0000029bc3285140] Terminating thread with error: Invalid argument",
        "[out#0/nut @ 0000029bc3285140] Error writing trailer: Invalid argument",
        "[out#0/nut @ 0000029bc3285140] Error closing file: Invalid argument",
      ].join(" | ");
    expect(account.length).toBeGreaterThan(600);
    const { ctx } = await renderCtx(() => ({ code: 1, stderr: `${workers}${account}\n` }));
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    const error = String(r.error);
    expect(error).toContain(account);
    expect(error.startsWith("ffmpeg render failed (code=1): [h264 @ 000001f9078079c0] mmco")).toBe(
      true,
    );
    expect(error.length).toBeLessThan(1_700);
  });

  // ffmpeg's account of a missing input is "code=-2" and a path. A user whose source sat in iCloud
  // got exactly that from a look, naming neither the clip nor what to do (UJ-012, 2026-10-02).
  // runRenderPlan is the boundary every render goes through, so it is where the clip gets named.
  it("names the clip whose media is not on disk when a render fails", async () => {
    const { ctx } = await goneMediaCtx({ present: false });
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(
      /media offline: clip v1c uses 'gone\.mp4', which is not on disk/,
    );
  });

  it("blames no file that IS on disk: the failure keeps ffmpeg's own reason", async () => {
    const { ctx } = await goneMediaCtx({ present: true });
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("boom filter error");
    expect(String(r.error)).not.toContain("media offline");
  });

  it("says ffmpeg printed nothing rather than pointing at an empty field", async () => {
    const { ctx } = await renderCtx(() => ({ code: -22, stderr: "" }));
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("code=-22");
    expect(String(r.error)).toMatch(/printed nothing/i);
  });

  it("errors when ffmpeg reports success but writes no file", async () => {
    const store = new ProjectStoreAccess("C:/proj", new MemFs());
    await ensureTimeline(store);
    const ctx: ClientToolContext = { store, runner: makeRunner() };
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    expect(((await renderTimelineTool({}, ctx)) as Any).ok).toBe(false);
  });

  it("rejects a timeline that fails preflight", async () => {
    const store = new ProjectStoreAccess("C:/proj", new MemFs());
    await store.writeText(
      "C:/proj/internals/timeline.json",
      JSON.stringify({
        units: "frames",
        canvas: { width: 100, height: 100, fps: 30 },
        tracks: [
          {
            id: "v",
            kind: "video",
            z: 0,
            clips: [
              {
                media_ref: "/a.mp4",
                source_in: 0,
                source_out: 30,
                timeline_in: 30,
                timeline_out: 10,
              },
            ],
          },
        ],
      }),
    );
    const ctx: ClientToolContext = { store, runner: makeRunner() };
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(r.preflight_errors).toBeDefined();
  });

  it("stages caption .ass files in a scratch cwd and cleans it up on success", async () => {
    const { ctx, fs, seen } = await captionRenderCtx(() => ({ code: 0, stderr: "" }));
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
    expect(seen.cwd).toBeTruthy(); // ffmpeg ran with the per-render scratch dir as cwd
    expect(seen.assStaged).toBe(true); // and the caption file was staged there BEFORE the run
    // Cleanup: the scratch dir and its .ass are gone ΓÇö nothing leaks into the project package.
    expect(await fs.exists(joinPath(seen.cwd!, "cap_band0.ass"))).toBe(false);
    expect(await fs.exists(seen.cwd!)).toBe(false);
  });

  it("removes the caption scratch dir even when ffmpeg fails (finally cleanup)", async () => {
    const { ctx, fs, seen } = await captionRenderCtx(() => ({
      code: 1,
      stderr: "boom filter error",
    }));
    const r = (await renderTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(seen.cwd).toBeTruthy();
    expect(seen.assStaged).toBe(true); // staged before ffmpeg, even on the failing run
    // The scratch dir is still removed on the failure path (cleanup is in `finally`, not the ok branch).
    expect(await fs.exists(seen.cwd!)).toBe(false);
  });
});

describe("exportTimelineTool", () => {
  it("delegates mp4 to render and rejects unknown formats", async () => {
    expect(((await exportTimelineTool({}, null)) as Any).ok).toBe(false);
    const { ctx } = await seededCtx();
    const bad = (await exportTimelineTool({ format: "fcpxml" }, ctx)) as Any;
    expect(bad.ok).toBe(false);
    expect(String(bad.error)).toContain("unsupported");
    const mp4 = (await exportTimelineTool({ format: "mp4" }, ctx)) as Any;
    expect(mp4.ok).toBe(false); // empty timeline -> render error
  });

  // art-daddy/backlog#273: a timeline look takes both speed-ups as it ships (tools/lookLean.ts): it reads a layer from the
  // file's preview copy and draws the frame at the look's own size. An export never does, whatever the switch says. The
  // look beside it, in the same project with the same copy on disk, shows the switch really is on.
  it("never reads a look's preview copy or draws at a look's size, with the look switch as it ships or set to both", async () => {
    const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
    const ran: string[][] = [];
    const runner: ClientToolContext["runner"] = {
      run: async (program, args, signal, cwd, onStdout) => {
        if (program === "ffmpeg") ran.push(args);
        // The source as a probe reads it: an 8-bit SDR picture, whose copy may stand for it in a look.
        if (
          program === "ffprobe" &&
          args.includes("-show_streams") &&
          /a\.mp4$/.test(args[args.length - 1])
        )
          return {
            code: 0,
            stdout: JSON.stringify({
              format: { format_name: "mov,mp4", duration: "10", size: "20" },
              streams: [
                {
                  codec_type: "video",
                  codec_name: "h264",
                  width: 1080,
                  height: 1920,
                  pix_fmt: "yuv420p",
                  r_frame_rate: "30/1",
                  avg_frame_rate: "30/1",
                },
              ],
            }),
            stderr: "",
          };
        return ctx.runner.run(program, args, signal, cwd, onStdout);
      },
    };
    const project: ClientToolContext = {
      ...ctx,
      runner,
      lookDecode: createLookDecoder({ os: () => "linux", storage: null, now: () => 1 }),
    };
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      project,
    );
    const original = "C:/proj/a.mp4";
    const copy = joinPath("C:/proj", proxyRel(original));
    await fs.writeTextFile(copy, "the preview copy");
    const inputsOf = (args: string[]): string[] => args.filter((_, i) => args[i - 1] === "-i");
    const graphOf = (args: string[]): string => args[args.indexOf("-filter_complex") + 1] ?? "";
    try {
      for (const word of [null, "both"]) {
        if (word === null) localStorage.removeItem("artdaddy-look-lean-v1");
        else localStorage.setItem("artdaddy-look-lean-v1", word);
        ran.length = 0;
        const look = (await inspectTimelineTool({ start_frame: 30 }, project)) as Any;
        expect(look.ok, JSON.stringify(look).slice(0, 400)).toBe(true);
        const frames = ran.filter((args) => args.includes("-filter_complex"));
        expect(frames, `look, switch ${String(word)}`).toHaveLength(1);
        expect(inputsOf(frames[0]), `the look reads the copy, switch ${String(word)}`).toEqual([
          copy,
        ]);
        expect(graphOf(frames[0])).toContain("s=432x768");

        ran.length = 0;
        const r = (await exportTimelineTool({}, project)) as Any;
        expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
        await whenExportsSettle();
        const renders = ran.filter((args) => args.includes("-filter_complex"));
        expect(renders.length, `export, switch ${String(word)}`).toBeGreaterThan(0);
        for (const args of renders) {
          expect(inputsOf(args), "an export read the look's copy").not.toContain(copy);
          expect(inputsOf(args)).toContain(original);
          expect(graphOf(args)).toMatch(/1080[x:]1920/);
          expect(graphOf(args), "an export drew at the look's size").not.toMatch(/432[x:]768/);
        }
      }
    } finally {
      localStorage.removeItem("artdaddy-look-lean-v1");
    }
  });

  it("renders the deliverable into the OS Downloads dir, not the project", async () => {
    const { ctx } = await renderCtx(() => ({ code: 0, stderr: "" }));
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await exportTimelineTool({}, ctx)) as Any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.format).toBe("mp4");
    expect(r.saved_to).toBe("proj.mp4"); // filename only ΓÇö no system path leaked to the model
    expect(String(r.note)).toContain("Downloads");
  });

  // ΓöÇΓöÇ Save As: the user chooses where the deliverable lands ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  //
  // The rule under test is `exportDestination` ΓÇö the ONE place that decides the output
  // path for BOTH doors (the Export menu, which passes the path the user picked in the OS
  // save dialog, and the agent, which usually passes nothing). Asserting it in isolation
  // is not enough: the tool could compute a destination and then render somewhere else,
  // so the first test reads the path ffmpeg was ACTUALLY handed.

  it("renders to the path the caller chose, not Downloads (the whole path, menu -> ffmpeg)", async () => {
    let outPath = "";
    const { ctx, fs } = await renderCtx((p) => {
      outPath = p;
      return { code: 0, stderr: "" };
    });
    await fs.writeTextFile("D:/Videos/keep.txt", "x"); // make D:/Videos a real folder
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await exportTimelineTool({ output_path: "D:/Videos/final cut.mp4" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    await whenExportsSettle();
    // The OUTCOME: ffmpeg wrote where the user pointed, and the file is there.
    expect(outPath).not.toBe("D:/Videos/final cut.mp4");
    expect(outPath).toMatch(/^D:\/Videos\/.*\.partial$/);
    expect(await fs.exists("D:/Videos/final cut.mp4")).toBe(true);
    expect(r.saved_to).toBe("final cut.mp4");
    // The "Saved to your Downloads folder" note is a LIE once a path was chosen, so it is
    // absent. Without this the dialog cheerfully misreports every custom destination. (The
    // reply may still say how long the export is expected to take.)
    expect(String(r.note ?? "")).not.toContain("Downloads");
  });

  it("still defaults to Downloads when no destination is chosen", async () => {
    let outPath = "";
    const { ctx } = await renderCtx((p) => {
      outPath = p;
      return { code: 0, stderr: "" };
    });
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    // Empty string / whitespace is "not chosen", not "write to the root".
    const r = (await exportTimelineTool({ output_path: "   " }, ctx)) as Any;
    expect(r.ok).toBe(true);
    await whenExportsSettle();
    expect(outPath).toMatch(/^C:\/Users\/test\/Downloads\/.*\.partial$/);
    expect(String(r.note)).toContain("Downloads");
  });

  // Reported 2026-08-10: "while exporting it just over-writes existing file". Nobody CHOSE
  // the default destination, so a second export silently destroying the first deliverable is
  // data loss. other NLEs' `uniqueExportURL` de-dupes exactly here (" 2", " 3", ΓÇª) and AME
  // appends a numeric suffix rather than clobbering.
  it("a second default export never clobbers the first deliverable", async () => {
    const paths: string[] = [];
    const { ctx, fs } = await renderCtx((p) => {
      paths.push(p);
      return { code: 0, stderr: "" };
    });
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );

    const first = (await exportTimelineTool({}, ctx)) as Any;
    await whenExportsSettle();
    // Distinguishable bytes, so "still there" cannot be satisfied by a fresh render.
    await fs.writeTextFile("C:/Users/test/Downloads/proj.mp4", "FIRST DELIVERABLE");
    const second = (await exportTimelineTool({}, ctx)) as Any;
    await whenExportsSettle();
    const third = (await exportTimelineTool({}, ctx)) as Any;
    await whenExportsSettle();

    expect([first.saved_to, second.saved_to, third.saved_to]).toEqual([
      "proj.mp4",
      "proj 2.mp4",
      "proj 3.mp4",
    ]);
    // The OUTCOME, not the name: ffmpeg was pointed elsewhere and the first file's own
    // bytes survived both later exports.
    expect(await fs.readTextFile("C:/Users/test/Downloads/proj.mp4")).toBe("FIRST DELIVERABLE");
    expect(paths).toHaveLength(3);
    for (const output of paths) expect(output).toMatch(/\.partial$/);
    expect(await fs.readTextFile("C:/Users/test/Downloads/proj 2.mp4")).toBe("video");
    expect(await fs.readTextFile("C:/Users/test/Downloads/proj 3.mp4")).toBe("video");
  });

  // The failure direction: de-duping everything would break the Save As flow, where the OS
  // dialog has already asked "replace?" and the user said yes. Writing "cut 2.mp4" next to
  // the file they picked would be its own bug.
  it("...but a chosen output_path still overwrites, because the dialog already asked", async () => {
    const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
    await fs.writeTextFile("D:/Videos/keep.txt", "x");
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    await fs.writeTextFile("D:/Videos/cut.mp4", "OLD");
    const r = (await exportTimelineTool({ output_path: "D:/Videos/cut.mp4" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    await whenExportsSettle();
    expect(r.saved_to).toBe("cut.mp4"); // not "cut 2.mp4"
    expect(await fs.readTextFile("D:/Videos/cut.mp4")).toBe("video");
    expect(await fs.exists("D:/Videos/cut 2.mp4")).toBe(false);
  });

  it("refuses a destination it cannot honour rather than writing somewhere else", async () => {
    const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
    await fs.writeTextFile("D:/Videos/keep.txt", "x");
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const refuse = async (output_path: string) => {
      const r = (await exportTimelineTool({ output_path }, ctx)) as Any;
      expect(r.ok).toBe(false);
      return String(r.error);
    };
    // Relative: joinPath does not resolve it, so "wherever the process happens to be".
    expect(await refuse("videos/out.mp4")).toContain("absolute");
    expect(await refuse("../out.mp4")).toContain("absolute");
    // Wrong extension is REFUSED, not silently honoured: mp4 bytes in a .mov still play,
    // so a caller who asked for ProRes would never notice they got H.264.
    expect(await refuse("D:/Videos/out.mov")).toContain(".mp4");
    expect(await refuse("D:/Videos/out.webm")).toContain(".mp4");
    // NOTE: "the path is a folder" is NOT covered here on purpose. MemFs has neither `stat`
    // nor `readDir`, so ProjectStoreAccess.isDirectory is hard-false against it ΓÇö this
    // fixture cannot represent a directory, and a passing assertion would only be proving
    // that. It is exercised below against a store that can actually answer the question.
  });

  // Save to (Phase 3, S3b). The person chose another folder in the question about the room for the file,
  // and the request starts again AT that folder: the render command, the staging file and the reservation
  // all derive from the destination, so what is checked is where ffmpeg was told to write and where the
  // finished file is, not what the call said.
  describe("saved to the folder the person chose instead", () => {
    const addOne = (ctx: ClientToolContext) =>
      addClipsTool({ entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] }, ctx);
    const elsewhere = { dir: "E:/Elsewhere" };

    it("hands ffmpeg a staging file in that folder and delivers the file there, under the name the person had chosen", async () => {
      let outPath = "";
      const { ctx, fs } = await renderCtx((p) => {
        outPath = p;
        return { code: 0, stderr: "" };
      });
      await fs.writeTextFile("E:/Elsewhere/keep.txt", "x"); // make E:/Elsewhere a real folder
      await addOne(ctx);
      const r = (await exportTimelineTool(
        { output_path: "D:/Videos/final cut.mp4" },
        ctx,
        undefined,
        elsewhere,
      )) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      expect(outPath).toMatch(/^E:\/Elsewhere\/.*\.partial$/);
      expect(await fs.exists("E:/Elsewhere/final cut.mp4")).toBe(true);
      expect(await fs.exists("D:/Videos/final cut.mp4")).toBe(false);
      expect(r.saved_to).toBe("final cut.mp4");
    });

    it("uses the project's own name when none was chosen, and never overwrites a file that is already there", async () => {
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await fs.writeTextFile("E:/Elsewhere/proj.mp4", "OLD");
      await addOne(ctx);
      const r = (await exportTimelineTool({}, ctx, undefined, elsewhere)) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      expect(r.saved_to).toBe("proj 2.mp4");
      expect(await fs.readTextFile("E:/Elsewhere/proj.mp4")).toBe("OLD");
      expect(await fs.readTextFile("E:/Elsewhere/proj 2.mp4")).toBe("video");
    });

    it("keeps the settings the call asked for", async () => {
      let command: string[] = [];
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      const run = ctx.runner.run.bind(ctx.runner);
      ctx.runner.run = async (program: string, args: string[], ...rest: unknown[]) => {
        if (program === "ffmpeg") command = args;
        return (run as Any)(program, args, ...rest);
      };
      await fs.writeTextFile("E:/Elsewhere/keep.txt", "x");
      await addOne(ctx);
      const direct = (await exportTimelineTool({ resolution: "720p", name: "a" }, ctx)) as Any;
      await whenExportsSettle();
      const directCommand = command.join(" ").replace(/\S*\.partial/g, "OUT");
      const moved = (await exportTimelineTool(
        { resolution: "720p", name: "a" },
        ctx,
        undefined,
        elsewhere,
      )) as Any;
      await whenExportsSettle();
      expect(direct.ok && moved.ok).toBe(true);
      // The same video: only the file it is written to differs.
      expect(command.join(" ").replace(/\S*\.partial/g, "OUT")).toBe(directCommand);
    });

    it("puts the file at the root of a drive, and in a network share, when that is the folder the person chose", async () => {
      for (const [dir, expected] of [
        ["E:\\", /^E:\/\.[^/]+\.partial$/],
        ["E:/", /^E:\/\.[^/]+\.partial$/],
        ["\\\\nas\\share\\Videos\\", /^\/\/nas\/share\/Videos\/\.[^/]+\.partial$/],
      ] as const) {
        __resetExportQueue();
        let outPath = "";
        const { ctx, fs } = await renderCtx((p) => {
          outPath = p;
          return { code: 0, stderr: "" };
        });
        await addOne(ctx);
        const r = (await exportTimelineTool({}, ctx, undefined, { dir })) as Any;
        expect(r.ok, `${dir}: ${JSON.stringify(r)}`).toBe(true);
        await whenExportsSettle();
        expect(outPath, dir).toMatch(expected);
        const landed = outPath.replace(/\/\.[^/]+\.partial$/, "/proj.mp4");
        // The file is in the folder that was chosen, not in a place that merely looks like it.
        expect(await fs.exists(landed), dir).toBe(true);
      }
    });

    it("keeps the file name the person chose exactly: dots, a long name and a leading dot survive the move", async () => {
      const long = "A very long working title for the broadcast master ".repeat(2).trim();
      expect(long.length).toBeGreaterThan(80);
      for (const stem of [
        "Interview 2024.10.05",
        "v1.2 final",
        ".draft cut",
        long,
        "Café déjà vu",
      ]) {
        __resetExportQueue();
        const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
        await addOne(ctx);
        const r = (await exportTimelineTool(
          { output_path: `D:/Videos/${stem}.mp4` },
          ctx,
          undefined,
          elsewhere,
        )) as Any;
        expect(r.ok, `${stem}: ${JSON.stringify(r)}`).toBe(true);
        await whenExportsSettle();
        expect(r.saved_to, stem).toBe(`${stem}.mp4`);
        expect(await fs.exists(`E:/Elsewhere/${stem}.mp4`), stem).toBe(true);
        expect(await fs.exists(`D:/Videos/${stem}.mp4`), stem).toBe(false);
      }
    });

    it("numbers a file the person named past one that is already in the folder they chose, and never overwrites it", async () => {
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await fs.writeTextFile("E:/Elsewhere/reel v1.2.mp4", "OLD");
      await addOne(ctx);
      const r = (await exportTimelineTool(
        { output_path: "D:/Videos/reel v1.2.mp4" },
        ctx,
        undefined,
        elsewhere,
      )) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      expect(r.saved_to).toBe("reel v1.2 2.mp4");
      expect(await fs.readTextFile("E:/Elsewhere/reel v1.2.mp4")).toBe("OLD");
      expect(await fs.readTextFile("E:/Elsewhere/reel v1.2 2.mp4")).toBe("video");
      const why = savedBesideNote("reel v1.2.mp4", "reel v1.2 2.mp4");
      expect(listExportRecords()).toMatchObject([
        { state: "done", note: why, warnings: expect.arrayContaining([why]) },
      ]);
    });

    it("keeps the folder AND the exact name through every Try again after a move", async () => {
      let runs = 0;
      const outputs: string[] = [];
      const { ctx, fs } = await renderCtx((p) => {
        outputs.push(p);
        return ++runs < 3 ? { code: 1, stderr: "Permission denied" } : { code: 0, stderr: "" };
      });
      await addOne(ctx);
      const r = (await exportTimelineTool(
        { output_path: "D:/Videos/Interview 2024.10.05.mp4" },
        ctx,
        undefined,
        elsewhere,
      )) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      for (let again = 0; again < 2; again++) {
        const failed = listExportRecords().find((row) => row.state === "failed");
        expect(failed?.canRetry, `try again #${again + 1}`).toBe(true);
        await retryExport(failed!.job_id, ctx.store);
        await whenExportsSettle();
      }
      expect(outputs).toHaveLength(3);
      for (const output of outputs) expect(output).toMatch(/^E:\/Elsewhere\//);
      expect(await fs.exists("E:/Elsewhere/Interview 2024.10.05.mp4")).toBe(true);
      expect(await fs.exists("D:/Videos/Interview 2024.10.05.mp4")).toBe(false);
      expect(listExportRecords().some((row) => row.state === "failed")).toBe(false);
    });

    it("does not tell the assistant which folder the person chose, only that the person chose one", async () => {
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await fs.writeTextFile("E:/Elsewhere/keep.txt", "x");
      await addOne(ctx);
      const r = (await exportTimelineTool({}, ctx, undefined, elsewhere)) as Any;
      await whenExportsSettle();
      expect(JSON.stringify(r)).not.toMatch(/Elsewhere|E:|Downloads/);
      expect(String(r.note)).toMatch(/person chose/i);
    });

    it("is the last word over a destination the call itself named, and over a call that named two", async () => {
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await fs.writeTextFile("D:/Videos/keep.txt", "x");
      await addOne(ctx);
      for (const args of [
        { output_dir: "D:/Videos" },
        { output_path: "D:/Videos/mine.mp4" },
        { output_path: "D:/Videos/mine.mp4", output_dir: "D:/Videos" },
      ]) {
        __resetExportQueue();
        const r = (await exportTimelineTool(args, ctx, undefined, elsewhere)) as Any;
        expect(r.ok, JSON.stringify(args)).toBe(true);
        await whenExportsSettle();
        expect(await fs.exists(`D:/Videos/${r.saved_to}`), JSON.stringify(args)).toBe(false);
        expect(await fs.exists(`E:/Elsewhere/${r.saved_to}`), JSON.stringify(args)).toBe(true);
      }
    });

    it("leaves a call that names no folder to the old rules, every time", async () => {
      const { ctx } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await addOne(ctx);
      const both = (await exportTimelineTool(
        { output_path: "D:/Videos/mine.mp4", output_dir: "D:/Videos" },
        ctx,
      )) as Any;
      expect(both.ok).toBe(false);
      expect(String(both.error)).toMatch(/not both/);
    });

    it("starts the Try again of such an export in the same folder, not where the call first pointed", async () => {
      let runs = 0;
      const outputs: string[] = [];
      const { ctx, fs } = await renderCtx((p) => {
        outputs.push(p);
        return ++runs === 1 ? { code: 1, stderr: "Permission denied" } : { code: 0, stderr: "" };
      });
      await fs.writeTextFile("E:/Elsewhere/keep.txt", "x");
      await addOne(ctx);
      const r = (await exportTimelineTool({}, ctx, undefined, elsewhere)) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      const failed = listExportRecords().find((row) => row.state === "failed");
      expect(failed?.canRetry).toBe(true);
      await retryExport(failed!.job_id, ctx.store);
      await whenExportsSettle();
      expect(outputs).toHaveLength(2);
      for (const output of outputs) expect(output).toMatch(/^E:\/Elsewhere\//);
      expect(await fs.exists("E:/Elsewhere/proj.mp4")).toBe(true);
      expect(await fs.exists("C:/Users/test/Downloads/proj.mp4")).toBe(false);
    });
    it("starts a failed export again in the folder the person chose on the card (Save somewhere else), and keeps it for the next Try again", async () => {
      let runs = 0;
      const outputs: string[] = [];
      const { ctx, fs } = await renderCtx((p) => {
        outputs.push(p);
        return ++runs <= 2 ? { code: 1, stderr: "Permission denied" } : { code: 0, stderr: "" };
      });
      await fs.writeTextFile("E:/Elsewhere/keep.txt", "x");
      await addOne(ctx);
      const r = (await exportTimelineTool({ name: "reel" }, ctx)) as Any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      await whenExportsSettle();
      let failed = listExportRecords().find((row) => row.state === "failed");
      expect(failed?.canRetry).toBe(true);
      await retryExport(failed!.job_id, ctx.store, { saveTo: "E:/Elsewhere" });
      await whenExportsSettle();
      // The second run failed too: this Try again names no folder, and must stay where the person sent it.
      failed = listExportRecords().find((row) => row.state === "failed");
      expect(failed?.canRetry).toBe(true);
      await retryExport(failed!.job_id, ctx.store);
      await whenExportsSettle();
      expect(outputs).toHaveLength(3);
      expect(outputs[0]).toMatch(/^C:\/Users\/test\/Downloads\//);
      expect(outputs[1]).toMatch(/^E:\/Elsewhere\//);
      expect(outputs[2]).toMatch(/^E:\/Elsewhere\//);
      expect(await fs.exists("E:/Elsewhere/reel.mp4")).toBe(true);
      expect(await fs.exists("C:/Users/test/Downloads/reel.mp4")).toBe(false);
      expect(listExportRecords().some((row) => row.state === "failed")).toBe(false);
    });
  });

  describe("movedArgs", () => {
    it("replaces the destination the call named with the folder, and touches nothing else", () => {
      const call = {
        resolution: "720p",
        quality: "high",
        fps: 30,
        name: "a",
        output_path: "D:/V/a.mp4",
      };
      expect(movedArgs(call, "E:/Elsewhere")).toEqual({
        resolution: "720p",
        quality: "high",
        fps: 30,
        name: "a",
        output_dir: "E:/Elsewhere",
      });
      expect(call.output_path).toBe("D:/V/a.mp4"); // the call itself is not changed
      expect(movedArgs({ output_dir: "scenes" }, "E:/Elsewhere")).toEqual({
        output_dir: "E:/Elsewhere",
      });
      expect(movedArgs({}, "E:/Elsewhere")).toEqual({ output_dir: "E:/Elsewhere" });
    });
  });

  describe("exportFolder", () => {
    it("keeps the root of a drive a root, however the person's system wrote it", async () => {
      const store = new ProjectStoreAccess("C:/proj", new MemFs());
      for (const [raw, dir] of [
        ["E:\\", "E:/"],
        ["E:/", "E:/"],
        ["e:\\\\", "e:/"],
        ["E:\\Videos\\", "E:/Videos"],
        ["/", "/"],
        ["\\\\nas\\share\\", "//nas/share"],
      ] as const) {
        const f = await exportFolder(store, raw, undefined);
        expect(f.ok && f.dir, raw).toBe(dir);
      }
    });
  });

  it("refuses a folder as the destination, and accepts a file inside that same folder", async () => {
    // Both directions against a store that can genuinely tell a directory from a file
    // (Tauri's fs has `stat`; MemFs has nothing, which is why the fixture is local).
    const dirs = new Set(["D:/Videos"]);
    const store = {
      projectDir: "C:/proj",
      exportPath: async (f: string) => `C:/Users/test/Downloads/${f}`,
      isDirectory: async (p: string) => dirs.has(p.replace(/\\/g, "/").replace(/\/+$/, "")),
      exists: async () => false,
    };
    const folder = await exportDestination(store, { outputPath: "D:/Videos" }, undefined);
    expect(folder.ok).toBe(false);
    expect(folder.ok === false && folder.error).toContain("folder");
    // The failure direction: the guard must not swallow the ordinary case it sits in front of.
    const file = await exportDestination(store, { outputPath: "D:/Videos/cut.mp4" }, undefined);
    expect(file.ok && file.path).toBe("D:/Videos/cut.mp4");
    expect(file.ok && file.defaulted).toBe(false);
  });

  it("exportDestination: extension is appended, case is tolerated, roots resolve", async () => {
    const fs = new MemFs();
    await fs.writeTextFile("D:/Videos/keep.txt", "x");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const at = async (outputPath: string) => {
      const d = await exportDestination(store, { outputPath }, undefined);
      return d.ok ? d.path : `ERR:${d.error}`;
    };
    // No extension -> .mp4 appended (a bare name from the save dialog still works).
    expect(await at("D:/Videos/final")).toBe("D:/Videos/final.mp4");
    // A dot in a DIRECTORY is not an extension.
    expect(await at("D:/My.Videos/final")).toBe("D:/My.Videos/final.mp4");
    // Case is a spelling, not a different format.
    expect(await at("D:/Videos/final.MP4")).toBe("D:/Videos/final.MP4");
    // Backslashes (what the Windows save dialog returns) and UNC shares.
    expect(await at("D:\\Videos\\final.mp4")).toBe("D:/Videos/final.mp4");
    expect(await at("\\\\nas\\share\\final.mp4")).toContain("final.mp4");
    // Drive root: "C:" alone is the process's cwd on that drive, not the root.
    expect(await at("C:\\final.mp4")).toBe("C:/final.mp4");
    // POSIX root.
    expect(await at("/final.mp4")).toBe("/final.mp4");
  });

  it("a chosen destination bypasses the NAME sanitizer, and that is safe", async () => {
    // `name` is model-supplied text joined onto Downloads, so it is reduced to a bare
    // basename (traversal test above). `output_path` is a whole path the user picked, so
    // it must NOT be reduced ΓÇö but it also must not become a second traversal door: the
    // absolute-path rule is what closes it, and `name` is ignored entirely once set.
    const fs = new MemFs();
    await fs.writeTextFile("D:/Videos/keep.txt", "x");
    const store = new ProjectStoreAccess("C:/proj", fs);
    const d = await exportDestination(
      store,
      {
        name: "../../../../evil",
        outputPath: "D:/Videos/mine.mp4",
      },
      undefined,
    );
    expect(d.ok && d.path).toBe("D:/Videos/mine.mp4"); // the name has no influence at all
    // A relative traversal offered AS the path is refused outright.
    const bad = await exportDestination(
      store,
      { outputPath: "../../../../Users/evil/x.mp4" },
      undefined,
    );
    expect(bad.ok).toBe(false);
  });

  it("succeeds when the fs REFUSES to confirm the output, fails the JOB when it denies it", async () => {
    // Tauri's fs scope is $DATA/ArtDaddy + $DOWNLOAD + $HOME/**. A Save As destination on
    // another drive or a network share is outside it, and `exists` THROWS rather than
    // returning false. ffmpeg is a sidecar and writes there fine, so a thrown check is
    // "can't tell", not "missing" ΓÇö reading it as missing reported "ffmpeg render failed"
    // for a video sitting exactly where the user asked for it.
    const scoped = async (onOut: () => Promise<boolean>) => {
      __resetJobNotes();
      __resetExportQueue();
      const { ctx, fs } = await renderCtx(() => ({ code: 0, stderr: "" }));
      await addClipsTool(
        { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
        ctx,
      );
      // Only the OUT-OF-SCOPE path is refused, exactly as Tauri behaves ΓÇö in-scope media
      // resolution keeps working. A blanket stub would break source resolution instead and
      // prove nothing about the check under test.
      const real = fs.exists.bind(fs);
      fs.exists = (p: string) => (p.startsWith("D:/") ? onOut() : real(p));
      // `origin` is what marks this as the AGENT exporting; without it the queue (rightly)
      // withholds the wake and there is no job note to read the verdict from.
      const r = (await exportTimelineTool(
        { output_path: "D:/Client Work/cut.mp4" },
        { ...ctx, origin: { chatSessionId: "t1", branchId: 0, executionId: 1 } },
      )) as Any;
      // The encode now happens after the turn, so the verdict is on the JOB, not the call.
      await whenExportsSettle();
      const notes = pendingJobNotes(ctx.store.projectDir);
      return { r, job: notes[notes.length - 1] as Any };
    };
    // Refusal (throw) -> trust ffmpeg's exit code.
    const refused = await scoped(() => Promise.reject(new Error("path not allowed on the scope")));
    expect(refused.r.ok).toBe(true);
    expect(refused.job.status).toBe("done");
    // The failure direction the tolerance must NOT swallow: an answerable "no" still fails.
    // Without this, ffmpeg exiting 0 having written nothing would report a phantom success.
    const denied = await scoped(() => Promise.resolve(false));
    expect(denied.job.status).toBe("failed");
    expect(String(denied.job.error)).toContain("render failed");
  });

  it("tells ffmpeg the container when the staging file carries no video extension", async () => {
    // ffmpeg picks its CONTAINER from the output extension unless told. The staging file is
    // deliberately not a `.mp4` (UJ-022: a partial must not pass for a video), so the render must
    // say `-f mp4`, or every real export dies with "Unable to find a suitable output format",
    // invisible to a mocked runner, so this asserts the actual arguments. MemFs has no rename,
    // and without one the export writes straight to the destination and never stages at all.
    let out = "";
    let argv: string[] = [];
    const { ctx, fs } = await renderCtx((output) => {
      out = output;
      return { code: 0, stderr: "" };
    });
    const run = ctx.runner.run.bind(ctx.runner);
    ctx.runner = {
      run: async (program, args, ...options) => {
        if (program === "ffmpeg") argv = args;
        return run(program, args, ...options);
      },
    };
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    await exportTimelineTool({ name: "deliverable" }, ctx);
    await whenExportsSettle();

    expect(out).toMatch(/\.partial$/); // it really staged, or the container rule is untested
    expect(argv.slice(-3, -1)).toEqual(["-f", "mp4"]);
    // And the finished file is at the destination, under its real name.
    expect(await fs.exists("C:/Users/test/Downloads/deliverable.mp4")).toBe(true);
  });

  it("sanitizes a traversal export name so ffmpeg cannot write outside Downloads", async () => {
    let outPath = "";
    const { ctx } = await renderCtx((p) => {
      outPath = p;
      return { code: 0, stderr: "" };
    });
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const r = (await exportTimelineTool({ name: "../../../../Users/evil/pwned" }, ctx)) as Any;
    expect(r.ok).toBe(true);
    await whenExportsSettle();
    // The render output stays INSIDE the Downloads dir ΓÇö no `..`, no separators
    // carried over from the name ΓÇö so the would-be arbitrary write is neutralized.
    expect(outPath.startsWith("C:/Users/test/Downloads/")).toBe(true);
    expect(outPath).not.toContain("..");
    expect(outPath.slice("C:/Users/test/Downloads/".length)).not.toContain("/");
    expect(String(r.saved_to)).toBe("pwned.mp4"); // model sees a bare filename
  });

  it("exportStem reduces any path / traversal name to a safe basename", () => {
    expect(exportStem("../../evil", "fb")).toBe("evil");
    expect(exportStem("..\\..\\evil.mp4", "fb")).toBe("evil");
    expect(exportStem("/etc/cron.d/evil", "fb")).toBe("evil");
    expect(exportStem("C:/Windows/System32/x", "fb")).toBe("x");
    expect(exportStem("..", "fb")).toBe("fb"); // pure traversal -> fallback
    expect(exportStem("", "fb")).toBe("fb");
    expect(exportStem("My Cool Cut.mp4", "fb")).toBe("My Cool Cut");
    expect(exportStem("my.video.final", "fb")).toBe("my.video"); // strips only the trailing ext
  });

  // Media linked in place can be moved or deleted between import and export. Premiere renders red
  // "Media Offline" frames; a deliverable with silent holes in it is worse than being told, so the
  // export has to refuse and NAME what is gone.
  //
  // Every catalog row is PLACED on the timeline unless `placeIds` narrows it: the check is scoped
  // to what the render needs, so a fixture whose clips reference nothing in the catalog would
  // prove the opposite of what it claims.
  async function withCatalog(clips: Record<string, unknown>[], placeIds?: string[]) {
    let spawned = false;
    const { ctx, fs } = await renderCtx(() => {
      spawned = true;
      return { code: 0, stderr: "" };
    });
    await fs.writeTextFile("C:/proj/internals/library.json", JSON.stringify({ version: 1, clips }));
    // Placed while every linked file is there, then every one of them goes: placement refuses an
    // offline file (UJ-014), so an export only meets one that went after it was placed. A test
    // puts back the files that stay.
    const linked = clips.filter((c) => c.external).map((c) => String(c.path));
    for (const p of linked) await fs.writeTextFile(p, "video");
    const refs = placeIds ?? clips.map((c) => String(c.id));
    const placed = (await addClipsTool(
      {
        entries: refs.map((media_ref, i) => ({
          media_ref,
          timeline_in: i * 60,
          timeline_out: i * 60 + 60,
        })),
      },
      ctx,
    )) as Any;
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    for (const p of linked) fs.files.delete(joinPath(p));
    return { ctx, fs, spawned: () => spawned };
  }

  it("refuses to export when a linked source is gone, naming every missing file", async () => {
    const { ctx, spawned } = await withCatalog([
      { id: "media_a", path: "D:/shoot/hero.mp4", filename: "hero.mp4", external: true },
      { id: "media_b", path: "D:/shoot/broll.mp4", filename: "broll.mp4", external: true },
    ]);
    const r = (await exportTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("hero.mp4");
    expect(String(r.error)).toContain("broll.mp4");
    expect(String(r.error)).not.toContain("D:/shoot"); // absolute paths stay internal
    expect(spawned()).toBe(false); // nothing to gain from a render that cannot be right
  });

  it("exports normally when the linked source is present", async () => {
    // The other direction: the guard must not block a project whose links are healthy.
    const { ctx, fs } = await withCatalog([
      { id: "media_a", path: "D:/shoot/hero.mp4", filename: "hero.mp4", external: true },
    ]);
    await fs.writeTextFile("D:/shoot/hero.mp4", "video");
    expect(((await exportTimelineTool({}, ctx)) as Any).ok).toBe(true);
  });

  it("never calls media inside the project offline", async () => {
    // A copied clip cannot go offline; reporting one would send the user hunting for a file
    // that was never theirs to move, and block an export that would have worked.
    const { ctx } = await withCatalog([
      { id: "media_c", path: "library/media_c.mp4", filename: "c.mp4" },
    ]);
    expect(((await exportTimelineTool({}, ctx)) as Any).ok).toBe(true);
  });

  it("ignores an offline file NO clip uses", async () => {
    // Reported from a real session: deleting a source you have stopped using blocked every
    // export until you found and removed the library row. The check reads the LIBRARY, so an
    // orphan row spoke for a render that never needed it.
    const { ctx, fs } = await withCatalog(
      [
        { id: "media_used", path: "D:/shoot/used.mp4", filename: "used.mp4", external: true },
        { id: "media_orphan", path: "D:/shoot/gone.mp4", filename: "gone.mp4", external: true },
      ],
      ["media_used"],
    );
    await fs.writeTextFile("D:/shoot/used.mp4", "video");
    const r = (await exportTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(true);
  });

  it("still refuses when the offline file IS the one a clip uses", async () => {
    // The failure direction. Scoping the check must not turn it off.
    const { ctx } = await withCatalog([
      { id: "media_used", path: "D:/shoot/used.mp4", filename: "used.mp4", external: true },
    ]);
    const r = (await exportTimelineTool({}, ctx)) as Any;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain("used.mp4");
  });
});

describe("assertSourcesResolved ΓÇö a plan cannot be built from library refs", () => {
  const oneClip = (mediaRef: string) => ({
    units: "frames",
    canvas: { width: 200, height: 100, fps: 30 },
    tracks: [
      {
        id: "v1",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "c1",
            kind: "video",
            media_ref: mediaRef,
            source_in: 0,
            source_out: 30,
            timeline_in: 0,
            timeline_out: 30,
          },
        ],
      },
    ],
    failures: [],
  });

  // The shape the timeline actually stores. inspect_color handed exactly this to ffmpeg, which
  // answered "No such file or directory" ΓÇö indistinguishable from missing media, so the failure
  // read as broken media for every user instead of a skipped step.
  it.each(["media_97a96bef9baa", "library/media_97a96bef9baa.mp4"])(
    "throws on an unresolved source (%s)",
    (ref) => {
      expect(() => buildRenderCommand(oneClip(ref) as Any, "/o.mp4")).toThrow(/unresolved source/i);
    },
  );

  it("builds normally once the source is a real path", () => {
    // The other direction: the guard must not fire on the resolved form every working path uses.
    const plan = buildRenderCommand(oneClip("D:/shoot/a.mp4") as Any, "/o.mp4");
    expect(plan.args.join(" ")).toContain("D:/shoot/a.mp4");
  });
});

// The plan (exportPlan.ts): an export is built at the gentlest rung its PC's free memory and its own history
// say it needs, once, when its command is captured. Same project, same file; only thread counts differ.
describe("the rung an export is built at", () => {
  const GIB = 1024 ** 3;
  const pc = (freeGiB: number) =>
    vi.spyOn(host, "resolveExportResources").mockResolvedValue({
      total_memory_bytes: 16 * GIB,
      available_memory_bytes: freeGiB * GIB,
      scratch_free_bytes: 500 * GIB,
      destination_free_bytes: 500 * GIB,
      local_fast_candidate: false,
      budgets: { memoryBytes: 8 * GIB, temporaryBytes: 18 * GIB, executionSeconds: 28_800 },
    });
  /** An export of one clip whose history says this shape once peaked at `peakGiB` at the normal rung. */
  async function exported(peakGiB: number | null, over: Record<string, unknown> = {}) {
    let argv: string[] = [];
    const { ctx } = await renderCtx(() => ({ code: 0, stderr: "" }));
    const run = ctx.runner.run.bind(ctx.runner);
    ctx.runner = {
      run: async (program, args, ...options) => {
        if (program === "ffmpeg") argv = args;
        return run(program, args, ...options);
      },
    };
    await addClipsTool(
      { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
      ctx,
    );
    const shape = buildRenderCommand(await loadTimeline(ctx.store), "/x.mp4");
    useExportJob.setState({
      calibrations:
        peakGiB === null
          ? []
          : [
              {
                workload: shape.workload,
                output: shape.output,
                quality: "medium",
                engine: shape.selection!.backend,
                encoder: shape.encoder,
                revision: EXPORT_SPEED_REVISION,
                elapsedSeconds: 10,
                finalBytes: 1e6,
                memoryBytes: peakGiB * GIB,
                temporaryBytes: 0,
              },
            ],
    });
    const result = (await exportTimelineTool({ name: "deliverable", ...over }, ctx)) as Any;
    await whenExportsSettle();
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return argv;
  }
  const threads = (argv: string[]) =>
    argv.flatMap((arg, index) => (arg === "-threads:v" ? [Number(argv[index + 1])] : []));
  afterEach(() => {
    vi.restoreAllMocks();
    __setExportFlag("plan_rung", true);
    useExportJob.setState({ calibrations: [] });
  });

  it("gives an export the gentle rung when its history says the normal one will not fit the free memory", async () => {
    pc(4); // a 3 GiB ceiling; this shape once peaked at 3.52 GiB
    expect(threads(await exported(3.52))).toEqual([2, 2]); // the decoder, then the encoder
  });

  it("leaves an export alone when it fits, when nothing is known about it, and when the PC cannot be measured", async () => {
    pc(40);
    expect(threads(await exported(3.52))).toEqual([]);
    pc(4);
    expect(threads(await exported(null))).toEqual([]); // a first export is never slowed down on a guess
    vi.restoreAllMocks();
    expect(threads(await exported(3.52))).toEqual([]); // no measurement of the PC: today's command
  });

  it("is today's command whenever the switch is off", async () => {
    pc(4);
    __setExportFlag("plan_rung", false);
    expect(threads(await exported(3.52))).toEqual([]);
  });

  // art-daddy/backlog#474, fix 3: the free memory the plan reads is also the ceiling the command is built under, so in a one-pass export the
  // graphics chip encodes the clips' decoders get what a share of it holds for their source's decoded frame (decoderBudget.ts); the same export
  // on the processor, and a PC whose memory cannot be read, get today's command.
  it("builds a many-clip export the graphics chip encodes under the ceiling of the free memory it reads, counted at its source's frame, and today's command on the processor or when it reads none", async () => {
    const passed: ChipVerdict = {
      maker: "amd",
      adapter: { maker: "amd", device: "15bf", driver: "32.0.1" },
      sizeClass: "hd",
      ok: true,
      result: "passed",
      ssimMilli: 870,
      ms: 1800,
    };
    const clipThreads = async (
      onChip: boolean,
    ): Promise<{ encoder: string | undefined; threads: (number | null)[] }> => {
      // What an earlier test's PC said about this path is not this PC's answer.
      __resetDecodedFrames();
      vi.spyOn(chipTest, "findChip").mockResolvedValue({
        chip: onChip ? passed : null,
        events: [],
      });
      let argv: string[] = [];
      const { ctx } = await renderCtx(() => ({ code: 0, stderr: "" }));
      const run = ctx.runner.run.bind(ctx.runner);
      ctx.runner = {
        run: async (program, args, ...options) => {
          if (program === "ffmpeg") argv = args;
          // The export's load asks each video source for its decoded frame (decodedFrames.ts): this one is 1080p at 8 bits.
          if (
            program === "ffprobe" &&
            args.some((arg) => arg.startsWith("stream=width,height,pix_fmt"))
          )
            return {
              code: 0,
              stdout: JSON.stringify({
                streams: [{ width: 1920, height: 1080, pix_fmt: "yuv420p" }],
              }),
              stderr: "",
            };
          return run(program, args, ...options);
        },
      };
      await addClipsTool(
        {
          entries: Array.from({ length: 14 }, (_, index) => ({
            media_ref: "a.mp4",
            timeline_in: index * 30,
            timeline_out: (index + 1) * 30,
            with_audio: false,
          })),
        },
        ctx,
      );
      const result = (await exportTimelineTool({ name: "many" }, ctx)) as Any;
      await whenExportsSettle();
      expect(result.ok, JSON.stringify(result)).toBe(true);
      return {
        encoder: argv[argv.lastIndexOf("-c:v") + 1],
        threads: decoderFlags(argv)
          .filter((entry) => entry.input.endsWith("a.mp4"))
          .map((entry) => entry.threads),
      };
    };
    // 14 clips of a 1080p source: twelve threads a clip fit in a quarter of the 8 GiB ceiling of 40 GiB free, two in a quarter of the 1.5 GiB
    // of 2 GiB free, against today's one.
    pc(40);
    expect(await clipThreads(true)).toEqual({ encoder: "h264_amf", threads: Array(14).fill(12) });
    expect(await clipThreads(false)).toEqual({ encoder: "libx264", threads: Array(14).fill(1) });
    pc(2);
    expect(await clipThreads(true)).toEqual({ encoder: "h264_amf", threads: Array(14).fill(2) });
    vi.restoreAllMocks();
    expect(await clipThreads(true)).toEqual({ encoder: "h264_amf", threads: Array(14).fill(1) });
    vi.restoreAllMocks();
    __resetDecodedFrames();
  });

  // XR-28: with nothing known about the shape and less than the reserve free, the person is asked first, and
  // whichever way they go on (Continue, or Start anyway) the command that runs is the gentlest: the PC that has
  // no room is the one that must not get the thread counts that need most.
  it("runs the gentlest rung when nothing is known about the shape and the PC has less than the reserve free", async () => {
    pc(1);
    expect(threads(await exported(null))).toEqual([1, 2]); // the decoder on one thread, the encoder on two
    pc(4);
    expect(threads(await exported(null))).toEqual([]); // room enough: the fast rung, as before
  });

  it("leaves the tight-PC export as it was when the switch is off", async () => {
    pc(1);
    __setExportFlag("plan_rung", false);
    expect(threads(await exported(null))).toEqual([]);
  });

  it("rebuilds the same export at another rung, with thread counts the only difference", () => {
    const plan = buildRenderCommand(
      {
        units: "seconds",
        canvas: { width: 200, height: 100, fps: 30 },
        tracks: [
          {
            id: "v1",
            kind: "video",
            z: 0,
            clips: [
              {
                id: "c1",
                kind: "video",
                media_ref: "/a.mp4",
                source_in: 0,
                source_out: 2,
                timeline_in: 0,
                timeline_out: 2,
              },
            ],
          },
        ],
      } as Any,
      "/o.mp4",
    );
    expect(plan).not.toHaveProperty("rung"); // the normal rung leaves the plan as it always was
    const gentle = rebuildAtRung(plan, 1)!;
    expect(gentle.rung).toBe(1);
    expect(gentle.filterComplex).toBe(plan.filterComplex);
    expect(gentle.args.filter((arg) => arg !== "-threads:v" && arg !== "2")).toEqual(
      plan.args.filter((arg) => arg !== "-threads:v" && arg !== "2"),
    );
    expect(rebuildAtRung(gentle, 0)!.args).toEqual(plan.args); // and back again, byte for byte
    expect(rebuildAtRung({ ...plan }, 1)).toBeNull(); // a plan nothing here made cannot be rebuilt
  });

  // Found by review: what the person is told about an export (a clip that could not be used, branding left out) is
  // added to the plan after the command is built, and a rung rebuilds the plan from the timeline, so a gentler export
  // lost it. A rung changes how the work is done, never what the person is told.
  it("keeps what the plan was told after it was built, at every rung and through a chain of rebuilds", () => {
    const timeline = {
      units: "seconds",
      canvas: { width: 200, height: 100, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "c1",
              kind: "video",
              media_ref: "/a.mp4",
              source_in: 0,
              source_out: 2,
              timeline_in: 0,
              timeline_out: 2,
            },
          ],
        },
      ],
    } as Any;
    const plan = buildRenderCommand(timeline, "/o.mp4");
    plan.warnings.push("brand asset unavailable: exported unbranded");
    for (const rung of [0, 1, 2] as const) {
      const rebuilt = rebuildAtRung(plan, rung)!;
      expect(rebuilt.warnings, `rung ${rung}`).toContain(
        "brand asset unavailable: exported unbranded",
      );
      expect(rebuilt.warnings.filter((w) => w.startsWith("brand asset"))).toHaveLength(1);
    }
    const gentle = rebuildAtRung(plan, 1)!;
    expect(rebuildAtRung(gentle, 2)!.warnings).toContain(
      "brand asset unavailable: exported unbranded",
    );
    expect(plan.warnings).toEqual(["brand asset unavailable: exported unbranded"]); // the original is left as it was
  });

  // Found by review: the plan counted on a saving from a rung that is the same command as the one before it.
  it("knows how many rungs an export really has: the streamed engine one, thirteen or more video clips two", () => {
    const timeline = (count: number) =>
      ({
        units: "seconds",
        canvas: { width: 200, height: 100, fps: 30 },
        tracks: [
          {
            id: "v1",
            kind: "video",
            z: 0,
            clips: Array.from({ length: count }, (_, i) => ({
              id: `c${i}`,
              kind: "video",
              media_ref: `/a${i}.mp4`,
              source_in: 0,
              source_out: 2,
              timeline_in: i * 2,
              timeline_out: i * 2 + 2,
            })),
          },
        ],
      }) as Any;
    const key = (plan: ReturnType<typeof buildRenderCommand>) =>
      JSON.stringify([plan.args, plan.steps]);
    for (const [clips, last] of [
      [1, 2],
      [2, 2],
      [5, 2],
      [12, 2],
      [13, 1],
      [30, 1],
    ] as const) {
      const plan = buildRenderCommand(timeline(clips), "/o.mp4");
      expect(gentlestRung(plan), `${clips} clips`).toBe(last);
      // The rule behind the numbers: every rung up to the last is a different command from the one before it.
      for (let rung = 1; rung <= last; rung++)
        expect(key(rebuildAtRung(plan, rung as 1 | 2)!)).not.toBe(
          key(rebuildAtRung(plan, (rung - 1) as 0 | 1)!),
        );
    }
    const streamed = buildRenderCommand(timeline(3), "/o.mp4", { engine: "partition-pipes-v1" });
    expect(streamed.transport).toBe("partition-pipes-v1");
    expect(gentlestRung(streamed)).toBe(0);
    expect(gentlestRung({ ...buildRenderCommand(timeline(1), "/o.mp4") })).toBe(0); // a plan nothing here made
  });

  // Found by the second pass of S3's review, and built in S4 where the chip arrives: the gentler rungs are not always a
  // run from the first. A graphics encoder takes no thread cap, so with nine to twelve video clips (the decoders already
  // share a budget of two each) rung 1 is the same command as rung 0 while rung 2 (one decoder thread) is a real one.
  // The plan must not count on rung 1, and Try again must not promise it or deny rung 2.
  it("lists the rungs that really differ, stepping over one that does not", () => {
    const timeline = (count: number) =>
      ({
        units: "seconds",
        canvas: { width: 200, height: 100, fps: 30 },
        tracks: [
          {
            id: "v1",
            kind: "video",
            z: 0,
            clips: Array.from({ length: count }, (_, i) => ({
              id: `c${i}`,
              kind: "video",
              media_ref: `/a${i}.mp4`,
              source_in: 0,
              source_out: 2,
              timeline_in: i * 2,
              timeline_out: i * 2 + 2,
            })),
          },
        ],
      }) as Any;
    const chip = { mode: "fast", chip: "amd" } as const;
    for (const clips of [9, 10, 11, 12]) {
      expect(
        ladderOf(buildRenderCommand(timeline(clips), "/o.mp4", chip)),
        `${clips} on a chip`,
      ).toEqual([0, 2]);
      expect(ladderOf(buildRenderCommand(timeline(clips), "/o.mp4")), `${clips} on x264`).toEqual([
        0, 1, 2,
      ]);
    }
    expect(ladderOf(buildRenderCommand(timeline(1), "/o.mp4", chip))).toEqual([0, 1, 2]);
    expect(ladderOf(buildRenderCommand(timeline(5), "/o.mp4", chip))).toEqual([0, 1, 2]);
    expect(ladderOf(buildRenderCommand(timeline(13), "/o.mp4", chip))).toEqual([0]); // nothing is gentler
    expect(ladderOf(buildRenderCommand(timeline(13), "/o.mp4"))).toEqual([0, 1]);
    const streamed = buildRenderCommand(timeline(3), "/o.mp4", { engine: "partition-pipes-v1" });
    expect(ladderOf(streamed)).toEqual([0]);
    expect(ladderOf({ ...buildRenderCommand(timeline(1), "/o.mp4") })).toEqual([0]); // a plan nothing here made
    // The rule behind the lists: each rung in one is a different command from the one before it in the list, and the
    // gentlest is the last (what `gentlestRung` has always said).
    const key = (plan: ReturnType<typeof buildRenderCommand>) =>
      JSON.stringify([plan.args, plan.steps]);
    for (const clips of [1, 3, 9, 12, 13, 30])
      for (const options of [{}, chip]) {
        const plan = buildRenderCommand(timeline(clips), "/o.mp4", options);
        const ladder = ladderOf(plan);
        expect(ladder[0]).toBe(0);
        for (let i = 1; i < ladder.length; i++)
          expect(key(rebuildAtRung(plan, ladder[i])!), `${clips} clips`).not.toBe(
            key(rebuildAtRung(plan, ladder[i - 1])!),
          );
        expect(gentlestRung(plan)).toBe(ladder[ladder.length - 1]);
      }
  });
});

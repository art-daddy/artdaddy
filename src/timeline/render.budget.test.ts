// The decoder budget in the commands (art-daddy/backlog#474, fix 3): what a command built under a memory ceiling hands ffmpeg, against the same
// command built without one (every build but the export's planner, and today's command byte for byte). Judged on the arguments ffmpeg is given,
// input by input: the clips' decoder threads of a one-pass command the graphics chip encodes, and nothing else anywhere.
import { describe, expect, it } from "vitest";

import {
  DECODER_SHARE,
  FFMPEG_AUTO_THREADS,
  FRAMES_PER_THREAD,
  UNKNOWN_FRAME_BYTES,
} from "./decoderBudget";
import { DECODED_FRAME_FIELD } from "./decodedFrames";
import { GIB, ceilingBytes } from "./exportPlan";
import type { ExportOptions } from "./exportOptions";
import type { Timeline } from "./model";
import {
  buildRenderCommand,
  ladderOf,
  rebuildAtRung,
  rebuildFrugal,
  spendsExtraMemory,
  type RenderPlan,
} from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const HD = { width: 1920, height: 1080, pixFmt: "yuv420p" };
const HD_BYTES = 1920 * 1080 * 1.5;
const UHD = { width: 3840, height: 2160, pixFmt: "yuv420p" };

/** `count` clips one after another (a second each), each with its source's decoded frame as a deliverable's load notes it; a still and a sound
 *  clip ride along so the inputs that must keep their options are there too. */
function cuts(
  count: number,
  facts: object | null,
  canvas = { width: 1920, height: 1080, fps: 30 },
): Timeline {
  const clips = Array.from({ length: count }, (_, index) => ({
    id: `c${index}`,
    kind: "video",
    media_ref: `/clip-${index % 3}.mp4`,
    source_in: index,
    source_out: index + 1,
    timeline_in: index,
    timeline_out: index + 1,
    ...(facts ? { [DECODED_FRAME_FIELD]: facts } : {}),
  }));
  return {
    canvas,
    tracks: [
      { id: "v", kind: "video", z: 0, clips },
      {
        id: "p",
        kind: "video",
        z: 1,
        clips: [
          { id: "still", kind: "image", media_ref: "/logo.png", timeline_in: 0, timeline_out: 1 },
        ],
      },
      {
        id: "a",
        kind: "audio",
        z: 2,
        clips: [
          {
            id: "song",
            kind: "audio",
            media_ref: "/song.m4a",
            source_in: 0,
            source_out: count,
            timeline_in: 0,
            timeline_out: count,
          },
        ],
      },
    ],
  } as Any as Timeline;
}

/** Every `-i` of a command, with the decoder threads its own options give it (null: none). */
function inputs(args: readonly string[]): { input: string; threads: number | null }[] {
  const out: { input: string; threads: number | null }[] = [];
  let start = 0;
  args.forEach((arg, index) => {
    if (arg !== "-i") return;
    const own = args.slice(start, index);
    const at = own.lastIndexOf("-threads:v");
    out.push({ input: args[index + 1], threads: at >= 0 ? Number(own[at + 1]) : null });
    start = index + 2;
  });
  return out;
}

const isClip = (input: string): boolean => /\/clip-\d\.mp4$/.test(input);
/** The command with every thread count taken out: what must not differ between a command built under a ceiling and one built without. */
function withoutThreads(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-threads:v" || args[index] === "-filter_complex_threads") {
      index++;
      continue;
    }
    out.push(args[index]);
  }
  return out;
}
const commands = (plan: RenderPlan): string[][] => [
  ...(plan.steps ?? []).map((step) => step.args),
  plan.args,
];
const rank = (threads: number | null): number => threads ?? Infinity;

/** Four seconds with every kind of layer the graph draws (decoderBudget.smoke.e2e.ts draws most of them on real media): a crossfade, a graded,
 *  rotated, cropped and flipped box with fades, every effect with a chroma key and a motion blur, a dip to black, a zoom blended at 0.8 opacity
 *  onto a transparent canvas, a still, text and sound. */
function everyLayer(): Timeline {
  const clip = (id: string, ref: string, from: number, to: number, extra: object = {}) => ({
    id,
    kind: "video",
    media_ref: ref,
    source_in: 0,
    source_out: to - from,
    timeline_in: from,
    timeline_out: to,
    [DECODED_FRAME_FIELD]: HD,
    ...extra,
  });
  return {
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "base",
        kind: "video",
        z: 0,
        clips: [
          clip("a", "/clip-0.mp4", 0, 2),
          clip("b", "/clip-1.mp4", 2, 4, { transition_in: { kind: "crossfade", duration: 0.5 } }),
        ],
      },
      {
        id: "box",
        kind: "video",
        z: 1,
        clips: [
          clip("c", "/clip-2.mp4", 0, 2, {
            transform: { position: { x: 0.7, y: 0.3 }, scale: 0.4 },
            color: { contrast: 1.3, saturation: 1.4, temperature: 5000, vibrance: 0.25 },
            rotate: 12,
            crop: { left: 0.1, top: 0.05, right: 0, bottom: 0.1 },
            flip: { h: true, v: false },
            fade: { in: 0.3, out: 0.3 },
          }),
          clip("d", "/clip-0.mp4", 2, 4, {
            effects: [
              { type: "blur", params: { radius: 6 } },
              { type: "denoise", params: { strength: 5 } },
              { type: "sharpen", params: { sharpness: 1.2 } },
              { type: "grain", params: { grain: 20 } },
              { type: "vignette", params: { vignette: 0.4 } },
              { type: "clarity", params: { clarity: 0.4, dehaze: 0.2 } },
              { type: "motion", params: { frames: 3 } },
              { type: "chroma", params: { color: "#00FF00", similarity: 0.3, blend: 0.1 } },
            ],
            transform: { position: { x: 0.3, y: 0.7 }, scale: 0.5 },
            transition_in: { kind: "dip-to-black", duration: 0.4 },
          }),
        ],
      },
      {
        id: "blend",
        kind: "video",
        z: 2,
        clips: [
          clip("e", "/clip-1.mp4", 0.5, 3.5, {
            blend: "screen",
            opacity: 0.8,
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: [
                { t: 0, v: 0.3 },
                { t: 3, v: 0.6 },
              ],
            },
          }),
        ],
      },
      {
        id: "still",
        kind: "video",
        z: 3,
        clips: [
          {
            id: "f",
            kind: "image",
            media_ref: "/logo.png",
            timeline_in: 1,
            timeline_out: 4,
            transform: { position: { x: 0.85, y: 0.15 }, scale: 0.2 },
          },
        ],
      },
      {
        id: "words",
        kind: "text",
        z: 4,
        clips: [{ id: "t", kind: "text", text: "Hello", timeline_in: 0.5, timeline_out: 3 }],
      },
      {
        id: "music",
        kind: "audio",
        z: 5,
        clips: [
          {
            id: "g",
            kind: "audio",
            media_ref: "/song.m4a",
            source_in: 0,
            source_out: 4,
            timeline_in: 0,
            timeline_out: 4,
          },
        ],
      },
    ],
  } as Any as Timeline;
}

/** The graphics chip's route: the one whose one-pass commands are budgeted. */
const CHIP: ExportOptions = { mode: "fast", chip: "amd" };

describe("a command built under a memory ceiling", () => {
  it("gives the clip decoders of a one-pass export the graphics chip encodes what a share of the ceiling holds, never fewer than today's, and leaves every other input alone", () => {
    for (const count of [3, 5, 14, 16, 30]) {
      for (const [label, facts, frame] of [
        ["HD", HD, HD_BYTES],
        ["unknown", null, UNKNOWN_FRAME_BYTES],
      ] as const) {
        const timeline = cuts(count, facts);
        const today = buildRenderCommand(timeline, "/out.mp4", CHIP);
        for (const free of [1, 2, 4, 8, 16, 64]) {
          const ceiling = ceilingBytes(free * GIB);
          const built = buildRenderCommand(timeline, "/out.mp4", {
            ...CHIP,
            memoryCeiling: ceiling,
          });
          const name = `${count} ${label} clips, ${free} GiB free`;
          const now = inputs(built.args);
          const before = inputs(today.args);
          expect(
            now.map((entry) => entry.input),
            name,
          ).toEqual(before.map((entry) => entry.input));
          const clipThreads = now
            .filter((entry) => isClip(entry.input))
            .map((entry) => entry.threads);
          expect(new Set(clipThreads).size, `${name}: one count for every clip`).toBe(1);
          now.forEach((entry, index) => {
            if (!isClip(entry.input)) {
              // A still, a sound: the options they always had.
              expect(entry.threads, `${name} ${entry.input}`).toBe(before[index].threads);
              return;
            }
            expect(rank(entry.threads), `${name}: never fewer than today`).toBeGreaterThanOrEqual(
              rank(before[index].threads),
            );
            // Above today's count, what the clips hold together fits in the share.
            if (rank(entry.threads) > rank(before[index].threads) && entry.threads !== null)
              expect(count * entry.threads * frame * FRAMES_PER_THREAD, name).toBeLessThanOrEqual(
                ceiling * DECODER_SHARE,
              );
          });
          // Nothing but thread counts differs.
          expect(withoutThreads(built.args), name).toEqual(withoutThreads(today.args));
          expect(built.filterComplex, name).toBe(today.filterComplex);
        }
      }
    }
  });

  it("gives a 14-clip HD edit on the graphics chip twelve threads a clip on a PC with room, two on one with 2 GiB free, and today's one on one with almost none", () => {
    const timeline = cuts(14, HD);
    const clipThreads = (options: ExportOptions) =>
      inputs(buildRenderCommand(timeline, "/out.mp4", { ...CHIP, ...options }).args)
        .filter((entry) => isClip(entry.input))
        .map((entry) => entry.threads);
    expect(clipThreads({})).toEqual(Array(14).fill(1));
    expect(clipThreads({ memoryCeiling: ceilingBytes(32 * GIB) })).toEqual(Array(14).fill(12));
    expect(clipThreads({ memoryCeiling: ceilingBytes(2 * GIB) })).toEqual(Array(14).fill(2));
    expect(clipThreads({ memoryCeiling: ceilingBytes(0.2 * GIB) })).toEqual(Array(14).fill(1));
    // The rungs still cap it.
    expect(clipThreads({ memoryCeiling: ceilingBytes(32 * GIB), rung: 1 })).toEqual(
      Array(14).fill(2),
    );
    expect(clipThreads({ memoryCeiling: ceilingBytes(32 * GIB), rung: 2 })).toEqual(
      Array(14).fill(1),
    );
  });

  it("makes the gentler rungs real commands again, and a rebuild at a rung keeps the ceiling", () => {
    const plan = buildRenderCommand(cuts(14, HD), "/out.mp4", CHIP);
    // Today every clip of 13 or more decodes on one thread, so the chip's export has no gentler command.
    expect(ladderOf(plan)).toEqual([0]);
    const within = buildRenderCommand(cuts(14, HD), "/out.mp4", {
      ...CHIP,
      memoryCeiling: ceilingBytes(32 * GIB),
    });
    expect(ladderOf(within)).toEqual([0, 1, 2]);
    const gentle = rebuildAtRung(within, 1)!;
    expect(
      inputs(gentle.args)
        .filter((entry) => isClip(entry.input))
        .every((entry) => entry.threads === 2),
    ).toBe(true);
    const back = rebuildAtRung(gentle, 0)!;
    expect(back.args).toEqual(within.args);
  });

  it("leaves a look's frame window and the working of a project with one or two clips exactly as they were", () => {
    const ceiling = ceilingBytes(64 * GIB);
    for (const count of [1, 2]) {
      const timeline = cuts(count, HD);
      expect(
        buildRenderCommand(timeline, "/out.mp4", { ...CHIP, memoryCeiling: ceiling }).args,
      ).toEqual(buildRenderCommand(timeline, "/out.mp4", CHIP).args);
    }
    const many = cuts(14, HD);
    expect(
      buildRenderCommand(many, "/f.png", { ...CHIP, memoryCeiling: ceiling }, { frame: 40 }).args,
    ).toEqual(buildRenderCommand(many, "/f.png", CHIP, { frame: 40 }).args);
  });

  it("leaves every export x264 encodes, and every streamed export, exactly as it was: x264 and a streamed export's final pace them, not their decoders", () => {
    const ceiling = ceilingBytes(64 * GIB);
    const routes: ExportOptions[] = [{}, { mode: "quality" }, { mode: "fast", faster: true }];
    for (const timeline of [cuts(14, HD), cuts(3, UHD, { width: 3840, height: 2160, fps: 30 })])
      for (const rung of [0, 1, 2] as const) {
        // One pass on x264.
        for (const route of routes) {
          const options: ExportOptions = { engine: "file-sequence-v1", ...route, rung };
          const name = JSON.stringify(options);
          const today = buildRenderCommand(timeline, "/out.mp4", options);
          expect(today.steps, name).toBeUndefined();
          expect(
            buildRenderCommand(timeline, "/out.mp4", { ...options, memoryCeiling: ceiling }).args,
            name,
          ).toEqual(today.args);
        }
        // Streamed, whatever encodes the final: its parts, its final and its sound.
        for (const route of [...routes, CHIP]) {
          const options: ExportOptions = { engine: "partition-pipes-v1", ...route, rung };
          const name = JSON.stringify(options);
          const today = buildRenderCommand(timeline, "/out.mp4", options);
          const built = buildRenderCommand(timeline, "/out.mp4", {
            ...options,
            memoryCeiling: ceiling,
          });
          expect(today.steps!.length, name).toBeGreaterThan(0);
          expect(commands(built), name).toEqual(commands(today));
          expect(built.audio?.args, name).toEqual(today.audio?.args);
        }
      }
  });

  it("gives the chip's one pass of a picture above 1440p (the Automatic engine, art-daddy/backlog#474 fix 2) the budget over every clip it opens, each at its source's own size and depth, and keeps its frugal build today's streamed command", () => {
    const AUTO: ExportOptions = { engine: "auto", ...CHIP };
    const canvas = { width: 3840, height: 2160, fps: 30 };
    const TEN_BIT = { width: 3840, height: 2160, pixFmt: "yuv420p10le" };
    const ceiling = ceilingBytes(32 * GIB);
    const share = ceiling * DECODER_SHARE;
    const perClip: Record<string, number> = {};
    for (const count of [2, 4, 8])
      for (const [label, facts, frame] of [
        ["8-bit 4K", UHD, 3840 * 2160 * 1.5],
        ["10-bit 4K", TEN_BIT, 3840 * 2160 * 3],
        ["unknown", null, UNKNOWN_FRAME_BYTES],
      ] as const) {
        const name = `${count} ${label} clips`;
        // The cuts and their sound, without the still over the first clip (two pictures at once above 1080p keep the streamed engine).
        const all = cuts(count, facts, canvas);
        const timeline = {
          ...all,
          tracks: all.tracks.filter((track) => track.id !== "p"),
        } as Timeline;
        const today = buildRenderCommand(timeline, "/out.mp4", AUTO);
        expect(today.transport, `${name}: the chip's one pass`).toBeUndefined();
        expect(today.steps, name).toBeUndefined();
        expect(
          inputs(today.args)
            .filter((entry) => isClip(entry.input))
            .map((entry) => entry.threads),
          `${name}: today one thread a clip`,
        ).toEqual(Array(count).fill(1));
        const within = buildRenderCommand(timeline, "/out.mp4", {
          ...AUTO,
          memoryCeiling: ceiling,
        });
        expect(within.transport, name).toBeUndefined();
        const clips = inputs(within.args).filter((entry) => isClip(entry.input));
        expect(clips, `${name}: every clip an input of the one command`).toHaveLength(count);
        expect(new Set(clips.map((entry) => entry.threads)).size, `${name}: one count`).toBe(1);
        const threads = clips[0].threads;
        // Every clip the command opens is counted, at its own decoded frame: together they fit the share, and a thread more each would
        // not (or ffmpeg's own count, once sixteen each fit).
        if (threads === null)
          expect(count * FFMPEG_AUTO_THREADS * frame * FRAMES_PER_THREAD, name).toBeLessThanOrEqual(
            share,
          );
        else {
          expect(count * threads * frame * FRAMES_PER_THREAD, name).toBeLessThanOrEqual(share);
          expect(count * (threads + 1) * frame * FRAMES_PER_THREAD, name).toBeGreaterThan(share);
        }
        perClip[name] = rank(threads);
        // Only thread counts differ, and the graph keeps its one thread.
        expect(withoutThreads(within.args), name).toEqual(withoutThreads(today.args));
        expect(within.args[within.args.indexOf("-filter_complex_threads") + 1], name).toBe("1");
        // Its frugal build is today's streamed command whatever the ceiling, so the budget is a setting that spends extra memory.
        const lean = rebuildFrugal(within)!;
        expect(lean.transport, name).toBe("partition-pipes-v1");
        expect(lean, name).toEqual(
          buildRenderCommand(timeline, "/out.mp4", { ...AUTO, frugal: true }),
        );
        expect(spendsExtraMemory(within), name).toBe(true);
      }
    // More clips open at once, fewer threads each; a deeper source, fewer; and a PC with room gives 4K clips more than today's one.
    expect(perClip["8 8-bit 4K clips"]).toBeLessThan(perClip["2 8-bit 4K clips"]);
    expect(perClip["4 10-bit 4K clips"]).toBeLessThan(perClip["4 8-bit 4K clips"]);
    expect(perClip["4 8-bit 4K clips"]).toBeGreaterThan(1);
  });

  it("moves only thread counts, over every engine, encoder and rung", () => {
    const ceiling = ceilingBytes(6 * GIB);
    const routes: ExportOptions[] = [
      {},
      { mode: "fast", chip: "amd" },
      { mode: "fast", chip: "nvidia" },
      { faster: true },
    ];
    for (const engine of [undefined, "file-sequence-v1", "partition-pipes-v1", "auto"] as const)
      for (const route of routes)
        for (const rung of [0, 1, 2] as const)
          for (const timeline of [cuts(4, HD), cuts(20, null), cuts(40, HD), everyLayer()]) {
            const options: ExportOptions = { ...(engine ? { engine } : {}), ...route, rung };
            const today = buildRenderCommand(timeline, "/out.mp4", options);
            const built = buildRenderCommand(timeline, "/out.mp4", {
              ...options,
              memoryCeiling: ceiling,
            });
            const name = JSON.stringify(options);
            expect(commands(built).map(withoutThreads), name).toEqual(
              commands(today).map(withoutThreads),
            );
            expect(built.assFiles, name).toEqual(today.assFiles);
            expect(built.output, name).toEqual(today.output);
            expect(built.duration, name).toBe(today.duration);
            commands(built).forEach((args, index) => {
              const before = inputs(commands(today)[index]);
              inputs(args).forEach((entry, at) =>
                expect(rank(entry.threads), `${name}: ${entry.input}`).toBeGreaterThanOrEqual(
                  rank(before[at].threads),
                ),
              );
            });
          }
  });
});

// The retry (art-daddy/artdaddy#152): an export that stops at the memory cap with settings that spend extra memory for speed starts again once
// frugal, and an export whose such settings are known not to fit is built frugal at once. A frugal build is today's command byte for byte, so
// the budget's threads are one of those settings and never a frugal build's.
describe("a frugal build (ExportOptions `frugal`)", () => {
  it("is today's command under any ceiling, so an export the budget raised spends extra memory and a stop at the cap starts it again on today's command, never on the same one", () => {
    const routes: ExportOptions[] = [
      CHIP,
      { mode: "fast", chip: "nvidia" },
      { mode: "fast", chip: "intel" },
      {},
      { mode: "quality" },
    ];
    const timelines = [
      cuts(14, HD),
      cuts(5, HD),
      cuts(16, UHD, { width: 3840, height: 2160, fps: 30 }),
      cuts(14, null),
      everyLayer(),
    ];
    let raised = 0;
    for (const timeline of timelines)
      for (const route of routes)
        for (const rung of [0, 1, 2] as const)
          for (const free of [2, 8, 64]) {
            const options: ExportOptions = { ...route, rung };
            const ceiling = ceilingBytes(free * GIB);
            const name = `${JSON.stringify(options)}, ${free} GiB free`;
            const today = buildRenderCommand(timeline, "/out.mp4", options);
            const lean = buildRenderCommand(timeline, "/out.mp4", { ...options, frugal: true });
            const within = buildRenderCommand(timeline, "/out.mp4", {
              ...options,
              memoryCeiling: ceiling,
            });
            // Built frugal under the ceiling: today's frugal command, the whole plan.
            expect(
              buildRenderCommand(timeline, "/out.mp4", {
                ...options,
                memoryCeiling: ceiling,
                frugal: true,
              }),
              name,
            ).toEqual(lean);
            // The app's own frugal build of the export the budget built (its restart after a stop at the cap, exportRestart.ts the row
            // `extra_memory`; and its plan when the peak those threads reached does not fit, render.ts `planned`): the same.
            expect(rebuildFrugal(within), name).toEqual(lean);
            expect(spendsExtraMemory(lean), `${name}: a frugal plan spends nothing extra`).toBe(
              false,
            );
            const budgeted = JSON.stringify(commands(within)) !== JSON.stringify(commands(today));
            if (!budgeted) {
              expect(spendsExtraMemory(within), name).toBe(spendsExtraMemory(today));
              continue;
            }
            // A command the ceiling raised spends extra memory, so a stop at the cap starts it again frugal: on today's command, not itself.
            expect(spendsExtraMemory(within), name).toBe(true);
            expect(commands(lean), name).not.toEqual(commands(within));
            raised++;
          }
    expect(raised, "the budget raised some of these exports").toBeGreaterThan(0);
  });
});

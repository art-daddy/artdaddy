// Long exports in segments (art-daddy/backlog#474, phase 3), held to the promise on the DELIVERED file, through the real export door: the export
// tool, the queue, the app's job supervisor (the native test program: the app process's own step sequence, scratch and delivery) and the shipped
// ffmpeg.
//
// An Automatic export that today's streamed engine draws in more than one part, which the AMD chip encodes, is drawn part by part into segments
// the chip encodes, joined by copying, with today's one continuous sound (exportSegments.ts). The owner's choice of 10 Dec 2026 ("A: all long
// videos faster, tiny invisible difference") is what a person must get:
//   - today's frame count, every frame's time, today's length and today's sound, sample for sample;
//   - today's frames exactly, every one: each segment is cut on today's key frame grid (240 frames on AMD, keyframeGrid.ts) and keeps it, so
//     the chip's encode of a segment is today's encode of the same frames (art-daddy/backlog#831; the decision of 18 Dec 2026 on door
//     bar 8: the file must be today's, so the joins move onto the grid where every clip is read alike, render.ts `drawsAlike`, as this
//     project's are; elsewhere today's parts keep their cut, review of #236 round 2). The picture rule of 14 Nov 2026 (a VMAF of 98 or more on
//     average with no frame below 95 against today's file, from the first join on, the whole file's numbers beside them,
//     src/test/pictureRule.ts) is measured and held beside it;
//   - every export the rule leaves alone: today's job, command for command, and today's file: byte for byte, or every encoded packet of its
//     picture and sound with its times where ffmpeg interleaves the same packets in another order (it can, run to run, at 2 frames a second).
// Each project is built once and exported twice through the door on Automatic: as it is, and with the rule switched off, which is today's
// export (render.ts keeps the streamed plan, byte for byte, wherever the rule says no).
//   - On any machine (CI has no chip): every chip encode of both jobs is swapped for a lossless one, so each file decodes to exactly the frames
//     handed to the encoder: every frame, their count and times, the length and the sound must be today's.
//   - Where this PC's AMD chip encodes (the lab PC): the chip's own two files, held to the promise above.
// And a long export whose real files are bigger than the room counted for them (art-daddy/backlog#604): held to less room than they need, it
// starts again once by itself in one piece and delivers the whole video (the last describe below).
// A long export the processor's x264 encodes, on a PC of 16 logical processors or more, is drawn in segments too, two side by side, each
// encoded by x264 as today's final encodes (art-daddy/backlog#606). x264 runs on every machine, so its files are compared on every machine:
// the frames handed to it (each job run again with its x264 lossless) must be today's, and the file a person gets must play from start to end
// with today's frames, times, length and sound, and be as faithful to those frames as today's file is (the owner's rule of 11 Dec 2026 for
// joins, question s2 of art-daddy/artdaddy#170): x264 encodes a segment's last frames without the ones after them, so its frames differ from
// today's before the first join too.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/segments.smoke.e2e.ts
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import { kindOf } from "../media/formats";
import { FakeJobs } from "../test/fakeJobs";
import { EXPORT_TOLERANCE, difference, pool, within } from "../test/frameParity";
import { PICTURE_RULE } from "../test/pictureRule";
import type { ClientToolContext } from "../tools/context";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  probe,
  resetE2EDocuments,
  runNativeRenderSequence,
} from "../tools/__e2e";
import { ensureTimeline, replaceTimeline } from "./engine";
import { chipVideoArgs, type ChipMaker } from "./exportEncoder";
import { exportTool } from "./exportItems";
import {
  cancelExport,
  failedAgainWords,
  localDeliveryPort,
  restartDecisions,
  retryExport,
  whenExportEnds,
  whenExportsSettle,
} from "./exportQueue";
import { NATIVE_SCRATCH_PAYLOAD_BYTES, SEGMENTS_AT_ONCE } from "./exportSegments";
import type { Timeline } from "./model";
import { limitThatFired, outputCapReached } from "./nativeDiagnostics";
import { setCanvasTool } from "./ops";
import { addClipsTool, addTextClipsTool } from "./placement";
import { setTransitionTool } from "./props";

type Rec = Record<string, unknown>;

// The app finds the brand assets and the fonts in its resource folder; so does the test, so every export carries the watermark and the end card
// a person's does (the end card is drawn by the last segment only, the watermark by every one).
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

// The chip's lookup answers that the maker under test passed its test: AMD (the one maker segments are measured on), or another maker for the
// shape that must keep today's path. Whether the chip really encodes here decides only which files are compared (REAL below).
const chipState = vi.hoisted(() => ({ maker: "amd" as ChipMaker }));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: string) => ({
      chip: {
        maker: chipState.maker,
        adapter: { maker: chipState.maker, device: "smoke", driver: "0" },
        sizeClass,
        ok: true as const,
        result: "passed" as const,
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    })),
  };
});

// Today's export of a project: the rule answers "switched off" (the answer the export's door gives when the server switches segments off), so the
// planner keeps today's streamed plan. Everything else is the real code. What the rule answered is kept, so each shape can say which of its
// answers it stands for.
const rule = vi.hoisted(() => ({ off: false, answers: [] as (string | null)[] }));
vi.mock("./exportSegments", async (importOriginal) => {
  const real = await importOriginal<typeof import("./exportSegments")>();
  return {
    ...real,
    segmentRefusal: (facts: Parameters<typeof real.segmentRefusal>[0]) => {
      const answer = rule.off ? ("switched_off" as const) : real.segmentRefusal(facts);
      rule.answers.push(answer);
      return answer;
    },
  };
});

// A busy PC (the whole smoke suite at once) can take longer over one ffprobe than the export's read deadlines allow: the export then takes
// its fallback, and the two exports of one project differ. The deadlines are render.probeDeadline.test.ts's; here a read gets ten times as long.
vi.mock("./exportReads", async (importOriginal) => {
  const real = await importOriginal<typeof import("./exportReads")>();
  return {
    ...real,
    readDeadline: (ms = real.READ_DEADLINE_MS) => real.readDeadline(ms * 10),
    readWithin: <T>(
      ms: number,
      cancel: AbortSignal | undefined,
      read: (signal: AbortSignal) => Promise<T>,
      stopped: T,
    ) => real.readWithin(ms * 10, cancel, read, stopped),
  };
});

const ROOT = joinPath(os.tmpdir(), `artdaddy-segments-door-${Date.now()}`);
const OUT = path.resolve(process.env.ARTDADDY_QA_SEGMENTS_DOOR_OUT || "reports/qa/segments-door");

/** The picture rule of 14 Nov 2026 for a change that is not the same pixels (src/test/pictureRule.ts): against today's file, VMAF on average
 *  and at its lowest frame, over the frames from the first join on. */
const BAR = { mean: PICTURE_RULE.vmafMean, min: PICTURE_RULE.vmafMin };

/** The chip's key frame grid in its transcoding usage: an IDR every 240 frames from a file's first (keyframeGrid.ts). */
const GRID = 240;

/** Whether this PC's AMD chip encodes with the app's own arguments. ARTDADDY_QA_NO_CHIP=1 runs the test as a PC without one does (CI). */
async function amdEncodes(): Promise<boolean> {
  await fsp.mkdir(ROOT, { recursive: true });
  if (process.env.ARTDADDY_QA_NO_CHIP === "1") return false;
  const chip = chipVideoArgs("amd", "medium");
  const out = joinPath(ROOT, "works-amd.mp4");
  const r = await nodeRunner.run("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
    "-c:v", chip.codec, "-pix_fmt", chip.pixFmt, ...chip.rate, out,
  ]); // prettier-ignore
  await fsp.rm(out, { force: true });
  return r.code === 0;
}
const REAL = await amdEncodes();

/** Whether this ffmpeg has libvmaf (the shipped Windows and Linux builds list it). Where it has not, how faithful an x264 file is to the frames
 *  handed to it is read from PSNR alone, and the entry says so. */
async function vmafHere(): Promise<boolean> {
  const r = await nodeRunner.run("ffmpeg", ["-hide_banner", "-filters"]);
  return r.code === 0 && /\slibvmaf\s/.test(r.stdout);
}
const VMAF = await vmafHere();

const manifest: Rec[] = [];

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(OUT, { recursive: true });
});
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto" });
  chipState.maker = "amd";
  rule.off = false;
  await resetE2EDocuments();
  await fsp.writeFile(
    path.join(OUT, "manifest.json"),
    JSON.stringify({ chip: REAL ? "amd" : null, bar: BAR, projects: manifest }, null, 2),
  );
  // ARTDADDY_QA_SEGMENTS_KEEP=1 keeps every file the test made (sources, delivered and lossless files) for a look after the run.
  if (process.env.ARTDADDY_QA_SEGMENTS_KEEP !== "1")
    await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  else console.log(`[segments door] files kept in ${ROOT}`);
});

// ---- Sources -----------------------------------------------------------------------------------------------------------------------------

const sources: Record<string, string> = {};

/** A moving pattern with grain and a tone, 640x360 at `fps`, made once per rate. Tagged in full as a camera's file is (BT.709, standard range):
 *  the watermark and the end card are converted with what the picture's tags say, and the joins move onto the grid only where every clip's
 *  colour is known for certain (render.ts `drawsAlike`); the encoder's own options alone leave the primaries and the transfer out of what the
 *  export's load reads. */
async function pattern(fps: number, seconds: number): Promise<string> {
  const key = `pattern-${fps}-${seconds}`;
  if (sources[key]) return sources[key];
  const file = joinPath(ROOT, `${key}.mp4`);
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=640x360:r=${fps}:d=${seconds},noise=alls=6:allf=t`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-g", String(fps),
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-b:a", "128k", "-shortest", file,
  ]); // prettier-ignore
  return (sources[key] = file);
}

/** Music under the cuts: two tones that rise over its length, so every stretch of the mix is its own. */
async function music(seconds: number): Promise<string> {
  const key = `music-${seconds}`;
  if (sources[key]) return sources[key];
  const file = joinPath(ROOT, `${key}.m4a`);
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `aevalsrc=0.3*sin(2*PI*(200+3*t)*t)|0.3*sin(2*PI*(260+2*t)*t):s=48000:d=${seconds}`,
    "-c:a", "aac", "-b:a", "128k", file,
  ]); // prettier-ignore
  return (sources[key] = file);
}

/** How a source's frames are stored and tagged: full range (a screen recording, some phones), and 10-bit HDR (BT.2020 with the PQ curve). */
const LOOKS = {
  "bt709-pc": {
    pixFmt: "yuv420p",
    scale: "out_color_matrix=bt709:out_range=pc",
    params: "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=pc",
    extra: [] as string[],
  },
  hdr10: {
    pixFmt: "yuv420p10le",
    scale: "out_color_matrix=bt2020:out_range=tv",
    params: "color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
    extra: ["-profile:v", "high10"],
  },
};
type Look = keyof typeof LOOKS;

/** `seconds` of a moving 4K pattern at one frame a second in one look. */
async function looked(look: Look, seconds: number): Promise<string> {
  const key = `look-${look}-${seconds}`;
  if (sources[key]) return sources[key];
  const l = LOOKS[look];
  const file = joinPath(ROOT, `${key}.mp4`);
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=3840x2160:r=1:d=${seconds}`,
    "-vf", `scale=${l.scale},format=${l.pixFmt},setparams=${l.params}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", l.pixFmt, ...l.extra, file,
  ]); // prettier-ignore
  return (sources[key] = file);
}

// ---- Projects ----------------------------------------------------------------------------------------------------------------------------

interface Project {
  name: string;
  canvas: { width: number; height: number; fps: number };
  /** Builds the timeline; returns the export tool's arguments. */
  build: (ctx: ClientToolContext) => Promise<Rec>;
  /** Fast (the chip) or Quality (the processor's x264). */
  mode: "fast" | "quality";
  /** The maker the chip's lookup answers with. */
  maker: ChipMaker;
  /** What the rule answers on Automatic: null (segments) or why it keeps today's path (exportSegments.ts `SegmentRefusal`). */
  answer: string | null;
  /** The logical processors the PC reports (navigator.hardwareConcurrency, which the export's door reads), for a case x264 decides on: Node
   *  reports none before version 21, and its own count from it. */
  processors?: number;
}

async function place(ctx: ClientToolContext, entries: Rec[]): Promise<Rec[]> {
  const placed = (await addClipsTool({ entries }, ctx)) as Rec;
  expect(placed.ok, JSON.stringify(placed).slice(0, 400)).toBe(true);
  return (placed.created as Rec[]) ?? [];
}

/** The research's L10 in small: hard cuts of `each` frames of one moving pattern, each with its own sound, and music under them (so more
 *  sources than one command takes, and the streamed engine draws it), `frames` long at `fps` on a 640x360 canvas. A cut lands on the join:
 *  the middle frame, where the streamed engine's first part ends when it halves the window (render.ts `segmentedRenderPlan`: a part is at most
 *  60 s and 32 clips), or, for an export the rule draws in segments on the chip, the frame of the key frame grid nearest it, where the first
 *  segment ends (`segmentedOnTheSameBudget`; x264's segments are cut where today's parts are); a crossfade centred on that cut and a title
 *  over it cross the join. */
function cuts(
  name: string,
  fps: number,
  frames: number,
  each: number,
  args: Rec = {},
  more: Partial<Pick<Project, "mode" | "maker" | "answer" | "processors">> & {
    /** Where the project's footage goes, a copy of the shared pattern, for a test that changes or removes it. */
    footage?: string;
  } = {},
): Project {
  return {
    name,
    canvas: { width: 640, height: 360, fps },
    mode: more.mode ?? "fast",
    maker: more.maker ?? "amd",
    answer: more.answer ?? null,
    processors: more.processors,
    build: async (ctx) => {
      const seconds = Math.ceil(frames / fps) + 8;
      let source = await pattern(fps, seconds);
      if (more.footage) {
        await fsp.copyFile(source, more.footage);
        source = more.footage;
      }
      const clip = await libRef(ctx, source, "video");
      const song = await libRef(ctx, await music(seconds), "audio");
      const middle = Math.floor(frames / 2);
      const onGrid = (more.answer ?? null) === null && (more.mode ?? "fast") === "fast";
      const join = onGrid ? Math.ceil(middle / GRID - 0.5) * GRID : middle;
      const starts: number[] = [];
      for (let at = join - each; at > 0; at -= each) starts.unshift(at);
      starts.unshift(0);
      for (let at = join; at < frames; at += each) starts.push(at);
      const created = await place(
        ctx,
        starts.map((at, index) => {
          const span = (starts[index + 1] ?? frames) - at;
          // At least two seconds of the source before and four after every cut, for the crossfade's handles.
          const from = (2 * fps + ((index * 37) % ((seconds - 6) * fps - span))) / fps;
          return {
            media_ref: clip,
            timeline_in: at,
            source_span: [from, from + span / fps],
            with_audio: true,
          };
        }),
      );
      await place(ctx, [{ media_ref: song, timeline_in: 0, source_span: [0, frames / fps] }]);
      const videos = created.filter((clip) => clip.kind === "video");
      const atJoin = videos[starts.indexOf(join)];
      expect(atJoin?.clip_id, "the clip that starts on the join").toBeTruthy();
      const faded = (await setTransitionTool(
        {
          clip_id: atJoin.clip_id,
          transition_in: { kind: "crossfade", duration: Math.min(16, each) },
        },
        ctx,
      )) as Rec;
      expect(faded.ok, JSON.stringify(faded).slice(0, 400)).toBe(true);
      const titled = (await addTextClipsTool(
        {
          entries: [
            {
              content: "ACROSS THE JOIN",
              timeline_in: join - 15,
              timeline_out: join + 15,
              style: { preset: "headline" },
            },
          ],
        },
        ctx,
      )) as Rec;
      expect(titled.ok, JSON.stringify(titled).slice(0, 400)).toBe(true);
      return args;
    },
  };
}

/** Two clips across the streamed engine's part's end, full range then 10-bit HDR, at one frame a second on a 4K canvas, delivered at 480p: the
 *  shape whose one command over every source drew other pictures (31 of 62 frames, review of art-daddy/artdaddy#154). At one frame a second it
 *  is a slideshow (under exportSegments.ts `SEGMENT_MIN_FPS`), which the owner's choice of 11 Dec 2026 keeps on today's path: its job and its
 *  file must be today's. */
const looks: Project = {
  name: "4k-1fps-full-range-then-hdr-to-480p",
  canvas: { width: 3840, height: 2160, fps: 1 },
  mode: "fast",
  maker: "amd",
  answer: "slideshow",
  build: async (ctx) => {
    const a = await libRef(ctx, await looked("bt709-pc", 31), "video");
    const b = await libRef(ctx, await looked("hdr10", 31), "video");
    await place(ctx, [
      { media_ref: a, timeline_in: 0, source_span: [0, 31], with_audio: false },
      { media_ref: b, timeline_in: 31, source_span: [0, 31], with_audio: false },
    ]);
    return { resolution: "480p" };
  },
};

/** Drawn in segments: 42 cuts at 30 frames a second, 1,833 frames. Today's two parts are of 916 and 917 frames (the first one's length in
 *  seconds, 30.5333..., does not end, so the second part's times rest on how the list writes it); the segments are cut on the grid, of 960
 *  and 873 frames. */
const segmented = (name: string, footage?: string) => cuts(name, 30, 1833, 45, {}, { footage });
const SEGMENTED: Project[] = [segmented("cuts-30fps-1833-frames")];

/** Drawn in segments by the processor's x264 (Quality) on a PC of 16 logical processors (art-daddy/backlog#606): 42 cuts at 4 frames a second
 *  (exportSegments.ts `SEGMENT_MIN_FPS`, the lowest rate drawn in segments), 242 frames (60.5 s, the fewest frames past a minute cut evenly in
 *  two: segments of 121 frames). */
const SEGMENTED_X264: Project[] = [
  cuts("cuts-4fps-242-frames-on-x264", 4, 242, 6, {}, { mode: "quality", processors: 16 }),
];

/** Left on today's path by the rule (exportSegments.ts `segmentRefusal`): cut exports like the first, at 2 frames a second (the fewest frames
 *  that still make two parts), each for a reason the rule reads before the slideshow's: 61.5 s delivered at another frame rate, encoded by the
 *  processor (Quality) on a PC of fewer than 16 logical processors (8: a Mac's or a Linux PC's web view reports at most 8), encoded by another
 *  maker's chip (NVIDIA: not measured); and 59 s, in one part (30 cuts), or in two parts for its 60 cuts' readers but no longer than a part
 *  (short). And the 4K looks, a slideshow. */
const TODAYS: Project[] = [
  cuts("cuts-2fps-at-1fps", 2, 123, 3, { fps: 1 }, { answer: "frame_rate" }),
  cuts(
    "cuts-2fps-on-x264",
    2,
    123,
    3,
    {},
    { mode: "quality", processors: 8, answer: "processors" },
  ),
  cuts("cuts-2fps-nvidia", 2, 123, 3, {}, { maker: "nvidia", answer: "maker" }),
  cuts("cuts-2fps-59s-one-part", 2, 118, 4, {}, { answer: "one_part" }),
  cuts("cuts-2fps-59s-two-parts", 2, 118, 2, {}, { answer: "short" }),
  looks,
];

// ---- The door ----------------------------------------------------------------------------------------------------------------------------

/** Every command of a job in order: its first (`args`), then its `steps`. */
function commands(spec: JobSpec): string[][] {
  return [spec.args, ...(spec.steps ?? [])];
}

const tokens = (args: readonly string[], seq: readonly string[], from = 0): number => {
  for (let i = from; i + seq.length <= args.length; i++)
    if (seq.every((token, offset) => args[i + offset] === token)) return i;
  return -1;
};

/** The same job with every encode that makes the delivered picture swapped for a lossless one, its file written to `file`: what it decodes to
 *  is what was handed to the encoder. For Fast, the chip's encodes; for Quality, x264's at the export's quality (a producer's intermediate,
 *  lossless already, has no quality to swap), on the same threads. */
function lossless(spec: JobSpec, project: Pick<Project, "maker" | "mode">, file: string): JobSpec {
  const copy = structuredClone(spec);
  const chip = chipVideoArgs(project.maker, "medium");
  const swap = (args: string[]): string[] => {
    const at = args.lastIndexOf("-c:v");
    if (at < 0) return args;
    const out = [...args];
    if (project.mode === "quality") {
      if (out[at + 1] !== "libx264") return args;
      // The export's quality where it names one; an export at x264's own default (no quality asked for) names none.
      const crf = out.indexOf("-crf", at);
      if (crf >= 0) out.splice(crf, 2, "-qp", "0");
      else out.splice(at + 2, 0, "-qp", "0");
      const preset = out.indexOf("-preset", at);
      if (preset >= 0) out[preset + 1] = "ultrafast";
      else out.splice(at + 2, 0, "-preset", "ultrafast");
      return out;
    }
    if (args[at + 1] !== chip.codec) return args;
    const rate = tokens(out, chip.rate, at);
    expect(rate, "the chip's own rate control").toBeGreaterThan(at);
    out.splice(rate, chip.rate.length, "-preset", "ultrafast", "-qp", "0");
    out[at + 1] = "libx264";
    // A segment's forced key frames are IDRs by AMF's `forced_idr` (keyframeGrid.ts), x264's `forced-idr`: an ffmpeg with no encoder that
    // takes `forced_idr` refuses the command.
    const idr = tokens(out, ["-forced_idr", "1"], at);
    if (idr >= 0) out[idr] = "-forced-idr";
    return out;
  };
  copy.args = swap(copy.args);
  if (copy.steps) copy.steps = copy.steps.map(swap);
  const last = copy.steps?.length ? copy.steps[copy.steps.length - 1] : copy.args;
  last[last.length - 1] = file;
  return copy;
}

async function run(spec: JobSpec): Promise<{ code: number | null; stderr: string }> {
  if (!spec.steps?.length)
    return nodeRunner.run("ffmpeg", spec.args, undefined, spec.cwd ?? undefined);
  return runNativeRenderSequence(spec);
}

/** Where a job's file landed: its own path, or the native program's name for a delivery beside it. */
function landed(file: string): string | null {
  return (
    [file, path.join(path.dirname(file), "native-sequence-delivered.mkv")].find((f) =>
      existsSync(f),
    ) ?? null
  );
}

/** The text files the page staged for the job (the filter graphs, the list of parts or segments), as the app process starts it. */
async function stagedFiles(cwd: string | null | undefined): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  if (!cwd) return files;
  for (const entry of await fsp.readdir(cwd, { withFileTypes: true }))
    if (entry.isFile() && !entry.name.endsWith(".json"))
      files[entry.name] = await fsp.readFile(joinPath(cwd, entry.name), "utf8");
  return files;
}

interface Exported {
  label: string;
  spec: JobSpec;
  staged: Record<string, string>;
  /** What the rule answered for this export (null: segments; undefined: the rule was never asked, the export not streamed). */
  answer: string | null | undefined;
  /** The delivered file as the app made it: the chip's own encode where this PC's AMD chip works (the processor's for Quality), else the
   *  lossless stand-in. */
  delivered: string;
  /** The file of the same job with every encode that makes the picture swapped for a lossless one (`lossless`): the frames handed to the
   *  encoder. */
  frames: string | null;
}

/** One export of the project open in `ctx` through the door, on Automatic, with the rule as it is or switched off (`today`). */
async function exportAs(
  project: Project,
  ctx: ClientToolContext,
  args: Rec,
  today: boolean,
  framesOnly = false,
): Promise<Exported> {
  const label = `${project.name}-${today ? "today" : "automatic"}`;
  // A folder of this export's own: two tests export the same project, and the native program will not write over a file.
  const framesDir = await fsp.mkdtemp(joinPath(ROOT, `${label}-frames-`));
  const framesFile = joinPath(framesDir, "lossless.mp4");
  const chipEncodes = project.mode === "fast";
  // The chip encodes here, or x264 does (on every PC): its own file is delivered, and the lossless job runs beside it. The chip does not (CI,
  // another maker): the lossless job's file is delivered and is the one compared, so each export runs one job, not two.
  const chipHere = chipEncodes && REAL && project.maker === "amd" && !framesOnly;
  const got: {
    spec?: JobSpec;
    staged?: Record<string, string>;
    lossless?: { code: number | null; stderr: string };
  } = {};
  const jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(ctx.store);
  jobs.onStart = async (spec) => {
    try {
      got.spec = structuredClone(spec);
      got.staged = await stagedFiles(spec.cwd);
      const stage = commands(spec).at(-1)!.at(-1)!;
      let made: { code: number | null; stderr: string };
      if (chipEncodes && !chipHere) made = got.lossless = await run(lossless(spec, project, stage));
      else {
        got.lossless = await run(lossless(spec, project, framesFile));
        made = await run(spec);
      }
      jobs.exit(spec.id, made.code, made.stderr.slice(-1500));
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  chipState.maker = project.maker;
  rule.off = today;
  rule.answers = [];
  // An empty export history: both exports are planned as a first export is, whatever the first one recorded.
  useExportJob.setState({ engine: "auto", calibrations: [] });
  if (project.processors !== undefined)
    vi.stubGlobal("navigator", { hardwareConcurrency: project.processors });
  try {
    const res = (await exportTool(
      { name: label, ...args },
      { ...ctx, exportMode: project.mode },
    )) as Rec;
    expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
    const ended = await whenExportEnds(String(res.job_id));
    expect(ended?.state, JSON.stringify(ended).slice(0, 800)).toBe("done");
  } finally {
    rule.off = false;
    vi.unstubAllGlobals();
  }
  expect(got.lossless?.code, got.lossless?.stderr.slice(-1500)).toBe(0);
  const delivered = await ctx.store.exportPath(`${label}.mp4`);
  expect(existsSync(delivered), `${label}: the delivered file`).toBe(true);
  return {
    label,
    spec: got.spec!,
    staged: got.staged ?? {},
    answer: rule.answers.at(-1),
    delivered,
    frames: chipEncodes && !chipHere ? delivered : landed(framesFile),
  };
}

/** The project built in `dir`, a folder of its own: its context and the export tool's arguments. */
async function builtIn(project: Project, dir: string) {
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  chipState.maker = project.maker;
  expect(((await setCanvasTool(project.canvas, ctx)) as Rec).ok).toBe(true);
  return { ctx, args: await project.build(ctx) };
}

/** The project built once in a folder of its own, then exported on Automatic as it is and as today's export. */
async function bothWays(
  project: Project,
): Promise<{ automatic: Exported; today: Exported; dir: string }> {
  const dir = joinPath(ROOT, project.name);
  const { ctx, args } = await builtIn(project, dir);
  const automatic = await exportAs(project, ctx, args, false);
  const today = await exportAs(project, ctx, args, true);
  return { automatic, today, dir };
}

// ---- What a file is ----------------------------------------------------------------------------------------------------------------------

/** Every decoded frame's checksum of one stream of `file` (`v` or `a`). */
async function checksums(file: string, stream: "v" | "a"): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v", "error", "-threads", "0", "-i", file, "-map", `0:${stream}:0`, "-f", "framemd5", "-",
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));

/** A time of a stream as an exact fraction of a second, whatever the stream's time base. */
function exact(value: unknown, base: readonly [bigint, bigint]): string {
  if ((typeof value !== "number" && typeof value !== "string") || String(value) === "N/A")
    return "none";
  const n = BigInt(String(value)) * base[0];
  const g = gcd(n, base[1]) || 1n;
  return `${n / g}/${base[1] / g}`;
}

interface Timing {
  /** Every packet's presentation time and length, exact, in order. */
  times: string[];
  lengths: string[];
  /** Whether each packet is a key frame. */
  keys: boolean[];
  /** The stream's length, exact. */
  duration: string;
  /** The sound's samples a second (0 for a picture). */
  rate: number;
}

/** The packets of one stream of `file`, read by ffprobe: when each one is shown and for how long, exactly. */
async function timing(file: string, stream: "v" | "a"): Promise<Timing> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-select_streams", `${stream}:0`,
    "-show_entries", "stream=time_base,duration_ts,sample_rate:packet=pts,duration,flags", "-of", "json", file,
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  const read = JSON.parse(r.stdout) as {
    streams?: { time_base?: string; duration_ts?: number; sample_rate?: string }[];
    packets?: { pts?: number; duration?: number; flags?: string }[];
  };
  const [num, den] = String(read.streams?.[0]?.time_base ?? "0/1").split("/");
  const base = [BigInt(num), BigInt(den)] as const;
  // In presentation order: a stream with B-frames stores its packets in another order than it shows them.
  const packets = [...(read.packets ?? [])].sort((a, b) => Number(a.pts ?? 0) - Number(b.pts ?? 0));
  return {
    times: packets.map((p) => exact(p.pts, base)),
    lengths: packets.map((p) => exact(p.duration, base)),
    keys: packets.map((p) => String(p.flags ?? "").includes("K")),
    duration: exact(read.streams?.[0]?.duration_ts, base),
    rate: Number(read.streams?.[0]?.sample_rate ?? 0),
  };
}

/** Two streams' packet times (`timing`): how many differ, and the most any one differs by, in samples of `rate`. Today's streamed
 *  transport stamps a sound packet one sample early or late from run to run of one command (the one-part shape below, inv2 of
 *  art-daddy/backlog#474: packet 1,525 of 2,884 at 32.53 s, its bytes identical); the samples themselves are compared exactly. */
function moved(a: string[], b: string[], rate: number): { differ: number; samples: number } {
  const seconds = (time: string | undefined): number => {
    const [n, d] = String(time ?? "none").split("/");
    return d === undefined ? Number.NaN : Number(n) / Number(d);
  };
  let differ = Math.abs(a.length - b.length);
  let samples = differ ? Number.POSITIVE_INFINITY : 0;
  a.forEach((time, index) => {
    if (time === b[index]) return;
    differ += 1;
    const apart = Math.abs(seconds(time) - seconds(b[index])) * rate;
    samples = Math.max(samples, Number.isNaN(apart) ? Number.POSITIVE_INFINITY : apart);
  });
  return { differ, samples: Math.round(samples * 1e6) / 1e6 };
}

/** The container's length as ffprobe reads it. */
async function length(file: string): Promise<string> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file,
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout.trim();
}

async function sha256(file: string): Promise<string> {
  return createHash("sha256")
    .update(await fsp.readFile(file))
    .digest("hex");
}

/** Two files that must be the same file: their SHA-256s, and when those differ, what else does: every encoded packet of the picture (its
 *  bytes and times, `-c copy`) and of the sound (its bytes, and how far its times moved), every decoded frame and sample, the length and the
 *  size. Two runs of one command of today's streamed transport can differ in two ways, both seen at 2 frames a second (inv1 and inv2 of
 *  art-daddy/backlog#474): ffmpeg interleaves the same packets in another order (8 to 80 bytes of the file elsewhere), and it stamps one
 *  sound packet one sample early or late (24 bytes of the file's time table); the packets are what the export made. */
async function sameFile(a: string, b: string): Promise<Rec> {
  const sums = [await sha256(a), await sha256(b)];
  if (sums[0] === sums[1]) return { bytes: true, sha256: sums[0] };
  const audible = (await probe(a)).hasAudio && (await probe(b)).hasAudio;
  const same = async (read: (file: string) => Promise<unknown>): Promise<boolean> =>
    JSON.stringify(await read(a)) === JSON.stringify(await read(b));
  const stored = (line: string): string => line.split(",").slice(4).join(",").trim();
  let soundStamps: Rec | null = null;
  if (audible) {
    const [ta, tb] = [await timing(a, "a"), await timing(b, "a")];
    soundStamps = { ...moved(ta.times, tb.times, ta.rate), rate: [ta.rate, tb.rate] };
  }
  return {
    bytes: false,
    sha256: sums,
    size: [(await fsp.stat(a)).size, (await fsp.stat(b)).size],
    videoPackets: await same((file) => packetSums(file, "v")),
    soundPackets: audible
      ? await same(async (file) => (await packetSums(file, "a")).map(stored))
      : null,
    soundStamps,
    frames: await same((file) => checksums(file, "v")),
    sound: audible ? await same((file) => checksums(file, "a")) : null,
    length: await same(length),
  };
}

/** Every encoded packet of one stream of `file`: its times, size and checksum, as stored (nothing decoded). */
async function packetSums(file: string, stream: "v" | "a"): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v", "error", "-i", file, "-map", `0:${stream}:0`, "-c", "copy", "-f", "framemd5", "-",
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout.split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
}

/** Every frame of `test` scored against `ref` by ffmpeg's VMAF (libvmaf, model 0.6.1), with PSNR (Y) and SSIM beside it. */
async function scores(
  test: string,
  ref: string,
  dir: string,
): Promise<{ vmaf: number[]; psnr: number[]; ssim: number[] }> {
  const log = "vmaf.json";
  const r = await nodeRunner.run(
    "ffmpeg",
    [
      "-v", "error", "-i", test, "-i", ref, "-lavfi",
      "[0:v]setpts=PTS-STARTPTS,format=yuv420p[t];[1:v]setpts=PTS-STARTPTS,format=yuv420p[r];" +
        `[t][r]libvmaf=model=version=vmaf_v0.6.1:log_fmt=json:log_path=${log}:n_threads=4:feature=name=psnr|name=float_ssim`,
      "-f", "null", "-",
    ], // prettier-ignore
    undefined,
    dir,
  );
  expect(r.code, r.stderr.slice(-800)).toBe(0);
  const read = JSON.parse(await fsp.readFile(joinPath(dir, log), "utf8")) as {
    frames: { metrics: Record<string, number> }[];
  };
  return {
    vmaf: read.frames.map((f) => f.metrics.vmaf),
    psnr: read.frames.map((f) => f.metrics.psnr_y),
    ssim: read.frames.map((f) => f.metrics.float_ssim),
  };
}

const mean = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
const round = (value: number, places = 3): number => Number(value.toFixed(places));

/** What ffmpeg reports decoding every stream of `file`, from its first packet to its last: "" when it plays through (it stops at the first
 *  error it meets, and says so). */
async function plays(file: string): Promise<string> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v", "error", "-xerror", "-i", file, "-map", "0", "-f", "null", "-",
  ]); // prettier-ignore
  return r.code === 0 ? r.stderr.trim() : `exit ${r.code}: ${r.stderr.trim().slice(-600)}`;
}

interface Planes {
  /** Each frame's PSNR of its luma (y) and its two colour planes (u, v), in dB. */
  frames: { y: number; u: number; v: number }[];
  /** Each plane's over the whole file, from its mean squared error over every frame (as ffmpeg's own summary reads it). */
  whole: { y: number; u: number; v: number };
}

/** Every frame of `test` against `truth`, plane by plane, by ffmpeg's own psnr filter (in every build); its log is kept in `dir`. */
async function planes(test: string, truth: string, dir: string): Promise<Planes> {
  await fsp.mkdir(dir, { recursive: true });
  const log = "psnr.log";
  const r = await nodeRunner.run(
    "ffmpeg",
    [
      "-v", "error", "-i", test, "-i", truth, "-lavfi",
      "[0:v]setpts=PTS-STARTPTS,format=yuv420p[t];[1:v]setpts=PTS-STARTPTS,format=yuv420p[r];" +
        `[t][r]psnr=stats_file=${log}`,
      "-f", "null", "-",
    ], // prettier-ignore
    undefined,
    dir,
  );
  expect(r.code, r.stderr.slice(-800)).toBe(0);
  const field = (line: string, name: string): number =>
    Number(new RegExp(`(?:^|\\s)${name}:(\\S+)`).exec(line)?.[1]);
  const errors = (await fsp.readFile(joinPath(dir, log), "utf8"))
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => ({ y: field(line, "mse_y"), u: field(line, "mse_u"), v: field(line, "mse_v") }));
  const db = (error: number): number =>
    error > 0 ? 10 * Math.log10((255 * 255) / error) : Number.POSITIVE_INFINITY;
  return {
    frames: errors.map((e) => ({ y: db(e.y), u: db(e.u), v: db(e.v) })),
    whole: {
      y: db(mean(errors.map((e) => e.y))),
      u: db(mean(errors.map((e) => e.u))),
      v: db(mean(errors.map((e) => e.v))),
    },
  };
}

/** The frames each listed file holds, in order, read from the list the job's last command reads (`segments.ffconcat`: each one's exact length,
 *  its frames over the rate): today's parts, or the segments. */
function listedFrames(staged: Record<string, string>, fps: number): number[] {
  const list = staged["segments.ffconcat"] ?? "";
  return [...list.matchAll(/^duration ([\d.]+)\r?$/gm)].map((m) => Math.round(Number(m[1]) * fps));
}

/** A job's commands with its id, its export's name and its staging file's token taken out, the plan's facts about its steps, and the files it
 *  staged: what two exports of one project share when they are the same export. */
function shape(exported: Exported): Rec {
  const strip = (text: string): string =>
    text
      .split(exported.spec.id)
      .join("<JOB>")
      .split(exported.label)
      .join("<NAME>")
      .replace(/\.[a-z0-9]{1,8}\.partial/g, ".X.partial");
  const meta = exported.spec.meta as Rec;
  const plan = (meta.plan ?? {}) as Rec;
  const audio = (meta.renderAudio as { args?: string[] } | undefined)?.args ?? null;
  return {
    commands: commands(exported.spec).map((args) => args.map(strip)),
    sound: audio?.map(strip) ?? null,
    transport: meta.renderTransport ?? null,
    parallel: meta.renderParallel ?? null,
    selection: plan.selection ?? null,
    stepDurations: plan.stepDurations ?? null,
    stepRoles: plan.stepRoles ?? null,
    staged: Object.fromEntries(
      Object.entries(exported.staged).map(([name, text]) => [name, strip(text)]),
    ),
  };
}

// ---- The promise -------------------------------------------------------------------------------------------------------------------------

describe("a long export the AMD chip encodes, drawn in segments and joined: today's frames, times, length and sound", () => {
  for (const project of SEGMENTED)
    it(`${project.name}: through the export door, against today's export`, async () => {
      const { automatic, today, dir } = await bothWays(project);
      const fps = project.canvas.fps;

      // Automatic drew it in segments, today's parts cut on the chip's key frame grid: no streamed transport, one chip encode a segment, the
      // join last.
      expect(automatic.answer, "the rule admits it").toBeNull();
      expect(today.answer, "today's export: the rule switched off").toBe("switched_off");
      const meta = automatic.spec.meta as Rec;
      expect(meta.renderTransport, "Automatic: no streamed transport").toBeUndefined();
      expect(today.spec.meta.renderTransport, "today: streamed").toBe("partition-pipes-v1");
      const segments = listedFrames(automatic.staged, fps);
      expect(segments.length, "Automatic: more than one segment").toBeGreaterThan(1);
      const joins = segments
        .slice(0, -1)
        .map((_, index) => segments.slice(0, index + 1).reduce((sum, frames) => sum + frames, 0));
      const window = segments.reduce((sum, frames) => sum + frames, 0);
      const parts = listedFrames(today.staged, fps);
      expect(
        parts.reduce((sum, frames) => sum + frames, 0),
        "today's parts: the segments' window",
      ).toBe(window);
      expect(
        joins.filter((at) => at % GRID !== 0),
        "the joins that are not a frame of the key frame grid",
      ).toEqual([]);
      const chip = chipVideoArgs(project.maker, "medium");
      const encodes = commands(automatic.spec).filter(
        (args) => args[args.lastIndexOf("-c:v") + 1] === chip.codec,
      );
      expect(encodes.length, "one chip encode a segment").toBe(segments.length);
      const roles = (meta.plan as Rec).stepRoles as string[];
      expect(roles.at(-1), "the join last").toBe("join");
      expect(roles.filter((role) => role === "segment").length, "a step a segment").toBe(
        segments.length,
      );

      // On any machine: the frames handed to the encoder, every one, their count and times, the length and the sound.
      expect(automatic.frames, "Automatic delivered its lossless file").not.toBeNull();
      expect(today.frames, "today's export delivered its lossless file").not.toBeNull();
      const pictures = {
        segments: await checksums(automatic.frames!, "v"),
        today: await checksums(today.frames!, "v"),
      };
      expect(pictures.today.length, "today's frames: the window and the end card").toBeGreaterThan(
        window,
      );
      expect(pictures.segments.length, "as many frames as today's").toBe(pictures.today.length);
      const differ = pictures.segments.flatMap((sum, index) =>
        sum === pictures.today[index] ? [] : [index],
      );
      expect(differ, "the frames handed to the encoder that differ from today's").toEqual([]);
      const video = {
        segments: await timing(automatic.frames!, "v"),
        today: await timing(today.frames!, "v"),
      };
      expect(video.segments.times, "every frame's time").toEqual(video.today.times);
      expect(video.segments.lengths, "every frame's length").toEqual(video.today.lengths);
      expect(video.segments.duration, "the picture's length").toBe(video.today.duration);
      expect(await length(automatic.frames!), "the file's length").toBe(
        await length(today.frames!),
      );
      const audible = (await probe(today.frames!)).hasAudio;
      expect((await probe(automatic.frames!)).hasAudio, "sound in one and not the other").toBe(
        audible,
      );
      // How many sound packets' times moved by a sample against today's (`moved`), in the lossless files and in the chip's.
      const soundStamps: Rec = {};
      if (audible) {
        expect(await checksums(automatic.frames!, "a"), "the sound, sample for sample").toEqual(
          await checksums(today.frames!, "a"),
        );
        const sound = {
          segments: await timing(automatic.frames!, "a"),
          today: await timing(today.frames!, "a"),
        };
        const stamps = moved(sound.segments.times, sound.today.times, sound.today.rate);
        expect(
          stamps.differ === 0 || stamps.samples <= 1,
          "the sound's times, within a sample",
        ).toBe(true);
        expect(sound.segments.duration, "the sound's length").toBe(sound.today.duration);
        soundStamps.lossless = stamps.differ;
      }
      expect(roles[0] === "audio", "a sound step exactly when the export has sound").toBe(audible);

      const entry: Rec = {
        project: project.name,
        segments,
        joins,
        frames: pictures.segments.length,
        sound: audible,
        soundStamps,
        chip: REAL ? "amd" : null,
      };

      // Where this PC's AMD chip encodes: the chip's own two files.
      if (REAL) {
        const files = { segments: automatic.delivered, today: today.delivered };
        const decoded = {
          segments: await checksums(files.segments, "v"),
          today: await checksums(files.today, "v"),
        };
        expect(decoded.segments.length, "the chip's files: as many frames").toBe(
          decoded.today.length,
        );
        const chipVideo = {
          segments: await timing(files.segments, "v"),
          today: await timing(files.today, "v"),
        };
        expect(chipVideo.segments.times, "the chip's files: every frame's time").toEqual(
          chipVideo.today.times,
        );
        expect(chipVideo.segments.lengths, "the chip's files: every frame's length").toEqual(
          chipVideo.today.lengths,
        );
        expect(chipVideo.segments.duration, "the chip's files: the picture's length").toBe(
          chipVideo.today.duration,
        );
        expect(await length(files.segments), "the chip's files: the file's length").toBe(
          await length(files.today),
        );
        if (audible) {
          expect(
            await checksums(files.segments, "a"),
            "the chip's files: the sound, sample for sample",
          ).toEqual(await checksums(files.today, "a"));
          const sound = {
            segments: await timing(files.segments, "a"),
            today: await timing(files.today, "a"),
          };
          const stamps = moved(sound.segments.times, sound.today.times, sound.today.rate);
          expect(
            stamps.differ === 0 || stamps.samples <= 1,
            "the chip's files: the sound's times, within a sample",
          ).toBe(true);
          expect(sound.segments.duration, "the chip's files: the sound's length").toBe(
            sound.today.duration,
          );
          soundStamps.chip = stamps.differ;
        }
        // Every segment starts on a frame of today's key frame grid, where today's encode starts a group of pictures too, and keeps the grid:
        // today's key frames, and today's frames exactly, those at the joins among them (art-daddy/backlog#831).
        expect(
          joins.map((at) => chipVideo.segments.keys[at]),
          "the chip's files: a key frame at every join",
        ).toEqual(joins.map(() => true));
        expect(chipVideo.segments.keys, "the chip's files: today's key frames").toEqual(
          chipVideo.today.keys,
        );
        expect(
          joins.filter((at) => decoded.segments[at] !== decoded.today[at]),
          "the chip's files: the joins whose frame is not today's",
        ).toEqual([]);
        expect(
          decoded.segments.flatMap((sum, index) => (sum === decoded.today[index] ? [] : [index])),
          "the chip's files: the frames that are not today's",
        ).toEqual([]);
        // From the first join on, the chip's encode of today's frames: within the picture rule of 14 Nov.
        const scored = await scores(files.segments, files.today, dir);
        expect(scored.vmaf.length, "every frame scored").toBe(decoded.today.length);
        const after = {
          vmaf: scored.vmaf.slice(joins[0]),
          psnr: scored.psnr.slice(joins[0]),
          ssim: scored.ssim.slice(joins[0]),
        };
        Object.assign(entry, {
          chipBytes: [(await fsp.stat(files.segments)).size, (await fsp.stat(files.today)).size],
          differAfterFirstJoin: decoded.segments.filter(
            (sum, index) => index >= joins[0] && sum !== decoded.today[index],
          ).length,
          vmaf: {
            mean: round(mean(scored.vmaf)),
            min: round(Math.min(...scored.vmaf)),
            afterFirstJoinMean: round(mean(after.vmaf)),
            afterFirstJoinMin: round(Math.min(...after.vmaf)),
          },
          psnrYAfterFirstJoin: {
            mean: round(mean(after.psnr)),
            min: round(Math.min(...after.psnr)),
          },
          ssimAfterFirstJoin: {
            mean: round(mean(after.ssim), 5),
            min: round(Math.min(...after.ssim), 5),
          },
        });
        console.log(`[segments door, AMD] ${JSON.stringify(entry)}`);
        // The rule holds on the frames from the first join on, the whole file's numbers beside them in the entry: the frames before it are
        // today's, checked above, and pooled with the ones that differ they would carry an average those do not have (review of #170, S2).
        expect(
          mean(after.vmaf),
          "VMAF against today's file from the first join on, on average",
        ).toBeGreaterThanOrEqual(BAR.mean);
        expect(
          Math.min(...after.vmaf),
          "VMAF against today's file from the first join on, its lowest frame",
        ).toBeGreaterThanOrEqual(BAR.min);
      }
      manifest.push(entry);
      console.log(`[segments door] ${JSON.stringify(entry)}`);
    }, 900_000);
});

// ---- The processor's x264 in segments (art-daddy/backlog#606) ----------------------------------------------------------------------------

/** A job's x264 encodes of the delivered picture: the streamed final, or one a segment (a producer's lossless intermediate is ffv1 or raw). */
function x264Encodes(spec: JobSpec): string[][] {
  return commands(spec).filter((args) => args[args.lastIndexOf("-c:v") + 1] === "libx264");
}

/** How an x264 command encodes the picture: its arguments from the encoder up to the sound's or the length's (rate, pixel format, threads,
 *  preset, quality and lookahead). */
function encoderSettings(args: readonly string[]): string[] {
  const from = args.lastIndexOf("-c:v");
  const to = args.findIndex(
    (token, index) => index > from && ["-c:a", "-an", "-frames:v", "-t"].includes(token),
  );
  return args.slice(from, to < 0 ? undefined : to);
}

/** The owner's rule of 11 Dec 2026 for joins whose frames may differ from today's file (question s2 of art-daddy/artdaddy#170, guard 2): each
 *  file's coding noise is read against the frames handed to its encoder, and the split file must be as faithful as today's: VMAF on average
 *  within 0.25 of today's, each plane's PSNR over the file within 0.25 dB of today's, and no colour plane under 40 dB. */
const FAITHFUL = { vmaf: 0.25, db: 0.25, colour: 40 } as const;

describe("a long export the processor's x264 encodes, on a PC of 16 logical processors, in segments side by side and joined: today's pictures, frames, times, length and sound, as faithful as today's file", () => {
  for (const project of SEGMENTED_X264)
    it(`${project.name}: through the export door, against today's export`, async () => {
      const { automatic, today, dir } = await bothWays(project);
      const fps = project.canvas.fps;

      // Automatic drew it in segments, cut where today's parts are cut, two at once: no streamed transport, one x264 encode a segment, each as
      // today's final encodes (its rate, pixel format, threads, preset and quality), the join last.
      expect(automatic.answer, "the rule admits it").toBeNull();
      expect(today.answer, "today's export: the rule switched off").toBe("switched_off");
      const meta = automatic.spec.meta as Rec;
      expect(meta.renderTransport, "Automatic: no streamed transport").toBeUndefined();
      expect(today.spec.meta.renderTransport, "today: streamed").toBe("partition-pipes-v1");
      expect((meta.renderParallel as Rec | undefined)?.width, "segments side by side").toBe(
        SEGMENTS_AT_ONCE,
      );
      const segments = listedFrames(automatic.staged, fps);
      expect(segments.length, "Automatic: more than one segment").toBeGreaterThan(1);
      expect(listedFrames(today.staged, fps), "today's parts: the segments' frames").toEqual(
        segments,
      );
      const finals = x264Encodes(today.spec);
      expect(finals.length, "today: one x264 encode").toBe(1);
      const encodes = x264Encodes(automatic.spec);
      expect(encodes.length, "one x264 encode a segment").toBe(segments.length);
      expect(encodes.map(encoderSettings), "each segment encodes as today's final does").toEqual(
        encodes.map(() => encoderSettings(finals[0])),
      );
      const roles = (meta.plan as Rec).stepRoles as string[];
      expect(roles.at(-1), "the join last").toBe("join");
      expect(roles.filter((role) => role === "segment").length, "a step a segment").toBe(
        segments.length,
      );
      const joins = segments
        .slice(0, -1)
        .map((_, index) => segments.slice(0, index + 1).reduce((sum, frames) => sum + frames, 0));
      const window = segments.reduce((sum, frames) => sum + frames, 0);

      // The frames handed to x264 (each job run again with its x264 lossless): every one today's, at today's times, today's length and sound.
      expect(automatic.frames, "Automatic's lossless file").not.toBeNull();
      expect(today.frames, "today's lossless file").not.toBeNull();
      const pictures = {
        segments: await checksums(automatic.frames!, "v"),
        today: await checksums(today.frames!, "v"),
      };
      expect(pictures.today.length, "today's frames: the window and the end card").toBeGreaterThan(
        window,
      );
      expect(pictures.segments.length, "as many frames as today's").toBe(pictures.today.length);
      expect(
        pictures.segments.flatMap((sum, index) => (sum === pictures.today[index] ? [] : [index])),
        "the frames handed to x264 that differ from today's",
      ).toEqual([]);
      const handed = {
        segments: await timing(automatic.frames!, "v"),
        today: await timing(today.frames!, "v"),
      };
      expect(handed.segments.times, "every frame's time").toEqual(handed.today.times);
      expect(handed.segments.lengths, "every frame's length").toEqual(handed.today.lengths);
      expect(handed.segments.duration, "the picture's length").toBe(handed.today.duration);
      expect(await length(automatic.frames!), "the file's length").toBe(
        await length(today.frames!),
      );
      const audible = (await probe(today.frames!)).hasAudio;
      expect(audible, "today's export has the cuts' sound and the music").toBe(true);
      expect((await probe(automatic.frames!)).hasAudio, "Automatic's has them too").toBe(true);
      expect(roles[0], "the sound drawn once, first").toBe("audio");
      expect(await checksums(automatic.frames!, "a"), "the sound, sample for sample").toEqual(
        await checksums(today.frames!, "a"),
      );

      // The files a person gets (x264 encodes on every PC, CI's included). Each plays from its first frame to its last. The split one has
      // today's frame count, every frame's time and length, today's picture and file length, and today's sound sample for sample, its
      // packets within a sample of today's times: so at every join the sound is where it is in today's file, with the same frames. And
      // each join starts on a key frame of its own.
      const files = { segments: automatic.delivered, today: today.delivered };
      expect(await plays(files.segments), "the split file plays from start to end").toBe("");
      expect(await plays(files.today), "today's file plays from start to end").toBe("");
      const decoded = {
        segments: await checksums(files.segments, "v"),
        today: await checksums(files.today, "v"),
      };
      expect(decoded.today.length, "today's file: every frame handed to x264").toBe(
        pictures.today.length,
      );
      expect(decoded.segments.length, "the split file: as many frames").toBe(decoded.today.length);
      const video = {
        segments: await timing(files.segments, "v"),
        today: await timing(files.today, "v"),
      };
      expect(video.segments.times, "the split file: every frame's time").toEqual(video.today.times);
      expect(video.segments.lengths, "the split file: every frame's length").toEqual(
        video.today.lengths,
      );
      expect(video.segments.duration, "the split file: the picture's length").toBe(
        video.today.duration,
      );
      expect(await length(files.segments), "the split file: the file's length").toBe(
        await length(files.today),
      );
      expect(
        await checksums(files.segments, "a"),
        "the split file: the sound, sample for sample",
      ).toEqual(await checksums(files.today, "a"));
      const sound = {
        segments: await timing(files.segments, "a"),
        today: await timing(files.today, "a"),
      };
      const stamps = moved(sound.segments.times, sound.today.times, sound.today.rate);
      expect(
        stamps.differ === 0 || stamps.samples <= 1,
        "the split file: the sound's times, within a sample",
      ).toBe(true);
      expect(sound.segments.duration, "the split file: the sound's length").toBe(
        sound.today.duration,
      );
      expect(
        joins.map((at) => video.segments.keys[at]),
        "the split file: a key frame at every join",
      ).toEqual(joins.map(() => true));

      // As faithful to the frames handed to x264 as today's file is (FAITHFUL): x264 encodes a segment's last frames without the ones after
      // them, so the split file's frames differ from today's before the first join too, and each file is read against those frames.
      const truth = today.frames!;
      const noise = {
        segments: await planes(files.segments, truth, joinPath(dir, "psnr-segments")),
        today: await planes(files.today, truth, joinPath(dir, "psnr-today")),
      };
      expect(noise.segments.frames.length, "every frame of the split file scored").toBe(
        decoded.today.length,
      );
      expect(noise.today.frames.length, "every frame of today's file scored").toBe(
        decoded.today.length,
      );
      const vmafOf = async (file: string, name: string): Promise<number[]> => {
        const at = joinPath(dir, name);
        await fsp.mkdir(at, { recursive: true });
        return (await scores(file, truth, at)).vmaf;
      };
      const vmaf = VMAF
        ? {
            segments: await vmafOf(files.segments, "vmaf-segments"),
            today: await vmafOf(files.today, "vmaf-today"),
          }
        : null;
      const summary = (p: Planes, v: number[] | undefined): Rec => ({
        psnr: { y: round(p.whole.y), u: round(p.whole.u), v: round(p.whole.v) },
        lowestY: round(Math.min(...p.frames.map((f) => f.y))),
        aroundJoinsY: round(
          Math.min(
            ...joins.flatMap((at) => p.frames.slice(Math.max(0, at - 2), at + 2).map((f) => f.y)),
          ),
        ),
        vmaf: v ? { mean: round(mean(v)), min: round(Math.min(...v)) } : "no libvmaf here",
      });
      const entry: Rec = {
        project: project.name,
        processors: project.processors,
        segments,
        joins,
        frames: decoded.segments.length,
        firstFrameNotToday: decoded.segments.findIndex(
          (sum, index) => sum !== decoded.today[index],
        ),
        soundStamps: stamps.differ,
        bytes: [(await fsp.stat(files.segments)).size, (await fsp.stat(files.today)).size],
        segmentsFile: summary(noise.segments, vmaf?.segments),
        todaysFile: summary(noise.today, vmaf?.today),
      };
      manifest.push(entry);
      console.log(`[segments door, x264] ${JSON.stringify(entry)}`);
      for (const plane of ["y", "u", "v"] as const)
        expect(
          noise.segments.whole[plane],
          `PSNR of ${plane} against the frames handed over: within ${FAITHFUL.db} dB of today's file's`,
        ).toBeGreaterThanOrEqual(noise.today.whole[plane] - FAITHFUL.db);
      expect(
        Math.min(noise.segments.whole.u, noise.segments.whole.v),
        `no colour plane under ${FAITHFUL.colour} dB`,
      ).toBeGreaterThanOrEqual(FAITHFUL.colour);
      if (vmaf)
        expect(
          mean(vmaf.segments),
          `VMAF on average against the frames handed over: within ${FAITHFUL.vmaf} of today's file's`,
        ).toBeGreaterThanOrEqual(mean(vmaf.today) - FAITHFUL.vmaf);
    }, 900_000);
});

describe("an export the rule leaves alone is today's export: the same job, and the same file packet for packet", () => {
  for (const project of TODAYS)
    it(`${project.name}: today's job and today's file`, async () => {
      const { automatic, today } = await bothWays(project);
      expect(automatic.answer, "why the rule keeps today's path").toBe(project.answer);
      expect(automatic.spec.meta.renderTransport, "Automatic: streamed, as today").toBe(
        "partition-pipes-v1",
      );
      expect(shape(automatic), "today's job, command for command, and the files it staged").toEqual(
        shape(today),
      );
      const entry: Rec = { project: project.name, maker: project.maker, mode: project.mode };
      if (automatic.frames && today.frames && automatic.frames !== automatic.delivered)
        entry.lossless = await sameFile(automatic.frames, today.frames);
      entry.delivered = await sameFile(automatic.delivered, today.delivered);
      manifest.push(entry);
      console.log(`[segments door, today's path] ${JSON.stringify(entry)}`);
      // Today's file: byte for byte, or, where ffmpeg moved the same packets (`sameFile`), every encoded packet of the picture with its
      // times, every encoded packet of the sound, its times within a sample, every decoded frame and sample, and the length.
      const todays = (same: Rec): boolean => {
        if (same.bytes === true) return true;
        const stamps = same.soundStamps as { differ: number; samples: number } | null;
        return (
          same.videoPackets === true &&
          same.frames === true &&
          same.soundPackets !== false &&
          same.sound !== false &&
          (stamps === null || stamps.differ === 0 || stamps.samples <= 1) &&
          same.length === true
        );
      };
      if (entry.lossless)
        expect(todays(entry.lossless as Rec), "the lossless file: today's packets").toBe(true);
      expect(todays(entry.delivered as Rec), "the delivered file: today's packets").toBe(true);
    }, 900_000);
});

// ---- A video whose picture size changes partway (art-daddy/backlog#1137) ----------------------------------------------------------------

/** Two pictures that move in every frame and differ everywhere, one wide and one tall. */
const SHAPES = { wide: ["640x360", 0], tall: ["360x640", 90] } as const;
type Shape = keyof typeof SHAPES;
/** Two seconds of each shape, joined without converting them (a recording whose size changed while it ran): `lp` wide then tall, `pl` the
 *  other way round, and each shape's twin of one size. */
const VERSIONS = {
  lp: ["wide", "tall"],
  pl: ["tall", "wide"],
  wide: ["wide", "wide"],
  tall: ["tall", "tall"],
} as const satisfies Record<string, readonly [Shape, Shape]>;

async function joined(version: keyof typeof VERSIONS, tagged = true): Promise<string> {
  const name = tagged ? "" : "-bare";
  const piece = async (shape: Shape, half: number): Promise<string> => {
    const file = joinPath(ROOT, `${shape}-${half}${name}.mkv`);
    if (sources[file]) return sources[file];
    const [size, hue] = SHAPES[shape];
    // Tagged as the steady pattern is (a camera's file), or left untagged (a screen recording's).
    const tags = tagged
      ? ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
          "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
      : []; // prettier-ignore
    await ff([
      "-y", "-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=4,hue=h=${hue}`,
      "-ss", String(2 * half), "-t", "2", ...tags, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-g", "30", "-pix_fmt", "yuv420p", file,
    ]); // prettier-ignore
    return (sources[file] = file);
  };
  const file = joinPath(ROOT, `${version}${name}.mp4`);
  if (sources[file]) return sources[file];
  const list = joinPath(ROOT, `${version}${name}.ffconcat`);
  const lines = await Promise.all(
    VERSIONS[version].map(async (shape, half) => `file '${await piece(shape, half)}'\n`),
  );
  await fsp.writeFile(list, `ffconcat version 1.0\n${lines.join("duration 2\n")}duration 2\n`);
  await ff(["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", file]);
  return (sources[file] = file);
}

/** The same file with a quarter turn in its display matrix, as a phone's recording has. */
async function turned(version: keyof typeof VERSIONS): Promise<string> {
  const file = joinPath(ROOT, `turned-${version}.mp4`);
  if (sources[file]) return sources[file];
  await ff([
    "-y",
    "-v",
    "error",
    "-display_rotation",
    "90",
    "-i",
    await joined(version),
    "-c",
    "copy",
    file,
  ]);
  return (sources[file] = file);
}

const CLIP = 54;
/** The source frame a changing clip starts at: its picture changes size 27 frames into it. */
const FROM = 33;
interface Shot {
  file: "steady" | "lp" | "pl" | "turned" | "untagged";
  look?: Rec;
  /** Its picture takes its box along: compared with its twin's to a pixel, in the means of small blocks. */
  near?: true;
}
const zoomed = {
  transform: {
    scale: [
      { t: 0, v: 1 },
      { t: CLIP - 1, v: 1.5 },
    ],
  },
};
const grade = { exposure: 0.2, contrast: 1.2, saturation: 1.4 };
const STEADY_SHOT: Shot = { file: "steady" };
const CHANGING: Record<number, Shot> = {
  1: { file: "lp", look: { fit: "cover" } },
  3: { file: "lp", look: { crop: { left: 0.1, right: 0.2, top: 0.05, bottom: 0.1 } } },
  5: { file: "lp", look: { flip: { h: true, v: true } } },
  7: { file: "lp", look: { color: grade } },
  9: { file: "lp", look: { effects: [{ type: "blur", params: { radius: 6 } }], glow: 40 } },
  11: { file: "lp", look: { ...zoomed, fade: { in: 10, out: 10 } }, near: true },
  13: {
    file: "lp",
    look: { ...zoomed, transition_in: { kind: "crossfade", duration: 16 } },
    near: true,
  },
  15: { file: "lp", look: { ...zoomed, opacity: 0.6, rotate: 12 }, near: true },
  // Across the join of the two segments (frame 960): each side reads it from a seek of its own.
  17: { file: "turned" },
  19: { file: "lp" },
  21: { file: "pl", look: { fit: "cover" } },
  23: { file: "pl" },
  25: { file: "turned", look: { fit: "cover" } },
  27: { file: "lp", look: { fit: "cover", color: grade } },
  29: { file: "lp", look: { fit: "stretch" } },
  // An untagged file among BT.709 ones: it must not move any other clip's colours.
  31: { file: "untagged" },
};
const SHOTS: Shot[] = Array.from({ length: 36 }, (_, k) => CHANGING[k] ?? STEADY_SHOT);

/** The shape of the changing picture each frame shows: the frames of every other clip are the same whatever it is. */
function shapeAt(frame: number): Shape {
  const shot = SHOTS[Math.floor(frame / CLIP)];
  if (!shot || shot.file === "steady") return "wide";
  const first = frame % CLIP < 2 * 30 - FROM;
  return (shot.file === "pl") === first ? "tall" : "wide";
}

/** Whether a frame holds a clip compared to a pixel: its own frames, and those a transition into it draws before its cut. */
const nearAt = (frame: number): boolean =>
  [frame, frame + 8].some((at) => SHOTS[Math.floor(at / CLIP)]?.near === true);

// A zoom with more to run is built in one more step through the clip's own graph: its edges land within a pixel of its twin's, where a
// block may differ by much while the whole stays as close as any other (measured: mean up to 0.7, max up to 46).
const ZOOM_TOLERANCE = { mean: EXPORT_TOLERANCE.x64.mean, max: 96 } as const;
// The untagged file's colour is converted after its own graph has scaled its pictures, in one graph before: hard colour edges differ
// (measured on testsrc2: mean up to 2.9, max up to 24, with a pixel's allowance), far less than a wrong picture would.
const UNTAGGED_TOLERANCE = { mean: 4, max: 32 } as const;

/** The edit with its changing files (`changes`), or with their twins of one shape. */
async function sizedEdit(ctx: ClientToolContext, version: "changes" | Shape): Promise<Timeline> {
  const changes = version === "changes";
  const files = {
    steady: await pattern(30, 12),
    lp: await joined(changes ? "lp" : version),
    pl: await joined(changes ? "pl" : version),
    turned: await turned(changes ? "lp" : version),
    untagged: await joined(changes ? "lp" : version, false),
  };
  const refs: Record<string, string> = {};
  for (const [name, file] of Object.entries(files)) refs[name] = await libRef(ctx, file, "video");
  return {
    units: "frames",
    canvas: { width: 640, height: 360, fps: 30 },
    tracks: [
      {
        id: "v0",
        kind: "video",
        z: 0,
        clips: SHOTS.map(({ file, look }, k) => {
          const from = file === "steady" ? 10 + 30 * (k % 5) : FROM;
          return {
            id: `c${k}`,
            kind: "video",
            media_ref: refs[file],
            timeline_in: k * CLIP,
            timeline_out: (k + 1) * CLIP,
            source_in: from,
            source_out: from + CLIP,
            ...look,
          };
        }),
      },
    ],
  } as unknown as Timeline;
}

/** Exported through the door on Automatic, the AMD chip's lookup passing; the twins keep their lossless frames alone. */
async function sizedExport(version: "changes" | Shape): Promise<Exported> {
  const project: Project = {
    name: `picture-size-${version}`,
    canvas: { width: 640, height: 360, fps: 30 },
    mode: "fast",
    maker: "amd",
    answer: null,
    build: async () => ({}),
  };
  const dir = joinPath(ROOT, project.name);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  chipState.maker = "amd";
  expect(((await setCanvasTool(project.canvas, ctx)) as Rec).ok).toBe(true);
  expect(await replaceTimeline(ctx.store, await sizedEdit(ctx, version))).toBe(true);
  return exportAs(project, ctx, {}, false, version !== "changes");
}

/** Every frame of `file` at 160x90, each of its pixels the mean of a 4x4 block. */
async function small(file: string, name: string): Promise<Buffer[]> {
  const raw = joinPath(ROOT, `${name}.rgb`);
  await ff(["-y", "-v", "error", "-i", file, "-map", "0:v:0", "-vf", "scale=160:90:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", raw]); // prettier-ignore
  const bytes = await fsp.readFile(raw);
  const size = 160 * 90 * 3;
  return Array.from({ length: bytes.length / size }, (_, k) =>
    bytes.subarray(k * size, (k + 1) * size),
  );
}

/** How far a picture is from its twin: each pixel from the nearest value the twin has there when moved by up to one. */
function fromTwin(picture: Buffer, twin: Buffer) {
  const moved = [-1, 0, 1].flatMap((dx) =>
    [-1, 0, 1].map((dy) =>
      Uint8Array.from(twin, (_, i) => {
        const p = Math.floor(i / 3);
        const x = Math.min(159, Math.max(0, (p % 160) - dx));
        const y = Math.min(89, Math.max(0, Math.floor(p / 160) - dy));
        return twin[(y * 160 + x) * 3 + (i % 3)];
      }),
    ),
  );
  const nearest = Uint8Array.from(picture, (v, i) => {
    const values = moved.map((m) => m[i]);
    return Math.min(Math.max(v, Math.min(...values)), Math.max(...values));
  });
  const as = (rgb: Uint8Array) => pool({ w: 160, h: 90, rgb }, 1);
  return difference(as(picture), as(nearest));
}

/** The box around the pixels two pictures differ in, as `x0,y0..x1,y1` of 160x90. */
function where(a: Buffer, b: Buffer): string {
  let [x0, y0, x1, y1] = [160, 90, -1, -1];
  for (let p = 0; p < 160 * 90; p++) {
    if ([0, 1, 2].every((c) => Math.abs(a[p * 3 + c] - b[p * 3 + c]) <= 8)) continue;
    const [x, y] = [p % 160, Math.floor(p / 160)];
    [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  }
  return x1 < 0 ? "nowhere at 160x90" : `${x0},${y0}..${x1},${y1}`;
}

describe("a segmented export of a video whose picture size changes partway: every frame right, the watermark on each (art-daddy/backlog#1137)", () => {
  it("is drawn in segments, each frame the picture the file has there, against its twins of one size", async () => {
    vi.stubEnv("ARTDADDY_QA_RENDER_WAIT_MS", "900000");
    const changes = await sizedExport("changes");
    const wide = await sizedExport("wide");
    const tall = await sizedExport("tall");
    expect([changes.answer, wide.answer, tall.answer], "drawn in segments").toEqual([
      null,
      null,
      null,
    ]);
    const segments = commands(changes.spec).filter((args) => args.at(-1)!.endsWith(".nut"));
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments)
      expect(
        segment.some((arg) => /watermark-16x9\.png$/.test(arg)),
        "the watermark",
      ).toBe(true);

    const sums = {
      changes: await checksums(changes.frames!, "v"),
      wide: await checksums(wide.frames!, "v"),
      tall: await checksums(tall.frames!, "v"),
    };
    const frames = CLIP * SHOTS.length;
    expect(sums.wide.length, "the video and the end card").toBeGreaterThan(frames);
    expect([sums.changes.length, sums.tall.length]).toEqual([sums.wide.length, sums.wide.length]);
    const pictures = {
      changes: await small(changes.frames!, "changes"),
      wide: await small(wide.frames!, "wide"),
      tall: await small(tall.frames!, "tall"),
    };
    // Under the changing clips the twins differ, so a picture of the wrong size, or of another frame, shows.
    expect(where(pictures.wide[CLIP + 1], pictures.tall[CLIP + 1])).not.toBe("nowhere at 160x90");

    const wrong = new Map<number, number[]>();
    for (let frame = 0; frame < sums.changes.length; frame++) {
      const shape = shapeAt(frame);
      if (sums.changes[frame] === sums[shape][frame]) continue;
      const near = fromTwin(pictures.changes[frame], pictures[shape][frame]);
      if (nearAt(frame) && within(near, ZOOM_TOLERANCE)) continue;
      const clip = Math.floor(frame / CLIP);
      if (SHOTS[clip]?.file === "untagged" && within(near, UNTAGGED_TOLERANCE)) continue;
      wrong.set(clip, [...(wrong.get(clip) ?? []), frame]);
    }
    const report = [...wrong].map(([clip, at]) => {
      const worst = at[Math.floor(at.length / 2)];
      const shot = SHOTS[clip] ?? { file: "end card" };
      const box = where(pictures.changes[worst], pictures[shapeAt(worst)][worst]);
      return `clip ${clip} ${shot.file} ${JSON.stringify(shot.look ?? {})}: ${at.length} frames ${at[0]}..${at.at(-1)}, frame ${worst} differs at ${box}`;
    });
    expect(report).toEqual([]);
  }, 2_400_000);
});

// ---- Files bigger than counted (art-daddy/backlog#604) -----------------------------------------------------------------------------------

/** How a run of the native program ended, as the app process tells the page: the job's exit and its whole error text. A run that failed
 *  ends the program's test (`render_sequence_real_artifact`) with the job's text in its assertion; any other end is the program's output. */
function jobEnd(made: { code: number | null; stderr: string }): {
  code: number | null;
  text: string;
} {
  const said = "assertion `left == right` failed: ";
  const at = made.stderr.indexOf(said);
  const left = made.stderr.lastIndexOf("\n  left: ");
  if (at < 0 || left < at) return { code: made.code, text: made.stderr };
  const code = /^\n {2}left: Some\((-?\d+)\)/.exec(made.stderr.slice(left));
  return { code: code ? Number(code[1]) : null, text: made.stderr.slice(at + said.length, left) };
}

/** What the app process counted the export's files at after each of its commands (`native render temporary`): the most they held, in
 *  bytes. */
function scratchPeaks(text: string): number[] {
  return [...text.matchAll(/native render temporary: (\{[^\r\n]*\})/g)].flatMap((found) => {
    const bytes = (JSON.parse(found[1]) as Rec).accounted_peak_payload_bytes;
    return typeof bytes === "number" ? [bytes] : [];
  });
}

const stepRolesOf = (spec: JobSpec): string[] | undefined =>
  ((spec.meta.plan ?? {}) as Rec).stepRoles as string[] | undefined;

interface RoomRun {
  spec: JobSpec;
  code: number | null;
  text: string;
}

/** The project open in `ctx` exported through the door on Automatic as `name`, every run of it given `room` bytes for its files (the app's
 *  own allowance, or less): each job the queue starts runs in the native program, every command as the app runs it, and ends on the page
 *  as the app process tells it. */
async function exportInRoom(
  ctx: ClientToolContext,
  name: string,
  args: Rec,
  room: number | (() => number),
  more: {
    jobs?: FakeJobs;
    /** More of the native program's environment for one run. */
    env?: (spec: JobSpec, runs: RoomRun[]) => Record<string, string>;
    /** Called when a run's program has ended, before its job ends on the page. */
    meanwhile?: (runs: RoomRun[]) => Promise<void>;
  } = {},
) {
  const runs: RoomRun[] = [];
  const jobs = more.jobs ?? new FakeJobs();
  jobs.delivery = localDeliveryPort(ctx.store);
  jobs.onStart = async (spec) => {
    const run: RoomRun = { spec: structuredClone(spec), code: -1, text: "" };
    runs.push(run);
    try {
      // Without the chip, every chip encode is swapped for a lossless one, its file where the job's goes.
      const stage = commands(spec).at(-1)!.at(-1)!;
      const made = await runNativeRenderSequence(
        REAL ? spec : lossless(spec, { maker: "amd", mode: "fast" }, stage),
        {
          ARTDADDY_QA_RENDER_WORKSPACE_BYTES: String(typeof room === "function" ? room() : room),
          // A busy PC can take longer than the program's own two minutes over a minute of video.
          ARTDADDY_QA_RENDER_WAIT_MS: "600000",
          ...more.env?.(spec, runs),
        },
      );
      Object.assign(run, jobEnd(made));
      await more.meanwhile?.(runs);
    } catch (error) {
      run.text = String(error);
    }
    jobs.exit(spec.id, run.code, run.text);
  };
  __setJobSupervisor(jobs);
  chipState.maker = "amd";
  rule.off = false;
  useExportJob.setState({ engine: "auto", calibrations: [] });
  const res = (await exportTool({ name, ...args }, { ...ctx, exportMode: "fast" })) as Rec;
  expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
  const id = String(res.job_id);
  const ended = await whenExportEnds(id);
  await whenExportsSettle();
  return {
    ended,
    runs,
    decisions: restartDecisions().filter((decision) => decision.id === id),
    delivered: await ctx.store.exportPath(`${name}.mp4`),
  };
}

interface Measured {
  ctx: ClientToolContext;
  args: Rec;
  /** The most bytes its files held in the export's scratch, counted by the app process: its sound and its segments, when the join began. */
  scratch: number;
  /** The file it delivered, and its size. */
  delivered: string;
  bytes: number;
}

const measuring = new Map<string, Promise<Measured>>();

/** The export drawn in segments, built once in a folder of its own and exported with the app's own room for its files: what they held at
 *  most and the file it delivered. */
function measured(project: Project): Promise<Measured> {
  const known = measuring.get(project.name);
  if (known) return known;
  const made = (async () => {
    const { ctx, args } = await builtIn(project, joinPath(ROOT, `${project.name}-room`));
    const own = await exportInRoom(
      ctx,
      `${project.name}-own-room`,
      args,
      NATIVE_SCRATCH_PAYLOAD_BYTES,
    );
    const label = JSON.stringify(
      own.runs.map((run) => ({ code: run.code, text: run.text.slice(-1500) })),
    );
    expect(own.ended?.state, label).toBe("done");
    expect(own.runs, label).toHaveLength(1);
    const [run] = own.runs;
    expect(run.spec.meta.renderTransport, "in segments: no streamed transport").toBeUndefined();
    expect(stepRolesOf(run.spec)?.at(-1), "in segments: the join last").toBe("join");
    const peaks = scratchPeaks(run.text);
    expect(peaks.length, label).toBeGreaterThan(0);
    // The join's count comes last and holds every segment: the export's files only grow until it is delivered.
    expect(peaks.at(-1), JSON.stringify(peaks)).toBe(Math.max(...peaks));
    // Its files, not the room the app left them: a minute at 360p is far under a gigabyte.
    expect(Math.max(...peaks), JSON.stringify(peaks)).toBeLessThan(2 ** 30);
    return {
      ctx,
      args,
      scratch: Math.max(...peaks),
      delivered: own.delivered,
      bytes: (await fsp.stat(own.delivered)).size,
    };
  })();
  measuring.set(project.name, made);
  return made;
}

/** The export started again once by itself, in one piece (today's streamed command), and ended done on its second attempt. */
function restartedInOnePiece(got: Awaited<ReturnType<typeof exportInRoom>>, label: string): void {
  expect(got.runs, label).toHaveLength(2);
  const [first, again] = got.runs;
  expect(stepRolesOf(first.spec)?.at(-1), "the first attempt: in segments").toBe("join");
  expect(first.code, label).not.toBe(0);
  expect(again.spec.meta.renderTransport, "started again: streamed").toBe("partition-pipes-v1");
  expect(stepRolesOf(again.spec), "started again: not in segments").toBeUndefined();
  expect(again.code, label).toBe(0);
  expect(
    got.decisions.map((decision) => decision.record),
    label,
  ).toEqual(["eligible"]);
  expect(got.ended, label).toMatchObject({
    state: "done",
    attempt: 2,
    restarted: "in_one_piece",
    restartReason: "segments_scratch",
  });
}

/** The whole video: the export's file against the file the app delivers when the files fit (`reference`, in segments), held to the promise
 *  of the first describe: every frame's time and length, the picture's and the file's length, and the sound sample for sample; without the
 *  chip, both lossless, every frame. */
async function wholeVideo(file: string, reference: string): Promise<void> {
  const video = { file: await timing(file, "v"), reference: await timing(reference, "v") };
  expect(video.file.times.length, "as many frames").toBe(video.reference.times.length);
  expect(video.file.times, "every frame's time").toEqual(video.reference.times);
  expect(video.file.lengths, "every frame's length").toEqual(video.reference.lengths);
  expect(video.file.duration, "the picture's length").toBe(video.reference.duration);
  expect(await length(file), "the file's length").toBe(await length(reference));
  expect(await checksums(file, "a"), "the sound, sample for sample").toEqual(
    await checksums(reference, "a"),
  );
  const sound = { file: await timing(file, "a"), reference: await timing(reference, "a") };
  const stamps = moved(sound.file.times, sound.reference.times, sound.reference.rate);
  expect(stamps.differ === 0 || stamps.samples <= 1, "the sound's times, within a sample").toBe(
    true,
  );
  expect(sound.file.duration, "the sound's length").toBe(sound.reference.duration);
  if (!REAL)
    expect(await checksums(file, "v"), "every frame").toEqual(await checksums(reference, "v"));
}

describe("a long export whose files outgrow the room counted for them starts again once by itself in one piece: the whole video", () => {
  const project = SEGMENTED[0];
  const runsOf = (got: Awaited<ReturnType<typeof exportInRoom>>) =>
    got.runs.map((run) => ({ code: run.code, text: run.text.slice(-1500) }));

  it(`${project.name}: its joined file outgrows the room its segments leave it`, async () => {
    const m = await measured(project);
    // Room for its segments and half its file: the app ends the join at the room left for it; in one piece the export writes its file
    // alone, and it fits.
    const room = m.scratch + Math.floor(m.bytes / 2);
    const got = await exportInRoom(m.ctx, `${project.name}-join-outgrows`, m.args, room);
    const label = JSON.stringify({ room, scratch: m.scratch, bytes: m.bytes, runs: runsOf(got) });
    restartedInOnePiece(got, label);
    expect(
      outputCapReached(got.runs[0].text),
      `${label}: ended at the room left for its file`,
    ).toBe(true);
    expect(got.decisions[0].failure, label).toMatchObject({ guard: null, outputCap: true });
    await wholeVideo(got.delivered, m.delivered);
    const entry: Rec = {
      project: `${project.name}: joined file outgrows its room`,
      room,
      scratch: m.scratch,
      bytes: m.bytes,
      attempts: got.runs.map((run) => run.code),
      decision: got.decisions[0],
      chip: REAL ? "amd" : null,
    };
    manifest.push(entry);
    console.log(`[segments door, room] ${JSON.stringify(entry)}`);
  }, 1_800_000);

  // Only with the chip: a room smaller than the segments and big enough for the export in one piece. The sound (lossless, about 47 MB a
  // minute) fills most of the segments' room, and the lossless stand-ins make the file nearly as big as the segments: past 128 MiB the app
  // keeps 64 MiB of the room from a file (workspace.rs `output_share`), more than the sound, so no room ends the segments and fits the file.
  it.skipIf(!REAL)(
    `${project.name}: its segments outgrow the room counted for them`,
    async () => {
      const m = await measured(project);
      const room = Math.floor((m.scratch + m.bytes) / 2);
      expect(room, "less room than its segments need").toBeLessThan(m.scratch);
      expect(room, "more room than its file needs").toBeGreaterThan(m.bytes);
      const got = await exportInRoom(m.ctx, `${project.name}-segments-outgrow`, m.args, room);
      const label = JSON.stringify({ room, scratch: m.scratch, bytes: m.bytes, runs: runsOf(got) });
      restartedInOnePiece(got, label);
      expect(got.decisions[0].failure, label).toMatchObject({ guard: "scratch" });
      await wholeVideo(got.delivered, m.delivered);
      const entry: Rec = {
        project: `${project.name}: segments outgrow their room`,
        room,
        scratch: m.scratch,
        bytes: m.bytes,
        attempts: got.runs.map((run) => run.code),
        decision: got.decisions[0],
        chip: "amd",
      };
      manifest.push(entry);
      console.log(`[segments door, room] ${JSON.stringify(entry)}`);
    },
    1_800_000,
  );
});

// ---- QA: what a person gets when it starts again (art-daddy/artdaddy#356) -----------------------------------------------------------------

/** The app process's jobs run by the native program: a Cancel reaches the program through the file it watches, and the job ends on the
 *  page, as killed, only when the program has ended, as the app process's job ends when its processes have. */
class NativeCancelJobs extends FakeJobs {
  readonly cancelFiles = new Map<string, string>();
  private readonly cancelling = new Set<string>();
  override async kill(id: string): Promise<boolean> {
    const file = this.cancelFiles.get(id);
    if (!file) return super.kill(id);
    this.cancelling.add(id);
    await fsp.writeFile(file, "cancel");
    return true;
  }
  override exit(id: string, code: number | null, stderr = "", failedStep?: string | null): void {
    if (this.cancelling.delete(id)) void super.kill(id);
    else super.exit(id, code, stderr, failedStep);
  }
}

/** The ffmpeg processes on this PC (the sidecar is named `artdaddy-ffmpeg-...`), one "pid program command line" each. Reads the
 *  process list only. */
function ffmpegProcesses(): string[] {
  const r = spawnSync(
    "powershell",
    ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter 'Name LIKE ''%ffmpeg%''' | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ExecutablePath, $_.CommandLine }"],
    { encoding: "utf8", windowsHide: true },
  ); // prettier-ignore
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

/** Those of this run of the test: the command line names the test's folder, where every source it reads and every file it writes are. The
 *  program's path says nothing: every test file of this checkout runs the same sidecar. */
const ffmpegHere = (all = ffmpegProcesses()): string[] =>
  all.filter((line) => line.toLowerCase().includes(path.basename(ROOT).toLowerCase()));

const NOT_EVEN_IN_ONE_PIECE =
  "This export did not fit the space set aside for exports, even in one piece. Export a shorter part or choose a lower quality.";

describe("QA: a long export that starts again in one piece by itself, as a person meets it", () => {
  const project = SEGMENTED[0];
  // Less than its segments need and more than its file needs (the builder's second case above).
  const roomOf = (m: Measured) => Math.floor((m.scratch + m.bytes) / 2);
  const runsOf = (got: Awaited<ReturnType<typeof exportInRoom>>) =>
    JSON.stringify(got.runs.map((run) => ({ code: run.code, text: run.text.slice(-1500) })));
  const report = (entry: Rec) => {
    manifest.push(entry);
    console.log(`[segments door, qa] ${JSON.stringify(entry)}`);
  };

  it.skipIf(!REAL)(
    "it is the file a one-piece export of the project makes: its commands, pictures, times, sound, length and brand",
    async () => {
      const m = await measured(project);
      let from = Date.now();
      const got = await exportInRoom(m.ctx, "qa-restart", m.args, roomOf(m));
      const restartSeconds = (Date.now() - from) / 1000;
      restartedInOnePiece(got, runsOf(got));
      // The same project exported in one piece from the start: the rule switched off.
      from = Date.now();
      const one = await exportAs(project, m.ctx, m.args, true);
      const oneSeconds = (Date.now() - from) / 1000;
      const again = { ...one, label: "qa-restart", spec: got.runs[1].spec, staged: {} };
      expect(shape(again).commands, "the restart's commands are a one-piece export's").toEqual(
        shape({ ...one, staged: {} }).commands,
      );
      for (const brand of ["watermark-16x9.png", "endcard-16x9.mp4"])
        expect(JSON.stringify(commands(got.runs[1].spec)), brand).toContain(brand);
      await wholeVideo(got.delivered, one.delivered);
      const pictures = await checksums(got.delivered, "v");
      expect(pictures, "every picture, the watermark and the end card in them").toEqual(
        await checksums(one.delivered, "v"),
      );
      report({
        qa: "restart = one piece",
        frames: pictures.length,
        length: [await length(got.delivered), await length(one.delivered)],
        bytes: [(await fsp.stat(got.delivered)).size, (await fsp.stat(one.delivered)).size],
        note: got.ended?.note,
        // Wall time of each door export, the test program's start included: the failed attempt and its restart, then one piece.
        seconds: { restart: restartSeconds, onePiece: oneSeconds },
        delivered: [got.delivered, one.delivered],
      });
    },
    1_800_000,
  );

  it.skipIf(!REAL)(
    "too big in one piece too, it is not started a second time: the card says why, and Try again then finishes it",
    async () => {
      const m = await measured(project);
      let room = Math.floor(m.bytes / 4);
      const got = await exportInRoom(m.ctx, "qa-twice", m.args, () => room);
      expect(got.runs, runsOf(got)).toHaveLength(2);
      expect(got.runs[1].spec.meta.renderTransport, "again: in one piece").toBe(
        "partition-pipes-v1",
      );
      expect(got.runs[1].code, runsOf(got)).not.toBe(0);
      expect(got.ended, runsOf(got)).toMatchObject({
        state: "failed",
        attempt: 2,
        restartReason: "segments_scratch",
        canRetry: true,
      });
      const failed = got.ended!;
      expect(
        failedAgainWords(failed.restartReason, failed.error, failed.stderrTail),
        runsOf(got),
      ).toBe(NOT_EVEN_IN_ONE_PIECE);
      expect(existsSync(got.delivered), "no file").toBe(false);
      // The room is there again (the person made space), and they press Try again.
      room = NATIVE_SCRATCH_PAYLOAD_BYTES;
      await retryExport(failed.job_id);
      await whenExportsSettle();
      expect(got.runs, runsOf(got)).toHaveLength(3);
      expect(await whenExportEnds(got.runs[2].spec.id)).toMatchObject({ state: "done" });
      await wholeVideo(got.delivered, m.delivered);
      report({
        qa: "second failure",
        room: Math.floor(m.bytes / 4),
        attempts: got.runs.map((run) => run.code),
        error: failed.error,
      });
    },
    1_800_000,
  );

  it.skipIf(!REAL)(
    "saved as over a file that is there: that file is kept, and the export lands beside it, saying so",
    async () => {
      const m = await measured(project);
      const folder = joinPath(ROOT, "qa-save-as");
      await fsp.mkdir(folder, { recursive: true });
      const chosen = joinPath(folder, "cut.mp4");
      await fsp.copyFile(m.delivered, chosen);
      const before = await sha256(chosen);
      const got = await exportInRoom(m.ctx, "cut", { ...m.args, output_path: chosen }, roomOf(m));
      expect(got.runs, runsOf(got)).toHaveLength(2);
      const beside = joinPath(folder, "cut 2.mp4");
      expect(got.ended, runsOf(got)).toMatchObject({
        state: "done",
        restarted: "in_one_piece",
        filename: "cut 2.mp4",
        destPath: beside,
        note: expect.stringContaining("replaces no file"),
      });
      expect(await sha256(chosen), "the file that was there").toBe(before);
      await wholeVideo(beside, m.delivered);
      report({ qa: "save as over a file", kept: chosen, saved: beside, note: got.ended?.note });
    },
    1_800_000,
  );

  it.skipIf(!REAL || process.platform !== "win32")(
    "cancelled while it is drawn in one piece again: it ends cancelled, its parts and scratch go, and no ffmpeg is left",
    async () => {
      // At 1080p, so it is still drawing while the process list is read (at 360p the one piece takes about a second).
      const m = await measured({
        ...project,
        name: "cuts-30fps-1833-frames-1080p",
        canvas: { ...project.canvas, width: 1920, height: 1080 },
      });
      const jobs = new NativeCancelJobs();
      const cancelFile = joinPath(ROOT, "qa-cancel");
      let cancelled: Promise<{ here: string[]; all: number }> | undefined;
      /** Waits until the restarted export writes its file, looks at the ffmpeg drawing it, then presses Cancel on the card. */
      const cancelWhileDrawing = async (run: RoomRun, exportId: string) => {
        const stage = commands(run.spec).at(-1)!.at(-1)!;
        // Or until the program ended (-1 before it does): a Cancel then is too late, and the checks below say so.
        for (let waited = 0; waited < 600_000 && run.code === -1; waited += 100) {
          if (existsSync(stage) && (await fsp.stat(stage)).size > 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        const all = ffmpegProcesses();
        cancelExport(exportId, "person_card");
        return { here: ffmpegHere(all), all: all.length };
      };
      const got = await exportInRoom(m.ctx, "qa-cancel", m.args, roomOf(m), {
        jobs,
        env: (spec, runs): Record<string, string> => {
          if (runs.length !== 2) return {};
          jobs.cancelFiles.set(spec.id, cancelFile);
          cancelled = cancelWhileDrawing(runs[1], runs[0].spec.id);
          return { ARTDADDY_QA_RENDER_CANCEL_FILE: cancelFile };
        },
      });
      expect(got.runs, runsOf(got)).toHaveLength(2);
      // What the process list is read by: every command of the run that draws names this test's folder.
      for (const command of commands(got.runs[1].spec))
        expect(command.join(" "), "a command of the cancelled run").toContain(path.basename(ROOT));
      const running = await cancelled!;
      expect(
        running.here.length,
        `of ${running.all} ffmpeg on the PC, ${runsOf(got)}`,
      ).toBeGreaterThan(0);
      expect(got.ended, runsOf(got)).toMatchObject({ state: "cancelled" });
      const said = /native render qa cancelled: (\{.*\})/.exec(got.runs[1].text);
      expect(said, runsOf(got)).not.toBeNull();
      // What the app process did with the cancelled job, then what its follow-ups left (jobs.rs).
      const app = JSON.parse(said![1]) as { left_in_scratch: [string, number][] } & Rec;
      expect(app).toMatchObject({
        killed: true,
        scratch_after: false,
        staged_after: false,
        delivered: false,
      });
      expect(
        app.left_in_scratch.filter(([name]) => {
          const kind = kindOf(name);
          // Plus ffmpeg's intermediate formats, which the app never imports.
          return kind === "video" || kind === "audio" || /\.(nut|ts|pcm|raw)$/i.test(name);
        }),
      ).toEqual([]);
      for (const run of got.runs) {
        if (run.spec.cwd) expect(existsSync(run.spec.cwd), "the page's scratch").toBe(false);
        expect(existsSync(commands(run.spec).at(-1)!.at(-1)!), "the staged file").toBe(false);
      }
      expect(existsSync(got.delivered), "no file").toBe(false);
      let left = ffmpegHere();
      for (let i = 0; left.length && i < 20; i++) {
        await new Promise((r) => setTimeout(r, 500));
        left = ffmpegHere();
      }
      expect(left, "no ffmpeg of this test still runs").toEqual([]);
      report({ qa: "cancel during the restart", ffmpegAtCancel: running.here.length, app });
    },
    1_800_000,
  );

  it.skipIf(!REAL).each(["changed", "removed"])(
    "footage %s while the first attempt drew it: not started again, and the first failure shows",
    async (what) => {
      const m = await measured(project); // The room's numbers only.
      // A project of its own on its own copy of the footage, which this case changes or removes: no other test's footage is touched.
      const footage = joinPath(ROOT, `footage-${what}.mp4`);
      const own = segmented(`${project.name}-footage-${what}`, footage);
      const { ctx, args } = await builtIn(own, joinPath(ROOT, own.name));
      const got = await exportInRoom(ctx, `qa-${what}`, args, roomOf(m), {
        meanwhile: async () => {
          if (what === "changed") await fsp.appendFile(footage, "another video");
          else await fsp.rm(footage);
        },
      });
      expect(got.runs, runsOf(got)).toHaveLength(1);
      expect(got.ended, runsOf(got)).toMatchObject({ state: "failed", canRetry: true });
      const failed = got.ended!;
      const shown = limitThatFired(`${failed.error}\n${failed.stderrTail ?? ""}`, {});
      expect(shown, `the first failure: ${failed.error}`).toBe("scratch");
      expect(existsSync(got.delivered), "no file").toBe(false);
      // What the app decided, last: what the person sees above holds where no restart exists too.
      expect(
        got.decisions.map((decision) => decision.record),
        runsOf(got),
      ).toEqual(["eligible", "refused_at_door"]);
      expect(failedAgainWords(failed.restartReason, failed.error, failed.stderrTail)).toBeNull();
      report({
        qa: `footage ${what}`,
        attempts: got.runs.map((run) => run.code),
        error: failed.error,
        attempt: failed.attempt,
      });
    },
    1_800_000,
  );
});

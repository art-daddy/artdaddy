// A picture above 1440p that the graphics chip encodes is drawn and encoded in ONE command (art-daddy/backlog#474, fix 2), through the real
// export door, the queue and the app's job supervisor (the native test program for the streamed engine: real named pipes, the shipped ffmpeg).
//
// The streamed engine exists to bound x264's frame and lookahead memory above 2560 x 1440. A file the chip encodes keeps no x264 buffers, so
// the Automatic engine gives such a picture one pass: the streamed producer's drawing, with its thread limits, straight into the chip's encoder,
// with no lossless intermediate written and read back. What must not change is the picture. For each project the door's own Automatic export
// (one pass) and the same project exported with the streamed engine chosen by hand (the command Automatic gave it before) are compared frame by
// frame, on the delivered files:
//   - the frames handed to the encoder, on any machine: in both jobs the chip's encode is swapped for a lossless one (a lossless stream decodes
//     to exactly the frames it was given), and every decoded frame's checksum must be equal, and the sound's;
//   - the chip's own files, where this PC's chip encodes (the lab PC's is AMD): every decoded frame equal.
// The projects are the ones the change reaches: a 4K one-clip project with its sound, a 4K project of cuts with a full-range photo and a caption
// delivered at 1080p, a 4K project at 60 frames a second delivered at 30, two 40-second projects of two clips of other ranges and depths
// (standard then full range, full range then 10-bit HDR) at one frame a second, in one part of the streamed engine, delivered at 480p, a
// second of 4K at 30 and at 60 frames a second delivered at 480p, and two documents in seconds that end between two frames (1.000001 s at one
// frame a second, 1.02 s at 25) delivered at 480p, which the one pass draws over the streamed engine's window of them (the narrow check of
// #154, round 3: drawn as it is, the first put the end card a frame later). All are branded (the watermark and the end card every export gets).
// The change must not reach an export the streamed engine draws in more than one part: each part's producer draws only its own sources, and one
// command drawing all of them is not always the same picture. Two projects cross a part's end with sources of other colour ranges (standard
// then full range, full range then 10-bit HDR) and must keep the streamed engine's parts (review of art-daddy/artdaddy#154: 31 of 62 frames
// differed in one pass): since phase 3 (exportSegments.ts) Automatic draws them in segments at those parts, so the frames handed to the chip
// must be the streamed export's, frame for frame, and the chip's own files as many frames at the same times, within the picture rule. Nor an
// export at a frame rate that is not whole, whose streamed window of the timeline is the render's own
// count of frames: a second of 4K at 29.97 and at 59.94 must be the streamed export's frames and their count (the narrow check of #154: the end
// card came one frame later, and a frame more).
//   npx vitest run --config vitest.smoke.config.ts src/timeline/chipOnePass.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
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
import { chipEncodeArgs } from "./chipTest";
import { ctxApplyOp, ensureTimeline } from "./engine";
import { CHIP_PREFERENCE, chipVideoArgs, type ChipMaker, type SizeClass } from "./exportEncoder";
import { exportTool } from "./exportItems";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool, addTextClipsTool } from "./placement";

type Rec = Record<string, unknown>;

// The app finds the brand assets and the fonts in its resource folder; so does the test, so every export carries the branding a person's does.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

// The chip's lookup answers with this PC's working maker, or with AMD as a stand-in where none works (the jobs then encode losslessly only).
const chipState = vi.hoisted(() => ({ maker: "amd" as ChipMaker }));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: SizeClass) => ({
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

const ROOT = joinPath(os.tmpdir(), `artdaddy-chip-one-pass-${Date.now()}`);
const OUT = path.resolve(process.env.ARTDADDY_QA_CHIP_ONE_PASS_OUT || "reports/qa/chip-one-pass");

/** The first maker whose encoder runs on this PC, in the app's order of preference, or null. */
async function workingMaker(): Promise<ChipMaker | null> {
  await fsp.mkdir(ROOT, { recursive: true });
  for (const maker of CHIP_PREFERENCE) {
    const out = joinPath(ROOT, `works-${maker}.mp4`);
    const r = await nodeRunner.run("ffmpeg", chipEncodeArgs(maker, "uhd", out));
    await fsp.rm(out, { force: true });
    if (r.code === 0) return maker;
  }
  return null;
}
const REAL = await workingMaker();
chipState.maker = REAL ?? "amd";

const manifest: Rec[] = [];

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(OUT, { recursive: true });
});
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.writeFile(
    path.join(OUT, "manifest.json"),
    JSON.stringify({ chip: REAL, projects: manifest }, null, 2),
  );
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

const sources: Record<string, string> = {};

/** A moving 4K test pattern with a tone, made once per rate. */
async function pattern(fps: number, seconds: number): Promise<string> {
  const key = `${fps}-${seconds}`;
  if (sources[key]) return sources[key];
  const file = joinPath(ROOT, `pattern-${key}.mp4`);
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=3840x2160:r=${fps}:d=${seconds},noise=alls=6:allf=t`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-g", String(fps),
    // Tagged as a camera's or a phone's file is: BT.709, standard range, chroma on the left. The export must give the streamed engine's
    // pictures whatever the tags (they decide what the watermark and the end card are converted with).
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-chroma_sample_location", "left",
    "-c:a", "aac", "-b:a", "128k", "-shortest", file,
  ]); // prettier-ignore
  return (sources[key] = file);
}

/** A full-range (JPEG) photo, which the export brings to TV range on its way out. */
async function photo(): Promise<string> {
  const file = joinPath(ROOT, "photo.jpg");
  if (!existsSync(file))
    await ff(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=3000x2000:r=1:d=1", "-frames:v", "1", "-pix_fmt", "yuvj420p", file]); // prettier-ignore
  return file;
}

/** How a source's frames are stored and tagged. */
const LOOKS = {
  // A camera's or a phone's file: BT.709, standard range.
  "bt709-tv": {
    pixFmt: "yuv420p",
    scale: "out_color_matrix=bt709:out_range=tv",
    params: "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
    extra: [] as string[],
  },
  // Full range: a screen recording, some phones.
  "bt709-pc": {
    pixFmt: "yuv420p",
    scale: "out_color_matrix=bt709:out_range=pc",
    params: "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=pc",
    extra: [] as string[],
  },
  // 10-bit HDR: BT.2020 with the PQ curve, standard range.
  hdr10: {
    pixFmt: "yuv420p10le",
    scale: "out_color_matrix=bt2020:out_range=tv",
    params: "color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
    extra: ["-profile:v", "high10"],
  },
};
type Look = keyof typeof LOOKS;

/** `seconds` of a moving 4K test pattern at one frame a second in one look, made once per look. */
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

/** Two clips of `seconds` each, `first` then `second`, at one frame a second on a 4K canvas, delivered at 480p. */
function twoLooks(first: Look, second: Look, seconds: number): Project {
  return {
    name: `4k-1fps-${first}-then-${second}-${2 * seconds}s-to-480p`,
    canvas: { width: 3840, height: 2160, fps: 1 },
    build: async (ctx) => {
      const a = await libRef(ctx, await looked(first, seconds), "video");
      const b = await libRef(ctx, await looked(second, seconds), "video");
      await place(ctx, [
        { media_ref: a, timeline_in: 0, source_span: [0, seconds], with_audio: false },
        { media_ref: b, timeline_in: seconds, source_span: [0, seconds], with_audio: false },
      ]);
      return { resolution: "480p" };
    },
  };
}

async function place(ctx: ClientToolContext, entries: Rec[]): Promise<void> {
  const placed = (await addClipsTool({ entries }, ctx)) as Rec;
  expect(placed.ok, JSON.stringify(placed).slice(0, 400)).toBe(true);
}

/** One 4K clip with its sound, `seconds` long, in a document whose positions are seconds (`units: "seconds"`, as a project made elsewhere can
 *  carry them; the app's own are frames), on a 4K canvas at `fps`, delivered at 480p. */
function inSeconds(fps: number, seconds: number): Project {
  return {
    // No dot in the name: the export takes what follows the last dot for an extension.
    name: `4k-${fps}fps-${String(seconds).replace(".", "-")}s-in-seconds-to-480p`,
    canvas: { width: 3840, height: 2160, fps },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(fps, 2), "video");
      await place(ctx, [{ media_ref: ref, timeline_in: 0, source_span: [0, 1], with_audio: true }]);
      const timed = (await ctxApplyOp(ctx, "seconds", (timeline) => {
        timeline.units = "seconds";
        for (const track of timeline.tracks)
          for (const clip of track.clips ?? []) {
            clip.timeline_in = 0;
            clip.timeline_out = seconds;
            clip.source_in = 0;
            clip.source_out = seconds;
          }
      })) as Rec;
      expect(timed.ok, JSON.stringify(timed).slice(0, 400)).toBe(true);
      return { resolution: "480p" };
    },
  };
}

interface Project {
  name: string;
  canvas: { width: number; height: number; fps: number };
  build: (ctx: ClientToolContext) => Promise<Rec>;
}

const PROJECTS: Project[] = [
  {
    name: "4k-one-clip",
    canvas: { width: 3840, height: 2160, fps: 30 },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(30, 2), "video");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0.5, 1.5], with_audio: true },
      ]);
      return {};
    },
  },
  {
    name: "4k-cuts-photo-caption-to-1080p",
    canvas: { width: 3840, height: 2160, fps: 30 },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(30, 2), "video");
      const still = await libRef(ctx, await photo(), "image");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0, 0.4], with_audio: true },
        { media_ref: ref, timeline_in: 12, source_span: [1, 1.4], with_audio: true },
        { media_ref: still, timeline_in: 24, timeline_out: 36 },
      ]);
      const text = (await addTextClipsTool(
        {
          entries: [
            {
              timeline_in: 6,
              timeline_out: 30,
              content: "One pass",
              style: { preset: "headline" },
            },
          ],
        },
        ctx,
      )) as Rec;
      expect(text.ok, JSON.stringify(text).slice(0, 400)).toBe(true);
      return { resolution: "1080p" };
    },
  },
  {
    name: "4k60-cuts-to-30fps",
    canvas: { width: 3840, height: 2160, fps: 60 },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(60, 2), "video");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0, 0.4], with_audio: false },
        { media_ref: ref, timeline_in: 24, source_span: [1.2, 1.6], with_audio: false },
      ]);
      return { fps: 30 };
    },
  },
  // Sources of other ranges and depths in ONE part of the streamed engine (two 20-second clips at one frame a second): one producer draws
  // both, as the one pass does.
  twoLooks("bt709-tv", "bt709-pc", 20),
  twoLooks("bt709-pc", "hdr10", 20),
  // A second at a whole rate, delivered at 480p: the narrow check's projects at 30 and 60 a second, where the streamed engine's window is the
  // canvas's own (their rates that are not whole stream, below).
  {
    name: "4k-30fps-30-frames-to-480p",
    canvas: { width: 3840, height: 2160, fps: 30 },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(30, 2), "video");
      await place(ctx, [{ media_ref: ref, timeline_in: 0, source_span: [0, 1], with_audio: true }]);
      return { resolution: "480p" };
    },
  },
  {
    name: "4k60-60-frames-to-480p",
    canvas: { width: 3840, height: 2160, fps: 60 },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(60, 2), "video");
      await place(ctx, [{ media_ref: ref, timeline_in: 0, source_span: [0, 1], with_audio: true }]);
      return { resolution: "480p" };
    },
  },
  // A document in seconds that ends between two of the render's frames, delivered at 480p: the narrow check's project (1.000001 s at one frame
  // a second: drawn as it is, the end card came a frame later, 2 of 4 frames other and 3 with the chip) and one the streamed engine rounds up
  // (1.02 s at 25, 25.5 frames). The one pass draws the streamed engine's window of it: the streamed export's frames and their count.
  inSeconds(1, 1.000001),
  inSeconds(25, 1.02),
];

const tokens = (args: readonly string[], seq: readonly string[], from = 0): number => {
  for (let i = from; i + seq.length <= args.length; i++)
    if (seq.every((token, offset) => args[i + offset] === token)) return i;
  return -1;
};

/** The command that encodes the delivered file: the one command of a one-pass job, the final step of a streamed one. */
function encoding(spec: JobSpec): string[] {
  return spec.steps?.length ? spec.steps[spec.steps.length - 1] : spec.args;
}

/** The same job with every encode on the chip swapped for a lossless one, and its file written to `file`: the frames it decodes to are the
 *  frames handed to the encoder. The one command of a one-pass job, the final of a streamed one, each segment of a segmented one (whose join
 *  copies what the segments encoded). */
function lossless(spec: JobSpec, file: string): JobSpec {
  const copy = structuredClone(spec);
  const chip = chipVideoArgs(chipState.maker, "medium");
  let swapped = 0;
  const commands = [copy.args, ...(copy.steps ?? [])].map((command) => {
    const args = [...command];
    const at = args.lastIndexOf("-c:v");
    if (at < 0 || args[at + 1] !== chip.codec) return args;
    const rate = tokens(args, chip.rate, at);
    expect(rate, "the chip's own rate control").toBeGreaterThan(at);
    args.splice(rate, chip.rate.length, "-preset", "ultrafast", "-qp", "0");
    args[at + 1] = "libx264";
    swapped++;
    return args;
  });
  expect(swapped, "the job encodes on the chip").toBeGreaterThan(0);
  const last = commands[commands.length - 1];
  last[last.length - 1] = file;
  copy.args = commands[0];
  if (copy.steps?.length) copy.steps = commands.slice(1);
  return copy;
}

async function run(spec: JobSpec): Promise<{ code: number | null; stderr: string }> {
  if (!spec.steps?.length)
    return nodeRunner.run("ffmpeg", spec.args, undefined, spec.cwd ?? undefined);
  return runNativeRenderSequence(spec);
}

/** Where a job's file landed: its own path, or the native program's name for a streamed delivery beside it. */
function landed(file: string): string | null {
  return (
    [file, path.join(path.dirname(file), "native-sequence-delivered.mkv")].find((f) =>
      existsSync(f),
    ) ?? null
  );
}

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

interface Exported {
  spec: JobSpec;
  /** The delivered file as the app made it (the chip's own encode, where this PC's chip works). */
  delivered: string | null;
  /** The same job with the encode swapped for a lossless one. */
  frames: string | null;
}

async function exportOnce(
  project: Project,
  engine: "auto" | "partition-pipes-v1",
): Promise<Exported> {
  const label = `${project.name}-${engine === "auto" ? "automatic" : "streamed"}`;
  const dir = joinPath(ROOT, label);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool(project.canvas, ctx)) as Rec).ok).toBe(true);
  const args = await project.build(ctx);
  useExportJob.setState({ engine });
  const framesDir = joinPath(ROOT, `${label}-frames`);
  await fsp.mkdir(framesDir, { recursive: true });
  const framesFile = joinPath(framesDir, "lossless.mp4");
  const got: { spec?: JobSpec; lossless?: { code: number | null; stderr: string } } = {};
  const jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(ctx.store);
  jobs.onStart = async (spec) => {
    try {
      got.spec = structuredClone(spec);
      got.lossless = await run(lossless(spec, framesFile));
      // As built: the chip's own encode where it works here; elsewhere the lossless job's file stands in for the delivery.
      const made = REAL ? await run(spec) : await run(lossless(spec, encoding(spec).at(-1)!));
      jobs.exit(spec.id, made.code, made.stderr.slice(-1500));
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  const res = (await exportTool({ name: label, ...args }, { ...ctx, exportMode: "fast" })) as Rec;
  expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
  const ended = await whenExportEnds(String(res.job_id));
  expect(ended?.state, JSON.stringify(ended).slice(0, 800)).toBe("done");
  expect(got.lossless?.code, got.lossless?.stderr.slice(-1500)).toBe(0);
  return {
    spec: got.spec!,
    delivered: await ctx.store.exportPath(`${label}.mp4`),
    frames: landed(framesFile),
  };
}

describe("a picture above 1440p the graphics chip encodes, exported in one pass", () => {
  for (const project of PROJECTS)
    it(`${project.name}: one command, and the pictures and sound of the streamed export`, async () => {
      const automatic = await exportOnce(project, "auto");
      const streamed = await exportOnce(project, "partition-pipes-v1");

      // The door's own Automatic export is ONE command on the chip, every input and the graph on one thread; the hand-picked engine streams.
      const one = automatic.spec;
      expect(one.meta.renderTransport, "Automatic: one pass").toBeUndefined();
      expect(one.steps ?? [], "one command").toEqual([]);
      const command = one.args;
      expect(command[command.lastIndexOf("-c:v") + 1]).toBe(
        chipVideoArgs(chipState.maker, "medium").codec,
      );
      expect(
        command[command.indexOf("-filter_complex_threads") + 1],
        "the graph on one thread",
      ).toBe("1");
      const inputs = command.flatMap((arg, index) => (arg === "-i" ? [index] : []));
      for (const at of inputs) {
        const own = command.slice(0, at);
        const threads = own.lastIndexOf("-threads:v");
        const before = own.lastIndexOf("-i");
        expect(
          threads > before && own[threads + 1] === "1",
          `${command[at + 1]}: one decoder thread`,
        ).toBe(true);
      }
      expect(streamed.spec.meta.renderTransport, "chosen by hand: streamed").toBe(
        "partition-pipes-v1",
      );

      // The frames handed to the encoder: every decoded frame of the two lossless files, and the sound.
      expect(automatic.frames, "the one pass delivered its lossless file").not.toBeNull();
      expect(streamed.frames, "the streamed export delivered its lossless file").not.toBeNull();
      const pictures = {
        one: await checksums(automatic.frames!, "v"),
        streamed: await checksums(streamed.frames!, "v"),
      };
      expect(pictures.one.length, "frames").toBeGreaterThan(0);
      expect(pictures.one.length, "as many frames").toBe(pictures.streamed.length);
      const differ = pictures.one.flatMap((sum, index) =>
        sum === pictures.streamed[index] ? [] : [index],
      );
      expect(differ, "the frames that differ from the streamed export's").toEqual([]);
      const audible = {
        one: (await probe(automatic.frames!)).hasAudio,
        streamed: (await probe(streamed.frames!)).hasAudio,
      };
      expect(audible.one, "sound in one and not the other").toBe(audible.streamed);
      if (audible.one)
        expect(await checksums(automatic.frames!, "a"), "the sound").toEqual(
          await checksums(streamed.frames!, "a"),
        );

      // Where this PC's chip encodes, its own two files: every decoded frame equal.
      const entry: Rec = {
        project: project.name,
        frames: pictures.one.length,
        chip: REAL,
        oneCommand: command.length,
        streamedSteps: streamed.spec.steps?.length ?? 0,
      };
      if (REAL) {
        const chipFiles = {
          one: await checksums(automatic.delivered!, "v"),
          streamed: await checksums(streamed.delivered!, "v"),
        };
        entry.chipFrames = chipFiles.one.length;
        entry.chipBytes = [
          (await fsp.stat(automatic.delivered!)).size,
          (await fsp.stat(streamed.delivered!)).size,
        ];
        const chipDiffer = chipFiles.one.flatMap((sum, index) =>
          sum === chipFiles.streamed[index] ? [] : [index],
        );
        entry.chipDiffer = chipDiffer.length;
        expect(chipFiles.one.length, "the chip's files: as many frames").toBe(
          chipFiles.streamed.length,
        );
        expect(chipDiffer, "the chip's files: the frames that differ").toEqual([]);
      }
      manifest.push(entry);
      console.log(`[chip one pass] ${JSON.stringify(entry)}`);
    }, 900_000);
});

// ---- An export the streamed engine draws in more than one part -----------------------------------------------------------------------------
// The streamed engine draws an export longer than one part (exportOptions.ts STREAMED_PART_SECONDS) with several producers, each drawing only
// its own part's sources into its own lossless intermediate. One command drawing all of them is not always the same picture: two 31-second
// clips of different colour ranges on either side of a part's end, at one frame a second on a 4K canvas delivered at 480p, gave 31 of 62
// other frames from frame 31 (review of art-daddy/artdaddy#154). So the one pass never takes such an export. Since phase 3 of
// art-daddy/backlog#474 (exportSegments.ts), Automatic draws such a long export the chip encodes in segments: each of the streamed engine's parts
// drawn by a command of its own, as its producer draws it, and encoded by the chip into a file of its own, the files joined by copying. These
// pin it on real media: the frames handed to the chip are the streamed export's, frame for frame; the chip's own files have as many frames at
// the same times, the first segment is the same encode of the same frames, and the picture after the join is within the picture rule (VMAF 98
// or higher on average, no frame below 95: the owner's choice for long exports, 10 Dec 2026).

/** Two clips of 31 seconds, `first` then `second`: the streamed engine draws them in two parts, a clip each. */
const PART_PROJECTS: Project[] = [
  twoLooks("bt709-tv", "bt709-pc", 31),
  twoLooks("bt709-pc", "hdr10", 31),
];

/** The producers of a streamed job: its commands that write the lossless intermediate (a job's first command is its own `args`, the rest its
 *  `steps`, jobSupervisor.ts `supervisedRunner`). */
const producers = (spec: JobSpec): number =>
  [spec.args, ...(spec.steps ?? [])].filter((command) => command.includes("ffv1")).length;

/** Every video frame's time in `file`, from its own packets. (A frame that carries side data, as an encode's first frame carries its encoder's
 *  note, gets a field more in ffprobe's csv: only the time is kept.) */
async function frameTimes(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file,
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(",")[0]);
}

/** VMAF, PSNR and SSIM of `distorted` against `reference`, frame by frame: the mean and the lowest frame of each. */
async function pictureScores(reference: string, distorted: string, dir: string): Promise<Rec> {
  await fsp.mkdir(dir, { recursive: true });
  const r = await nodeRunner.run(
    "ffmpeg",
    [
      "-v", "error", "-i", distorted, "-i", reference,
      "-lavfi", "[0:v][1:v]libvmaf=log_fmt=json:log_path=vmaf.json:feature=name=psnr|name=float_ssim:n_threads=4",
      "-f", "null", "-",
    ],
    undefined,
    dir,
  ); // prettier-ignore
  expect(r.code, r.stderr.slice(-800)).toBe(0);
  const report = JSON.parse(await fsp.readFile(path.join(dir, "vmaf.json"), "utf8")) as {
    frames: { metrics: Record<string, number> }[];
  };
  const summary = (name: string) => {
    const values = report.frames.map((frame) => frame.metrics[name]);
    return {
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      min: Math.min(...values),
    };
  };
  return {
    frames: report.frames.length,
    vmaf: summary("vmaf"),
    psnr_y: summary("psnr_y"),
    ssim: summary("float_ssim"),
  };
}

describe("an export the streamed engine draws in more than one part, from sources of other colour ranges across a part's end", () => {
  for (const project of PART_PROJECTS)
    it(`${project.name}: drawn in segments at the streamed engine's parts, the streamed export's frames handed to the chip`, async () => {
      const automatic = await exportOnce(project, "auto");
      const streamed = await exportOnce(project, "partition-pipes-v1");

      // The frames handed to the encoder: every decoded frame of the two lossless files.
      expect(automatic.frames, "Automatic delivered its lossless file").not.toBeNull();
      expect(streamed.frames, "the streamed export delivered its lossless file").not.toBeNull();
      const pictures = {
        automatic: await checksums(automatic.frames!, "v"),
        streamed: await checksums(streamed.frames!, "v"),
      };
      const differ = pictures.automatic.flatMap((sum, index) =>
        sum === pictures.streamed[index] ? [] : [index],
      );
      const plan = automatic.spec.meta.plan as { stepRoles?: string[]; stepDurations?: number[] };
      const entry: Rec = {
        project: project.name,
        frames: pictures.automatic.length,
        differ: differ.length,
        firstDiffer: differ[0] ?? null,
        automatic: automatic.spec.meta.renderTransport ?? "step sequence",
        roles: plan.stepRoles ?? null,
        producers: { automatic: producers(automatic.spec), streamed: producers(streamed.spec) },
        chip: REAL,
      };
      manifest.push(entry);
      expect(pictures.automatic.length, "frames").toBeGreaterThan(60);
      expect(pictures.automatic.length, "as many frames").toBe(pictures.streamed.length);
      expect(differ, "the frames that differ from the streamed export's").toEqual([]);

      // Automatic draws it in segments, one for each of the streamed engine's parts, joined last: never in one command, and with no lossless
      // intermediate.
      expect(producers(streamed.spec), "the streamed engine's producers").toBeGreaterThan(1);
      expect(automatic.spec.meta.renderTransport, "Automatic: a sequence of steps").toBeUndefined();
      expect(
        plan.stepRoles,
        "Automatic: a segment for each of the streamed engine's parts, then the join",
      ).toEqual([...Array.from({ length: producers(streamed.spec) }, () => "segment"), "join"]);
      expect(producers(automatic.spec), "Automatic: no lossless intermediate").toBe(0);

      // Where this PC's chip encodes, its own two files: as many frames at the same times, the first segment the same encode of the same frames,
      // and the picture after the join within the picture rule.
      if (REAL) {
        const chipFiles = {
          automatic: await checksums(automatic.delivered!, "v"),
          streamed: await checksums(streamed.delivered!, "v"),
        };
        expect(chipFiles.automatic.length, "the chip's files: as many frames").toBe(
          chipFiles.streamed.length,
        );
        expect(
          await frameTimes(automatic.delivered!),
          "the chip's files: every frame's time",
        ).toEqual(await frameTimes(streamed.delivered!));
        const first = Math.round(plan.stepDurations![0] * project.canvas.fps);
        expect(first, "the first segment's frames").toBe(31);
        expect(chipFiles.automatic.slice(0, first), "the first segment: the same encode").toEqual(
          chipFiles.streamed.slice(0, first),
        );
        const scores = await pictureScores(
          streamed.delivered!,
          automatic.delivered!,
          joinPath(ROOT, `${project.name}-picture`),
        );
        entry.chipDiffer = chipFiles.automatic.filter(
          (sum, index) => sum !== chipFiles.streamed[index],
        ).length;
        entry.picture = scores;
        const vmaf = scores.vmaf as { mean: number; min: number };
        expect(vmaf.mean, "VMAF on average").toBeGreaterThanOrEqual(98);
        expect(vmaf.min, "VMAF at the lowest frame").toBeGreaterThanOrEqual(95);
      }
      console.log(`[chip one pass, parts in segments] ${JSON.stringify(entry)}`);
    }, 900_000);
});

// ---- A frame rate that is not whole ---------------------------------------------------------------------------------------------------
// The render counts whole frames a second (the canvas's rate cut to a whole number), and the streamed engine draws the frames of that count
// that its window holds, so at 29.97 or 59.94 its window of the timeline is not the canvas's own length, and one pass drawing that length puts
// the end card elsewhere: at 29.97, 30 project frames gave 88 frames either way with 59 of them other (the card one frame later); at 59.94,
// 60 project frames gave 180 frames against 179 (the narrow check of art-daddy/artdaddy#154, on real footage, real h264_amf and lossless).
// Such an export keeps the streamed engine, and these pin it with the same door. The canvas tool keeps a rate whole (canvas.ts
// `resolveCanvas`), so the document is given the rate directly, as a project made elsewhere can carry it; its frames stay its frames.

/** A second of a 4K clip with its sound, `frames` project frames at `fps`, delivered at 480p. */
function atRate(fps: number, frames: number): Project {
  const whole = Math.round(fps);
  return {
    // No dot in the name: the export takes what follows the last dot for an extension.
    name: `4k-${String(fps).replace(".", "-")}fps-${frames}-frames-to-480p`,
    canvas: { width: 3840, height: 2160, fps: whole },
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(whole, 2), "video");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0, frames / whole], with_audio: true },
      ]);
      const rated = (await ctxApplyOp(ctx, "rate", (timeline) => {
        timeline.canvas.fps = fps;
      })) as Rec;
      expect(rated.ok, JSON.stringify(rated).slice(0, 400)).toBe(true);
      return { resolution: "480p" };
    },
  };
}

const RATE_PROJECTS: Project[] = [atRate(29.97, 30), atRate(59.94, 60)];

describe("an export at a frame rate that is not whole", () => {
  for (const project of RATE_PROJECTS)
    it(`${project.name}: streamed as the engine chosen by hand streams it, every frame and their count`, async () => {
      const automatic = await exportOnce(project, "auto");
      const streamed = await exportOnce(project, "partition-pipes-v1");

      // The frames handed to the encoder: every decoded frame of the two lossless files, and the sound.
      expect(automatic.frames, "Automatic delivered its lossless file").not.toBeNull();
      expect(streamed.frames, "the streamed export delivered its lossless file").not.toBeNull();
      const pictures = {
        automatic: await checksums(automatic.frames!, "v"),
        streamed: await checksums(streamed.frames!, "v"),
      };
      const differ = pictures.automatic.flatMap((sum, index) =>
        sum === pictures.streamed[index] ? [] : [index],
      );
      const entry: Rec = {
        project: project.name,
        frames: { automatic: pictures.automatic.length, streamed: pictures.streamed.length },
        differ: differ.length,
        firstDiffer: differ[0] ?? null,
        automatic: automatic.spec.meta.renderTransport ?? "one pass",
        chip: REAL,
      };
      console.log(`[chip one pass, rate] ${JSON.stringify(entry)}`);
      manifest.push(entry);
      expect(pictures.automatic.length, "as many frames as the streamed export").toBe(
        pictures.streamed.length,
      );
      expect(differ, "the frames that differ from the streamed export's").toEqual([]);
      expect(await checksums(automatic.frames!, "a"), "the sound").toEqual(
        await checksums(streamed.frames!, "a"),
      );

      // Automatic draws it as the streamed engine does.
      expect(automatic.spec.meta.renderTransport, "Automatic: streamed").toBe("partition-pipes-v1");

      // Where this PC's chip encodes, its own two files: as many frames, every one equal.
      if (REAL) {
        const chipFiles = {
          automatic: await checksums(automatic.delivered!, "v"),
          streamed: await checksums(streamed.delivered!, "v"),
        };
        expect(chipFiles.automatic, "the chip's files").toEqual(chipFiles.streamed);
      }
    }, 900_000);
});

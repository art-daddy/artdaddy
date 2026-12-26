// The streamed export delivers the same file whatever number of threads its final step reads the intermediate on
// (art-daddy/backlog#474), for every kind of project the streamed engine serves, through the real export door and the app's own
// job supervisor (the native test program: real named pipes, the shipped ffmpeg).
//
// The streamed engine (partition-pipes-v1) draws each part of the timeline in a producer that writes a lossless FFV1 intermediate, and
// a final command reads it back and encodes the delivered file. A final the graphics chip encodes reads on as many threads as the
// producers cut slices, a final the processor (x264) encodes on one (intermediateRead.smoke.e2e.ts proves that a read on the slices
// spreads over them, on one shape). This walks the shapes that test does not:
// a 4K canvas on the graphics chip and on the processor, 4K delivered at smaller sizes, other qualities and rates, a vertical project
// of many sources, a project of many layers with titles, captions, a crossfade, effects and music, a project with several sound
// tracks, a clip exported on its own (the clip door), a canvas whose intermediate is not sliced (6K; the canvas tool refuses a side
// under 64 px, where slicing also stops) and a one-pass project. The files are unbranded (see the resource mock below).
// The 6K project is a picture above 4096 x 4096 that x264 delivers with one producer, which the Automatic engine draws in one command
// (art-daddy/backlog#599): it is exported on the streamed engine chosen by hand, and again under Automatic, which must draw it in one
// command and deliver the streamed engine's file, byte for byte.
// For each streamed one the same job is run twice through the supervisor: as the export built it, and with the final's read on ONE
// thread (the command before #474), and the two delivered files must be byte for byte the same, except where x264 on several threads
// codes the same frames otherwise from one run to the next (art-daddy/backlog#1080, `onlyEncoderNoise`). What each export did (its engine,
// the producers' slices, the read's threads, the encoder, the files' hashes) is written to a manifest, so the same file run on two
// builds can be compared build against build (ARTDADDY_QA_READ_SHAPES_OUT names the folder; reports/qa/read-shapes otherwise).
//   npx vitest run --config vitest.smoke.config.ts src/timeline/intermediateReadShapes.smoke.e2e.ts
import { createHash } from "node:crypto";
import { createReadStream, existsSync, promises as fsp } from "node:fs";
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
  resetE2EDocuments,
  runNativeRenderSequence,
} from "../tools/__e2e";
import { chipEncodeArgs } from "./chipTest";
import { ensureTimeline, loadTimeline } from "./engine";
import { CHIP_PREFERENCE, type ChipMaker, type SizeClass } from "./exportEncoder";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { setCanvasTool, addTrackTool } from "./ops";
import { addClipsTool, addTextClipsTool } from "./placement";
import { exportTool } from "./exportItems";
import { applyEffectsTool, setTransitionTool } from "./props";

type Rec = Record<string, unknown>;

// Captions are drawn with the bundled fonts, which the app finds through its resource folder, so the test finds them there too. The
// brand folder is left out on purpose: this file is about what the read's threads change, which the unbranded file shows byte for byte;
// the branded join to the end card is endCardJoin.smoke.e2e.ts's (it raced the video's last frame until art-daddy/backlog#484 was fixed).
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return {
    resolveResource: async (r: string) => {
      if (/brand/.test(r)) throw new Error("no brand folder in this test");
      return p.resolve(process.cwd(), "src-tauri", r);
    },
  };
});

// The chip's lookup answers with whichever maker's encoder this PC really has (found below by encoding with it), as exportChip does.
const chipState = vi.hoisted(() => ({ maker: null as ChipMaker | null }));
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: SizeClass) => ({
      chip: chipState.maker
        ? {
            maker: chipState.maker,
            adapter: { maker: chipState.maker, device: "smoke", driver: "0" },
            sizeClass,
            ok: true as const,
            result: "passed" as const,
            ssimMilli: 0,
            ms: 0,
          }
        : null,
      events: [],
    })),
  };
});

const ROOT = joinPath(os.tmpdir(), `artdaddy-read-shapes-${Date.now()}`);
const OUT = path.resolve(process.env.ARTDADDY_QA_READ_SHAPES_OUT || "reports/qa/read-shapes");
const CONCAT_INPUT = ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"];
/** How long the native program waits for one render to end before it stops it and prints where it stood. Its own default, two
 *  minutes, is what failed vertical-40-sources on the lab PC and on a macOS 15 runner: the one-thread reference stood at
 *  progress=end with the right file when the wait ran out, and the program cancelled its pipe (cargo finished in about 124 s on
 *  both; art-daddy/backlog#540). The same renders took 74 to 90 s each with the case run alone. The wait is not what this file
 *  tests, so it is set where only a hung render reaches it, as the 8K case's is (art-daddy/backlog#611): ten minutes, about five
 *  times the slowest render seen. */
const RENDER_WAIT_MS = 10 * 60_000;
const NATIVE_WAIT = { ARTDADDY_QA_RENDER_WAIT_MS: String(RENDER_WAIT_MS) };
/** A case runs at most two native renders, one after the other (the one-thread reference, then the export's own), so its limit is
 *  longer than both waits: a hung render ends with the program's own account of it, never with vitest leaving the render running. */
const CASE_TIMEOUT_MS = 2 * RENDER_WAIT_MS + 5 * 60_000;

// The Mac's encoder (VideoToolbox) is left out: on GitHub's macOS runner it encodes the same frames to different bytes from one
// run to the next (art-daddy/backlog#597), so the byte-for-byte comparison below cannot be made with it. What this file proves does
// not depend on the maker: every chip's final reads on the producers' slices (render.ts, intermediateDecoder).
async function workingMaker(): Promise<ChipMaker | null> {
  await fsp.mkdir(ROOT, { recursive: true });
  for (const maker of CHIP_PREFERENCE.filter((m) => m !== "apple")) {
    const out = joinPath(ROOT, `works-${maker}.mp4`);
    const r = await nodeRunner.run("ffmpeg", chipEncodeArgs(maker, "hd", out));
    await fsp.rm(out, { force: true });
    if (r.code === 0) return maker;
  }
  return null;
}
const MAKER = await workingMaker();
chipState.maker = MAKER;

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
    JSON.stringify({ maker: MAKER, shapes: manifest }, null, 2),
  );
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (d) => hash.update(d))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function frameCount(file: string): Promise<number> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-threads", "0", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file,
  ]); // prettier-ignore
  return Number(r.stdout.trim());
}

/** One stage of two files of the same export, as ffmpeg's framemd5 lists it: one line per frame or packet. */
interface Stage {
  same: boolean;
  /** The first frame or packet, from 0, at which the two files part; the shorter list's length when one is the other's beginning. */
  at: number | null;
  counts: [number, number];
  /** A hash of each file's whole list, so a stage can be told apart from another run's without the files. */
  sha256: [string, string];
  /** Each file's line at `at`: its timestamps, size and checksum (null past the file's end). */
  lines: [string | null, string | null];
}

/** The stages two files of one export are compared at when their bytes differ (art-daddy/backlog#1080): the pictures and the sound as
 *  they decode, then each encoder's packets as the file holds them. */
const STAGES = {
  pictures: ["-map", "0:v:0"],
  sound: ["-map", "0:a:0?", "-c:a", "pcm_f32le"],
  videoPackets: ["-map", "0:v:0", "-c", "copy"],
  soundPackets: ["-map", "0:a:0?", "-c", "copy"],
} as const;
type Parted = Record<keyof typeof STAGES, Stage> & {
  /** How like each other the two files' differing pictures are, when they differ at all (null when the pictures are the same). */
  likeness: Likeness | null;
  /** The same pictures, or the same pictures coded otherwise by the encoder: no picture is another, missing, moved or retimed. */
  samePictures: boolean;
  where: string;
};

/** The lowest PSNR at which two decodings still show the same picture coded otherwise. Two runs of x264 that were handed the same
 *  pictures and coded 35 of them otherwise were 42.7 dB apart at worst (the three planes' average, what is compared here), and
 *  neighbouring frames of vertical-40-sources at most 27.9 dB (art-daddy/backlog#1080). Another clip's picture is far below this; a
 *  moved one is caught by the nearer-neighbour check, which in a still (neighbours alike) errs towards calling it a picture. */
const SAME_PICTURE_DB = 30;

/** How like each other two files' pictures are, frame by frame (PSNR in dB, inf when identical). */
interface Likeness {
  /** The frames compared, which is every frame of the shorter file. */
  compared: number;
  differing: number;
  first: number | null;
  last: number | null;
  /** The differing frame least like the other file's same frame. */
  lowest: { frame: number; db: number } | null;
  /** The first differing frame as near the other file's previous or next frame as its own, or nearer: a moved picture, not a coding. */
  moved: { frame: number; db: number; previous: number | null; next: number | null } | null;
  error?: string;
}

/** Each frame of `a` against the same frame of `b` and against `b`'s previous and next, from ffmpeg's psnr statistics. */
async function likenessOf(a: string, b: string): Promise<Likeness> {
  const none: Likeness = {
    compared: 0,
    differing: 0,
    first: null,
    last: null,
    lowest: null,
    moved: null,
  };
  const dir = await fsp.mkdtemp(path.join(OUT, "likeness-"));
  try {
    const r = await nodeRunner.run(
      "ffmpeg",
      [
        "-v", "error", "-nostdin", "-threads", "1", "-i", a, "-threads", "1", "-i", b, "-filter_complex",
        "[0:v]setpts=N/TB,split=3[a0][a1][a2];[1:v]setpts=N/TB,split=3[b0][b1][b2];" +
          "[b1]trim=start_frame=1,setpts=N/TB[bn];[a2]trim=start_frame=1,setpts=N/TB[an];" +
          "[a0][b0]psnr=stats_file=same.log:shortest=1[s];[a1][bn]psnr=stats_file=next.log:shortest=1[n];" +
          "[an][b2]psnr=stats_file=previous.log:shortest=1[p]",
        "-map", "[s]", "-f", "null", "-", "-map", "[n]", "-f", "null", "-", "-map", "[p]", "-f", "null", "-",
      ],
      undefined,
      dir,
    ); // prettier-ignore
    if (r.code !== 0)
      return { ...none, error: `ffmpeg failed: ${r.stderr.trim().split(/\r?\n/).pop()}` };
    // psnr counts frames from 1; "previous" pairs a's frame n + 1 with b's frame n, so it is a's frame n against b's frame n - 1.
    const read = async (name: string, shift: number) => {
      const db = new Map<number, number>();
      for (const line of (await fsp.readFile(path.join(dir, name), "utf8")).split(/\r?\n/)) {
        const m = /^n:(\d+) .*psnr_avg:(\S+)/.exec(line);
        if (m) db.set(Number(m[1]) - 1 + shift, m[2] === "inf" ? Infinity : Number(m[2]));
      }
      return db;
    };
    const [same, next, previous] = await Promise.all([
      read("same.log", 0),
      read("next.log", 0),
      read("previous.log", 1),
    ]);
    const got: Likeness = { ...none, compared: same.size };
    for (const [frame, db] of [...same].sort((x, y) => x[0] - y[0])) {
      if (db === Infinity) continue;
      got.differing++;
      got.first ??= frame;
      got.last = frame;
      if (!got.lowest || db < got.lowest.db) got.lowest = { frame, db };
      const near = Math.max(previous.get(frame) ?? -Infinity, next.get(frame) ?? -Infinity);
      if (!got.moved && !(db > near))
        got.moved = {
          frame,
          db,
          previous: previous.get(frame) ?? null,
          next: next.get(frame) ?? null,
        };
    }
    return got;
  } catch (error) {
    return { ...none, error: String(error) };
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** One stage's frames or packets, each after the time base its times count in (framemd5's `#tb`), so the same numbers at another rate
 *  differ. A file without sound has an empty sound stage: the optional map would match nothing and ffmpeg would take the pictures. */
async function stageLines(file: string, stage: readonly string[]): Promise<string[]> {
  const run = async (program: "ffmpeg" | "ffprobe", args: string[]) => {
    const r = await nodeRunner.run(program, args);
    // Thrown, not listed: the same failure for both files would read as the same stage.
    if (r.code !== 0)
      throw new Error(`${program} failed on ${file}: ${r.stderr.trim().split(/\r?\n/).pop()}`);
    return r.stdout.split(/\r?\n/).filter(Boolean);
  };
  const probe = ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file]; // prettier-ignore
  if (stage.includes("0:a:0?") && (await run("ffprobe", probe)).length === 0) return [];
  const out = await run("ffmpeg", [
    "-v", "error", "-nostdin", "-threads", "1", "-i", file, ...stage, "-f", "framemd5", "-",
  ]); // prettier-ignore
  const timeBases = new Map<string, string>();
  const lines: string[] = [];
  for (const line of out) {
    const tb = /^#tb (\d+): (\S+)/.exec(line);
    if (tb) timeBases.set(tb[1], tb[2]);
    else if (!line.startsWith("#")) lines.push(`tb ${timeBases.get(line.split(",")[0])}: ${line}`);
  }
  return lines;
}

/** Where two files of one export stop being the same, stage by stage: a picture or the sound differs, or the encoder coded the same
 *  pictures otherwise, or the same pictures and sound were encoded to other bytes, or the same packets were packed otherwise. `where`
 *  says it in words for a failure's message. "The same pictures coded otherwise" is a judgement, not a proof: the two files have the
 *  same frames at the same times, and each differing frame is over SAME_PICTURE_DB like its counterpart and more like it than either
 *  of the other file's neighbours. A wrong picture that close to the right one (a caption a pixel off) would read as the encoder's,
 *  and passes where `onlyEncoderNoise` accepts that. */
async function whereFilesPart(a: string, b: string): Promise<Parted> {
  const hash = (lines: string[]) => createHash("sha256").update(lines.join("\n")).digest("hex");
  // A picture's line is its stream, timestamps, duration and size, then its checksum: all but the checksum must agree for the two
  // files to hold the same pictures at the same times.
  const timing = (line: string) => line.split(",").slice(0, -1).join(",");
  let sameTimes = true;
  const stages = {} as Record<keyof typeof STAGES, Stage>;
  for (const [name, args] of Object.entries(STAGES) as [keyof typeof STAGES, readonly string[]][]) {
    const [x, y] = await Promise.all([stageLines(a, args), stageLines(b, args)]);
    let at: number | null = null;
    for (let i = 0; i < Math.max(x.length, y.length) && at === null; i++) if (x[i] !== y[i]) at = i;
    stages[name] = {
      same: at === null,
      at,
      counts: [x.length, y.length],
      sha256: [hash(x), hash(y)],
      lines: at === null ? [null, null] : [x[at] ?? null, y[at] ?? null],
    };
    if (name === "pictures")
      sameTimes = x.length === y.length && x.every((line, i) => timing(line) === timing(y[i]));
  }
  const { pictures, sound, videoPackets, soundPackets } = stages;
  const step = (s: Stage, what: string) =>
    `${what} ${s.at} (of ${s.counts[0]} and ${s.counts[1]}: ${s.lines[0]} | ${s.lines[1]})`;
  const likeness = pictures.same ? null : await likenessOf(a, b);
  const db = (v: number | null) => (v === null ? "none" : v === Infinity ? "inf" : v.toFixed(2));
  // Why the differing pictures are not the same pictures coded otherwise, or null when they are; each check fails closed.
  const why = !likeness
    ? null
    : !sameTimes
      ? "they hold other frames or times"
      : likeness.error !== undefined
        ? `their likeness could not be read: ${likeness.error}`
        : likeness.compared !== pictures.counts[0] || !likeness.lowest
          ? `their likeness compared ${likeness.compared} of ${pictures.counts[0]} frames and found ${likeness.differing} differing`
          : likeness.moved
            ? `frame ${likeness.moved.frame} (${db(likeness.moved.db)} dB) is as near the other file's previous ` +
              `(${db(likeness.moved.previous)} dB) or next (${db(likeness.moved.next)} dB) frame as its own`
            : likeness.lowest.db < SAME_PICTURE_DB
              ? `frame ${likeness.lowest.frame} is ${db(likeness.lowest.db)} dB PSNR from its own, under ${SAME_PICTURE_DB}`
              : null;
  const samePictures = pictures.same || why === null;
  const looks = (l: Likeness | null) =>
    l?.lowest
      ? `; ${l.differing} pictures differ, frames ${l.first} to ${l.last}, the least alike frame ${l.lowest.frame} at ` +
        `${db(l.lowest.db)} dB PSNR`
      : "";
  const alike = sound.counts.some((n) => n > 0)
    ? "the same pictures and sound"
    : "the same pictures, neither file has sound";
  const where = !samePictures
    ? `a picture (${why}): the pictures part at ${step(pictures, "frame")}${looks(likeness)}`
    : !sound.same
      ? `the sound: the same pictures, ${sound.counts.includes(0) ? "one file has no sound" : `the sound parts at ${step(sound, "its frame")}`}`
      : !pictures.same
        ? `the video encoder's choices: ${alike}, some pictures coded otherwise (each over ${SAME_PICTURE_DB} dB ` +
          `PSNR and nearer its own than a neighbour); the video packets part at ${step(videoPackets, "packet")}${looks(likeness)}`
        : !videoPackets.same
          ? `the video encoder's bytes: ${alike}, the video packets part at ${step(videoPackets, "packet")}`
          : !soundPackets.same
            ? `the sound encoder's bytes: the same pictures, sound and video packets, the sound packets part at ${step(soundPackets, "packet")}`
            : "the packaging: the same packets, packed otherwise";
  return { ...stages, likeness, samePictures, where };
}

/** Whether two files part only as two runs of one command may when its x264 runs several threads (art-daddy/backlog#1080: the streamed
 *  final's four threads, seen on an Intel Xeon 8370C): the same pictures at the same times, the same sound and sound packets, and video
 *  packets coded otherwise. `command` is the one that encoded the files. */
function onlyEncoderNoise(parted: Parted, command: readonly string[]): boolean {
  const codec = command.lastIndexOf("-c:v");
  const threads = command.indexOf("-threads:v", codec);
  // Without -threads:v x264 chooses its own count, several on any PC that runs this.
  const severalThreads =
    command[codec + 1] === "libx264" && (threads < 0 || command[threads + 1] !== "1");
  return (
    severalThreads &&
    parted.samePictures &&
    parted.sound.same &&
    parted.soundPackets.same &&
    !parted.videoPackets.same
  );
}

/** Where the final names the intermediate it reads: the index of the decoder thread count before its concat input, or -1. */
function readAt(args: readonly string[]): number {
  const at = args.findIndex((_, index) =>
    CONCAT_INPUT.every((token, offset) => args[index + offset] === token),
  );
  return at > 1 && args[at - 2] === "-threads:v" ? at - 1 : -1;
}

/** The job's commands with this run's own folders and names taken out, so two builds' commands can be compared. */
function portable(args: readonly string[], spec: JobSpec): string[] {
  const cwd = spec.cwd ?? "\u0000";
  return args.map((a) =>
    a
      .split(cwd)
      .join("<cwd>")
      .split(ROOT)
      .join("<root>")
      .replace(/\\/g, "/")
      .replace(/[0-9a-f]{8,}/gi, "<id>"),
  );
}

interface Shape {
  name: string;
  canvas: { width: number; height: number; fps: number };
  /** Builds the project into `ctx`; returns the export tool's arguments. */
  build: (ctx: ClientToolContext, dir: string) => Promise<Rec>;
  mode: "quality" | "fast";
  /** The engine the app should choose by itself for this project. */
  streamed: boolean;
  /** Whether the producers can slice this canvas (intermediateSlices). */
  sliced: boolean;
  /** The engine setting the export runs under; absent is Automatic. A 4K picture the chip encodes is one pass under Automatic since
   *  art-daddy/backlog#474's fix 2 (chipOnePass.smoke.e2e.ts), and so is a picture above 4096 x 4096 that x264 delivers with one producer
   *  since art-daddy/backlog#599 (exportOptions.ts `processor-large`), so those shapes choose the streamed engine by hand, as Advanced can,
   *  to keep this file about the streamed read. */
  engine?: "partition-pipes-v1";
  /** The same project is exported again under Automatic, which must draw it in one command, with no producer and no intermediate, and
   *  deliver the streamed engine's file, byte for byte (render.ts `planRenderCommand`: a picture above 4096 x 4096 that x264 delivers). */
  automaticOnePass?: boolean;
}

const sources: Record<string, string> = {};

/** A moving test pattern with a tone, made once per size. */
async function pattern(w: number, h: number, seconds: number, freq = 440): Promise<string> {
  const key = `${w}x${h}-${seconds}-${freq}`;
  if (sources[key]) return sources[key];
  const file = joinPath(ROOT, `src-${key}.mp4`);
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `testsrc2=s=${w}x${h}:r=30:d=${seconds},noise=alls=6:allf=t`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-g", "30",
    "-c:a", "aac", "-b:a", "128k", "-shortest", file,
  ]); // prettier-ignore
  return (sources[key] = file);
}

async function tone(seconds: number, freq: number): Promise<string> {
  const file = joinPath(ROOT, `tone-${freq}-${seconds}.m4a`);
  if (!existsSync(file))
    await ff(["-y", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${seconds}`, "-c:a", "aac", "-b:a", "128k", file]); // prettier-ignore
  return file;
}

async function place(ctx: ClientToolContext, entries: Rec[]): Promise<string[]> {
  const placed = (await addClipsTool({ entries }, ctx)) as Rec;
  expect(placed.ok, JSON.stringify(placed).slice(0, 400)).toBe(true);
  return ((placed.created as Rec[] | undefined) ?? []).map((c) => String(c.clip_id));
}

/** The clips on the project's video tracks, in timeline order. */
async function videoClips(ctx: ClientToolContext): Promise<string[]> {
  const tl = await loadTimeline(ctx.store);
  return (tl.tracks ?? [])
    .filter((t) => (t.kind ?? "video") === "video")
    .flatMap((t) => t.clips ?? [])
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in))
    .map((c) => String(c.id));
}

const cuts = (ref: string, count: number, frames: number, step = 1): Rec[] =>
  Array.from({ length: count }, (_, i) => ({
    media_ref: ref,
    timeline_in: i * frames,
    source_span: [i * step, i * step + frames / 30],
    with_audio: false,
  }));

const SHAPES: Shape[] = [
  {
    name: "4k-cuts-chip",
    canvas: { width: 3840, height: 2160, fps: 30 },
    mode: "fast",
    streamed: true,
    sliced: true,
    engine: "partition-pipes-v1",
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
      await place(ctx, cuts(ref, 3, 20, 1));
      return {};
    },
  },
  {
    name: "4k-cuts-x264",
    canvas: { width: 3840, height: 2160, fps: 30 },
    mode: "quality",
    streamed: true,
    sliced: true,
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
      await place(ctx, cuts(ref, 3, 10, 1));
      return {};
    },
  },
  {
    name: "4k-to-1080p-high",
    canvas: { width: 3840, height: 2160, fps: 30 },
    mode: "quality",
    streamed: true,
    sliced: true,
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
      await place(ctx, cuts(ref, 3, 10, 1));
      return { resolution: "1080p", quality: "high" };
    },
  },
  {
    name: "4k-to-720p-low-24fps-chip",
    canvas: { width: 3840, height: 2160, fps: 30 },
    mode: "fast",
    streamed: true,
    sliced: true,
    engine: "partition-pipes-v1",
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
      await place(ctx, cuts(ref, 3, 10, 1));
      return { resolution: "720p", quality: "low", fps: 24 };
    },
  },
  {
    name: "vertical-40-sources",
    canvas: { width: 1080, height: 1920, fps: 30 },
    mode: "quality",
    streamed: true,
    sliced: true,
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(1080, 1920, 20), "video");
      await place(ctx, cuts(ref, 40, 9, 0.45));
      const music = await libRef(ctx, await tone(12, 330), "audio");
      await place(ctx, [{ media_ref: music, timeline_in: 0, source_span: [0, 12] }]);
      return {};
    },
  },
  {
    name: "hd-layers-text-transition-effects-chip",
    canvas: { width: 1920, height: 1080, fps: 30 },
    mode: "fast",
    streamed: true,
    sliced: true,
    build: async (ctx) => {
      const base = await libRef(ctx, await pattern(1920, 1080, 6), "video");
      const other = await libRef(ctx, await pattern(1280, 720, 6, 660), "video");
      await place(ctx, [
        { media_ref: base, timeline_in: 0, source_span: [0, 2], with_audio: true },
        { media_ref: other, timeline_in: 60, source_span: [1, 4], with_audio: true },
      ]);
      const ids = await videoClips(ctx);
      // Three more picture layers over the base: five at once, so the Automatic engine streams the project.
      for (const z of [2, 3, 4]) {
        const added = (await addTrackTool({ kind: "video", z }, ctx)) as Rec;
        expect(added.ok, JSON.stringify(added)).toBe(true);
        await place(ctx, [
          {
            media_ref: other,
            track_id: String(added.track_id ?? added.id),
            timeline_in: 15 * z,
            source_span: [0, 2],
            with_audio: false,
          },
        ]);
      }
      const text = (await addTextClipsTool(
        {
          entries: [
            {
              timeline_in: 0,
              timeline_out: 90,
              content: "Streamed read",
              style: { preset: "headline" },
            },
            {
              timeline_in: 30,
              timeline_out: 150,
              content: [{ text: "every" }, { text: "word", emphasis: true }, { text: "here" }],
              style: { preset: "boxed" },
            },
          ],
        },
        ctx,
      )) as Rec;
      expect(text.ok, JSON.stringify(text).slice(0, 400)).toBe(true);
      if (ids[1]) {
        const tr = (await setTransitionTool(
          { clip_id: ids[1], transition_in: { kind: "crossfade", duration: 10 } },
          ctx,
        )) as Rec;
        expect(tr.ok, JSON.stringify(tr).slice(0, 400)).toBe(true);
      }
      if (ids[0]) {
        const fx = (await applyEffectsTool(
          {
            clip_ids: [ids[0]],
            add: [{ type: "vignette" }, { type: "blur", params: { radius: 3 } }],
          },
          ctx,
        )) as Rec;
        expect(fx.ok, JSON.stringify(fx).slice(0, 400)).toBe(true);
      }
      const music = await libRef(ctx, await tone(5, 220), "audio");
      await place(ctx, [{ media_ref: music, timeline_in: 0, source_span: [0, 5] }]);
      return {};
    },
  },
  {
    name: "4k-sound-heavy-chip",
    canvas: { width: 3840, height: 2160, fps: 30 },
    mode: "fast",
    streamed: true,
    sliced: true,
    engine: "partition-pipes-v1",
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0, 1], with_audio: true },
        { media_ref: ref, timeline_in: 30, source_span: [2, 3], with_audio: true },
      ]);
      for (const [freq, at] of [
        [220, 0],
        [550, 10],
        [880, 20],
      ] as const) {
        const added = (await addTrackTool({ kind: "audio" }, ctx)) as Rec;
        const a = await libRef(ctx, await tone(3, freq), "audio");
        await place(ctx, [
          {
            media_ref: a,
            track_id: String(added.track_id ?? added.id),
            timeline_in: at,
            source_span: [0, 1.5],
          },
        ]);
      }
      return {};
    },
  },
  {
    name: "6k-unsliced",
    canvas: { width: 6144, height: 3456, fps: 30 },
    mode: "quality",
    streamed: true,
    sliced: false,
    engine: "partition-pipes-v1",
    automaticOnePass: true,
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(6144, 3456, 1), "video");
      await place(ctx, [
        { media_ref: ref, timeline_in: 0, source_span: [0, 0.5], with_audio: false },
      ]);
      return {};
    },
  },
  {
    name: "hd-one-pass",
    canvas: { width: 1920, height: 1080, fps: 30 },
    mode: "quality",
    streamed: false,
    sliced: true,
    build: async (ctx) => {
      const ref = await libRef(ctx, await pattern(1920, 1080, 6), "video");
      await place(ctx, [{ media_ref: ref, timeline_in: 0, source_span: [0, 2], with_audio: true }]);
      return {};
    },
  },
];

interface Ran {
  spec?: JobSpec;
  reference?: { code: number | null; file: string | null; stderr: string };
}

/** The same job with the final reading its intermediate on one thread (the command before #474), delivered to `file`. */
function oneThreadJob(spec: JobSpec, file: string): JobSpec {
  const copy = structuredClone(spec);
  const steps = copy.steps!;
  const final = [...steps[steps.length - 1]];
  const at = readAt(final);
  expect(at, "the final reads the intermediate through segments.ffconcat").toBeGreaterThan(1);
  final[at] = "1";
  final[final.length - 1] = file;
  steps[steps.length - 1] = final;
  return copy;
}

async function exportShape(
  shape: Shape,
  extra: Rec = {},
): Promise<{ ctx: ClientToolContext; delivered: string; ran: Ran; args: Rec }> {
  const dir = joinPath(ROOT, shape.name);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool(shape.canvas, ctx)) as Rec).ok).toBe(true);
  const args = { ...(await shape.build(ctx, dir)), ...extra };
  const ran: Ran = {};
  const reference = joinPath(
    ROOT,
    `${shape.name}${extra.clip_ids ? "-clip" : ""}-one-thread-read.mp4`,
  );
  const jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(ctx.store);
  jobs.onStart = async (spec) => {
    try {
      ran.spec = structuredClone(spec);
      if (!spec.steps?.length) {
        // One pass: one command, as the app runs it.
        const made = await nodeRunner.run("ffmpeg", spec.args, undefined, spec.cwd ?? undefined);
        return jobs.exit(spec.id, made.code, made.stderr);
      }
      const before = await runNativeRenderSequence(oneThreadJob(spec, reference), NATIVE_WAIT);
      const landed =
        [reference, path.join(path.dirname(reference), "native-sequence-delivered.mkv")].find((f) =>
          existsSync(f),
        ) ?? null;
      ran.reference = { code: before.code, file: landed, stderr: before.stderr.slice(-1500) };
      const built = await runNativeRenderSequence(spec, NATIVE_WAIT);
      jobs.exit(spec.id, built.code, built.stderr);
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  const name = `${shape.name}${extra.clip_ids ? "-clip" : ""}`;
  const res = (await exportTool({ name, ...args }, { ...ctx, exportMode: shape.mode })) as Rec;
  expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
  const jobId = String(res.job_id ?? (res.jobs as Rec[] | undefined)?.[0]?.job_id ?? "");
  const ended = await whenExportEnds(jobId);
  expect(ended?.state, JSON.stringify(ended).slice(0, 800)).toBe("done");
  const delivered = await ctx.store.exportPath(`${name}.mp4`);
  return { ctx, delivered, ran, args };
}

async function judge(
  shape: Shape,
  label: string,
  got: { delivered: string; ran: Ran; args: Rec },
): Promise<void> {
  const spec = got.ran.spec!;
  const commands = [spec.args, ...(spec.steps ?? [])];
  const final = commands[commands.length - 1];
  const at = readAt(final);
  const readThreads = at > 0 ? Number(final[at]) : null;
  const slices = commands
    .slice(0, -1)
    .map((c) => (c.includes("-slices") ? Number(c[c.indexOf("-slices") + 1]) : 0));
  const streamed = spec.meta?.renderTransport === "partition-pipes-v1";
  const built = await sha256(got.delivered);
  const reference = got.ran.reference?.file ? await sha256(got.ran.reference.file) : null;
  const entry: Rec = {
    shape: label,
    canvas: shape.canvas,
    args: got.args,
    mode: shape.mode,
    transport: spec.meta?.renderTransport ?? "one-pass",
    steps: commands.length,
    producerSlices: slices,
    readThreads,
    encoder: final[final.lastIndexOf("-c:v") + 1] ?? null,
    builtSha256: built,
    builtBytes: (await fsp.stat(got.delivered)).size,
    frames: await frameCount(got.delivered),
    oneThreadSha256: reference,
    oneThreadCode: got.ran.reference?.code ?? null,
    commands: commands.map((c) => portable(c, spec)),
  };
  manifest.push(entry);
  console.log(
    `[read shapes] ${label}: ${JSON.stringify({ ...entry, commands: undefined, args: undefined })}`,
  );
  // The two files themselves, kept beside the manifest when asked (or when they differ), for a look at where they part.
  if (
    process.env.ARTDADDY_QA_READ_SHAPES_KEEP === "1" ||
    (reference !== null && reference !== built)
  ) {
    await fsp.copyFile(got.delivered, path.join(OUT, `${label}-built.mp4`));
    if (got.ran.reference?.file)
      await fsp.copyFile(got.ran.reference.file, path.join(OUT, `${label}-one-thread.mp4`));
  }

  expect(streamed, `${label}: the engine the app chose`).toBe(shape.streamed);
  if (!shape.streamed) {
    expect(at, `${label}: a one-pass export has no intermediate to read`).toBe(-1);
    return;
  }
  expect(got.ran.reference?.code, got.ran.reference?.stderr).toBe(0);
  // The same file, byte for byte: the frames handed to the encoder did not change with the read's threads. When the bytes differ the
  // two files are compared stage by stage first, so a red run says where they part: a picture, the sound, the encoder's choices for
  // the same pictures, an encoder's bytes of the same pictures and sound, or only the packaging (art-daddy/backlog#1080: one Linux run
  // delivered another file, and nothing said which; it was x264 on four frame threads coding the same pictures otherwise). Both files
  // are kept beside the manifest, which records the stages, and CI uploads that folder. Where the final is x264 on several threads, a
  // pair that parts only in the video packets of the same pictures passes (onlyEncoderNoise): x264 may code them otherwise each run.
  expect(reference, `${label}: the one-thread read delivered a file`).not.toBeNull();
  const parted =
    built === reference ? null : await whereFilesPart(got.ran.reference!.file!, got.delivered);
  if (parted) {
    entry.parted = parted;
    console.log(`[read shapes] ${label} parted: ${JSON.stringify(parted)}`);
  }
  const where = parted ? `; they part at ${parted.where}` : "";
  expect(
    parted?.samePictures ?? true,
    `${label}: the pictures against the one-thread read's${where}`,
  ).toBe(true);
  expect(
    parted?.sound.same ?? true,
    `${label}: the sound against the one-thread read's${where}`,
  ).toBe(true);
  if (!(parted && onlyEncoderNoise(parted, final)))
    expect(built, `${label}: the file as built against the one-thread read's${where}`).toBe(
      reference,
    );
  // The read follows what the writers did when the graphics chip encodes: as many threads as the fewest slices any producer cut, one when
  // a part was not sliced. A final the processor (x264) encodes reads on one thread whatever the slices (art-daddy/backlog#474).
  const fewest = slices.length ? Math.min(...slices) : 0;
  expect(fewest > 1, `${label}: the producers sliced the intermediate`).toBe(shape.sliced);
  const onChip = entry.encoder !== "libx264";
  expect(onChip, `${label}: the encoder the export chose`).toBe(shape.mode === "fast");
  expect(readThreads, `${label}: the read's threads`).toBe(onChip && fewest > 1 ? fewest : 1);
}

describe("the streamed final's read of its intermediate, over the shapes the streamed engine serves", () => {
  for (const shape of SHAPES)
    it.skipIf(shape.mode === "fast" && MAKER === null)(
      `${shape.name}: the same file whatever the read's threads${shape.automaticOnePass ? ", and in one command under Automatic" : ""}`,
      async () => {
        useExportJob.setState({ engine: shape.engine ?? "auto" });
        const got = await exportShape(shape);
        await judge(shape, shape.name, got);
        if (!shape.automaticOnePass) return;
        const automatic: Shape = {
          ...shape,
          name: `${shape.name}-automatic`,
          streamed: false,
          engine: undefined,
        };
        useExportJob.setState({ engine: "auto" });
        const one = await exportShape(automatic);
        await judge(automatic, automatic.name, one);
        // Kept and compared stage by stage when they differ, as the judge's pair is (art-daddy/backlog#1080).
        const [oneFile, streamedFile] = [await sha256(one.delivered), await sha256(got.delivered)];
        const parted =
          oneFile === streamedFile ? null : await whereFilesPart(got.delivered, one.delivered);
        if (parted) {
          const entry = manifest.find((e) => e.shape === automatic.name);
          if (entry) entry.partedFromStreamed = parted;
          console.log(`[read shapes] ${automatic.name} parted: ${JSON.stringify(parted)}`);
          await fsp.copyFile(one.delivered, path.join(OUT, `${automatic.name}-one-command.mp4`));
          await fsp.copyFile(got.delivered, path.join(OUT, `${automatic.name}-streamed.mp4`));
        }
        expect(
          oneFile,
          `${automatic.name}: the one command's file against the streamed engine's${parted ? `; they part at ${parted.where}` : ""}`,
        ).toBe(streamedFile);
      },
      CASE_TIMEOUT_MS,
    );

  it(
    "a clip exported on its own (the clip door) from a 4K project",
    async () => {
      useExportJob.setState({ engine: "auto" });
      const shape = SHAPES.find((s) => s.name === "4k-cuts-x264")!;
      // The project is built through the door's own tools, then its middle clip is exported alone.
      const probe = await exportShapeClip(shape);
      await judge({ ...shape, name: "4k-clip-door" }, "4k-clip-door", probe);
    },
    CASE_TIMEOUT_MS,
  );
});

/** The 4K project of `shape`, then its middle clip exported on its own. */
async function exportShapeClip(shape: Shape): Promise<{ delivered: string; ran: Ran; args: Rec }> {
  const dir = joinPath(ROOT, `${shape.name}-door`);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  await ensureTimeline(ctx.store);
  expect(((await setCanvasTool(shape.canvas, ctx)) as Rec).ok).toBe(true);
  const ref = await libRef(ctx, await pattern(3840, 2160, 3), "video");
  await place(ctx, cuts(ref, 3, 10, 1));
  const ids = await videoClips(ctx);
  expect(ids.length, "the clips' ids").toBe(3);
  const ran: Ran = {};
  const reference = joinPath(ROOT, "4k-clip-door-one-thread-read.mp4");
  const jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(ctx.store);
  jobs.onStart = async (spec) => {
    try {
      ran.spec = structuredClone(spec);
      if (!spec.steps?.length) {
        const made = await nodeRunner.run("ffmpeg", spec.args, undefined, spec.cwd ?? undefined);
        return jobs.exit(spec.id, made.code, made.stderr);
      }
      const before = await runNativeRenderSequence(oneThreadJob(spec, reference), NATIVE_WAIT);
      const landed =
        [reference, path.join(path.dirname(reference), "native-sequence-delivered.mkv")].find((f) =>
          existsSync(f),
        ) ?? null;
      ran.reference = { code: before.code, file: landed, stderr: before.stderr.slice(-1500) };
      const built = await runNativeRenderSequence(spec, NATIVE_WAIT);
      jobs.exit(spec.id, built.code, built.stderr);
    } catch (error) {
      jobs.exit(spec.id, -1, String(error));
    }
  };
  __setJobSupervisor(jobs);
  const out = joinPath(ROOT, "clip-door-out");
  await nodeFs.mkdir(out);
  const res = (await exportTool(
    { clip_ids: [ids[1]], output_dir: out },
    { ...ctx, exportMode: shape.mode },
  )) as Rec;
  expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
  await whenExportsSettle();
  const files = (await fsp.readdir(out)).filter((n) => n.endsWith(".mp4"));
  expect(files, JSON.stringify(res).slice(0, 600)).toHaveLength(1);
  return { delivered: joinPath(out, files[0]), ran, args: { clip_ids: ["<middle clip>"] } };
}

// What the comparison above passes and refuses, on five-frame 64x64 files made here by the shipped ffmpeg (art-daddy/backlog#1080).
describe("files that part from the one-thread read's by x264's own noise", () => {
  const onFourThreads = ["-c:v", "libx264", "-threads:v", "4"];
  const source = joinPath(ROOT, "replay-source.mkv");
  beforeAll(async () => {
    await ff([
      "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x64:r=30,noise=alls=6:allf=t",
      "-frames:v", "6", "-c:v", "ffv1", source,
    ]); // prettier-ignore
  }, 180_000);
  async function coded(name: string, crf: number, filter = "null", rate = 30): Promise<string> {
    const out = joinPath(ROOT, `replay-${name}.mp4`);
    // The input's -r restamps the same frames at that rate.
    await ff([
      "-y", "-v", "error", "-r", String(rate), "-i", source, "-vf", filter, "-frames:v", "5",
      "-c:v", "libx264", "-threads:v", "1", "-crf", String(crf), "-pix_fmt", "yuv420p", out,
    ]); // prettier-ignore
    return out;
  }
  async function verdict(other: string, command = onFourThreads) {
    const parted = await whereFilesPart(await coded("built", 18), other);
    return { passes: onlyEncoderNoise(parted, command), where: parted.where };
  }

  it("passes the same pictures coded otherwise, without sound, only when x264 runs several threads", async () => {
    const noise = await coded("noise", 19);
    const got = await verdict(noise);
    expect(got.passes, got.where).toBe(true);
    expect((await verdict(noise, ["-c:v", "libx264", "-threads:v", "1"])).passes).toBe(false);
  });

  it.each([
    ["a different picture", "negate=enable='eq(n,2)'", 30, /^a picture \(/],
    ["a shifted frame", "trim=start_frame=1,setpts=PTS-STARTPTS", 30, /^a picture \(.*previous/],
    ["the same frames at 60 fps", "null", 60, /^a picture \(they hold other frames/],
  ])("refuses %s", async (name, filter, rate, where) => {
    const got = await verdict(await coded(name.replace(/\W+/g, "-"), 18, filter, rate));
    expect(got.passes, got.where).toBe(false);
    expect(got.where).toMatch(where);
  });
});

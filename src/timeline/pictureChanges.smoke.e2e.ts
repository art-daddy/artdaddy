// art-daddy/backlog#1100: a video whose picture changes partway (recordings joined into one file without converting them, some call and screen
// recordings) stopped an export for good when a clip before it had ended by then, and lost frames where the export went on: ffmpeg builds the graph
// that reads such a file again at the change. An export now gives that clip a graph of its own up to its box (render.ts, the clip loop's `own`;
// pictureChanges.ts finds the files).
//
// Judged on the pictures the shipped ffmpeg makes of the app's own plan, never on the plan's text. A file that changes is joined from one-second pieces,
// and so are its two twins that do not change: one of the wide pieces only, one of the square ones. The same edit is exported with all three, so every
// frame is known: the wide twin's while the file is wide, the square twin's from the change on. They are compared bit for bit, except where a picture
// has to take its box along (through a zoom, or what remembers pictures, like denoise): there it is near its twin's, to a pixel or two (`near`).
//
//   npx vitest run --config vitest.smoke.config.ts src/timeline/pictureChanges.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import type { CommandRunner } from "../tools/command";
import { EXPORT_TOLERANCE, describe as told, difference, pool, within } from "../test/frameParity";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import { joinPath } from "../tools/store";
import { ensureTimeline, overwriteTimeline } from "./engine";
import { cancelExport, whenExportEnds } from "./exportQueue";
import type { Timeline } from "./model";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { buildLeanRenderCommand, exportTimelineTool, graphFromFile, loadForRender } from "./render";

type Rec = Record<string, unknown>;

const ROOT = path
  .resolve("reports", "qa", "picture-changes", `smoke-${process.pid}-${Date.now()}`)
  .replace(/\\/g, "/");
const [W, H, FPS, SECONDS] = [128, 72, 30, 3];
/** What one ffmpeg run may take: a second or two is usual, a busy computer can take two minutes, and one that waits for ever is ended here. */
const HANG_MS = 300_000;
vi.setConfig({ testTimeout: 5 * HANG_MS });
const ENGINES = ["file-sequence-v1", "partition-pipes-v1"] as const;
const TOLERANCE = process.arch === "arm64" ? EXPORT_TOLERANCE.arm64 : EXPORT_TOLERANCE.x64;
/** A zoom with more to run is built in one more step through the clip's own graph, so its picture lands up to 2 pixels from its twin's, and one that
 *  is turned too has edges that antialias differently: a block at an edge may differ by much while the whole stays as close as any other. */
const ZOOM_TOLERANCE = { mean: TOLERANCE.mean, max: 96 };

type Size = "wide" | "square";
/** The size of a file's picture in each of its seconds. */
const VERSIONS = {
  changes: ["wide", "square", "square"],
  "changes twice": ["wide", "square", "wide"],
  wide: ["wide", "wide", "wide"],
  square: ["square", "square", "square"],
} as const satisfies Record<string, readonly Size[]>;
type Version = keyof typeof VERSIONS;

interface Kind {
  ext: string;
  encode: (size: Size) => string[];
  /** Frames a second (the export's unless said). */
  rate?: number;
  /** Which of its frames are left out, for a rate that varies. */
  select?: string;
  /** Seconds of sound beside the three of picture. */
  sound?: number;
  /** Its pieces are joined byte by byte, so its clock starts again with each: only a clip from its first frame on knows where it is. */
  bytes?: true;
  /** Its pictures begin after its sound's zero, so the frame at its first change still shows the size before. */
  late?: true;
}
const x264 = (pixels = "yuv420p") => ["-c:v", "libx264", "-g", "15", "-pix_fmt", pixels];
const KINDS: Record<string, Kind> = {
  h264: { ext: "mp4", encode: () => x264() },
  "10-bit from the change on": {
    ext: "mp4",
    encode: (size) => x264(size === "wide" ? "yuv420p" : "yuv420p10le"),
  },
  "60 fps": { ext: "mp4", encode: () => x264(), rate: 60 },
  "a pause in every second": {
    ext: "mp4",
    encode: () => x264(),
    select: "not(between(mod(n,30),7,19)+eq(mod(n,30),25))",
  },
  "a transport stream": { ext: "ts", encode: () => x264() },
  "a transport stream joined byte by byte": { ext: "ts", encode: () => x264(), bytes: true },
  "sound that outlasts its picture": { ext: "mp4", encode: () => x264(), sound: 5 },
  // Its list from past the last picture is empty, unlike MP4's. It has no edit list, so its pictures begin after zero and its change shows late.
  "an FLV whose sound outlasts its picture": {
    ext: "flv",
    encode: () => x264(),
    sound: 5,
    late: true,
  },
  hevc: {
    ext: "mp4",
    // Its headers beside every key frame, as a recorder writes them: a joined file keeps only the first piece's in its own header.
    encode: () => [
      ...["-c:v", "libx265", "-pix_fmt", "yuv420p"],
      ...["-x265-params", "log-level=error:keyint=15:repeat-headers=1"],
    ],
  },
  vp9: {
    ext: "webm",
    encode: () => ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-g", "15"],
  },
  av1: { ext: "mp4", encode: () => ["-c:v", "libsvtav1", "-preset", "12", "-g", "15"] },
};
const fileOf = (kind: string, version: Version): string =>
  joinPath(ROOT, `${kind.replace(/\W/g, "_")}-${version.replace(" ", "_")}.${KINDS[kind].ext}`);
/** A clip whose picture never changes: every edit below cuts from it or to it. */
const STEADY = joinPath(ROOT, "steady.mp4");

/** One picture that moves in every frame; the square one's colours are turned, so the two differ everywhere. Soft, so a picture that sits a part of a
 *  pixel off (`near`) stays near its twin's. */
const source = (size: Size, rate: number = FPS, seconds: number = SECONDS) => [
  ...["-f", "lavfi", "-i"],
  `testsrc2=s=${size === "wide" ? "192x108" : "108x108"}:r=${rate}:d=${seconds},hue=h=${size === "wide" ? 120 : 240},gblur=sigma=4`,
];

/** `pieces`, each with its seconds, joined into `file` without encoding them again, with `sound` seconds of sound beside them. */
async function join(file: string, pieces: [string, number][], sound?: number): Promise<void> {
  const list = `${file}.ffconcat`;
  const lines = pieces.map(([piece, seconds]) => `file '${piece}'\nduration ${seconds}\n`);
  await fsp.writeFile(list, `ffconcat version 1.0\n${lines.join("")}`);
  await ff([
    ...["-y", "-f", "concat", "-safe", "0", "-i", list],
    ...(sound ? ["-f", "lavfi", "-i", `sine=d=${sound}`, "-map", "0:v", "-map", "1:a"] : []),
    ...["-c:v", "copy", "-c:a", "aac", file],
  ]);
}

async function make(kind: string): Promise<void> {
  const { encode, rate = FPS, select, sound, bytes } = KINDS[kind];
  const piece = (size: Size, second: number) =>
    `${fileOf(kind, size)}.${second}.${bytes ? KINDS[kind].ext : "mkv"}`;
  const sizes: readonly Size[] = ["wide", "square"];
  await ff([
    ...["-y", ...source("wide", rate), ...source("square", rate)],
    ...sizes.flatMap((size, k) =>
      [0, 1, 2].flatMap((second) => [
        ...["-map", `${k}:v`, "-ss", String(second), "-t", "1"],
        ...(select ? ["-vf", `select='${select}'`, "-fps_mode", "vfr"] : []),
        ...encode(size),
        piece(size, second),
      ]),
    ),
  ]);
  for (const version of Object.keys(VERSIONS) as Version[]) {
    const pieces = VERSIONS[version].map(piece);
    if (bytes) {
      const read = await Promise.all(pieces.map((file) => fsp.readFile(file)));
      await fsp.writeFile(fileOf(kind, version), Buffer.concat(read));
      continue;
    }
    await join(
      fileOf(kind, version),
      pieces.map((file) => [file, 1]),
      sound,
    );
  }
}

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
  await ff([
    ...["-y", "-f", "lavfi", "-i", `testsrc2=s=160x90:r=${FPS}:d=${SECONDS}`, ...x264(), STEADY],
  ]);
  for (const kind of Object.keys(KINDS)) await make(kind);
}, 180_000);
afterAll(async () => {
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A clip of an edit, in the export's frames. */
interface Shot {
  /** The kind of file it plays, or null for the steady one. */
  plays: string | null;
  at: number;
  frames: number;
  /** The first frame it shows of its file. */
  from?: number;
  speed?: number;
  look?: Rec;
  /** Its picture takes its box along: compared in the means of small blocks, wherever in so many pixels its twin's is (2: a zoom, `ZOOM_TOLERANCE`). */
  near?: 0 | 1 | 2;
  /** Its frames from the first of these up to the second, not compared. */
  skip?: [number, number];
}
type Edit = { tracks: Shot[][]; twice?: true };

const inFrom = (shot: Shot): number => (shot.look?.transition_in ? 6 : 0);
const come = (kind: string): Rec => ({ transition_in: { kind, duration: 12 } });

function timelineOf({ tracks, twice }: Edit, version: "changes" | Size): Timeline {
  const played = version === "changes" && twice ? "changes twice" : version;
  return {
    units: "frames",
    canvas: { width: W, height: H, fps: FPS },
    tracks: tracks.map((shots, z) => ({
      id: `v${z}`,
      kind: "video",
      z,
      clips: shots.map(({ plays, at, frames, from = 0, speed, look }, k) => ({
        id: `v${z}c${k}`,
        kind: "video",
        media_ref: plays === null ? STEADY : fileOf(plays, played),
        timeline_in: at,
        timeline_out: at + frames,
        source_in: from,
        source_out: from + frames * (speed ?? 1),
        ...(speed ? { speed } : {}),
        ...look,
      })),
    })),
  } as unknown as Timeline;
}

/** The shot that decides a frame's twin: the last of the changing ones to have come in by then. A transition shows its first picture before its cut,
 *  and its last one past its end. */
function shotAt({ tracks }: Edit, frame: number): Shot | undefined {
  return tracks
    .flat()
    .filter((shot) => shot.plays !== null && shot.at - inFrom(shot) <= frame)
    .pop();
}
function sizeAt(edit: Edit, frame: number): Size {
  const shot = shotAt(edit, frame);
  if (!shot) return "wide";
  const into = Math.min(shot.frames - 1, Math.max(0, frame - shot.at));
  const second = Math.floor(((shot.from ?? 0) + Math.floor(into * (shot.speed ?? 1))) / FPS);
  return VERSIONS[edit.twice ? "changes twice" : "changes"][Math.min(second, SECONDS - 1)];
}

let runs = 0;
/** The pictures of an edit just before the encoder: planned as the Export tool plans it, each command's inputs and graphs run as they stand. */
async function picturesOf(
  timeline: Timeline,
  engine: (typeof ENGINES)[number] = ENGINES[0],
  graphsInFiles = false,
  runner: CommandRunner = nodeRunner,
): Promise<Buffer[]> {
  const dir = joinPath(ROOT, `run-${runs++}`);
  await fsp.mkdir(dir);
  const ctx = { ...mkCtx(dir), runner };
  await overwriteTimeline(ctx.store, timeline);
  const loaded = await loadForRender(ctx, "deliverable");
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.result));
  const out = joinPath(dir, "out.mp4");
  const plan = await buildLeanRenderCommand(ctx, loaded.seconds, out, { engine });
  const commands = plan.steps?.length
    ? plan.steps.filter((step) => step.role !== "audio").map((step) => step.args)
    : [plan.args];
  const pictures: Buffer[] = [];
  for (const command of commands) {
    const { args, files } = graphFromFile(command, plan.assFiles, undefined, graphsInFiles);
    for (const file of files) await fsp.writeFile(joinPath(dir, file.name), file.content);
    const raw = joinPath(dir, "pictures.rgb");
    const run = await nodeRunner.run(
      "ffmpeg",
      [...args.slice(0, args.indexOf("-map") + 2), "-f", "rawvideo", "-pix_fmt", "rgb24", raw],
      AbortSignal.timeout(HANG_MS),
      dir,
    );
    expect(run.code, `ffmpeg ended ${run.stderr.slice(-800)}`).toBe(0);
    pictures.push(...framesOf(await fsp.readFile(raw)));
  }
  return pictures;
}

function framesOf(raw: Buffer): Buffer[] {
  const size = W * H * 3;
  expect(raw.length % size).toBe(0);
  return Array.from({ length: raw.length / size }, (_, k) =>
    raw.subarray(k * size, (k + 1) * size),
  );
}

/** A picture moved by a few pixels, its edges repeated. */
function moved(rgb: Buffer, right: number, down: number): Uint8Array {
  const inside = (at: number, length: number) => Math.min(length - 1, Math.max(0, at));
  return new Uint8Array(rgb.length).map((_, k) => {
    const pixel = Math.floor(k / 3);
    const x = inside((pixel % W) - right, W);
    const y = inside(Math.floor(pixel / W) - down, H);
    return rgb[(y * W + x) * 3 + (k % 3)];
  });
}

/** How far a picture is from its twin in the means of small blocks: each block from the nearest the twin has there when moved by up to `by` pixels. */
const apart = (picture: Buffer, twin: Buffer, by = 0) => {
  const blocks = (rgb: Uint8Array) => pool({ w: W, h: H, rgb }, 4);
  const steps = by === 0 ? [0] : [-by, 0, by];
  const there = steps.flatMap((right) => steps.map((down) => blocks(moved(twin, right, down)).rgb));
  const shown = blocks(new Uint8Array(picture));
  const nearest = shown.rgb.map((value, k) => {
    const values = there.map((rgb) => rgb[k]);
    return Math.min(Math.max(value, Math.min(...values)), Math.max(...values));
  });
  return difference(shown, { ...shown, rgb: nearest });
};

const twins = new Map<string, Promise<Buffer[]>>();
function twin(edit: Edit, size: Size): Promise<Buffer[]> {
  const key = `${size} ${JSON.stringify(edit)}`;
  if (!twins.has(key)) twins.set(key, picturesOf(timelineOf(edit, size)));
  return twins.get(key)!;
}

/** Every frame of `edit` is there, and is the picture of the twin whose size the file has there. */
async function expectTwins(
  edit: Edit,
  engine: (typeof ENGINES)[number] = ENGINES[0],
  graphsInFiles = false,
): Promise<void> {
  const shown = await picturesOf(timelineOf(edit, "changes"), engine, graphsInFiles);
  const wide = await twin(edit, "wide");
  const square = await twin(edit, "square");
  const length = Math.max(...edit.tracks.flat().map((shot) => shot.at + shot.frames));
  expect([shown.length, wide.length, square.length]).toEqual([length, length, length]);
  const wrong = shown.flatMap((picture, frame) => {
    const size = sizeAt(edit, frame);
    const right = { wide, square }[size][frame];
    if (picture.equals(right)) return [];
    const shot = shotAt(edit, frame);
    if (shot?.skip && frame - shot.at >= shot.skip[0] && frame - shot.at < shot.skip[1]) return [];
    const far = apart(picture, right, shot?.near);
    if (shot?.near !== undefined && within(far, shot.near === 2 ? ZOOM_TOLERANCE : TOLERANCE))
      return [];
    return [
      `frame ${frame} (${shot?.plays}, ${JSON.stringify(shot?.look)}, ${size}): ${told(far)}`,
    ];
  });
  expect(wrong).toEqual([]);
}

/** The steady clip, then the changing one, which changes a second into itself: long after the first clip's end. */
const CUT: Edit = {
  tracks: [
    [
      { plays: null, at: 0, frames: 30 },
      { plays: "h264", at: 30, frames: 80 },
    ],
  ],
};

/** What each clip of `timeline` carries of its file's change of picture once an export has loaded it, in a project of its own, `name`. */
async function marksOf(name: string, timeline: Timeline): Promise<unknown[]> {
  const dir = joinPath(ROOT, name);
  await fsp.mkdir(dir);
  const ctx = mkCtx(dir);
  await overwriteTimeline(ctx.store, timeline);
  const loaded = await loadForRender(ctx, "deliverable");
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.result));
  return loaded.seconds.tracks[0]!.clips!.map((clip) => (clip as unknown as Rec).picture_change);
}

describe("art-daddy/backlog#1100: an export of a video whose picture changes size partway", () => {
  it("its twins move in every frame and differ from each other, so a frame that is lost, repeated or of the other size shows", async () => {
    const wide = await twin(CUT, "wide");
    const square = await twin(CUT, "square");
    for (let frame = 31; frame < wide.length; frame++) {
      expect(wide[frame].equals(wide[frame - 1]), `frame ${frame} repeats`).toBe(false);
      expect(within(apart(wide[frame], square[frame], 1), TOLERANCE), `frame ${frame}`).toBe(false);
    }
  });

  it.each(ENGINES)("plays to its end after a cut (%s)", async (engine) => {
    await expectTwins(CUT, engine);
  });

  it("plays to its end with its graphs read from files, as a long command's are", async () => {
    await expectTwins(CUT, ENGINES[0], true);
  });

  describe.each(["crossfade", "whip", "wipe-l", "dip-to-black"])("comes in with a %s", (kind) => {
    // It changes inside the first transition, goes out under the steady clip, comes back and changes long after that transition.
    const edit: Edit = {
      tracks: [
        [
          { plays: null, at: 0, frames: 30 },
          { plays: "h264", at: 30, frames: 30, from: 27, look: come(kind) },
          { plays: null, at: 60, frames: 30, look: come(kind) },
          { plays: "h264", at: 90, frames: 60, from: 6, look: come(kind) },
        ],
      ],
    };
    it.each(ENGINES)("%s", async (engine) => {
      await expectTwins(edit, engine);
    });
  });

  it.each(ENGINES)("changes back again, as the first clip and as the last (%s)", async (engine) => {
    const twice = (at: number): Shot => ({ plays: "h264", at, frames: 90 });
    await expectTwins(
      { tracks: [[twice(0), { plays: null, at: 90, frames: 30 }, twice(120)]], twice: true },
      engine,
    );
  });

  it("changes in two layers at the same moment", async () => {
    const small = { transform: { scale: 0.5, position: { x: 0.3, y: 0.7 } } };
    await expectTwins({
      tracks: [
        [
          { plays: null, at: 0, frames: 15 },
          { plays: "h264", at: 15, frames: 60 },
        ],
        [
          { plays: null, at: 0, frames: 20, look: small },
          { plays: "h264", at: 20, frames: 50, from: 5, look: small },
        ],
      ],
    });
  });

  const moving = (from: number, to: number) => [
    { t: 0, v: from },
    { t: 29, v: to },
  ];
  const grows = { transform: { scale: moving(1, 1.5) } };
  // A box that changes its shape as it zooms.
  const narrows = { transform: { scale_x: moving(1, 0.5) } };
  const blur = { type: "blur", params: { radius: 6 } };
  const denoise = { type: "denoise", params: {} };
  const LOOKS: Omit<Shot, "plays" | "at" | "frames">[] = [
    { look: { fit: "cover" } },
    { look: { fit: "stretch" } },
    { look: { crop: { left: 0.1, right: 0.2, top: 0.05, bottom: 0.1 } } },
    { look: { flip: { h: true, v: true } } },
    { look: { transform: { scale: 0.5, position: { x: 0.3, y: 0.6 } } } },
    { look: { rotate: 12 } },
    { look: { opacity: 0.6, fade: { in: 5, out: 5 } } },
    { from: 9, speed: 1.5 },
    { from: 24, speed: 0.5 },
    { look: { color: { exposure: 0.2, contrast: 1.2, saturation: 1.4 }, glow: 40 } },
    { look: { effects: [blur] } },
    // Text written for the box with its bars.
    { look: { effects: [blur, { type: "custom", params: { expr: "crop=100:60" } }, blur] } },
    { look: { effects: [blur, denoise], glow: 40 }, near: 0 },
    // A zoom alone, then with more to run on its pictures.
    ...[grows, narrows, { ...narrows, fit: "stretch" }].map((look) => ({ look })),
    ...[grows, narrows].flatMap((zoom) =>
      [
        { ...zoom, fit: "cover" },
        { ...zoom, opacity: 0.6 },
        { ...zoom, rotate: 12 },
        { ...zoom, effects: [blur, denoise], glow: 40 },
      ].map((look) => ({ look, near: 2 as const })),
    ),
  ];
  it.each(ENGINES)("keeps each thing done to its picture (%s)", async (engine) => {
    const shots = LOOKS.map((look, k): Shot => ({
      ...{ plays: "h264", from: 15, frames: 30, at: 30 * (k + 1) },
      ...look,
    }));
    await expectTwins({ tracks: [[{ plays: null, at: 0, frames: 30 }, ...shots]] }, engine);
  });

  // What remembers pictures, under a box that changes its shape as it zooms: it must see them before the zoom, as in one graph.
  const motion = { type: "motion", params: { frames: 6 } };
  const grain = { type: "grain", params: { grain: 15 } };
  it.each(ENGINES)("leaves a clip that ends before the change as it was (%s)", async (engine) => {
    const looks: Partial<Shot>[] = [
      { look: { ...narrows, effects: [motion] } },
      { look: { ...narrows, effects: [denoise, grain, motion] } },
      { look: { ...narrows, fit: "cover", effects: [motion] } },
      { speed: 1.5, frames: 18, look: come("crossfade") },
      { speed: 0.5 },
    ];
    let at = 30;
    const shots = looks.map((look): Shot => {
      const shot = { plays: "h264", at, frames: 28, ...look };
      at += shot.frames;
      return shot;
    });
    await expectTwins({ tracks: [[{ plays: null, at: 0, frames: 30 }, ...shots]] }, engine);
  });

  it("blends no picture at two sizes of its box, before the change or after it", async () => {
    // The change is 15 frames into each shot; the motion blur of the next five blends both sizes. A blend of two box sizes moves what is inside the
    // box, which a `near` of 2 lets pass: the contained shot, whose picture a file that never changes places the same, is compared as it stands.
    const shots = [{ near: 0 as const }, { fit: "cover", near: 2 as const }].map(
      ({ fit, near }, k): Shot => ({
        ...{ plays: "h264", from: 15, frames: 30, at: 30 + 30 * k },
        look: { ...narrows, ...(fit ? { fit } : {}), effects: [motion] },
        near,
        skip: [15, 20],
      }),
    );
    await expectTwins({ tracks: [[{ plays: null, at: 0, frames: 30 }, ...shots]] });
  });

  it("follows a change of format alone, with the clip's chain as in one graph", async () => {
    // The wide picture throughout, in 10-bit from its second second on. Its twin has the same pictures in 8 bits, so it takes one graph.
    const later: [string, number][] = [];
    const flat: [string, number][] = [];
    for (const second of [1, 2]) {
      const [ten, eight] = [10, 8].map((bits) => joinPath(ROOT, `${bits}-bit.${second}.mkv`));
      const cut = ["-y", ...source("wide"), "-ss", String(second), "-t", "1"];
      await ff([...cut, ...x264("yuv420p10le"), ten]);
      // Nearly lossless, not lossless: ffmpeg misreads a lossless piece joined after the first one.
      await ff(["-y", "-i", ten, ...x264(), "-crf", "1", eight]);
      later.push([ten, 1]);
      flat.push([eight, 1]);
    }
    const shows = async (name: string, rest: [string, number][]) => {
      const file = joinPath(ROOT, name);
      await join(file, [[`${fileOf("h264", "wide")}.0.mkv`, 1], ...rest]);
      const timeline = timelineOf(CUT, "wide");
      timeline.tracks[0]!.clips![1]!.media_ref = file;
      return picturesOf(timeline);
    };
    const shown = await shows("10-bit-later.mp4", later);
    const plain = await shows("8-bit-later.mp4", flat);
    expect(shown.length).toBe(plain.length);
    const wrong = shown.flatMap((picture, frame) => {
      const far = apart(picture, plain[frame]);
      return within(far, TOLERANCE) ? [] : [`frame ${frame}: ${told(far)}`];
    });
    expect(wrong).toEqual([]);
  });

  it("leaves a clip to one graph where its file's header changes and its picture does not", async () => {
    // One picture, its second second encoded with another level: its header differs, its pictures' shape does not.
    const file = joinPath(ROOT, "levels.mp4");
    const pieces: [string, number][] = [];
    for (const [second, level] of ["3.1", "4.1"].entries()) {
      const piece = `${file}.${second}.mkv`;
      const cut = ["-y", ...source("wide"), "-ss", String(second), "-t", "1"];
      await ff([...cut, ...x264(), "-level:v", level, piece]);
      pieces.push([piece, 1]);
    }
    await join(file, pieces);
    const timeline = timelineOf(CUT, "wide");
    timeline.tracks[0]!.clips![1]!.media_ref = file;
    expect(await marksOf("levels", timeline)).toEqual([undefined, undefined]);
  });

  it("is followed at every one of many changes", async () => {
    // Four seconds of each size in turn, a clip across each of the sixteen changes and one that meets none.
    const file = joinPath(ROOT, "many.mp4");
    const pieces: [string, number][] = [];
    for (const size of ["wide", "square"] as const) {
      const piece = joinPath(ROOT, `many-${size}.mkv`);
      await ff(["-y", ...source(size, FPS, 4), ...x264(), piece]);
      pieces.push([piece, 4]);
    }
    await join(
      file,
      Array.from({ length: 17 }, (_, k) => pieces[k % 2]!),
    );
    const across = Array.from({ length: 16 }, (_, k): Shot => ({
      ...{ plays: null, at: 16 * k, frames: 16 },
      from: 4 * FPS * (k + 1) - 8,
    }));
    const timeline = timelineOf(
      { tracks: [[...across, { plays: null, at: 256, frames: 30, from: 30 }]] },
      "wide",
    );
    for (const clip of timeline.tracks[0]!.clips!) clip.media_ref = file;
    const met = across.map(() => ({ ends: null, resizes: true, sameShape: false }));
    expect(await marksOf("many", timeline)).toEqual([...met, undefined]);
  });

  // What remembers pictures runs before a zoom that changes the shape of its box, on every picture stretched to one size. Stretched to a smaller one,
  // a picture wider than its box lost its detail there, even while its file had not changed yet.
  it.each([
    { then: "another shape", after: [128, 72] },
    { then: "the same shape", after: [128, 36] },
  ])(
    "keeps the detail of a picture wider than its box, which changes to $then later",
    async ({ then, after }) => {
      // One-pixel strokes, twice as many across as the box has columns. The twin's pieces are one size, so it takes one graph.
      const strokes = async ([w, h]: number[]): Promise<[string, number]> => {
        const made = joinPath(ROOT, `strokes-${w}x${h}.mkv`);
        const drawn = `color=black:s=${w}x${h}:r=${FPS}:d=1,format=yuv420p,geq=lum='if(mod(X,2),235,16)':cb=128:cr=128`;
        await ff(["-y", "-f", "lavfi", "-i", drawn, ...x264(), "-crf", "1", made]);
        return [made, 1];
      };
      const wide = await strokes([256, 72]);
      const file = (name: string) =>
        joinPath(ROOT, `strokes-${then.replace(/\W/g, "_")}-${name}.mp4`);
      await join(file("changes"), [wide, await strokes(after)]);
      await join(file("twin"), [wide, wide]);
      // The pairs of neighbouring pixels across which a stroke starts or ends, in each frame.
      const strokesIn = async (name: string): Promise<number[]> => {
        const clips = [motion, denoise, grain].map((effect, k): Shot => ({
          ...{ plays: null, at: 60 * k, frames: 60 },
          look: {
            fit: "cover",
            transform: {
              scale_x: [
                { t: 0, v: 1 },
                { t: 14, v: 1 },
                { t: 35, v: 0.6 },
              ],
            },
            effects: [effect],
          },
        }));
        const timeline = timelineOf({ tracks: [clips] }, "wide");
        for (const clip of timeline.tracks[0]!.clips!) clip.media_ref = file(name);
        return (await picturesOf(timeline)).map((picture) =>
          picture.reduce(
            (count, red, k) =>
              k % 3 === 0 && k % (3 * W) !== 3 * (W - 1) && Math.abs(red - picture[k + 3]!) > 100
                ? count + 1
                : count,
            0,
          ),
        );
      };
      const [shown, twin] = [await strokesIn("changes"), await strokesIn("twin")];
      expect(twin[0]).toBeGreaterThan((W - 2) * H);
      // Until the file changes, in each of the three clips, and after it too where the shape stays: the twin then shows its own strokes.
      const lost = shown.flatMap((count, frame) =>
        frame % 60 < 30 && count < 0.99 * twin[frame]!
          ? [`frame ${frame}: ${count} of ${twin[frame]}`]
          : [],
      );
      expect(lost).toEqual([]);
    },
  );

  // A transport stream has no index, and ffmpeg times a key frame it only lists wrong in a file of few frames a second: a seek to such a file can
  // land past its second. The change must not be taken for none.
  it.each([
    { kind: "an MP4 of few frames a second", ext: "mp4", rate: 6, bframes: 8 },
    { kind: "a transport stream", ext: "ts", rate: FPS, bframes: 2 },
  ])("follows a change of size in $kind, which a seek can miss", async ({ ext, rate, bframes }) => {
    const made = async (
      color: string,
      size: string,
      seconds: number,
    ): Promise<[string, number]> => {
      const piece = joinPath(ROOT, `seek-${ext}-${color}.mkv`);
      const drawn = `color=${color}:s=${size}:r=${rate}:d=${seconds}`;
      const gop = ["-g", "450", "-sc_threshold", "0", "-bf", String(bframes)];
      await ff(["-y", "-f", "lavfi", "-i", drawn, ...x264(), ...gop, piece]);
      return [piece, seconds];
    };
    const file = joinPath(ROOT, `seek.${ext}`);
    const [blue, lime] = [await made("blue", "192x108", 6), await made("lime", "108x108", 4)];
    await join(file, [blue, lime]);
    const timeline = timelineOf(
      {
        tracks: [
          [{ plays: null, at: 0, frames: 300, look: { fit: "contain", effects: [motion] } }],
          [{ plays: null, at: 0, frames: 30, look: { opacity: 0.5 } }],
        ],
      },
      "wide",
    );
    timeline.tracks[0]!.clips![0]!.media_ref = file;
    timeline.tracks[1]!.clips![0]!.media_ref = blue[0];
    expect(await marksOf(`seek-${ext}`, timeline)).toEqual([
      expect.objectContaining({ resizes: true, sameShape: false }),
    ]);
    const shown = await picturesOf(timeline);
    expect(shown.length).toBe(300);
    const middle = (frame: number) =>
      shown[frame]!.subarray((36 * W + 64) * 3, (36 * W + 64) * 3 + 3);
    expect([middle(150)[2]! > 200, middle(225)[1]! > 200]).toEqual([true, true]);
  });

  it("ends where its file's pictures end, however far past its last key frame that is", async () => {
    // A second of one picture, then six of another at 120 frames a second under one key frame, and sound for five seconds past them. The twin's two
    // pieces are one size, so it takes one graph.
    const file = (version: string) => joinPath(ROOT, `long-gop-${version}.mp4`);
    const gop = ["-g", "900", "-sc_threshold", "0", "-pix_fmt", "yuv420p"];
    const piece = async (size: Size, rate: number, seconds: number): Promise<[string, number]> => {
      const made = joinPath(ROOT, `long-gop-${size}-${seconds}.mkv`);
      await ff(["-y", ...source(size, rate, seconds), "-c:v", "libx264", ...gop, made]);
      return [made, seconds];
    };
    const head = await piece("wide", 30, 1);
    await join(file("changes"), [head, await piece("square", 120, 6)], 12);
    await join(file("plain"), [head, await piece("wide", 120, 6)], 12);
    const blackFrom = async (version: string): Promise<boolean[]> => {
      const timeline = timelineOf({ tracks: [[{ plays: null, at: 0, frames: 360 }]] }, "wide");
      timeline.tracks[0]!.clips![0]!.media_ref = file(version);
      const shown = await picturesOf(timeline);
      return shown.map((picture) => picture.every((value) => value < 8));
    };
    const plain = await blackFrom("plain");
    expect([plain.length, plain.indexOf(true)]).toEqual([360, 210]);
    expect(await blackFrom("changes")).toEqual(plain);
  });

  it("is black past its pictures where a read of its file fails, as without the read", async () => {
    // Three seconds of picture and five of sound. A graph of the clip's own would hold the last picture up to the clip's end, as nobody knows where
    // the file's pictures end: the read's first question hangs until its deadline (a busy PC), or its list to the file's end comes out empty.
    const failing: Record<string, CommandRunner["run"]> = {
      "no answer": (program, args, ...rest) =>
        args.includes("%+#16") ? new Promise(() => {}) : nodeRunner.run(program, args, ...rest),
      "an empty list": async (program, args, ...rest) => {
        const interval = args[args.indexOf("-read_intervals") + 1] ?? "";
        return /^[^,]*%(\+\d+)?$/.test(interval)
          ? { code: 0, stdout: '{"packets": []}', stderr: "" }
          : nodeRunner.run(program, args, ...rest);
      },
    };
    const shot = { plays: "sound that outlasts its picture", at: 0, frames: 150 };
    for (const [how, run] of Object.entries(failing)) {
      for (const version of ["changes", "wide"] as const) {
        const timeline = timelineOf({ tracks: [[shot]] }, version);
        const shown = await picturesOf(timeline, ENGINES[0], false, { run });
        const black = shown.map((picture) => picture.every((value) => value < 8));
        expect([how, version, black.length, black.indexOf(true), black.lastIndexOf(false)]).toEqual(
          [how, version, 150, 90, 89],
        );
      }
    }
  });

  it("is followed in each kind of file", async () => {
    const shots = Object.keys(KINDS).map((plays, k): Shot => ({
      ...{ plays, from: KINDS[plays].bytes ? 0 : 15, at: 30 + 110 * k },
      frames: KINDS[plays].sound ? 110 : 60,
      skip: KINDS[plays].late ? [15, 16] : undefined,
    }));
    await expectTwins({ tracks: [[{ plays: null, at: 0, frames: 30 }, ...shots]] });
  });

  it("ends as a file of the project, by the Export tool", async () => {
    const delivered = async (version: "changes" | Size): Promise<Buffer[]> => {
      const dir = joinPath(ROOT, `project-${version}`);
      await fsp.mkdir(dir);
      await openE2EDoc(dir);
      const ctx = mkCtx(dir);
      await ensureTimeline(ctx.store);
      const canvas = (await setCanvasTool({ width: W, height: H, fps: FPS }, ctx)) as Rec;
      expect(canvas.ok, JSON.stringify(canvas)).toBe(true);
      const entries = [
        { media_ref: await libRef(ctx, STEADY), timeline_in: 0, timeline_out: 30 },
        {
          media_ref: await libRef(ctx, fileOf("h264", version)),
          timeline_in: 30,
          timeline_out: 110,
        },
      ];
      const placed = (await addClipsTool({ entries }, ctx)) as Rec;
      expect(placed.ok, JSON.stringify(placed)).toBe(true);
      const started = (await exportTimelineTool({ name: version }, ctx)) as Rec;
      expect(started.ok, JSON.stringify(started)).toBe(true);
      const job = String(started.job_id);
      const late = setTimeout(() => cancelExport(job, "app"), HANG_MS);
      const ended = await whenExportEnds(job);
      clearTimeout(late);
      expect(ended?.state, JSON.stringify(ended)).toBe("done");
      const raw = joinPath(dir, "delivered.rgb");
      const file = await ctx.store.exportPath(`${version}.mp4`);
      await ff(["-y", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
      return framesOf(await fsp.readFile(raw));
    };
    const [shown, wide, square] = [
      await delivered("changes"),
      await delivered("wide"),
      await delivered("square"),
    ];
    expect([shown.length, wide.length, square.length]).toEqual([110, 110, 110]);
    // Each file is encoded for itself, which moves every picture a little; the two sizes are far apart.
    const wrong = shown.flatMap((picture, frame) => {
      const right = { wide, square }[sizeAt(CUT, frame)][frame];
      const encoded = apart(picture, right).mean;
      const sizes = apart(wide[frame], square[frame]).mean;
      return encoded < 5 && (frame < 30 || sizes > 20)
        ? []
        : [`frame ${frame}: ${encoded} from its twin, whose sizes are ${sizes} apart`];
    });
    expect(wrong).toEqual([]);
  });
});

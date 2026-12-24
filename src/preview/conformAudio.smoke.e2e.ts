// A trim, a split and an undo of a clip, on real files (art-daddy/backlog#289). A clip on the timeline plays a window of
// its source's sound that ffmpeg extracts (conformAudio.ts). Each new window used to be extracted afresh, although its
// sound was on disk already: on a 3-hour video, 2.2 GB and minutes of ffmpeg for every trim. And each window was
// decoded from its own start, where the decoder drops the first frame it decodes, so the sound of an AAC window played
// up to 21 ms early, by an amount that moved with where the window started. With 30-second files the shipped ffmpeg
// makes (AAC at 48 and 44.1 kHz, mono AAC, a variable-frame-rate H.264 video, a video with two sound tracks, Opus, MP3
// and PCM), a clip placed at 0-30 s, trimmed to 7.25-12.5 s, split at 9.4 s and undone back to 0-30 s:
//  1. runs ffmpeg once, and leaves one extract on disk;
//  2. plays the source's sound at each window's own times, to the sample, and the two parts of the split are the
//     trim's sound cut in two;
//  3. plays the samples the recipe before review F1 extracted: a source whose sound has no gap sounds as it did;
//  4. plays, for the trim, the same samples as a project where nothing was extracted before, so a clip sounds the same
//     whatever was extracted first, and as that recipe extracted it alone. Only for sound at 48 kHz: a window ffmpeg
//     extracts by itself after a seek lands a fraction of a sample away from its part of a longer extract where the
//     sound is resampled, and a millisecond away from Opus, while that part is exact, as 2 checks.
// And every extract holds frame N at N/48000 s after its window's start (review F1): a video whose sound starts 2 s
// after its picture (a phone's or a screen recording's), one whose sound stops for a second, and a 5.1 file whose six
// channels each turn over at a time of their own play their sound at its own times, as the export plays it, the same
// read from a longer extract as extracted alone. And a file put back at its path with the same size and write time is
// not read from the old file's extract (review F2).
//   npx vitest run --config vitest.smoke.config.ts src/preview/conformAudio.smoke.e2e.ts
import { spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { shippedSidecar } from "../test/sidecars";
import { TAURI_RANGE_CAP } from "../test/wavAsset";
import type { CommandRunner } from "../tools/command";
import {
  ff,
  installE2EDocuments,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import { joinPath } from "../tools/store";
import { openWindowSound } from "./conformAudio";
import { setAssetAccessGrant, setAssetUrlConverter } from "./resolve";
import type { Extract } from "./wavChunks";

const ROOT = joinPath(os.tmpdir(), `artdaddy-conform-${Date.now()}`);
const RATE = 48_000;

/** The sound of every source: a rising tone on the left and a falling one on the right, so sound read even one
 *  sample early or late no longer matches it. */
const STEREO = "0.5*sin(2*PI*(200+60*t)*t)|0.4*sin(2*PI*(1500-30*t)*t)";
const LEFT = (t: number): number => 0.5 * Math.sin(2 * Math.PI * (200 + 60 * t) * t);
const MONO = "0.5*sin(2*PI*(300+40*t)*t)";
const MONO_LEFT = (t: number): number => 0.5 * Math.sin(2 * Math.PI * (300 + 40 * t) * t);
const tone = (exprs: string, rate: number): string[] => [
  "-f",
  "lavfi",
  "-i",
  `aevalsrc=exprs='${exprs}':s=${rate}:d=30`,
];

interface Source {
  name: string;
  /** What ffmpeg writes it from, before its path. */
  make: string[];
  /** Made by the shipped ffmpeg itself, not through the app's runner, which encodes all AAC at 48 kHz. */
  raw?: boolean;
  /** Its sound's first channel at a time in seconds. */
  left: (t: number) => number;
  /** Whether a window extracted by itself holds the same samples as its part of a longer extract (4 above). */
  alone: boolean;
}

const SOURCES: Source[] = [
  {
    name: "aac48.m4a",
    make: [...tone(STEREO, 48_000), "-c:a", "aac", "-b:a", "192k"],
    left: LEFT,
    alone: true,
  },
  {
    name: "aac441.m4a",
    make: [...tone(STEREO, 44_100), "-c:a", "aac", "-b:a", "192k"],
    raw: true,
    left: LEFT,
    alone: false,
  },
  {
    name: "mono48.m4a",
    make: [...tone(MONO, 48_000), "-c:a", "aac", "-b:a", "128k"],
    left: MONO_LEFT,
    alone: true,
  },
  {
    // A phone's video: the picture's frame rate changes (every frame for 5 s, then every third), the sound's does not.
    name: "vfr.mp4",
    make: [
      ...["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=30"],
      ...tone(STEREO, 48_000),
      ...["-vf", "select='not(mod(n\\,3))+lt(t\\,5)'", "-fps_mode", "vfr"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-b:a", "192k", "-shortest"],
    ],
    left: LEFT,
    alone: true,
  },
  {
    // The first sound track is the one played; the second is another sound altogether.
    name: "two_tracks.mp4",
    make: [
      ...[...tone(STEREO, 48_000), ...tone("0.3*sin(2*PI*700*t)|0.3*sin(2*PI*900*t)", 48_000)],
      ...["-map", "0:a", "-map", "1:a", "-c:a", "aac", "-b:a", "192k"],
    ],
    left: LEFT,
    alone: true,
  },
  {
    name: "opus.webm",
    make: [...tone(STEREO, 48_000), "-c:a", "libopus", "-b:a", "128k"],
    left: LEFT,
    alone: false,
  },
  {
    name: "mp3_441.mp3",
    make: [...tone(STEREO, 44_100), "-c:a", "libmp3lame", "-b:a", "192k"],
    left: LEFT,
    alone: false,
  },
  {
    name: "pcm48.wav",
    make: [...tone(STEREO, 48_000), "-c:a", "pcm_s16le"],
    left: LEFT,
    alone: true,
  },
];

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
  setAssetAccessGrant(async () => {});
  setAssetUrlConverter((file) => `asset://${file}`);
  vi.stubGlobal("fetch", serveFiles);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** Files on disk as the desktop app serves them to the preview: a range gets 206 and at most TAURI_RANGE_CAP bytes. */
async function serveFiles(url: string, init?: RequestInit): Promise<Response> {
  const file = decodeURIComponent(url.replace(/^asset:\/\//, ""));
  const size = (await fsp.stat(file)).size;
  const asked = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get("Range") ?? "");
  if (!asked) return new Response(new Uint8Array(await fsp.readFile(file)), { status: 200 });
  const from = Number(asked[1]);
  if (from >= size)
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const to = Math.min(asked[2] ? Number(asked[2]) : size - 1, size - 1, from + TAURI_RANGE_CAP - 1);
  const handle = await fsp.open(file, "r");
  try {
    const bytes = new Uint8Array(to - from + 1);
    await handle.read(bytes, 0, bytes.length, from);
    return new Response(bytes, {
      status: 206,
      headers: { "Content-Range": `bytes ${from}-${to}/${size}` },
    });
  } finally {
    await handle.close();
  }
}

/** `source`, written by the shipped ffmpeg. */
async function write(source: Pick<Source, "name" | "make" | "raw">): Promise<string> {
  const dir = joinPath(ROOT, source.name.replace(/\W/g, "_"));
  await nodeFs.mkdir(dir);
  const file = joinPath(dir, source.name);
  const args = ["-y", "-v", "error", ...source.make, file];
  if (!source.raw) {
    await ff(args);
    return file;
  }
  const bin = shippedSidecar("ffmpeg");
  expect(bin, "the shipped ffmpeg is staged").toBeTruthy();
  const r = spawnSync(bin!, args, { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return file;
}

let projects = 0;
/** A project of its own, with nothing extracted in it yet, and a runner that counts ffmpeg's runs. */
async function project(file: string) {
  const dir = joinPath(ROOT, `project${projects++}`);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  let runs = 0;
  const runner: CommandRunner = {
    run: (program, args, ...rest) => {
      if (program === "ffmpeg") runs += 1;
      return nodeRunner.run(program, args, ...rest);
    },
  };
  const deps = { store: ctx.store, runner };
  return {
    runs: () => runs,
    /** The samples the preview plays for `[inSec, outSec)` of the source, interleaved left and right. */
    play: async (inSec: number, outSec: number) =>
      samplesOf(await openWindowSound(deps, file, inSec, outSec)),
    /** The extracts on disk. */
    extracts: async () =>
      (await fsp.readdir(ctx.store.artifactPath("preview"))).filter((f) =>
        /^audio_.*\.wav$/.test(f),
      ),
  };
}

async function samplesOf(got: Extract | null): Promise<Int16Array> {
  if (got?.kind !== "chunks") throw new Error(`the window is not read in chunks: ${got?.kind}`);
  const parts: Int16Array[] = [];
  for (let k = 0; k < got.reader.chunks; k++) parts.push(await got.reader.read(k));
  const all = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

/** How `a` differs from `b`: their lengths in frames, how many samples differ and by how much at most. */
function difference(a: Int16Array, b: Int16Array) {
  let differ = 0;
  let most = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d) differ += 1;
    most = Math.max(most, d);
  }
  return { frames: [a.length / 2, b.length / 2], differ, most };
}

/** By how many frames the first channel of `x`, played from `startS` of its source, is late against the true sound
 *  `left` (early when negative), and whether it is that sound at all: the shift within 1100 frames (past the 1024 of
 *  an AAC frame) at which the two are most alike, over half a second from frame 4096. */
function shiftFromTrue(x: Int16Array, left: (t: number) => number, startS: number) {
  const FROM = 4096;
  const SPAN = 24_000;
  const REACH = 1100;
  const truth = Float64Array.from({ length: SPAN + 2 * REACH }, (_, i) =>
    left(startS + (FROM - REACH + i) / RATE),
  );
  let xx = 0;
  for (let f = FROM; f < FROM + SPAN; f++) xx += x[f * 2] ** 2;
  let best = { late: 0, alike: -2 };
  for (let shift = -REACH; shift <= REACH; shift++) {
    let xy = 0;
    let yy = 0;
    for (let f = 0; f < SPAN; f++) {
      const y = truth[f + REACH - shift];
      xy += x[(FROM + f) * 2] * y;
      yy += y * y;
    }
    const alike = xy / Math.sqrt(xx * yy);
    if (alike > best.alike) best = { late: shift, alike };
  }
  return { late: best.late, itsSound: best.alike > 0.99 };
}

let raws = 0;
/** What ffmpeg writes from `args` (its inputs and what it does to them), as 16-bit PCM, left and right interleaved. */
async function pcm(args: string[]): Promise<Int16Array> {
  const out = joinPath(ROOT, `pcm${raws++}.raw`);
  await ff(["-y", "-v", "error", ...args, "-f", "s16le", out]);
  return new Int16Array(new Uint8Array(await fsp.readFile(out)).buffer);
}

/** What the export plays for `[inS, outS)` of `file`: how render.ts reads a clip's source, and the first steps it puts
 *  the clip's sound through before the mix (where it places the clip on the timeline, and the 5 ms fades at the
 *  clip's edges, left out). */
const exported = (file: string, inS: number, outS: number): Promise<Int16Array> =>
  pcm([
    ...["-ss", inS.toFixed(6), "-to", outS.toFixed(6), "-i", file],
    "-filter_complex",
    "[0:a]aresample=48000:async=1:first_pts=0,asetpts=PTS-STARTPTS," +
      "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a]",
    ...["-map", "[a]", "-c:a", "pcm_s16le"],
  ]);

/** What the recipe before review F1 extracted for `[inS, outS)` of `file`: conformAudio.ts's run without IN_STEP. */
function unpadded(file: string, inS: number, outS: number): Promise<Int16Array> {
  const fromMs = Math.round(inS * 1000);
  const seekMs = fromMs - 1000;
  const intoMs = seekMs > 0 ? 1000 : fromMs;
  return pcm([
    ...(seekMs > 0 ? ["-ss", (seekMs / 1000).toFixed(3)] : []),
    ...["-i", file],
    ...(intoMs > 0 ? ["-ss", (intoMs / 1000).toFixed(3)] : []),
    ...["-t", ((Math.round(outS * 1000) - fromMs) / 1000).toFixed(3)],
    ...["-vn", "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le"],
  ]);
}

/** Frames `at` of `x`, each its left and its right sample. */
const frames = (x: Int16Array, ...at: number[]): number[][] =>
  at.map((f) => [x[2 * f], x[2 * f + 1]]);

/** The frames at which the left and the right channel of `x` change. */
function changes(x: Int16Array): [number[], number[]] {
  const at: [number[], number[]] = [[], []];
  for (let i = 2; i < x.length; i++) if (x[i] !== x[i - 2]) at[i % 2].push(i >> 1);
  return at;
}

/** A 6-second black video with stereo PCM sound `seconds` long, made in 10 ms pieces placed by the asetpts
 *  expression `pts`: ±0.25 for its first 2 s and ±0.5 after, 8192 and 16384 as 16-bit samples. */
const recording = (seconds: number, pts: string): string[] => [
  ...["-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=6"],
  "-f",
  "lavfi",
  "-i",
  `aevalsrc=exprs='if(lt(n,96000),0.25,0.5)|if(lt(n,96000),-0.25,-0.5)':s=48000:d=${seconds}`,
  ...["-af", `asetnsamples=n=480:p=0,asetpts='${pts}'`],
  ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le"],
];

type Project = Awaited<ReturnType<typeof project>>;

/** `[inS, outS)` of `file`, read from what `p` extracted before, with no run: the same samples as that window
 *  extracted in a project of its own, and as the export plays. */
async function inStep(p: Project, file: string, inS: number, outS: number): Promise<Int16Array> {
  const runs = p.runs();
  const reused = await p.play(inS, outS);
  expect(p.runs(), "the window was extracted again").toBe(runs);
  const alone = await (await project(file)).play(inS, outS);
  const n = Math.round((outS - inS) * RATE);
  const same = { frames: [n, n], differ: 0, most: 0 };
  expect(difference(reused, alone), "against the window extracted alone").toEqual(same);
  expect(difference(reused, await exported(file, inS, outS)), "against the export").toEqual(same);
  return reused;
}

describe("a trim, a split and an undo read the sound already extracted, at its own times (art-daddy/backlog#289)", () => {
  it.each(SOURCES.map((s) => [s.name, s] as const))("%s", async (_name, source) => {
    const file = await write(source);
    const p = await project(file);
    const placed = await p.play(0, 30);
    const trimmed = await p.play(7.25, 12.5);
    const [left, right] = [await p.play(7.25, 9.4), await p.play(9.4, 12.5)];
    const undone = await p.play(0, 30);

    // 1. One run, one extract.
    expect(p.runs()).toBe(1);
    expect(await p.extracts()).toHaveLength(1);

    // 2. The source's sound at each window's own times, to the sample.
    expect(shiftFromTrue(placed, source.left, 0)).toEqual({ late: 0, itsSound: true });
    expect(shiftFromTrue(trimmed, source.left, 7.25)).toEqual({ late: 0, itsSound: true });
    const split = new Int16Array(left.length + right.length);
    split.set(left);
    split.set(right, left.length);
    const trim = 5.25 * RATE;
    expect(difference(split, trimmed)).toEqual({ frames: [trim, trim], differ: 0, most: 0 });
    expect(difference(undone, placed)).toMatchObject({ differ: 0, most: 0 });
    expect(undone.length).toBe(placed.length);

    // 3. The samples the recipe before review F1 extracted.
    const before = await unpadded(file, 0, 30);
    const all = before.length / 2;
    expect(difference(placed, before)).toEqual({ frames: [all, all], differ: 0, most: 0 });

    // 4. The same samples where nothing was extracted before, and as that recipe extracted them alone.
    if (!source.alone) return;
    const fresh = await project(file);
    const alone = await fresh.play(7.25, 12.5);
    expect(fresh.runs()).toBe(1);
    expect(difference(alone, trimmed)).toEqual({ frames: [trim, trim], differ: 0, most: 0 });
    const was = await unpadded(file, 7.25, 12.5);
    expect(difference(alone, was)).toEqual({ frames: [trim, trim], differ: 0, most: 0 });
  });
});

describe("sound that starts late, stops for a while or has six channels plays at its own times, as the export plays it (art-daddy/backlog#289, review F1)", () => {
  it("a video whose sound starts 2 s after its picture", async () => {
    const file = await write({ name: "late.mkv", make: recording(4, "PTS+2/TB") });
    const p = await project(file);
    const whole = await p.play(0, 6);
    expect(whole.length).toBe(6 * RATE * 2);
    expect(frames(whole, 0, 2 * RATE - 1, 2 * RATE, 4 * RATE - 1, 4 * RATE)).toEqual([
      [0, 0],
      [0, 0],
      [8192, -8192],
      [8192, -8192],
      [16384, -16384],
    ]);
    const six = { frames: [6 * RATE, 6 * RATE], differ: 0, most: 0 };
    expect(difference(whole, await exported(file, 0, 6)), "against the export").toEqual(six);
    // A trim to 3 s, read from that extract: the sound of 3 s, not of 5 s.
    expect(frames(await inStep(p, file, 3, 3.5), 0)).toEqual([[8192, -8192]]);
    const across = await inStep(p, file, 3.75, 4.25);
    expect(frames(across, RATE / 4 - 1, RATE / 4)).toEqual([
      [8192, -8192],
      [16384, -16384],
    ]);
    expect(p.runs()).toBe(1);
  });

  it("a video whose sound stops for a second", async () => {
    const file = await write({ name: "hole.mkv", make: recording(5, "if(gte(T,2),PTS+1/TB,PTS)") });
    const p = await project(file);
    const whole = await p.play(0, 6);
    expect(whole.length).toBe(6 * RATE * 2);
    expect(frames(whole, 0, 2 * RATE - 1, 2 * RATE, 3 * RATE - 1, 3 * RATE)).toEqual([
      [8192, -8192],
      [8192, -8192],
      [0, 0],
      [0, 0],
      [16384, -16384],
    ]);
    const six = { frames: [6 * RATE, 6 * RATE], differ: 0, most: 0 };
    expect(difference(whole, await exported(file, 0, 6)), "against the export").toEqual(six);
    // A trim to 2.5 s, in the stop: half a second of silence, then the sound that came back at 3 s.
    const trimmed = await inStep(p, file, 2.5, 3.5);
    expect(frames(trimmed, RATE / 2 - 1, RATE / 2)).toEqual([
      [0, 0],
      [16384, -16384],
    ]);
    expect(p.runs()).toBe(1);
  });

  it("a 5.1 file, each channel turning over at a time of its own", async () => {
    // FL FR FC LFE BL BR, each at a level of its own, turned over at a time of its own.
    const levels = [0.1, 0.15, 0.2, 0.25, 0.3, 0.35];
    const turns = [1, 1.5, 2, 2.5, 3, 3.5];
    const exprs = levels.map((a, i) => `${a}*if(lt(n,${turns[i] * RATE}),1,-1)`).join("|");
    const sound = `aevalsrc=exprs='${exprs}':s=48000:d=6:c=5.1`;
    const file = await write({
      name: "surround.wav",
      make: ["-f", "lavfi", "-i", sound, "-c:a", "pcm_s16le"],
    });
    const p = await project(file);
    const whole = await p.play(0, 6);
    const out = await exported(file, 0, 6);
    // The left front and back on the left, the right ones on the right, the centre on both, the LFE on neither.
    expect(changes(whole)).toEqual([
      [RATE, 2 * RATE, 3 * RATE],
      [1.5 * RATE, 2 * RATE, 3.5 * RATE],
    ]);
    expect(changes(out), "against the export").toEqual(changes(whole));
    // The export's balance, not its level: the preview's 16-bit downmix is scaled to stay below full scale.
    const [[pl, pr]] = frames(whole, RATE / 2);
    const [[el, er]] = frames(out, RATE / 2);
    expect(Math.abs(pl / el / (pr / er) - 1)).toBeLessThan(0.01);
    console.info(`5.1 downmix, preview against export: ${(20 * Math.log10(pl / el)).toFixed(2)} dB`);
    const trimmed = await p.play(2.5, 3.5);
    expect(p.runs()).toBe(1);
    const alone = await (await project(file)).play(2.5, 3.5);
    expect(difference(trimmed, alone)).toEqual({ frames: [RATE, RATE], differ: 0, most: 0 });
    expect(changes(trimmed)).toEqual([[RATE / 2], []]);
  });
});

describe("a file put back at its path with the same size and write time (art-daddy/backlog#289, review F2)", () => {
  it("is not read from the old file's extract", async () => {
    const dir = joinPath(ROOT, "replaced");
    await nodeFs.mkdir(dir);
    const file = joinPath(dir, "take.wav");
    const stamp = new Date(1_700_000_000_000);
    const take = async (level: number) => {
      const make = tone(`${level}|${level}`, RATE);
      await ff(["-y", "-v", "error", ...make, "-c:a", "pcm_s16le", file]);
      await fsp.utimes(file, stamp, stamp);
      const { size, mtimeMs } = await fsp.stat(file);
      return { size, mtimeMs };
    };
    const first = await take(0.25);
    const p = await project(file);
    expect(frames(await p.play(0, 8), 0)).toEqual([[8192, 8192]]);
    expect(await take(0.5), "the file put back has another size or write time").toEqual(first);
    expect(frames(await p.play(2, 4), 0), "the old file's sound").toEqual([[16384, 16384]]);
    expect(p.runs()).toBe(2);
  });
});

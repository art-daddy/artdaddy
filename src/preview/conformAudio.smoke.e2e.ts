// A trim, a split and an undo of a clip, on real files (art-daddy/backlog#289). A clip on the timeline plays a window of
// its source's sound that ffmpeg extracts (conformAudio.ts). Each new window used to be extracted afresh, although its
// sound was on disk already: on a 3-hour video, 2 GB written for every trim. And each window was
// decoded from its own start, where the decoder drops the first frame it decodes, so the sound of an AAC window played
// up to 21 ms early, by an amount that moved with where the window started.
//
// Held to one rule here: the sound of a window is the same whether it is read from an extract made before or extracted
// where nothing was, sample for sample, or within a frame of 48 kHz where ffmpeg resamples it. With files the shipped
// ffmpeg makes:
//  - SOURCES, 30 s of sound in the codecs, rates and containers clips come in: a clip placed, trimmed, split and undone
//    back to where it was runs ffmpeg once and plays the source's sound at each window's own times;
//  - UNEVEN, sound with a gap or an overlap of 80 ms, that changes its sample rate, is timed in whole milliseconds or
//    was cut off: windows drawn by seed, before, on and after that place, each against that window in a project of its
//    own, and against the export;
//  - sound that starts late, stops for a while or has six channels plays at its own times, as the export plays it;
//  - a silence of five minutes is written whole and never held in memory;
//  - an extract cut short, one made from a file since replaced, and what was known of that file are not relied on.
//   npx vitest run --config vitest.smoke.config.ts src/preview/conformAudio.smoke.e2e.ts
import { spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";

import fc from "fast-check";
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
/** Each frame's level is its number, from 1 up to 30,000 and over again: a sample says which moment it is. */
const COUNT = "(1+mod(n,30000))/32768|-(1+mod(n,30000))/32768";
const tone = (exprs: string, rate: number, seconds = 30): string[] => [
  "-f",
  "lavfi",
  "-i",
  `aevalsrc=exprs='${exprs}':s=${rate}:d=${seconds}`,
];

interface Source {
  name: string;
  /** What ffmpeg writes it from, before its path. */
  make: string[];
  /** Made by the shipped ffmpeg itself, not through the app's runner, which encodes all AAC at 48 kHz. */
  raw?: boolean;
  /** Its sound's first channel at a time in seconds. */
  left: (t: number) => number;
  /** Its sound is not at 48 kHz: two extracts of it are within a frame of each other, not the same samples. */
  resampled?: boolean;
  /** Its times are in whole milliseconds, so after a seek its sound is up to one off: a window that starts later than
   *  an extract is not read from it. */
  coarse?: boolean;
}

/** AAC whose decoder makes no noise of its own up (-aac_pns 0), so that the same sound decodes to the same samples. */
const AAC = ["-c:a", "aac", "-b:a", "192k", "-aac_pns", "0"];

const SOURCES: Source[] = [
  {
    name: "aac48.m4a",
    make: [...tone(STEREO, 48_000), ...AAC],
    left: LEFT,
  },
  {
    name: "aac441.m4a",
    make: [...tone(STEREO, 44_100), ...AAC],
    raw: true,
    left: LEFT,
    resampled: true,
  },
  {
    name: "mono48.m4a",
    make: [...tone(MONO, 48_000), ...AAC],
    left: MONO_LEFT,
  },
  {
    // A phone's video: the picture's frame rate changes (every frame for 5 s, then every third), the sound's does not.
    name: "vfr.mp4",
    make: [
      ...["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=30"],
      ...tone(STEREO, 48_000),
      ...["-vf", "select='not(mod(n\\,3))+lt(t\\,5)'", "-fps_mode", "vfr"],
      ...["-c:v", "libx264", "-preset", "ultrafast", ...AAC, "-shortest"],
    ],
    left: LEFT,
  },
  {
    // The first sound track is the one played; the second is another sound altogether.
    name: "two_tracks.mp4",
    make: [
      ...[...tone(STEREO, 48_000), ...tone("0.3*sin(2*PI*700*t)|0.3*sin(2*PI*900*t)", 48_000)],
      ...["-map", "0:a", "-map", "1:a", ...AAC],
    ],
    left: LEFT,
  },
  {
    name: "opus.webm",
    make: [...tone(STEREO, 48_000), "-c:a", "libopus", "-b:a", "128k"],
    left: LEFT,
    coarse: true,
  },
  {
    name: "mp3_441.mp3",
    make: [...tone(STEREO, 44_100), "-c:a", "libmp3lame", "-b:a", "192k"],
    left: LEFT,
    resampled: true,
  },
  {
    name: "pcm48.wav",
    make: [...tone(STEREO, 48_000), "-c:a", "pcm_s16le"],
    left: LEFT,
  },
];

interface Uneven {
  name: string;
  save: (file: string) => Promise<void>;
  /** The end of the windows asked for, and where its sound is not even, in ms. */
  endMs: number;
  near: number;
  /** A window that starts before this, in ms, is read from the extract of the whole. */
  readBefore: number;
  /** The export plays each window sample for sample as the preview does. */
  asExported?: boolean;
}

/** PCM sound in pieces of 10 ms, each with its own time: `frames` later from 2 s on, or earlier. */
const moved = (frames: number): string[] => [
  ...tone(COUNT, RATE, 6),
  ...["-af", `asetnsamples=n=480:p=0,asetpts='if(gte(T,2),PTS+${frames},PTS)'`],
  ...["-c:a", "pcm_s16le"],
];

const UNEVEN: Uneven[] = [
  {
    // ffmpeg closes a gap this short: the sound after it is 80 ms early in an extract of the whole.
    name: "gap.nut",
    save: (file) => run([...moved(3840), file]),
    endMs: 5700,
    near: 2000,
    readBefore: 2000,
    asExported: true,
  },
  {
    name: "overlap.nut",
    save: (file) => run([...moved(-3840), file]),
    endMs: 5700,
    near: 2000,
    readBefore: 1990,
    asExported: true,
  },
  {
    // Four packets of AAC lost, 85 ms.
    name: "gap.mp4",
    save: async (file) => {
      const whole = file.replace(/gap\.mp4$/, "whole.m4a");
      await run([...tone(STEREO, RATE, 6), ...AAC, whole]);
      const lost = "noise=drop='between(n\\,94\\,97)'";
      await run(["-i", whole, "-c", "copy", "-bsf:a", lost, file], true);
    },
    endMs: 5700,
    near: 1985,
    readBefore: 1984,
  },
  {
    // Two recordings joined, 2 s at 48 kHz and 3 s at 44.1 kHz.
    name: "rate.ts",
    save: async (file) => {
      const parts: Uint8Array[] = [];
      for (const [rate, from, seconds] of [
        [48_000, 0, 2],
        [44_100, 2, 3],
      ]) {
        const part = `${file}.${rate}`;
        const sound = tone(STEREO.replace(/t/g, `(t+${from})`), rate, seconds);
        const at = ["-output_ts_offset", `${from}`, "-muxdelay", "0", "-muxpreload", "0"];
        await run([...sound, ...AAC, ...at, "-f", "mpegts", part], true);
        parts.push(await fsp.readFile(part));
      }
      await fsp.writeFile(file, Buffer.concat(parts));
    },
    endMs: 4900,
    near: 2000,
    readBefore: 0,
  },
  {
    // Its times are in whole milliseconds.
    name: "clock.mkv",
    save: (file) => run([...tone(STEREO, RATE, 6), ...AAC, file]),
    endMs: 5700,
    near: 1000,
    readBefore: 1,
  },
  {
    // gap.nut, cut off at about 3.6 s.
    name: "cut.nut",
    save: async (file) => {
      await run([...moved(3840), file]);
      await fsp.truncate(file, Math.round((await fsp.stat(file)).size * 0.6));
    },
    endMs: 5700,
    near: 2000,
    readBefore: 2000,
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

/** Run the shipped ffmpeg: through the app's runner, or `raw`, with the arguments as they are. */
async function run(args: string[], raw = false): Promise<void> {
  const all = ["-y", "-v", "error", ...args];
  if (!raw) return ff(all);
  const bin = shippedSidecar("ffmpeg");
  expect(bin, "the shipped ffmpeg is staged").toBeTruthy();
  const r = spawnSync(bin!, all, { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
}

/** A folder of its own for the files called `name`. */
async function folder(name: string): Promise<string> {
  const dir = joinPath(ROOT, name.replace(/\W/g, "_"));
  await nodeFs.mkdir(dir);
  return dir;
}

/** `source`, written by the shipped ffmpeg. */
async function write(source: Pick<Source, "name" | "make" | "raw">): Promise<string> {
  const file = joinPath(await folder(source.name), source.name);
  await run([...source.make, file], source.raw);
  return file;
}

let projects = 0;
/** A project of its own, with nothing extracted in it yet, whose runs of ffmpeg (by `by`) are counted. */
async function project(file: string, by: CommandRunner = nodeRunner) {
  const dir = joinPath(ROOT, `project${projects++}`);
  await nodeFs.mkdir(dir);
  await openE2EDoc(dir);
  const ctx = mkCtx(dir);
  let runs = 0;
  const runner: CommandRunner = {
    run: (program, args, ...rest) => {
      if (program === "ffmpeg") runs += 1;
      return by.run(program, args, ...rest);
    },
  };
  const deps = { store: ctx.store, runner };
  const open = (inSec: number, outSec: number) => openWindowSound(deps, file, inSec, outSec);
  const extracts = ctx.store.artifactPath("preview");
  return {
    runs: () => runs,
    /** How the preview reads the sound of `[inSec, outSec)` of the source. */
    open,
    /** The samples it plays for that window, interleaved left and right. */
    play: async (inSec: number, outSec: number) => samplesOf(await open(inSec, outSec)),
    /** The files the runs left, extracts and anything else. */
    left: async () => (await fsp.readdir(extracts)).map((name) => joinPath(extracts, name)),
  };
}
type Project = Awaited<ReturnType<typeof project>>;

/** What the preview plays for `[inSec, outSec)` of `file` in a project where nothing was extracted before. */
const alone = async (file: string, inSec: number, outSec: number): Promise<Int16Array> =>
  (await project(file)).play(inSec, outSec);

async function samplesOf(got: Extract | null): Promise<Int16Array> {
  if (!got) return new Int16Array(0);
  if (got.kind !== "chunks") throw new Error(`the window is not read in chunks: ${got.kind}`);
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

const SPAN = 24_000;
const REACH = 1_100;
/** By how many frames the first channel of `x` is late against the sound whose level at each of its frames `truth`
 *  gives (early when negative), and whether it is that sound at all: the shift within REACH frames (past the 1024 of
 *  an AAC frame) at which the two are most alike, over the half second from frame `from` on. */
function lateness(x: Int16Array, truth: (frame: number) => number, from = 4096) {
  const y = Float64Array.from({ length: SPAN + 2 * REACH }, (_, i) => truth(from - REACH + i));
  let xx = 0;
  for (let f = from; f < from + SPAN; f++) xx += x[f * 2] ** 2;
  let best = { late: 0, alike: -2 };
  for (let shift = -REACH; shift <= REACH; shift++) {
    let xy = 0;
    let yy = 0;
    for (let f = 0; f < SPAN; f++) {
      const level = y[f + REACH - shift];
      xy += x[(from + f) * 2] * level;
      yy += level * level;
    }
    const alike = xy / Math.sqrt(xx * yy);
    if (alike > best.alike) best = { late: shift, alike };
  }
  return { late: best.late, itsSound: best.alike > 0.99 };
}

/** `x` is the sound `y` is: the same samples; or, given `within`, at most that many frames early or late, from
 *  frame `head` to its end. */
function expectSame(x: Int16Array, y: Int16Array, what: string, within = 0, head = REACH): void {
  const n = y.length / 2;
  if (within === 0) {
    expect(difference(x, y), what).toEqual({ frames: [n, n], differ: 0, most: 0 });
    return;
  }
  const long = x.length / 2;
  expect(Math.abs(long - n), `${what}: ${long} frames of ${n}`).toBeLessThanOrEqual(within);
  for (const from of [head, n - SPAN - REACH - 1]) {
    const { late, itsSound } = lateness(x, (f) => y[2 * f], from);
    expect(itsSound, `${what}: another sound at frame ${from}`).toBe(true);
    expect(Math.abs(late), `${what}: ${late} frames late at ${from}`).toBeLessThanOrEqual(within);
  }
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

/** `[inS, outS)` of `file`, read from what `p` extracted before, with no run: the same samples as that window
 *  extracted in a project of its own, and as the export plays. */
async function inStep(p: Project, file: string, inS: number, outS: number): Promise<Int16Array> {
  const runs = p.runs();
  const reused = await p.play(inS, outS);
  expect(p.runs(), "the window was extracted again").toBe(runs);
  expect(reused.length / 2).toBe(Math.round((outS - inS) * RATE));
  expectSame(reused, await alone(file, inS, outS), "against the window extracted alone");
  expectSame(reused, await exported(file, inS, outS), "against the export");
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

    // 1. One run, one extract; where a seek can be a millisecond off, one for each start.
    const starts = source.coarse ? 3 : 1;
    expect(p.runs()).toBe(starts);
    expect(await p.left()).toHaveLength(starts);

    // 2. The source's sound, at each window's own times.
    for (const [x, fromS] of [
      [placed, 0],
      [trimmed, 7.25],
      [right, 9.4],
    ] as const) {
      const { late, itsSound } = lateness(x, (f) => source.left(fromS + f / RATE));
      expect(itsSound, `from ${fromS} s: another sound`).toBe(true);
      expect(Math.abs(late), `from ${fromS} s: ${late} frames late`).toBeLessThanOrEqual(
        source.coarse ? 48 : 0,
      );
    }

    // 3. The same sound as where nothing was extracted before, in both halves of the split and after the undo.
    expectSame(trimmed, await alone(file, 7.25, 12.5), "the trim alone", source.resampled ? 1 : 0);
    expectSame(left, trimmed.subarray(0, left.length), "the left half");
    if (!source.coarse) expectSame(right, trimmed.subarray(left.length), "the right half");
    expectSame(undone, placed, "the undo");

    // 4. As the export plays it, up to the rounding of the source's own times. The export seeks to 0, which
    // costs an Opus file its first packet (20 ms of silence, then the decoder settling): compared after that.
    expectSame(
      placed,
      await exported(file, 0, 30),
      "the export",
      source.coarse ? 48 : 1,
      source.coarse ? 8192 : REACH,
    );
  });

  it.each(UNEVEN.map((u) => [u.name, u] as const))(
    "%s, at windows drawn by seed",
    async (name, { save, endMs, near, readBefore, asExported }) => {
      const file = joinPath(await folder(name), name);
      await save(file);
      const p = await project(file);
      const drawn = fc.sample(
        fc.tuple(
          fc.oneof(
            fc.integer({ min: 0, max: endMs - 700 }),
            fc.integer({ min: near - 2, max: near + 2 }),
          ),
          fc.integer({ min: 700, max: 3000 }),
        ),
        { seed: 289, numRuns: 10 },
      );
      const windows = [...drawn, [0, 3000]].map(([from, length]) => [
        from,
        Math.min(endMs, from + length),
      ]);
      const play = (from: number, to: number) => p.play(from / 1000, to / 1000);

      // The first is asked for while the whole is still being extracted.
      const [, first] = await Promise.all([play(0, endMs), play(windows[0][0], windows[0][1])]);
      for (const [i, [from, to]] of windows.entries()) {
        const runs = p.runs();
        const x = i ? await play(from, to) : first;
        const window = `[${from}, ${to}) ms`;
        if (from < readBefore) expect(p.runs(), `${window} was extracted again`).toBe(runs);
        expectSame(x, await alone(file, from / 1000, to / 1000), `${window} alone`);
        if (!asExported) continue;
        // The export stops reading at the window's end, so a gap it closed leaves it that much shorter.
        const out = await exported(file, from / 1000, to / 1000);
        expect(Math.abs(out.length - x.length) / 2, `${window} exported`).toBeLessThanOrEqual(3840);
        const n = Math.min(out.length, x.length);
        expectSame(x.subarray(0, n), out.subarray(0, n), `${window} exported`);
      }
      expect((await p.left()).filter((path) => path.includes(".tmp-"))).toEqual([]);
    },
  );

  it("sound that changes its sample rate stays at its own times on both sides of the change", async () => {
    const file = joinPath(await folder("both sides"), "rate.ts");
    await UNEVEN.find((u) => u.name === "rate.ts")!.save(file);
    const whole = await (await project(file)).play(0, 4.9);
    expect(whole.length / 2).toBe(Math.round(4.9 * RATE));
    for (const [from, to] of [
      [0.5, 1.5],
      [2.5, 4],
    ]) {
      const part = whole.subarray(from * RATE * 2, to * RATE * 2);
      expectSame(part, await alone(file, from, to), `[${from}, ${to}) s alone`, 1);
    }
    const after = lateness(whole, (f) => LEFT(f / RATE), 3 * RATE);
    expect(after, "a second after the change").toEqual({ late: 0, itsSound: true });
  });
});

/** ffmpeg prints its peak as `maxrss=<n>KiB`, but on macOS the number is bytes. */
const MAXRSS_PER_KIB = process.platform === "darwin" ? 1024 : 1;

describe("sound that starts late, stops for a while or has six channels plays at its own times, as the export plays it (art-daddy/backlog#289)", () => {
  it("a video whose sound starts 2 s after its picture", async () => {
    const file = await write({ name: "late.nut", make: recording(4, "PTS+2/TB") });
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
    expectSame(whole, await exported(file, 0, 6), "against the export");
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
    const file = await write({ name: "hole.nut", make: recording(5, "if(gte(T,2),PTS+1/TB,PTS)") });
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
    expectSame(whole, await exported(file, 0, 6), "against the export");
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
    console.info(
      `5.1 downmix, preview against export: ${(20 * Math.log10(pl / el)).toFixed(2)} dB`,
    );
    const trimmed = await p.play(2.5, 3.5);
    expect(p.runs()).toBe(1);
    expectSame(trimmed, await alone(file, 2.5, 3.5), "against the window extracted alone");
    expect(changes(trimmed)).toEqual([[RATE / 2], []]);
  });

  it("a video whose sound starts after five minutes, which are never held in memory", async () => {
    const file = await write({
      name: "late5min.nut",
      make: [
        ...["-f", "lavfi", "-i", "color=c=black:s=64x64:r=1:d=304", ...tone(COUNT, RATE, 4)],
        ...["-af", "asetnsamples=n=480:p=0,asetpts='PTS+300/TB'"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "pcm_s16le"],
      ],
    });
    /** What a window plays, and the most memory a run of ffmpeg took for it, in KiB. */
    const measured = async (inSec: number, outSec: number) => {
      let most = 0;
      const p = await project(file, {
        run: async (program, args, ...rest) => {
          if (program !== "ffmpeg") return nodeRunner.run(program, args, ...rest);
          // -benchmark reports the peak at info level, whatever level the app asks for.
          const told = args.map((a, i) =>
            args[i - 1] === "-loglevel" || args[i - 1] === "-v" ? "repeat+info" : a,
          );
          const ran = await nodeRunner.run(program, ["-benchmark", ...told], ...rest);
          most = Math.max(most, Number(/maxrss=(\d+)KiB/.exec(ran.stderr)?.[1]) / MAXRSS_PER_KIB);
          return ran;
        },
      });
      return { sound: await p.play(inSec, outSec), most };
    };
    const inside = await measured(301, 302);
    const before = await measured(0, 1);
    const whole = await measured(0, 302);
    console.info(`most memory, KiB: ${[inside, before, whole].map((m) => m.most).join(", ")}`);
    // Those five minutes are 56,250 KiB of samples.
    expect(before.most).toBeLessThan(inside.most + 30_000);
    expect(whole.most).toBeLessThan(inside.most + 30_000);
    expect(before.sound.some((v) => v !== 0)).toBe(false);
    expect(whole.sound.length / 2).toBe(302 * RATE);
    expect(whole.sound.findIndex((v) => v !== 0) / 2, "the sound's first frame").toBe(300 * RATE);
    expectSame(whole.sound.subarray(301 * RATE * 2), inside.sound, "a second of the sound");
  });
});

describe("what was made or known before is not relied on (art-daddy/backlog#289)", () => {
  it("an extract cut short is made again", async () => {
    const file = await write({ name: "short.m4a", make: [...tone(STEREO, RATE, 6), ...AAC] });
    const p = await project(file);
    await p.play(0, 5.7);
    const [extract] = await p.left();
    await fsp.truncate(extract, (await fsp.stat(extract)).size - 4096);
    expectSame(await p.play(4, 5), await alone(file, 4, 5), "a trim over it");
    expect(p.runs()).toBe(2);
  });

  it("a video without sound is silent, and a broken file of its size put in its place is an error", async () => {
    const black = ["-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=2"];
    const make = [...black, "-c:v", "libx264", "-preset", "ultrafast"];
    const file = await write({ name: "mute.mp4", make });
    expect(await (await project(file)).open(0, 2)).toBeNull();
    await fsp.writeFile(file, new Uint8Array((await fsp.stat(file)).size).fill(1));
    await expect((await project(file)).open(0, 2)).rejects.toThrow();
  });

  it("the extract of a file since replaced by one of its size and write time is not read", async () => {
    const file = joinPath(await folder("replaced"), "take.wav");
    const stamp = new Date(1_700_000_000_000);
    const take = async (level: number) => {
      await run([...tone(`${level}|${level}`, RATE), "-c:a", "pcm_s16le", file]);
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

  it("the extract of a file since changed only in its middle, at its size and write time, is not read", async () => {
    const dir = await folder("middle");
    const [file, edited] = [joinPath(dir, "linked.wav"), joinPath(dir, "edited.wav")];
    const stamp = new Date(1_700_000_000_000);
    const take = (level: string, to: string) =>
      run([...tone(`${level}|${level}`, RATE, 8), "-c:a", "pcm_s16le", to]);
    await take("0.25", file);
    await take("if(between(t,2,4),0.5,0.25)", edited);
    await fsp.utimes(file, stamp, stamp);
    const p = await project(file);
    expect(frames(await p.play(0, 8), 2 * RATE)).toEqual([[8192, 8192]]);
    const before = await fsp.readFile(file);
    await fsp.copyFile(edited, file);
    await fsp.utimes(file, stamp, stamp);
    const after = await fsp.readFile(file);
    // The same size and the same 64 KiB at each end: only the sound between them differs.
    expect(after.length).toBe(before.length);
    expect(after.subarray(0, 65_536).equals(before.subarray(0, 65_536))).toBe(true);
    expect(after.subarray(-65_536).equals(before.subarray(-65_536))).toBe(true);
    const trimmed = await p.play(2.5, 3.5);
    expect(frames(trimmed, 0), "the old file's sound").toEqual([[16384, 16384]]);
    expectSame(trimmed, await alone(file, 2.5, 3.5), "against the window extracted alone");
    expect(p.runs()).toBe(2);
  });
});

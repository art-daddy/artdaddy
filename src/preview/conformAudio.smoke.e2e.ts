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
//  3. plays, for the trim, the same samples as a project where nothing was extracted before, so a clip sounds the same
//     whatever was extracted first. Only for sound at 48 kHz: a window ffmpeg extracts by itself after a seek lands a
//     fraction of a sample away from its part of a longer extract where the sound is resampled, and a millisecond
//     away from Opus, while that part is exact, as 2 checks.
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
  /** Whether a window extracted by itself holds the same samples as its part of a longer extract (3 above). */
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
async function write(source: Source): Promise<string> {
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

    // 3. The same samples where nothing was extracted before.
    if (!source.alone) return;
    const fresh = await project(file);
    const alone = await fresh.play(7.25, 12.5);
    expect(fresh.runs()).toBe(1);
    expect(difference(alone, trimmed)).toEqual({ frames: [trim, trim], differ: 0, most: 0 });
  });
});

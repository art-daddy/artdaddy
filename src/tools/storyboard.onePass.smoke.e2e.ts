// The overview of a file with no seek index, made by its one pass (storyboard.ts `runPass`, keyframePass.ts
// `overviewPass`) with the ffmpeg the app ships, over real files: every keyframe inside the span asked becomes a tile,
// none on the span's end or past it. The spans start and end a microsecond off the millisecond, where the pass once
// counted its seek and its end: over [0.000001, 5.000001) s it lost the keyframe at 5 s, the span's only one (review of
// art-daddy/artdaddy#224, 17 Dec 2026). And each tile is the frame it says, at its own time: counted from a seek rounded to
// a 29.97 fps file's time base, the pass took the frame after each one it should (review, 18 Dec 2026).
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/storyboard.onePass.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ff, mkCtx, nodeRunner } from "./__e2e";
import { makeStoryboard } from "./storyboard";
import { joinPath } from "./store";

vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

const root = path.join(os.tmpdir(), `artdaddy-overview-pass-${Date.now()}`);
const DISPLAY = { w: 320, h: 180 };

/** 20 s of 2 fps video with a keyframe every `gop` frames, each keyframe's picture unlike the one before (black,
 *  white, black...), so every keyframe the pass makes can be a tile. Matroska counts its times in milliseconds, MP4 here
 *  in 1/16384 s, where a millisecond is not a whole number of ticks. `offset`: the file's first frame sits that many
 *  seconds after 0, and its source times count from that frame. */
async function keyframesEvery(
  gop: number,
  ext: "mkv" | "mp4" = "mkv",
  offset = 0,
): Promise<string> {
  const out = joinPath(root, `keys_${gop}_${offset}.${ext}`);
  await ff([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=2:d=20",
    "-vf",
    `geq=lum='255*mod(floor(N/${gop}),2)':cb=128:cr=128`,
    "-c:v",
    "libx264",
    "-g",
    String(gop),
    "-keyint_min",
    String(gop),
    "-sc_threshold",
    "0",
    "-bf",
    "0",
    "-pix_fmt",
    "yuv420p",
    ...(offset ? ["-output_ts_offset", String(offset)] : []),
    out,
  ]);
  return out;
}

/** 4 s of 29.97 fps video in Matroska, which counts its times in milliseconds: keyframes at frames 0, 30 and 61, which
 *  it writes at 0, 1.001 and 2.035 s (frame 61 sits at 2.0353 s). Frames 30 to 60 are white, the rest black. */
async function keysAt2s035(): Promise<string> {
  const out = joinPath(root, "keys_2s035.mkv");
  await ff([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=30000/1001:d=4",
    "-vf",
    "geq=lum='255*between(N,30,60)':cb=128:cr=128",
    "-c:v",
    "libx264",
    "-g",
    "1000",
    "-sc_threshold",
    "0",
    "-bf",
    "0",
    "-force_key_frames",
    "0,1.001,2.035",
    "-pix_fmt",
    "yuv420p",
    out,
  ]);
  return out;
}

/** 12 s of 29.97 fps MJPEG in AVI, whose time base is 1001/30000 s: every frame a keyframe, frame n at n*1001/30000 s,
 *  its halves the last two bits of n (left n % 2, right floor(n / 2) % 2; white for 1), so a tile shows which frame it
 *  is. */
async function framesWithBits(): Promise<string> {
  const out = joinPath(root, "bits_29.97.avi");
  await ff([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=30000/1001:d=12",
    "-vf",
    "geq=lum='if(lt(X,W/2),255*mod(N,2),255*mod(floor(N/2),2))':cb=128:cr=128",
    "-c:v",
    "mjpeg",
    "-q:v",
    "3",
    out,
  ]);
  return out;
}

/** The times of a file's keyframes, as ffprobe reads them. */
async function keyTimes(file: string): Promise<number[]> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v:0",
    "-show_entries",
    "packet=pts_time,flags",
    "-of",
    "csv=p=0",
    file,
  ]);
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.split(","))
    .filter((f) => f[1]?.includes("K"))
    .map((f) => Number(f[0]));
}

/** Each tile's two halves in the sheet (one row of tiles of DISPLAY's tile size, 160x90), 1 for white: read away from
 *  the time label in the tile's top-left corner. */
async function tileHalves(sheet: string, tiles: number): Promise<number[][]> {
  const raw = joinPath(root, `sheet_${Date.now()}.gray`);
  await ff([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    sheet,
    "-f",
    "rawvideo",
    "-pix_fmt",
    "gray",
    raw,
  ]);
  const px = new Uint8Array(await fsp.readFile(raw));
  const width = tiles * 160;
  const bit = (x0: number): number => {
    let sum = 0;
    let n = 0;
    for (let y = 40; y < 80; y++)
      for (let x = x0; x < x0 + 40; x++) {
        sum += px[y * width + x];
        n++;
      }
    return sum / n > 128 ? 1 : 0;
  };
  return Array.from({ length: tiles }, (_, i) => [bit(i * 160 + 20), bit(i * 160 + 100)]);
}

let every2s5 = "";
let every5s = "";
let every2s5Mp4 = "";
let every2s5Late = "";
let mkvMs = "";
let avi2997 = "";

beforeAll(async () => {
  await fsp.mkdir(joinPath(root, "p"), { recursive: true });
  every2s5 = await keyframesEvery(5);
  every5s = await keyframesEvery(10);
  every2s5Mp4 = await keyframesEvery(5, "mp4");
  every2s5Late = await keyframesEvery(5, "mkv", 3.5);
  mkvMs = await keysAt2s035();
  avi2997 = await framesWithBits();
}, 120_000);

afterAll(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe("the one-pass overview through real ffmpeg: the keyframes inside the span asked", () => {
  it("shows the span's only keyframe, a microsecond inside its end", async () => {
    const ctx = mkCtx(joinPath(root, "p"));
    const board = await makeStoryboard(ctx, every5s, 0.000001, 5.000001, DISPLAY, {
      onePass: true,
    });
    expect(board.tile_times).toEqual([5]);
  }, 120_000);

  it("shows a keyframe a microsecond inside the end, and none on the end or past it", async () => {
    const ctx = mkCtx(joinPath(root, "p"));
    const tiles = async (start: number, end: number): Promise<number[]> =>
      (await makeStoryboard(ctx, every2s5, start, end, DISPLAY, { onePass: true })).tile_times;
    expect(await tiles(0.000001, 5.000001)).toEqual([2.5, 5]);
    expect(await tiles(0.000001, 5)).toEqual([2.5]);
    expect(await tiles(0.000001, 4.999999)).toEqual([2.5]);
    // A start off the second: 12.5 s sits a microsecond before the first candidate (12.500001 s), so it is not shown.
    expect(await tiles(12.000001, 17.000001)).toEqual([15]);
  }, 120_000);

  it("does the same in a file whose times are not counted in milliseconds", async () => {
    const ctx = mkCtx(joinPath(root, "p"));
    const tiles = async (start: number, end: number): Promise<number[]> =>
      (await makeStoryboard(ctx, every2s5Mp4, start, end, DISPLAY, { onePass: true })).tile_times;
    expect(await tiles(0.000001, 5.000001)).toEqual([2.5, 5]);
    expect(await tiles(0.000001, 5)).toEqual([2.5]);
    expect(await tiles(12.000001, 17.000001)).toEqual([15]);
  }, 120_000);

  it("counts a file's times from its first frame, as a seek does, when that frame is not at 0", async () => {
    // The file's frames sit 3.5 s after 0: its keyframes are still at 0, 2.5, 5... s of the source.
    expect((await keyTimes(every2s5Late)).slice(0, 3)).toEqual([3.5, 6, 8.5]);
    const ctx = mkCtx(joinPath(root, "p"));
    const tiles = async (start: number, end: number): Promise<number[]> =>
      (await makeStoryboard(ctx, every2s5Late, start, end, DISPLAY, { onePass: true })).tile_times;
    expect(await tiles(0.000001, 5.000001)).toEqual([2.5, 5]);
    expect(await tiles(12.000001, 17.000001)).toEqual([15]);
  }, 120_000);

  it("leaves out a keyframe that sits exactly on the span's end, in a file counted in milliseconds", async () => {
    // 2.035 * 1e6 is 2035000.0000000002 in a double: rounded up to the microsecond, the end let the keyframe on it in
    // (review of art-daddy/artdaddy#224, 18 Dec 2026).
    expect(await keyTimes(mkvMs)).toEqual([0, 1.001, 2.035]);
    const ctx = mkCtx(joinPath(root, "p"));
    const tiles = async (start: number, end: number): Promise<number[]> =>
      (await makeStoryboard(ctx, mkvMs, start, end, DISPLAY, { onePass: true })).tile_times;
    expect(await tiles(0, 2.035)).toEqual([1.001]);
    expect(await tiles(0, 2.036)).toEqual([1.001, 2.035]);
  }, 120_000);

  it("shows the frames it says, at their own times, in a 29.97 fps AVI from a start off the second", async () => {
    // A seek to 10 s counted the pass's times from 300 ticks (10.01 s): every frame read 10 ms early, so the pass took
    // frames 316 and 346 for 315 and 345 and showed 346 (11.5449 s, past the end) as 11.535 s (review of
    // art-daddy/artdaddy#224, 18 Dec 2026).
    const at = (n: number): number => (n * 1001) / 30000;
    const frameAt = (t: number): number => Math.round((t * 30000) / 1001);
    const ctx = mkCtx(joinPath(root, "p"));
    const board = await makeStoryboard(ctx, avi2997, 10.01, 11.54, DISPLAY, { onePass: true });
    // The candidates are 10.51 and 11.51 s: the first frames at or after them are 315 (10.5105 s) and 345 (11.5115 s).
    // The tiles are those frames (315 is white on both halves, 345 on the left only), labelled with those frames' times.
    expect({
      frames: board.tile_times.map(frameAt),
      halves: await tileHalves(board.path, board.tile_times.length),
    }).toEqual({
      frames: [315, 345],
      halves: [
        [1, 1],
        [1, 0],
      ],
    });
    expect(Math.abs(board.tile_times[0] - at(315))).toBeLessThan(0.001);
    expect(Math.abs(board.tile_times[1] - at(345))).toBeLessThan(0.001);
  }, 120_000);
});

// The overview of a file with no seek index, made by its one pass (storyboard.ts `runPass`, keyframePass.ts
// `overviewPass`) with the ffmpeg the app ships, over real files: every keyframe inside the span asked becomes a tile,
// none on the span's end or past it. The spans start and end a microsecond off the millisecond, where the pass once
// counted its seek and its end: over [0.000001, 5.000001) s it lost the keyframe at 5 s, the span's only one (review of
// art-daddy/artdaddy#224, 17 Dec 2026).
// Run: npx vitest run --config vitest.smoke.config.ts src/tools/storyboard.onePass.smoke.e2e.ts
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ff, mkCtx } from "./__e2e";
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
 *  in 1/16384 s, where a millisecond is not a whole number of ticks. */
async function keyframesEvery(gop: number, ext: "mkv" | "mp4" = "mkv"): Promise<string> {
  const out = joinPath(root, `keys_${gop}.${ext}`);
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
    out,
  ]);
  return out;
}

let every2s5 = "";
let every5s = "";
let every2s5Mp4 = "";

beforeAll(async () => {
  await fsp.mkdir(joinPath(root, "p"), { recursive: true });
  every2s5 = await keyframesEvery(5);
  every5s = await keyframesEvery(10);
  every2s5Mp4 = await keyframesEvery(5, "mp4");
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
});

// The finished-file check, judged on real files (art-daddy/backlog#474; the owner, 9 Dec 2026: "Count frames, plus decode the
// start, the end and a few spots in between (recommended)"). The check (render.ts `validateRendered`, reached through
// `finishRenderJob`) counts every frame of the file and decodes a sample (finishedFileSample.ts): the first 2 seconds, a second
// at a quarter, a half and three quarters of the file, and the last 2 seconds; a file of 10 seconds or less is decoded whole.
//
// Each bad file here is made from a good one by the fault the check exists for, with the bundled ffmpeg, and the check must
// refuse it: a file cut short, a frame too few or too many, a frame that cannot be decoded at the start, at each spot and at
// the end. The last case is the trade the owner chose: a frame that cannot be decoded between the spots is no longer caught.
//
// NOT part of the unit suite: `npx vitest run --config vitest.smoke.config.ts src/timeline/finishedFileCheck.smoke.e2e.ts`.
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shippedSidecar } from "../test/sidecars";
import { ff, mkCtx, nodeRunner } from "../tools/__e2e";
import { decodeSample } from "./finishedFileSample";
import { finishRenderJob, RENDER_CONTRACT_VERSION, type ExportJobPlan } from "./render";

const FF = shippedSidecar("ffmpeg");
const FP = shippedSidecar("ffprobe");

const FPS = 30;
/** Longer than a whole decode, so the check samples it; a key frame every 2 seconds, so each spot and the end start at
 *  their own key frame and a fault can sit between two of them. */
const LONG_SECONDS = 24;
const SHORT_SECONDS = 6;
const KEY_EVERY = 2 * FPS;

const plan = (duration: number): ExportJobPlan => ({
  contractVersion: RENDER_CONTRACT_VERSION,
  duration,
  output: { width: 320, height: 180, fps: FPS },
  frame: false,
  audioMustSpanVideo: false,
  audioExpected: false,
  warnings: [],
  sources: [],
});

let work = "";
let long = "";
let short = "";

async function encode(
  file: string,
  frames: number,
  extra: string[] = [],
  x264 = "",
): Promise<string> {
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=320x180:r=${FPS}`,
    "-frames:v",
    String(frames),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    // B-frames, so a decode after a seek has to reorder, as an x264 export does.
    "-x264-params",
    `keyint=${KEY_EVERY}:min-keyint=${KEY_EVERY}:scenecut=0:bframes=3${x264}`,
    ...extra,
    file,
  ]);
  return file;
}

/** The video packets of `file` as the demuxer reads them. */
async function packets(
  file: string,
): Promise<{ pts: number; pos: number; size: number; key: boolean }[]> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-select_streams",
    "v",
    "-show_entries",
    "packet=pts_time,pos,size,flags",
    "-of",
    "json",
    file,
  ]);
  expect(r.code, r.stderr).toBe(0);
  return (
    JSON.parse(r.stdout).packets as { pts_time: string; pos: string; size: string; flags: string }[]
  ).map((p) => ({
    pts: Number(p.pts_time),
    pos: Number(p.pos),
    size: Number(p.size),
    key: p.flags.includes("K"),
  }));
}

/** A copy of `file` whose picture shown at `seconds` (not a key frame) is zeros: a packet present, with no picture in it. */
async function undecodableAt(file: string, seconds: number, name: string): Promise<string> {
  const hit = (await packets(file))
    .filter((p) => !p.key)
    .sort((a, b) => Math.abs(a.pts - seconds) - Math.abs(b.pts - seconds))[0];
  expect(Math.abs(hit.pts - seconds)).toBeLessThan(1 / FPS);
  const out = path.join(work, name);
  await fsp.copyFile(file, out);
  const handle = await fsp.open(out, "r+");
  try {
    await handle.write(Buffer.alloc(hit.size), 0, hit.size, hit.pos);
  } finally {
    await handle.close();
  }
  return out;
}

/** Every frame of `file` decoded, as the check did before 9 Dec 2026: the pictures ffprobe could make. */
async function decodedWhole(file: string): Promise<number> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-threads",
    "0",
    "-count_frames",
    "-select_streams",
    "v",
    "-show_entries",
    "stream=nb_read_frames",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(r.stdout.trim());
}

const check = (file: string, duration = LONG_SECONDS) =>
  finishRenderJob(
    mkCtx(work),
    { plan: plan(duration), stagePath: file },
    { code: 0, stdout: "", stderr: "" },
  ) as Promise<{
    ok: boolean;
    error?: string;
  }>;

describe.skipIf(!FF || !FP)("the finished-file check on real files", () => {
  beforeAll(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-finished-check-"));
    long = await encode(path.join(work, "long.mp4"), LONG_SECONDS * FPS);
    short = await encode(path.join(work, "short.mp4"), SHORT_SECONDS * FPS);
  }, 60_000);

  afterAll(async () => {
    if (work) await fsp.rm(work, { recursive: true, force: true });
  });

  it("accepts a whole file, sampled when it is long and decoded whole when it is short", async () => {
    expect(await check(long)).toMatchObject({ ok: true });
    expect(await check(short, SHORT_SECONDS)).toMatchObject({ ok: true });
  });

  it("accepts a whole file whose groups of pictures are open: a spot's seek loses none of its pictures", async () => {
    // A key frame that is not an IDR leaves its first B-frames depending on the group before it. After a seek the decoder
    // drops them unless told to hand them on (+showall), and a good file would fail its own check.
    const open = await encode(path.join(work, "open.mp4"), LONG_SECONDS * FPS, [], ":open-gop=1");
    expect(await check(open)).toMatchObject({ ok: true });
  });

  it("reads exactly the sample on a real file, every time: the start, a second at each quarter and the end, from their key frames", async () => {
    // ffprobe is held to the model the sample's property tests use: the spots at 6, 12 and 18 s start at those key frames.
    // Run again and again, with ffprobe's own thread default and with the check's: with a last window that named no end,
    // ffprobe read that window's end from memory it never set, and read nothing there at random (150 of 210 on Linux).
    const sample = decodeSample(LONG_SECONDS, FPS);
    const reads = new Map<string, number>();
    for (const threads of [[], ["-threads", "0"]])
      for (let run = 0; run < 25; run++) {
        const r = await nodeRunner.run("ffprobe", [
          "-v",
          "error",
          ...threads,
          "-flags2",
          "+showall",
          "-count_frames",
          "-count_packets",
          "-select_streams",
          "v",
          "-read_intervals",
          sample.intervals!,
          "-show_entries",
          "stream=nb_read_frames,nb_read_packets",
          "-of",
          "csv=p=0",
          long,
        ]);
        const key = r.stdout.trim();
        reads.set(key, (reads.get(key) ?? 0) + 1);
      }
    const read = 2 * FPS + 3 * FPS + 2 * FPS;
    expect(Object.fromEntries(reads)).toEqual({ [`${read},${read}`]: 50 });
    expect(read).toBeGreaterThanOrEqual(sample.leastPackets);
  });

  it("refuses a file cut short: before its index, and inside its frames with the index whole", async () => {
    const bytes = await fsp.readFile(long);
    const cut = path.join(work, "cut.mp4");
    await fsp.writeFile(cut, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const cutCheck = await check(cut);
    expect(cutCheck.ok).toBe(false);
    expect(String(cutCheck.error)).toContain("rendered video failed validation");
    // An index at the front (+faststart) still lists every frame of the cut file: only reading the frames finds the cut.
    const indexed = await encode(path.join(work, "indexed.mp4"), LONG_SECONDS * FPS, [
      "-movflags",
      "+faststart",
    ]);
    const whole = await fsp.readFile(indexed);
    const cutIndexed = path.join(work, "cut-indexed.mp4");
    await fsp.writeFile(cutIndexed, whole.subarray(0, Math.floor(whole.length * 0.6)));
    expect(await check(indexed)).toMatchObject({ ok: true });
    const result = await check(cutIndexed);
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("rendered video failed validation");
  });

  it("refuses a file one frame short or one frame long, which its length alone would let through", async () => {
    for (const frames of [LONG_SECONDS * FPS - 1, LONG_SECONDS * FPS + 1]) {
      const result = await check(await encode(path.join(work, `frames-${frames}.mp4`), frames));
      expect(result.ok, `${frames} frames`).toBe(false);
      expect(String(result.error)).toContain(`${frames} frames`);
    }
  });

  it.each([
    ["the start", 1],
    ["the spot at a quarter", 6.5],
    ["the spot at the half", 12.5],
    ["the spot at three quarters", 18.5],
    ["the end", 23.5],
  ])("refuses a frame that cannot be decoded at %s", async (where, seconds) => {
    const bad = await undecodableAt(long, seconds, `bad-${seconds}.mp4`);
    expect(await decodedWhole(bad), "the fault must be a picture short").toBeLessThan(
      LONG_SECONDS * FPS,
    );
    const result = await check(bad);
    expect(result.ok, where).toBe(false);
    expect(String(result.error)).toContain("rendered video failed validation (ffprobe decoded");
  });

  it("still decodes a short file whole: a frame that cannot be decoded anywhere in it is refused", async () => {
    const bad = await undecodableAt(short, 3.5, "bad-short.mp4");
    expect((await check(bad, SHORT_SECONDS)).ok).toBe(false);
  });

  it("no longer catches a frame that cannot be decoded between the spots (the owner's trade, 9 Dec 2026)", async () => {
    // 9.5 s lies between the quarter's second (6 to 7 s) and the half's (12 to 13 s). The decode of every frame refused this
    // file; the sampled check lets it through, and the count still finds every frame present.
    const bad = await undecodableAt(long, 9.5, "bad-between.mp4");
    expect(await decodedWhole(bad)).toBeLessThan(LONG_SECONDS * FPS);
    expect(await check(bad)).toMatchObject({ ok: true });
  });
});

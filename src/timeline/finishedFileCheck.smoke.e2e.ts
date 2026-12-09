// The finished-file check, judged on real files (art-daddy/backlog#474; the owner, 9 Dec 2026: "Count frames, plus decode the
// start, the end and a few spots in between (recommended)"). The check (render.ts `validateRendered`, reached through
// `finishRenderJob`) counts every frame of the file and decodes a sample (finishedFileSample.ts): the first 2 seconds, a second
// at a quarter, a half and three quarters of the file, and the last 2 seconds, each from its key frame and through its last
// frame; the opening is decoded as the check always decoded it (no `+showall`), the windows a seek reaches with `+showall`. A
// file of 10 seconds or less is decoded whole, and so is a file whose sample would not save a second of decoding.
//
// Each bad file here is made from a good one by the fault the check exists for, with the bundled ffmpeg, and the check must
// refuse it: a file cut short, a frame too few or too many, a frame that cannot be decoded at the start, at each spot and at
// the end, a first key frame that is not one, and a frame that cannot be decoded exactly at a spot whose key frame lies
// seconds before it. Every good file must pass, and the decode must have made a picture of every frame the sample states,
// wherever the encoder put its key frames. The last case is the trade the owner chose: a frame that cannot be decoded between
// the sampled stretches is no longer caught.
//
// NOT part of the unit suite: `npx vitest run --config vitest.smoke.config.ts src/timeline/finishedFileCheck.smoke.e2e.ts`.
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shippedSidecar } from "../test/sidecars";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { ff, mkCtx, nodeRunner } from "../tools/__e2e";
import { CHIP_PREFERENCE, chipVideoArgs, type ChipMaker } from "./exportEncoder";
import { framesOf, SAMPLE } from "./finishedFileSample";
import { finishRenderJob, RENDER_CONTRACT_VERSION, type ExportJobPlan } from "./render";

const FF = shippedSidecar("ffmpeg");
const FP = shippedSidecar("ffprobe");

const FPS = 30;
/** Longer than a whole decode, so the check samples it. */
const LONG_SECONDS = 24;
const SHORT_SECONDS = 6;
/** A key frame every 2 seconds, so each spot and the end start at their own key frame and a fault can sit between two of them. */
const KEY_EVERY = 2 * FPS;
const KEYED = [
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  // B-frames, so a decode after a seek has to reorder, as an x264 export does.
  "-x264-params",
  `keyint=${KEY_EVERY}:min-keyint=${KEY_EVERY}:scenecut=0:bframes=3`,
];
/** x264 as an export runs it: a key frame at most every 250 frames (8.3 s at 30 frames a second), wherever its own rules put
 *  them, never where the check's spots are. */
const X264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];

const plan = (duration: number, size = { width: 320, height: 180 }): ExportJobPlan => ({
  contractVersion: RENDER_CONTRACT_VERSION,
  duration,
  output: { ...size, fps: FPS },
  frame: false,
  audioMustSpanVideo: false,
  audioExpected: false,
  warnings: [],
  sources: [],
});

let work = "";
let long = "";
let short = "";
let x264Long = "";
let x264Longer = "";

async function encode(
  name: string,
  frames: number,
  video: string[] = KEYED,
  size = "320x180",
): Promise<string> {
  const file = path.join(work, name);
  await ff([
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=${size}:r=${FPS}`,
    "-frames:v",
    String(frames),
    ...video,
    file,
  ]);
  return file;
}

interface Packet {
  pts: number;
  pos: number;
  size: number;
  key: boolean;
}

/** The video packets of `file` in the order they are stored. */
async function packets(file: string): Promise<Packet[]> {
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

/** A copy of `file` whose picture shown at `seconds` (not a key frame) is zeros: a packet present, with no picture in it. With
 *  `exactly`, the picture must be the one shown at that very time. */
async function undecodableAt(
  file: string,
  seconds: number,
  name: string,
  exactly = false,
): Promise<string> {
  const hit = (await packets(file))
    .filter((p) => !p.key)
    .sort((a, b) => Math.abs(a.pts - seconds) - Math.abs(b.pts - seconds))[0];
  expect(Math.abs(hit.pts - seconds)).toBeLessThan(exactly ? 1e-6 : 1 / FPS);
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

/** The NAL units of an MP4 sample (each with its 4-byte length). */
function nalUnits(sample: Buffer): Buffer[] {
  const units: Buffer[] = [];
  for (let at = 0; at + 4 <= sample.length;) {
    const length = sample.readUInt32BE(at);
    units.push(sample.subarray(at, at + 4 + length));
    at += 4 + length;
  }
  return units;
}

/** A copy of `file` whose first key frame is not one: its sample holds the first B-frame that nothing refers to instead, and a
 *  filler unit keeps the sample's size, so the index still lists it as the key frame it was. A decoder shows nothing until the
 *  next key frame, unless it is told to show every picture. */
async function brokenOpening(file: string, name: string): Promise<string> {
  const list = await packets(file);
  const bytes = await fsp.readFile(file);
  const key = list[0];
  expect(key.key).toBe(true);
  const slices = (packet: Packet) =>
    nalUnits(bytes.subarray(packet.pos, packet.pos + packet.size)).filter((unit) =>
      [1, 5].includes(unit[4] & 0x1f),
    );
  // A B-frame is stored after the frame shown after it; one that nothing refers to has nal_ref_idc 0.
  const b = list.find(
    (packet, index) =>
      index > 0 &&
      !packet.key &&
      packet.pts < list[index - 1].pts &&
      ((slices(packet)[0][4] >> 5) & 3) === 0,
  )!;
  const body = Buffer.concat(slices(b));
  const fill = key.size - body.length;
  expect(fill).toBeGreaterThanOrEqual(6);
  const filler = Buffer.alloc(fill, 0xff);
  filler.writeUInt32BE(fill - 4, 0);
  filler[4] = 0x0c; // a filler unit
  filler[fill - 1] = 0x80;
  const out = path.join(work, name);
  const copy = Buffer.from(bytes);
  Buffer.concat([body, filler]).copy(copy, key.pos);
  await fsp.writeFile(out, copy);
  return out;
}

/** Every frame of `file` decoded, as the check did before 9 Dec 2026 (and `showAll`: with every picture shown). */
async function decodedWhole(file: string, showAll = false): Promise<number> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-threads",
    "0",
    ...(showAll ? ["-flags2", "+showall"] : []),
    "-count_frames",
    "-select_streams",
    "v",
    "-show_entries",
    "stream=nb_read_frames",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(r.stdout.trim() || 0);
}

/** The check, through a runner that remembers every ffprobe command it ran. */
async function check(
  file: string,
  duration = LONG_SECONDS,
  size?: { width: number; height: number },
) {
  const calls: string[][] = [];
  const runner: CommandRunner = {
    run: (program, args, signal, cwd) => {
      if (program === "ffprobe") calls.push(args);
      return nodeRunner.run(program, args, signal, cwd);
    },
  };
  const ctx: ClientToolContext = { ...mkCtx(work), runner };
  const result = (await finishRenderJob(
    ctx,
    { plan: plan(duration, size), stagePath: file },
    { code: 0, stdout: "", stderr: "" },
  )) as { ok: boolean; error?: string };
  return { result, decodes: calls.filter((args) => args.includes("-count_frames")) };
}

/** The frames the check's own decodes made pictures of: each decode it ran, run again listing its pictures. */
async function pictured(decodes: string[][]): Promise<Set<number>> {
  const frames = new Set<number>();
  for (const args of decodes) {
    const listing = [...args];
    listing[listing.indexOf("-show_entries") + 1] = "frame=pts_time";
    const r = await nodeRunner.run("ffprobe", listing);
    expect(r.code, r.stderr).toBe(0);
    for (const frame of JSON.parse(r.stdout).frames as { pts_time?: string }[])
      if (frame.pts_time !== undefined) frames.add(Math.round(Number(frame.pts_time) * FPS));
  }
  return frames;
}

/** Every frame the sample states it decodes: the first 2 seconds, the second from each quarter, half and three quarters of the
 *  file, and the last 2 seconds. */
function stated(duration: number): number[] {
  const frames = framesOf(duration, FPS);
  const out: number[] = [];
  for (let frame = 0; frame < Math.ceil(SAMPLE.headSeconds * FPS); frame++) out.push(frame);
  for (let spot = 1; spot <= SAMPLE.spots; spot++) {
    const start = Math.floor((frames * spot) / (SAMPLE.spots + 1));
    for (let frame = start; frame < start + Math.ceil(SAMPLE.spotSeconds * FPS); frame++)
      out.push(frame);
  }
  for (let frame = frames - Math.ceil(SAMPLE.tailSeconds * FPS); frame < frames; frame++)
    out.push(frame);
  return out;
}

/** What ffprobe reads for `intervals` from a file whose packets are `list`, stored in that order: a window with a start seeks
 *  to the key frame shown at or before it; with none it reads on from the first packet; `+#N` reads N packets; `+D` reads
 *  until the first packet shown D seconds or more after the first one the window read. */
function modelRead(list: Packet[], intervals: string | null): number {
  let total = 0;
  for (const window of (intervals ?? "%").split(",")) {
    const [start, end] = window.split("%");
    let at = 0;
    if (start !== "")
      at = list.reduce((found, p, index) => (p.key && p.pts <= Number(start) ? index : found), 0);
    const first = list[at].pts;
    let count = 0;
    for (; at < list.length; at++, count++) {
      if (end.startsWith("+#") && count >= Number(end.slice(2))) break;
      if (
        end.startsWith("+") &&
        !end.startsWith("+#") &&
        list[at].pts >= first + Number(end.slice(1)) - 1e-7
      )
        break;
    }
    total += count;
  }
  return total;
}

/** The first maker whose encoder runs on this PC, or null (no graphics chip, as on CI). */
async function workingChip(): Promise<ChipMaker | null> {
  if (!FF || !FP) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-finished-check-chip-"));
  try {
    for (const maker of CHIP_PREFERENCE) {
      const { codec, pixFmt, rate } = chipVideoArgs(maker, "medium");
      const r = await nodeRunner.run("ffmpeg", [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=s=640x360:r=${FPS}`,
        "-frames:v",
        "30",
        "-c:v",
        codec,
        "-pix_fmt",
        pixFmt,
        ...rate,
        path.join(dir, `works-${maker}.mp4`),
      ]);
      if (r.code === 0) return maker;
    }
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}
const CHIP = await workingChip();

describe.skipIf(!FF || !FP)("the finished-file check on real files", () => {
  beforeAll(async () => {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-finished-check-"));
    long = await encode("long.mp4", LONG_SECONDS * FPS);
    short = await encode("short.mp4", SHORT_SECONDS * FPS);
    x264Long = await encode("x264-long.mp4", LONG_SECONDS * FPS, X264);
    x264Longer = await encode("x264-longer.mp4", 90 * FPS, X264);
  }, 180_000);

  afterAll(async () => {
    if (work) await fsp.rm(work, { recursive: true, force: true });
  });

  it("accepts a whole file, sampled when it is long and decoded whole when it is short", async () => {
    expect((await check(long)).result).toMatchObject({ ok: true });
    expect((await check(short, SHORT_SECONDS)).result).toMatchObject({ ok: true });
  });

  it("accepts a whole file whose groups of pictures are open: a spot's seek loses none of its pictures", async () => {
    // A key frame that is not an IDR leaves its first B-frames depending on the group before it. After a seek the decoder
    // drops them unless told to hand them on (+showall), and a good file would fail its own check.
    const open = await encode("open.mp4", LONG_SECONDS * FPS, [
      ...KEYED.slice(0, -1),
      `${KEYED.at(-1)}:open-gop=1`,
    ]);
    expect((await check(open)).result).toMatchObject({ ok: true });
  });

  it.each([
    ["x264 as an export runs it (key frames at 0, 8.3 and 16.7 s)", "x264-long"],
    ["x264 over 90 seconds", "x264-longer"],
    ["a key frame every 20 seconds, over 24 seconds (decoded whole)", "sparse"],
    ["a key frame every 20 seconds, over 90 seconds", "sparse-longer"],
    ["a key frame one or two frames after each spot, over 90 seconds", "late"],
    ["16 B-frames between references", "b16"],
    ["open groups of pictures", "open"],
  ])("decodes every frame it states, wherever the key frames fall: %s", async (_, shape) => {
    const sparse = ["-x264-params", "keyint=600:min-keyint=600:scenecut=0"];
    const files: Record<string, () => Promise<[string, number]>> = {
      "x264-long": async () => [x264Long, LONG_SECONDS],
      "x264-longer": async () => [x264Longer, 90],
      sparse: async () => [
        await encode("sparse.mp4", LONG_SECONDS * FPS, [...X264, ...sparse]),
        LONG_SECONDS,
      ],
      "sparse-longer": async () => [
        await encode("sparse-longer.mp4", 90 * FPS, [...X264, ...sparse]),
        90,
      ],
      late: async () => [
        // x264's own key frames, and one a frame or two after each spot and after the end's first frame.
        await encode("late.mp4", 90 * FPS, [
          ...X264,
          "-force_key_frames",
          "22.5333,45.0667,67.5333,88.0333",
        ]),
        90,
      ],
      b16: async () => [
        await encode("b16.mp4", LONG_SECONDS * FPS, [
          ...X264,
          "-x264-params",
          "bframes=16:b-adapt=0",
        ]),
        LONG_SECONDS,
      ],
      open: async () => [
        await encode("open-default.mp4", LONG_SECONDS * FPS, [
          ...X264,
          "-x264-params",
          "open-gop=1",
        ]),
        LONG_SECONDS,
      ],
    };
    const [file, duration] = await files[shape]();
    const { result, decodes } = await check(file, duration);
    expect(result).toMatchObject({ ok: true });
    const seen = await pictured(decodes);
    expect(stated(duration).filter((frame) => !seen.has(frame))).toEqual([]);
    // Never more decoding than the whole file: where the sample would not save a second (one key frame in 20 s of a 24 s
    // file), the whole file is decoded; everywhere else the sample is read, and it is less.
    const frames = framesOf(duration, FPS);
    const whole = decodes.length === 1 && !decodes[0].includes("-read_intervals");
    expect(whole).toBe(shape === "sparse");
    if (whole) expect(seen.size).toBe(frames);
    else expect(seen.size).toBeLessThan(frames);
  });

  it.skipIf(!CHIP)(
    `decodes every frame it states on the graphics chip's own key frames (${CHIP ?? "no chip here"}), and refuses a frame that does not decode at a spot`,
    async () => {
      const { codec, pixFmt, rate } = chipVideoArgs(CHIP!, "medium");
      const chip = await encode(
        `chip-${CHIP}.mp4`,
        LONG_SECONDS * FPS,
        ["-c:v", codec, "-pix_fmt", pixFmt, ...rate],
        "640x360",
      );
      const good = await check(chip, LONG_SECONDS, { width: 640, height: 360 });
      expect(good.result).toMatchObject({ ok: true });
      const seen = await pictured(good.decodes);
      expect(stated(LONG_SECONDS).filter((frame) => !seen.has(frame))).toEqual([]);
      // The chip's key frames are its own (every 8 s here), none at the spot.
      const keys = (await packets(chip)).filter((p) => p.key).map((p) => p.pts);
      expect(keys).not.toContain(12);
      const bad = await undecodableAt(chip, 12, `chip-${CHIP}-bad-12.mp4`, true);
      expect(await decodedWhole(bad)).toBe(LONG_SECONDS * FPS - 1);
      expect((await check(bad, LONG_SECONDS, { width: 640, height: 360 })).result.ok).toBe(false);
    },
  );

  it("reads exactly what the sample models on a real file, every time: the opening, and each window from its key frame", async () => {
    // ffprobe is held to the model the sample's property tests use, on its own key frames (x264's, at 0, 8.3 and 16.7 s) and
    // on key frames at the spots. Run again and again, with ffprobe's own thread default and with the check's: with a last
    // window that named no end, ffprobe read that window's end from memory it never set, and read nothing there at random
    // (150 of 210 on Linux).
    for (const [file, duration] of [
      [long, LONG_SECONDS],
      [x264Long, LONG_SECONDS],
    ] as const) {
      const list = await packets(file);
      const { decodes } = await check(file, duration);
      expect(decodes.length).toBeGreaterThanOrEqual(1);
      for (const args of decodes) {
        const intervals = args.includes("-read_intervals")
          ? args[args.indexOf("-read_intervals") + 1]
          : null;
        const expected = modelRead(list, intervals);
        const reads = new Map<string, number>();
        for (const threads of [[], ["-threads", "0"]])
          for (let run = 0; run < 10; run++) {
            const again = args.filter(
              (arg, index) => arg !== "-threads" && args[index - 1] !== "-threads",
            );
            again.splice(2, 0, ...threads);
            again[again.indexOf("-of") + 1] = "csv=p=0";
            again[again.indexOf("-show_entries") + 1] = "stream=nb_read_frames,nb_read_packets";
            const r = await nodeRunner.run("ffprobe", again);
            const key = r.stdout.trim();
            reads.set(key, (reads.get(key) ?? 0) + 1);
          }
        expect(Object.fromEntries(reads), `${file} ${intervals}`).toEqual({
          [`${expected},${expected}`]: 20,
        });
      }
    }
  });

  it("refuses a file cut short: before its index, and inside its frames with the index whole", async () => {
    const bytes = await fsp.readFile(long);
    const cut = path.join(work, "cut.mp4");
    await fsp.writeFile(cut, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const cutCheck = (await check(cut)).result;
    expect(cutCheck.ok).toBe(false);
    expect(String(cutCheck.error)).toContain("rendered video failed validation");
    // An index at the front (+faststart) still lists every frame of the cut file: only reading the frames finds the cut.
    const indexed = await encode("indexed.mp4", LONG_SECONDS * FPS, [
      ...KEYED,
      "-movflags",
      "+faststart",
    ]);
    const whole = await fsp.readFile(indexed);
    const cutIndexed = path.join(work, "cut-indexed.mp4");
    await fsp.writeFile(cutIndexed, whole.subarray(0, Math.floor(whole.length * 0.6)));
    expect((await check(indexed)).result).toMatchObject({ ok: true });
    const result = (await check(cutIndexed)).result;
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("rendered video failed validation");
  });

  it("refuses a file one frame short or one frame long, which its length alone would let through", async () => {
    for (const frames of [LONG_SECONDS * FPS - 1, LONG_SECONDS * FPS + 1]) {
      const result = (await check(await encode(`frames-${frames}.mp4`, frames))).result;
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
    const result = (await check(bad)).result;
    expect(result.ok, where).toBe(false);
    expect(String(result.error)).toContain("rendered video failed validation (ffprobe decoded");
  });

  it.each([
    ["short, decoded whole", SHORT_SECONDS],
    ["long, sampled", LONG_SECONDS],
  ])(
    "refuses a file whose first key frame is not one (%s), as the decode of every frame refused it",
    async (_, seconds) => {
      // The decoder shows nothing before the first key frame it can start from, so the decode of every frame made a picture
      // short for each frame up to the next one; with every picture shown (+showall) it makes them all, and passed this file.
      const bad = await brokenOpening(
        seconds === SHORT_SECONDS ? short : long,
        `bad-opening-${seconds}.mp4`,
      );
      expect(
        await decodedWhole(bad),
        "a picture short for each frame before the next key frame",
      ).toBe(seconds * FPS - KEY_EVERY);
      expect(await decodedWhole(bad, true), "every picture shown: the fault +showall hides").toBe(
        seconds * FPS,
      );
      const result = (await check(bad, seconds)).result;
      expect(result.ok).toBe(false);
      expect(String(result.error)).toContain("rendered video failed validation");
    },
  );

  it.each([
    ["the spot at a quarter", "x264-long", LONG_SECONDS, 6],
    ["the spot at the half", "x264-long", LONG_SECONDS, 12],
    ["the spot at three quarters", "x264-long", LONG_SECONDS, 18],
    ["the spot at a quarter", "x264-longer", 90, 22.5],
    ["the spot at the half", "x264-longer", 90, 45],
  ])(
    "refuses a frame that cannot be decoded exactly at %s when its key frame lies seconds before it (%s)",
    async (_, name, duration, seconds) => {
      const file = name === "x264-long" ? x264Long : x264Longer;
      // The spot is not a key frame, and the key frame before it is more than its second away: a window that read a second
      // from that key frame ended before the spot.
      const keys = (await packets(file)).filter((p) => p.key).map((p) => p.pts);
      expect(seconds - Math.max(...keys.filter((at) => at <= seconds))).toBeGreaterThan(
        SAMPLE.spotSeconds,
      );
      const bad = await undecodableAt(file, seconds, `bad-${name}-${seconds}.mp4`, true);
      expect(await decodedWhole(bad), "the fault must be a picture short").toBe(duration * FPS - 1);
      const result = (await check(bad, duration)).result;
      expect(result.ok).toBe(false);
      expect(String(result.error)).toContain("rendered video failed validation");
    },
  );

  it("still decodes a short file whole: a frame that cannot be decoded anywhere in it is refused", async () => {
    const bad = await undecodableAt(short, 3.5, "bad-short.mp4");
    expect((await check(bad, SHORT_SECONDS)).result.ok).toBe(false);
  });

  it("no longer catches a frame that cannot be decoded between the sampled stretches (the owner's trade, 9 Dec 2026)", async () => {
    // 9.5 s lies between the quarter's second (6 to 7 s, from its key frame at 6 s) and the half's (12 to 13 s, from 12 s).
    // The decode of every frame refused this file; the sampled check lets it through, and the count still finds every frame
    // present.
    const bad = await undecodableAt(long, 9.5, "bad-between.mp4");
    expect(await decodedWhole(bad)).toBeLessThan(LONG_SECONDS * FPS);
    expect((await check(bad)).result).toMatchObject({ ok: true });
  });
});

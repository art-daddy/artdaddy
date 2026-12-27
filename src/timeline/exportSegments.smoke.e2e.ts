// A long export the AMD chip encodes, drawn in segments and joined by copying (exportSegments.ts, art-daddy/backlog#474 phase 3), against
// today's streamed export of the same timeline, on the shipped ffmpeg.
//
// The timeline is the research's L10 in small: 34 cuts of 2 s from one moving pattern with its own sound and music under them (35 sources, so it
// streams; 68 s, so the streamed engine draws it in two parts, and the segments are those parts cut on the key frame grid), branded with the
// watermark and the end card every export carries, its spans joined end to end as a cut project's are (fix 4). Both plans are built by the
// planner and run as the app runs them, command by command in one scratch folder: today's streamed plan with its parts written to files (the
// bytes the app's pipes carry), the segmented plan as built.
//   - The frames handed to the encoder, on any machine: every chip encode swapped for a lossless one (a lossless stream decodes to exactly the
//     frames it was given), the segments joined as the join joins them. Every decoded frame's checksum, their count and their times must be the
//     streamed export's, and every sample of the sound.
//   - The chip's own files, where this PC's AMD chip encodes: the same frame count, frame times, length and sound; the picture measured
//     against the streamed export's file with ffmpeg's VMAF, PSNR and SSIM, and held to the picture rule (VMAF 98 or higher on average, no frame
//     below 95) over the frames from the first join on, the whole file's numbers stated beside them. Frames before the first join are the same
//     encode, so they must be identical.
//   - The key frames (art-daddy/backlog#831), on any machine and on the chip: the streamed export's are the chip's grid, every join is a frame
//     of it, and the segments joined have exactly the streamed export's key frames. The lossless swap encodes on the chip's grid as the chip
//     does (an IDR every 240 frames, counted again from a forced one). On the chip, every frame of the segments joined decodes to the streamed
//     export's (the decision of 18 Dec 2026 on door bar 8: the joins on the grid). The same again for an export whose first
//     part has no input (the review of #236): black, unmarked, that ffmpeg draws from its graph alone, before 40 one-second cuts.
//   - The joins move onto the grid only where every clip's source is read alike during the export's own preparation (render.ts `joinsMayMove`,
//     decodedFrames.ts `readFramesNow`) with the shipped ffprobe: the sources are tagged in full, and each timeline's sources are read again as
//     the export's boundary reads them before it is planned. The review of #236 round 2's two witnesses are not read alike (4K at 4 frames a
//     second delivered at 480p: 31 s of BT.709 in full range then 31 s of 10-bit BT.2020 PQ, and four clips of 30.5 s in three looks), so they
//     keep today's parts (the old cut), and every frame handed to the encoder is the streamed export's; on the chip, the frames before the
//     first join are, and the rest is held to the picture rule. Two clips of one look, either of those, join on the grid with every frame the
//     streamed export's.
//   - A linked file replaced in place by one of exactly its size (the review of #236 round 3): the second export's load answers from what the
//     first read, yet the plan built at the export's door reads each source again, once, and keeps today's parts, every frame the streamed
//     export's; on the chip, the frames before the first join are, and the rest is held to the picture rule.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/exportSegments.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ff, nodeRunner } from "../tools/__e2e";
import type { CommandRunner } from "../tools/command";
import { PICTURE_RULE, scoresAcrossJoin } from "../test/pictureRule";
import { DECODED_FRAME_FIELD, noteDecodedFrames, readFramesNow } from "./decodedFrames";
import type { DecodedFrameFacts } from "./decoderBudget";
import { chipVideoArgs } from "./exportEncoder";
import { GIB, ceilingBytes } from "./exportPlan";
import type { Timeline } from "./model";
import {
  buildLeanRenderCommand,
  buildRenderCommand,
  rebuildWithin,
  type RenderPlan,
} from "./render";

type Rec = Record<string, unknown>;

const ROOT = path.join(os.tmpdir(), `artdaddy-segments-${Date.now()}`);
const OUT = path.resolve(process.env.ARTDADDY_QA_SEGMENTS_OUT || "reports/qa/segments");
const BRAND = path.resolve("src-tauri", "resources", "brand");
const CANVAS = { width: 640, height: 360, fps: 30 };
const CUTS = 34;
const EACH = 2;

const chip = chipVideoArgs("amd", "medium");
/** The chip's key frame grid in its transcoding usage: an IDR every 240 frames from a file's first, counted again from a forced IDR (measured on
 *  an AMD laptop's chip, 18 Dec 2026; keyframeGrid.ts). */
const GRID = 240;

/** The chip smoke's looks (chipOnePass.smoke.e2e.ts `LOOKS`), each tagged in full: BT.709 in standard range, BT.709 in full range, and 10-bit
 *  BT.2020 with PQ. */
const LOOKS = {
  "bt709-tv": {
    pixFmt: "yuv420p",
    scale: "out_color_matrix=bt709:out_range=tv",
    params: "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
    extra: [] as string[],
  },
  "bt709-pc": {
    pixFmt: "yuv420p",
    scale: "out_color_matrix=bt709:out_range=pc",
    params: "color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=pc",
    extra: [] as string[],
  },
  hdr10: {
    pixFmt: "yuv420p10le",
    scale: "out_color_matrix=bt2020:out_range=tv",
    params: "color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv",
    extra: ["-profile:v", "high10"],
  },
};
type Look = keyof typeof LOOKS;
const looks = new Map<Look, Promise<string>>();

/** 31 s of a moving 4K test pattern at 4 frames a second in one look, made once per look. */
function looked(look: Look): Promise<string> {
  const made = looks.get(look);
  if (made) return made;
  const l = LOOKS[look];
  const file = path.join(ROOT, `look-${look}.mp4`);
  const making = ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=4:d=31",
    "-vf", `scale=${l.scale},format=${l.pixFmt},setparams=${l.params}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", l.pixFmt, ...l.extra, file,
  ]).then(() => file); // prettier-ignore
  looks.set(look, making);
  return making;
}

/** `timeline`, its video clips' sources read as an export's load reads them (render.ts `loadForRender`, decodedFrames.ts `noteDecodedFrames`)
 *  with the shipped ffprobe. */
async function read(timeline: Timeline): Promise<Timeline> {
  await noteDecodedFrames(
    {
      store: { byteSize: async (file: string) => (await fsp.stat(file)).size },
      runner: nodeRunner,
    } as unknown as Parameters<typeof noteDecodedFrames>[0],
    timeline,
    { deadline: new AbortController().signal, cancel: undefined },
  );
  return timeline;
}

/** What the export's async boundary reads again of `timeline`'s video sources, with the shipped ffprobe, before the joins of its segments may
 *  move onto the grid (render.ts `joinsMayMove`, decodedFrames.ts `readFramesNow`): a plan built with it moves them only by that read. */
async function fresh(timeline: Timeline): Promise<ReadonlyMap<string, DecodedFrameFacts>> {
  const sources = (timeline.tracks ?? []).flatMap((track) =>
    (track.clips ?? []).flatMap((clip) =>
      clip.kind === "video" && typeof clip.media_ref === "string" ? [clip.media_ref] : [],
    ),
  );
  return readFramesNow(nodeRunner, sources, undefined);
}

/** Whether this PC's AMD chip encodes with the app's own arguments. */
async function amdWorks(): Promise<boolean> {
  await fsp.mkdir(ROOT, { recursive: true });
  const out = path.join(ROOT, "works.mp4");
  const r = await nodeRunner.run("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=1",
    "-c:v", chip.codec, "-pix_fmt", chip.pixFmt, ...chip.rate, out,
  ]); // prettier-ignore
  await fsp.rm(out, { force: true });
  return r.code === 0;
}
const REAL = await amdWorks();

let pattern = "";
let music = "";
let endcardDuration = 0;

beforeAll(async () => {
  await fsp.mkdir(OUT, { recursive: true });
  pattern = path.join(ROOT, "pattern.mp4");
  // Tagged in full, as the chip smoke's looks are (chipOnePass.smoke.e2e.ts `LOOKS`): the encoder's own options alone leave the primaries and
  // the transfer out of what the probe reads, and a clip whose colour is not known for certain keeps the old cut.
  await ff([
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=40,noise=alls=8:allf=t",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=40",
    "-vf", `scale=${LOOKS["bt709-tv"].scale},format=yuv420p,setparams=${LOOKS["bt709-tv"].params}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", "-g", "30",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-c:a", "aac", "-b:a", "128k", "-shortest", pattern,
  ]); // prettier-ignore
  music = path.join(ROOT, "music.wav");
  await ff(["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=70", "-ac", "2", music]); // prettier-ignore
  const probe = await nodeRunner.run("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path.join(BRAND, "endcard-16x9.mp4"),
  ]); // prettier-ignore
  endcardDuration = Number(probe.stdout.trim());
  expect(endcardDuration, probe.stderr).toBeGreaterThan(0);
}, 180_000);
afterAll(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

function timeline(): Timeline {
  return {
    canvas: CANVAS,
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: Array.from({ length: CUTS }, (_, index) => ({
          id: `cut${index}`,
          kind: "video",
          media_ref: pattern,
          source_in: (index * 7) % 30,
          source_out: ((index * 7) % 30) + EACH,
          timeline_in: index * EACH,
          timeline_out: (index + 1) * EACH,
        })),
      },
      {
        id: "music",
        kind: "audio",
        z: 1,
        clips: [
          {
            id: "song",
            kind: "audio",
            media_ref: music,
            source_in: 0,
            source_out: CUTS * EACH,
            timeline_in: 0,
            timeline_out: CUTS * EACH,
            volume: 0.5,
          },
        ],
      },
    ],
  } as unknown as Timeline;
}

/** A copy of {@link timeline} with its clips' sources read as the export's load reads them, the source read once. */
const readTimeline = once(() => read(timeline()));
const described = async (): Promise<Timeline> => structuredClone(await readTimeline());

/** The options a deliverable gets on a PC whose AMD chip passed its test, its sources answered as decoding without see-through areas and, given
 *  `colour`, read again as the export's boundary reads them (`fresh`). */
function deliverable(segments: boolean, colour?: ReadonlyMap<string, DecodedFrameFacts>): Rec {
  return {
    engine: "auto",
    mode: "fast",
    chip: "amd",
    quality: "medium",
    lean: {
      zoom: true,
      fades: true,
      dip: true,
      stills: true,
      grade: true,
      decoders: true,
      opaque: new Map([[pattern, true]]),
      ...(colour ? { colour } : {}),
    },
    branding: {
      watermark: path.join(BRAND, "watermark-16x9.png"),
      endcard: path.join(BRAND, "endcard-16x9.mp4"),
      endcardDuration,
    },
    ...(segments ? {} : { segments: false }),
  };
}

const sequence = (args: readonly string[], seq: readonly string[], from = 0): number => {
  for (let i = from; i + seq.length <= args.length; i++)
    if (seq.every((token, offset) => args[i + offset] === token)) return i;
  return -1;
};

/** A command with the chip's encode swapped for a lossless one on the chip's key frame grid (a forced key frame an IDR that counts the grid
 *  again, as the chip's does); a command that does not encode on the chip as it is. */
function lossless(args: readonly string[]): string[] {
  const out = [...args];
  const at = out.lastIndexOf("-c:v");
  if (at < 0 || out[at + 1] !== chip.codec) return out;
  const rate = sequence(out, chip.rate, at);
  expect(rate, "the chip's own rate control").toBeGreaterThan(at);
  out.splice(rate, chip.rate.length, "-preset", "ultrafast", "-qp", "0", "-g", String(GRID), "-sc_threshold", "0"); // prettier-ignore
  out[at + 1] = "libx264";
  // A segment's forced key frames are IDRs by AMF's `forced_idr` (keyframeGrid.ts), x264's `forced-idr`: an ffmpeg with no encoder that takes
  // `forced_idr` refuses the command.
  const idr = sequence(out, ["-forced_idr", "1"], at);
  if (idr >= 0) out[idr] = "-forced-idr";
  return out;
}

/** Runs a plan's commands one after another in a folder of its own, as the app's step sequence does: the streamed plan's sound, producers (each
 *  writes its part to a file, the bytes the app's pipe carries) and final; the segmented plan's sound, segments and join. */
async function runPlan(plan: RenderPlan, dir: string, swap: boolean): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  for (const file of plan.assFiles) await fsp.writeFile(path.join(dir, file.name), file.content);
  const commands = [
    ...(plan.audio ? [plan.audio.args] : []),
    ...(plan.steps ?? []).map((step) => step.args),
    plan.args,
  ];
  for (const command of commands) {
    const args = swap ? lossless(command) : [...command];
    const r = await nodeRunner.run("ffmpeg", args, undefined, dir);
    expect(r.code, `${args.slice(-1)[0]}: ${r.stderr.slice(-1500)}`).toBe(0);
  }
}

async function frames(file: string, stream: "v" | "a"): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v", "error", "-threads", "0", "-i", file, "-map", `0:${stream}:0`, "-f", "framemd5", "-",
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}

/** Every video frame's time, from the file's own packets. (A frame that carries side data, as an encode's first frame carries its encoder's
 *  note, gets a field more in ffprobe's csv: only the time is kept.) */
async function times(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "csv=p=0", file,
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => line.split(",")[0]);
}

async function duration(file: string): Promise<number> {
  const r = await nodeRunner.run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]); // prettier-ignore
  return Number(r.stdout.trim());
}

/** The video's frame count and its key frames by frame number: the packets the file marks as keys, in the order of their times. */
async function keyframes(file: string): Promise<{ frames: number; keys: number[] }> {
  const r = await nodeRunner.run("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts,flags", "-of", "csv=p=0", file,
  ]); // prettier-ignore
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  const packets = r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [pts, flags = ""] = line.split(",");
      return { pts: Number(pts), key: flags.includes("K") };
    });
  expect(
    packets.every((packet) => Number.isFinite(packet.pts)),
    `${file}: every packet's time`,
  ).toBe(true);
  packets.sort((x, y) => x.pts - y.pts);
  return {
    frames: packets.length,
    keys: packets.flatMap((packet, frame) => (packet.key ? [frame] : [])),
  };
}

/** The segments' first frames, in the export's own frame count. */
const segmentStarts = (plan: RenderPlan): number[] =>
  plan.segments!.frames.map((_, index, all) =>
    all.slice(0, index).reduce((sum, frames) => sum + frames, 0),
  );

/** The streamed export's key frames are the chip's grid, every segment starts on a frame of it, and the segments joined have exactly the
 *  streamed export's key frames (art-daddy/backlog#831). */
async function expectGridKept(
  segmented: string,
  streamed: string,
  plan: RenderPlan,
): Promise<void> {
  const starts = segmentStarts(plan);
  expect(
    starts.filter((start) => start % GRID !== 0),
    "the joins that are not a frame of the grid",
  ).toEqual([]);
  const one = await keyframes(streamed);
  const joined = await keyframes(segmented);
  expect(joined.frames, "as many frames").toBe(one.frames);
  expect(one.keys, "the streamed export's key frames: the grid").toEqual(
    Array.from({ length: Math.ceil(one.frames / GRID) }, (_, index) => index * GRID),
  );
  expect(joined.keys, "the key frames of the segments joined: the streamed export's").toEqual(
    one.keys,
  );
}

/** Every frame of the segments joined decodes to the streamed export's, those at the joins among them: each segment starts on a frame of the
 *  grid, where the streamed export's encode starts a group of pictures too (art-daddy/backlog#831). */
async function expectSameFrames(
  segmented: string,
  streamed: string,
  plan: RenderPlan,
): Promise<void> {
  const pictures = {
    segmented: await frames(segmented, "v"),
    streamed: await frames(streamed, "v"),
  };
  expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
  const joins = segmentStarts(plan).slice(1);
  expect(
    joins.filter((join) => pictures.segmented[join] !== pictures.streamed[join]),
    "the joins whose frame differs from the streamed export's",
  ).toEqual([]);
  expect(
    pictures.segmented.flatMap((sum, index) => (sum === pictures.streamed[index] ? [] : [index])),
    "the frames that differ from the streamed export's",
  ).toEqual([]);
}

/** A value made once, when a test first asks for it, for every test that reads it. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => {
    if (made === undefined) made = make();
    return made;
  };
}

/** The lossless runs' plans: the segmented plan as the app plans it on a PC with room (the clips' sources read as the export's load reads them,
 *  the plan built again under the export's memory ceiling, render.ts `planned`, so each segment's clip decoders take the threads the decoder
 *  budget gives them), that plan before the ceiling, and the streamed plan. */
async function losslessPlans(): Promise<{
  plain: RenderPlan;
  segmented: RenderPlan;
  streamed: RenderPlan;
}> {
  const dir = path.join(ROOT, "lossless");
  const loaded = await described();
  const plain = buildRenderCommand(
    loaded,
    path.join(dir, "segmented", "film.mp4"),
    deliverable(true, await fresh(loaded)),
  );
  return {
    plain,
    segmented: rebuildWithin(plain, ceilingBytes(16 * GIB))!,
    streamed: buildRenderCommand(
      timeline(),
      path.join(dir, "streamed", "film.mp4"),
      deliverable(false),
    ),
  };
}

/** Both lossless plans run, with their files: `a` the segments joined, `b` the streamed export. */
const losslessRuns = once(async () => {
  const dir = path.join(ROOT, "lossless");
  const { segmented, streamed } = await losslessPlans();
  await runPlan(segmented, path.join(dir, "segmented"), true);
  await runPlan(streamed, path.join(dir, "streamed"), true);
  return {
    segmented,
    a: path.join(dir, "segmented", "film.mp4"),
    b: path.join(dir, "streamed", "film.mp4"),
  };
});

/** Both plans run on this PC's AMD chip, with their files: `a` the segments joined, `b` the streamed export. */
const chipRuns = once(async () => {
  const dir = path.join(ROOT, "chip");
  const a = path.join(dir, "segmented", "film.mp4");
  const b = path.join(dir, "streamed", "film.mp4");
  const loaded = await described();
  const segmented = buildRenderCommand(loaded, a, deliverable(true, await fresh(loaded)));
  const streamed = buildRenderCommand(timeline(), b, deliverable(false));
  await runPlan(segmented, path.join(dir, "segmented"), false);
  await runPlan(streamed, path.join(dir, "streamed"), false);
  return { dir, segmented, a, b };
});

describe("a long export the AMD chip encodes, in segments", () => {
  it("is planned in today's two parts cut on the key frame grid, as a sound step, two segments and a join", async () => {
    const loaded = await described();
    const plan = buildRenderCommand(
      loaded,
      path.join(ROOT, "plan.mp4"),
      deliverable(true, await fresh(loaded)),
    );
    expect(plan.segments).toEqual({ count: 2, frames: [960, 1080] });
    expect(plan.steps?.map((step) => step.role)).toEqual(["audio", "segment", "segment"]);
    const streamed = buildRenderCommand(
      timeline(),
      path.join(ROOT, "plan.mp4"),
      deliverable(false),
    );
    expect(streamed.transport).toBe("partition-pipes-v1");
    // Today's parts, 1,020 frames each, cut at the middle.
    expect(streamed.steps?.map((step) => Math.round(step.duration * CANVAS.fps))).toEqual([
      1020, 1020,
    ]);
  });

  it("hands the encoder the streamed export's frames, at its times, with its sound, its clips decoded on the threads a PC with room gives them", async () => {
    const { plain, segmented } = await losslessPlans();
    expect(segmented.segments?.count).toBe(2);
    // Each clip's decoder: one thread as its producer has, and more under the ceiling (none named: ffmpeg's own count).
    const oneThreadClips = (plan: RenderPlan) =>
      (plan.steps ?? [])
        .filter((step) => step.role === "segment")
        .flatMap((step) =>
          step.args.flatMap((arg, at) =>
            arg === "-i" && step.args[at + 1] === pattern && step.args[at - 2] === "-threads:v"
              ? [step.args[at - 1]]
              : arg === "-i" && step.args[at + 1] === pattern
                ? ["ffmpeg's own"]
                : [],
          ),
        );
    expect(new Set(oneThreadClips(plain)), "the producer's one thread a clip").toEqual(
      new Set(["1"]),
    );
    expect(oneThreadClips(segmented).length, "every clip").toBe(CUTS);
    expect(oneThreadClips(segmented), "more threads a clip under the ceiling").not.toContain("1");
    const { a, b } = await losslessRuns();
    const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
    // The video's frames, then the end card's.
    const expected = CUTS * EACH * CANVAS.fps + Math.ceil(endcardDuration * CANVAS.fps - 1e-6);
    expect(pictures.streamed.length, "the streamed export's frames").toBe(expected);
    expect(pictures.segmented.length, "as many frames").toBe(expected);
    const differ = pictures.segmented.flatMap((sum, index) =>
      sum === pictures.streamed[index] ? [] : [index],
    );
    expect(differ, "the frames handed to the encoder that differ").toEqual([]);
    expect(await times(a), "every frame at the streamed export's time").toEqual(await times(b));
    expect(await frames(a, "a"), "every sample of the sound").toEqual(await frames(b, "a"));
    expect(await duration(a)).toBeCloseTo(await duration(b), 3);
  }, 900_000);

  it("joins on the key frame grid, and the segments joined have exactly the streamed export's key frames (#831)", async () => {
    const { segmented, a, b } = await losslessRuns();
    await expectGridKept(a, b, segmented);
  }, 900_000);

  it.runIf(REAL)(
    "on this PC's AMD chip: the same frames, times, length and sound, and the picture within the picture rule",
    async () => {
      const { dir, segmented, a, b } = await chipRuns();
      const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
      expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
      expect(await times(a), "every frame at the streamed export's time").toEqual(await times(b));
      expect(await frames(a, "a"), "every sample of the sound").toEqual(await frames(b, "a"));
      expect(await duration(a)).toBeCloseTo(await duration(b), 3);
      // Before the first join the segment is the same encode of the same frames.
      const first = segmented.segments!.frames[0];
      expect(pictures.segmented.slice(0, first), "the frames before the first join").toEqual(
        pictures.streamed.slice(0, first),
      );
      // The picture rule over the frames from the first join on, the whole file's numbers beside them (src/test/pictureRule.ts).
      const measured = await scoresAcrossJoin(b, a, dir, first);
      await fsp.copyFile(path.join(dir, "vmaf.json"), path.join(OUT, "chip.vmaf.json"));
      const differ = pictures.segmented.filter(
        (sum, index) => sum !== pictures.streamed[index],
      ).length;
      const entry = {
        frames: pictures.segmented.length,
        differ,
        bytes: { segmented: (await fsp.stat(a)).size, streamed: (await fsp.stat(b)).size },
        ...measured,
      };
      console.log(`[segments, AMD] ${JSON.stringify(entry)}`);
      await fsp.writeFile(path.join(OUT, "chip.json"), JSON.stringify(entry, null, 2));
      const after = measured.afterFirstJoin;
      expect(after.vmaf.mean, "VMAF on average, from the first join on").toBeGreaterThanOrEqual(
        PICTURE_RULE.vmafMean,
      );
      expect(
        after.vmaf.min,
        "VMAF at the lowest frame, from the first join on",
      ).toBeGreaterThanOrEqual(PICTURE_RULE.vmafMin);
      expect(existsSync(a)).toBe(true);
    },
    900_000,
  );

  it.runIf(REAL)(
    "on this PC's AMD chip: exactly the streamed export's key frames, and every frame, those at the joins among them, the streamed export's (#831)",
    async () => {
      const { segmented, a, b } = await chipRuns();
      await expectGridKept(a, b, segmented);
      await expectSameFrames(a, b, segmented);
    },
    900_000,
  );
});

/** The review of #236's export: 40 one-second cuts from 80 s to 120 s at 320 by 180 with the end card and no watermark, so its first part is
 *  black that ffmpeg draws from its graph alone, with no input. */
function gapTimeline(): Timeline {
  return {
    canvas: { width: 320, height: 180, fps: 30 },
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: Array.from({ length: 40 }, (_, index) => ({
          id: `cut${index}`,
          kind: "video",
          media_ref: pattern,
          source_in: (index * 7) % 38,
          source_out: ((index * 7) % 38) + 1,
          timeline_in: 80 + index,
          timeline_out: 81 + index,
        })),
      },
    ],
  } as unknown as Timeline;
}

function gapDeliverable(segments: boolean, colour?: ReadonlyMap<string, DecodedFrameFacts>): Rec {
  return {
    ...deliverable(segments, colour),
    branding: { endcard: path.join(BRAND, "endcard-16x9.mp4"), endcardDuration },
  };
}

/** The gap export run both ways, every chip encode swapped for a lossless one (`swap`) or on this PC's chip: `a` the segments joined, `b` the
 *  streamed export. */
const gapRuns = (swap: boolean) =>
  once(async () => {
    const dir = path.join(ROOT, swap ? "gap-lossless" : "gap-chip");
    const a = path.join(dir, "segmented", "film.mp4");
    const b = path.join(dir, "streamed", "film.mp4");
    const loaded = await read(gapTimeline());
    const segmented = buildRenderCommand(loaded, a, gapDeliverable(true, await fresh(loaded)));
    const streamed = buildRenderCommand(gapTimeline(), b, gapDeliverable(false));
    await runPlan(segmented, path.join(dir, "segmented"), swap);
    await runPlan(streamed, path.join(dir, "streamed"), swap);
    return { segmented, a, b };
  });
const gapLossless = gapRuns(true);
const gapChip = gapRuns(false);

describe("a long export whose first part has no input: 80 s of black before 40 one-second cuts, unmarked (review of #236)", () => {
  it("is drawn in segments cut on the key frame grid, the first from its graph alone, and hands the encoder the streamed export's frames, with exactly its key frames", async () => {
    const { segmented, a, b } = await gapLossless();
    // Today's parts are 1,800, 900 and 900 frames.
    expect(segmented.segments).toEqual({ count: 3, frames: [1680, 960, 960] });
    const parts = (segmented.steps ?? []).filter((step) => step.role === "segment");
    expect(parts[0].args, "the first segment's inputs").not.toContain("-i");
    const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
    expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
    expect(
      pictures.segmented.flatMap((sum, index) => (sum === pictures.streamed[index] ? [] : [index])),
      "the frames handed to the encoder that differ",
    ).toEqual([]);
    expect(await times(a), "every frame at the streamed export's time").toEqual(await times(b));
    await expectGridKept(a, b, segmented);
  }, 900_000);

  it.runIf(REAL)(
    "on this PC's AMD chip: exactly the streamed export's key frames, and every frame, those at the joins among them, the streamed export's",
    async () => {
      const { segmented, a, b } = await gapChip();
      expect(segmented.segments?.count).toBe(3);
      await expectGridKept(a, b, segmented);
      await expectSameFrames(a, b, segmented);
    },
    900_000,
  );
});

/** Clips of `seconds` each from `sources`, one after the other, with no sound, on a 4K canvas at 4 frames a second. */
function inRow(sources: readonly string[], seconds: number): Timeline {
  return {
    canvas: { width: 3840, height: 2160, fps: 4 },
    tracks: [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: sources.map((source, index) => ({
          id: `look${index}`,
          kind: "video",
          media_ref: source,
          source_in: 0,
          source_out: seconds,
          timeline_in: index * seconds,
          timeline_out: (index + 1) * seconds,
        })),
      },
    ],
  } as unknown as Timeline;
}

/** The review of #236 round 2's deliverable: delivered at 480p with no branding, its sources answered as decoding without see-through areas
 *  and, given `colour`, read again as the export's boundary reads them (`fresh`). */
function witnessDeliverable(
  sources: readonly string[],
  segments: boolean,
  colour?: ReadonlyMap<string, DecodedFrameFacts>,
): Rec {
  const options = deliverable(segments, colour);
  return {
    ...options,
    resolution: "480p",
    branding: undefined,
    lean: { ...(options.lean as Rec), opaque: new Map(sources.map((source) => [source, true])) },
  };
}

/** Clips of `seconds` each in the `kinds` of look, their sources read, run both ways, every chip encode swapped for a lossless one (`swap`) or
 *  on this PC's chip: `a` the segments joined, `b` the streamed export, and the streamed export's parts in frames (today's parts). */
const lookRuns = (name: string, kinds: readonly Look[], seconds: number, swap: boolean) =>
  once(async () => {
    const dir = path.join(ROOT, `${name}-${swap ? "lossless" : "chip"}`);
    const sources: string[] = [];
    for (const look of kinds) sources.push(await looked(look));
    const timeline = await read(inRow(sources, seconds));
    const a = path.join(dir, "segmented", "film.mp4");
    const b = path.join(dir, "streamed", "film.mp4");
    const segmented = buildRenderCommand(
      timeline,
      a,
      witnessDeliverable(sources, true, await fresh(timeline)),
    );
    const streamed = buildRenderCommand(timeline, b, witnessDeliverable(sources, false));
    await runPlan(segmented, path.join(dir, "segmented"), swap);
    await runPlan(streamed, path.join(dir, "streamed"), swap);
    const fps = streamed.output.fps;
    const parts = (streamed.steps ?? []).map((step) => Math.round(step.duration * fps));
    return { dir, segmented, parts, a, b };
  });

/** The frames of `a` whose checksum is not `b`'s at the same place. */
const differing = (a: readonly string[], b: readonly string[]): number[] =>
  a.flatMap((sum, index) => (sum === b[index] ? [] : [index]));

describe("an export whose clips are not read alike keeps today's parts (review of #236 round 2)", () => {
  const witnesses: Array<[string, string, Look[], number, number[]]> = [
    [
      "mixed",
      "31 s of BT.709 in full range, then 31 s of 10-bit BT.2020 PQ",
      ["bt709-pc", "hdr10"],
      31,
      [124, 124],
    ],
    [
      "four",
      "four clips of 30.5 s in three looks, on both sides of the grid's frame 240",
      ["bt709-tv", "bt709-pc", "bt709-pc", "hdr10"],
      30.5,
      [122, 122, 122, 122],
    ],
  ];
  for (const [name, label, kinds, seconds, parts] of witnesses) {
    const lossless = lookRuns(name, kinds, seconds, true);
    const onChip = lookRuns(name, kinds, seconds, false);

    it(`${label}: every frame handed to the encoder the streamed export's, the segments cut at today's parts`, async () => {
      const { segmented, parts: today, a, b } = await lossless();
      expect(today, "today's parts").toEqual(parts);
      const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
      const total = parts.reduce((sum, length) => sum + length, 0);
      expect(pictures.streamed.length, "the streamed export's frames").toBe(total);
      expect(pictures.segmented.length, "as many frames").toBe(total);
      expect(
        differing(pictures.segmented, pictures.streamed),
        "the frames handed to the encoder that differ",
      ).toEqual([]);
      expect(await times(a), "every frame at the streamed export's time").toEqual(await times(b));
      expect(segmented.segments, "the old cut").toEqual({ count: parts.length, frames: parts });
    }, 900_000);

    it.runIf(REAL)(
      `${label}, on this PC's AMD chip: the frames before the first join the streamed export's, and the picture within the picture rule`,
      async () => {
        const { dir, segmented, a, b } = await onChip();
        const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
        expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
        const first = segmented.segments!.frames[0];
        expect(
          differing(pictures.segmented.slice(0, first), pictures.streamed),
          "the frames before the first join that differ",
        ).toEqual([]);
        const measured = await scoresAcrossJoin(b, a, dir, first);
        const entry = {
          frames: pictures.segmented.length,
          segments: segmented.segments,
          differ: differing(pictures.segmented, pictures.streamed).length,
          ...measured,
        };
        console.log(`[segments, AMD, ${name}] ${JSON.stringify(entry)}`);
        await fsp.writeFile(path.join(OUT, `chip-${name}.json`), JSON.stringify(entry, null, 2));
        const after = measured.afterFirstJoin;
        expect(after.vmaf.mean, "VMAF on average, from the first join on").toBeGreaterThanOrEqual(
          PICTURE_RULE.vmafMean,
        );
        expect(
          after.vmaf.min,
          "VMAF at the lowest frame, from the first join on",
        ).toBeGreaterThanOrEqual(PICTURE_RULE.vmafMin);
      },
      900_000,
    );
  }
});

describe("an export whose clips are read alike joins on the grid, every frame the streamed export's (#831)", () => {
  const named: Record<Look, string> = {
    "bt709-tv": "BT.709 in standard range",
    "bt709-pc": "BT.709 in full range",
    hdr10: "10-bit BT.2020 PQ",
  };
  for (const look of ["bt709-pc", "hdr10"] as const) {
    const lossless = lookRuns(`alike-${look}`, [look, look], 31, true);
    const onChip = lookRuns(`alike-${look}`, [look, look], 31, false);

    it(`two clips of 31 s in ${named[look]}: every frame handed to the encoder the streamed export's, with exactly its key frames`, async () => {
      const { segmented, a, b } = await lossless();
      expect(segmented.segments, "on the grid").toEqual({ count: 2, frames: [240, 8] });
      const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
      expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
      expect(
        differing(pictures.segmented, pictures.streamed),
        "the frames handed to the encoder that differ",
      ).toEqual([]);
      await expectGridKept(a, b, segmented);
    }, 900_000);

    it.runIf(REAL)(
      `two clips of 31 s in ${named[look]}, on this PC's AMD chip: exactly the streamed export's key frames, and every frame the streamed export's`,
      async () => {
        const { segmented, a, b } = await onChip();
        await expectGridKept(a, b, segmented);
        await expectSameFrames(a, b, segmented);
      },
      900_000,
    );
  }
});

/** The ffprobe fields of the export's read of a source's frame (decodedFrames.ts), its colour among them: a probe that asks them is that read. */
const FRAME_FIELDS =
  "stream=width,height,pix_fmt,color_range,color_space,color_primaries,color_transfer,chroma_location";

/** The shipped ffprobe as the app runs it, keeping the path of every read of a source's frame it runs. */
function counting(): { runner: CommandRunner; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    runner: {
      run: (program, args, signal, cwd) => {
        if (program === "ffprobe" && args.includes(FRAME_FIELDS)) reads.push(args[args.length - 1]);
        return nodeRunner.run(program, args, signal, cwd);
      },
    },
  };
}

/** `timeline` loaded as an export loads it (render.ts `loadForRender`): its video clips' sources read by decodedFrames.ts `noteDecodedFrames`,
 *  with `runner`, the answers kept as the app keeps them. */
async function load(timeline: Timeline, runner: CommandRunner): Promise<Timeline> {
  await noteDecodedFrames(
    {
      store: { byteSize: async (file: string) => (await fsp.stat(file)).size },
      runner,
    } as unknown as Parameters<typeof noteDecodedFrames>[0],
    timeline,
    { deadline: new AbortController().signal, cancel: undefined },
  );
  return timeline;
}

/** The review of #236 round 3's two sources: 31 s of a 320 by 180 test pattern at 4 frames a second, stored without loss with its chroma sited
 *  left, in BT.709 full range (`left`) and in 10-bit BT.2020 PQ (`hdr`), each padded to one size with an MP4 free box (space a reader skips: no
 *  picture or colour fact of the file changes). */
const sameSize = once(async () => {
  const make = async (name: string, hdr: boolean): Promise<string> => {
    const file = path.join(ROOT, name);
    const [pixFmt, matrix, space, transfer, range] = hdr
      ? ["yuv420p10le", "bt2020", "bt2020nc", "smpte2084", "tv"]
      : ["yuv420p", "bt709", "bt709", "bt709", "pc"];
    await ff([
      "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=4:d=31",
      "-vf", `scale=out_color_matrix=${matrix}:out_range=${range},format=${pixFmt},setparams=color_primaries=${matrix}:color_trc=${transfer}:colorspace=${space}:range=${range}:chroma_location=left`,
      "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", pixFmt, file,
    ]); // prettier-ignore
    return file;
  };
  const left = await make("same-size-bt709-pc.mp4", false);
  const hdr = await make("same-size-hdr10.mp4", true);
  const size = Math.max((await fsp.stat(left)).size, (await fsp.stat(hdr)).size) + 32;
  for (const file of [left, hdr]) {
    const padding = Buffer.alloc(size - (await fsp.stat(file)).size);
    padding.writeUInt32BE(padding.length);
    padding.write("free", 4);
    await fsp.appendFile(file, padding);
  }
  return { left, hdr, size };
});

/** The review of #236 round 3's project, 31 s of `left` then 31 s of a file linked at a path of its own, exported once while the linked file
 *  is a copy of `left` (its load reads both and keeps the answers), then again after the linked file is replaced in place by `hdr`, of
 *  exactly its size: the second export's load, as it is loaded. */
const replacedScene = once(async () => {
  const { left, hdr, size } = await sameSize();
  const linked = path.join(ROOT, "same-size-linked.mp4");
  await fsp.copyFile(left, linked);
  await load(inRow([left, linked], 31), nodeRunner);
  await fsp.copyFile(hdr, linked);
  const again = counting();
  const timeline = await load(inRow([left, linked], 31), again.runner);
  const probed = await nodeRunner.run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", FRAME_FIELDS, "-of", "json", linked]); // prettier-ignore
  const stream = (JSON.parse(probed.stdout) as { streams: Rec[] }).streams[0];
  return {
    left,
    linked,
    size,
    timeline,
    loadReads: again.reads.length,
    replaced: { size: (await fsp.stat(linked)).size, transfer: stream.color_transfer },
  };
});

/** The second export planned as the export's door plans a deliverable (render.ts `buildLeanRenderCommand`), in segments and streamed whole,
 *  and run both ways, every chip encode swapped for a lossless one (`swap`) or on this PC's chip: `a` the segments joined, `b` the streamed
 *  export, and the reads of a source's frame the plan in segments made. */
const replacedRuns = (swap: boolean) =>
  once(async () => {
    const { left, linked, timeline } = await replacedScene();
    const dir = path.join(ROOT, `replaced-${swap ? "lossless" : "chip"}`);
    const a = path.join(dir, "segmented", "film.mp4");
    const b = path.join(dir, "streamed", "film.mp4");
    const planning = counting();
    const ctx = { runner: planning.runner, signal: undefined };
    const segmented = await buildLeanRenderCommand(
      ctx,
      timeline,
      a,
      witnessDeliverable([left, linked], true),
    );
    const reads = [...planning.reads];
    const streamed = await buildLeanRenderCommand(
      ctx,
      timeline,
      b,
      witnessDeliverable([left, linked], false),
    );
    await runPlan(segmented, path.join(dir, "segmented"), swap);
    await runPlan(streamed, path.join(dir, "streamed"), swap);
    return { dir, segmented, reads, a, b };
  });

describe("a linked file replaced in place by one of the same size is read again before a join moves (review of #236 round 3)", () => {
  const lossless = replacedRuns(true);
  const onChip = replacedRuns(false);

  it("hands the encoder the streamed export's frames: the replaced file's colour read again, the segments cut at today's parts", async () => {
    const scene = await replacedScene();
    // The review's case: the file replaced keeps its size, so the second export's load answers from what the first read, BT.709.
    expect(scene.replaced, "the replaced file").toEqual({
      size: scene.size,
      transfer: "smpte2084",
    });
    expect(scene.loadReads, "the second load's reads of a source's frame").toBe(0);
    const clips = (scene.timeline.tracks ?? [])[0].clips ?? [];
    const kept = (clips[1] as Rec)[DECODED_FRAME_FIELD] as Rec | undefined;
    expect(kept?.transfer, "what the second load kept for the replaced file").toBe("bt709");
    const { segmented, reads, a, b } = await lossless();
    const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
    const differ = differing(pictures.segmented, pictures.streamed);
    console.log(
      `[segments, replaced in place] ${JSON.stringify({ cut: segmented.segments, differ: differ.length, first: differ[0], last: differ.at(-1), reads })}`,
    );
    expect(pictures.streamed.length, "the streamed export's frames").toBe(248);
    expect(pictures.segmented.length, "as many frames").toBe(248);
    expect(differ, "the frames handed to the encoder that differ").toEqual([]);
    expect(segmented.segments, "the old cut").toEqual({ count: 2, frames: [124, 124] });
    expect(
      [...reads].sort(),
      "the reads of a source's frame while the export was planned: each source once",
    ).toEqual([scene.left, scene.linked].sort());
  }, 900_000);

  it.runIf(REAL)(
    "on this PC's AMD chip: the frames before the first join the streamed export's, and the picture within the picture rule",
    async () => {
      const { dir, segmented, a, b } = await onChip();
      const pictures = { segmented: await frames(a, "v"), streamed: await frames(b, "v") };
      expect(pictures.segmented.length, "as many frames").toBe(pictures.streamed.length);
      const first = segmented.segments!.frames[0];
      const before = differing(pictures.segmented.slice(0, first), pictures.streamed);
      const measured = await scoresAcrossJoin(b, a, dir, first);
      const entry = {
        frames: pictures.segmented.length,
        segments: segmented.segments,
        differ: differing(pictures.segmented, pictures.streamed).length,
        beforeFirstJoin: before.length,
        ...measured,
      };
      console.log(`[segments, AMD, replaced in place] ${JSON.stringify(entry)}`);
      await fsp.writeFile(path.join(OUT, "chip-replaced.json"), JSON.stringify(entry, null, 2));
      expect(before, "the frames before the first join that differ").toEqual([]);
      expect(segmented.segments, "the old cut").toEqual({ count: 2, frames: [124, 124] });
      const after = measured.afterFirstJoin;
      expect(after.vmaf.mean, "VMAF on average, from the first join on").toBeGreaterThanOrEqual(
        PICTURE_RULE.vmafMean,
      );
      expect(
        after.vmaf.min,
        "VMAF at the lowest frame, from the first join on",
      ).toBeGreaterThanOrEqual(PICTURE_RULE.vmafMin);
    },
    900_000,
  );
});

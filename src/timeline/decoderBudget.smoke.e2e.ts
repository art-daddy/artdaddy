// The decoder budget with the shipped ffmpeg (art-daddy/backlog#474, fix 3). A command built under a memory ceiling gives its clips' decoders as
// many threads as a share of the ceiling holds and, in a streamed export whose final the graphics chip encodes, runs its parts' graphs on
// ffmpeg's own slice threads. Judged on what the commands make and what they hold, never on their text:
//   - THE SAME PICTURES: every frame a part draws (its lossless intermediate, what the final reads) and every frame a one-pass export hands its
//     encoder is the frame today's command makes, over a project of every kind of layer: a crossfade, a 4K source scaled into a box, a 4:3
//     source padded, a still, a rotated, cropped and flipped clip with fades and a grade, every effect, a zoom blended at 0.8 opacity, sound;
//   - MEMORY: a 4K picture of 16 layers (the largest the exporter promises) built under the largest ceiling there is (8 GiB, a PC with room)
//     stays under the ceiling, and holds no more beyond today's command than the budget counted its decoders at (which is inside the share).
// The final command is not run: it is today's command (render.budget.test.ts), and the chip that would encode it is not on every machine.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/decoderBudget.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { threadWatch, type ThreadUse } from "../test/processThreads";
import { shippedSidecar } from "../test/sidecars";
import { ffmpegPolicy } from "../tools/ffmpegPolicy";
import { nodeFs, nodeRunner } from "../tools/__e2e";
import { ProjectStoreAccess } from "../tools/store";
import { DECODER_SHARE, FRAMES_PER_THREAD } from "./decoderBudget";
import { DECODED_FRAME_FIELD, noteDecodedFrames } from "./decodedFrames";
import { CEILING_CAP_BYTES, GIB, ceilingBytes } from "./exportPlan";
import type { ExportOptions } from "./exportOptions";
import type { Timeline } from "./model";
import { buildRenderCommand, type RenderPlan } from "./render";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const FF = shippedSidecar("ffmpeg");
let dir = "";
const media: Record<string, string> = {};

async function ffmpeg(
  args: string[],
  cwd?: string,
): Promise<{ code: number | null; err: string; use: ThreadUse }> {
  const watch = await threadWatch();
  const child = spawn(FF!, ffmpegPolicy("ffmpeg", args), { cwd, windowsHide: true });
  let err = "";
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", (chunk) => (err += String(chunk)));
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      err += String(error);
      resolve(-1);
    });
    child.on("close", resolve);
    if (child.pid !== undefined) watch.attach(child.pid);
  });
  return { code, err, use: await watch.done() };
}

async function make(name: string, args: string[]): Promise<void> {
  const file = path.join(dir, name);
  const r = await ffmpeg(["-y", "-v", "error", ...args, file]);
  expect(r.code, r.err.slice(-600)).toBe(0);
  media[name] = file.replace(/\\/g, "/");
}

beforeAll(async () => {
  if (!FF) return;
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-decoder-budget-"));
  const x264 = [
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "26",
    "-g",
    "15",
    "-pix_fmt",
    "yuv420p",
  ];
  await make("uhd.mp4", [
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=3840x2160:r=30:d=2,noise=alls=12:allf=t",
    ...x264,
  ]);
  await make("hd.mp4", ["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=30:d=4", ...x264]);
  await make("wide.mp4", [
    "-f",
    "lavfi",
    "-i",
    "mandelbrot=s=1440x1080:r=30,trim=duration=4",
    ...x264,
  ]);
  await make("logo.png", [
    "-f",
    "lavfi",
    "-i",
    "color=c=0xff8800@0.6:s=320x200,format=rgba",
    "-frames:v",
    "1",
  ]);
  await make("song.m4a", [
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=48000:duration=4",
    "-c:a",
    "aac",
  ]);
}, 300_000);
afterAll(async () => {
  if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

/** The project as a deliverable's load leaves it: each video clip carries its source's decoded frame, read by the real ffprobe. */
async function loaded(timeline: Timeline): Promise<Timeline> {
  await noteDecodedFrames(
    { store: new ProjectStoreAccess(dir, nodeFs), runner: nodeRunner },
    timeline,
  );
  for (const track of timeline.tracks)
    for (const clip of track.clips ?? [])
      if (clip.kind === "video") expect(clip[DECODED_FRAME_FIELD], String(clip.id)).toBeTruthy();
  return timeline;
}

/** Every frame's hash of a lossless file. */
async function frames(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:v",
    "-f",
    "framemd5",
    "-",
  ]);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}

/** Runs each part of a streamed plan in a folder of its own (its staged graph beside it), as the app process does, its intermediate kept in a
 *  file: what each part drew, and the most memory a part held. */
async function parts(
  plan: RenderPlan,
  tag: string,
): Promise<{ drawn: string[][]; peak: number | null; args: string[][] }> {
  const cwd = path.join(dir, tag);
  await fsp.mkdir(cwd, { recursive: true });
  for (const file of plan.assFiles) await fsp.writeFile(path.join(cwd, file.name), file.content);
  const drawn: string[][] = [];
  let peak: number | null = null;
  for (const step of plan.steps ?? []) {
    const r = await ffmpeg(step.args, cwd);
    expect(r.code, `${tag}: ${r.err.slice(-800)}`).toBe(0);
    const out = step.args.at(-1)!;
    drawn.push(await frames(path.join(cwd, out)));
    if (r.use.peakBytes !== null) peak = Math.max(peak ?? 0, r.use.peakBytes);
  }
  return { drawn, peak, args: (plan.steps ?? []).map((step) => step.args) };
}

/** Every `-i` of a command, with the decoder threads its own options give it (null: none). */
function inputThreads(args: readonly string[]): { input: string; threads: number | null }[] {
  const out: { input: string; threads: number | null }[] = [];
  let start = 0;
  args.forEach((arg, index) => {
    if (arg !== "-i") return;
    const own = args.slice(start, index);
    const at = own.lastIndexOf("-threads:v");
    out.push({ input: args[index + 1], threads: at >= 0 ? Number(own[at + 1]) : null });
    start = index + 2;
  });
  return out;
}

/** The frames a one-pass command hands its encoder, written losslessly in place of the encode (its sound kept as it is). */
async function handed(plan: RenderPlan, tag: string): Promise<string[]> {
  const args = [...plan.args];
  const codec = args.lastIndexOf("-c:v");
  args[codec + 1] = "ffv1";
  for (const option of ["-crf", "-preset"]) {
    const at = args.indexOf(option, codec);
    if (at >= 0) args.splice(at, 2);
  }
  const format = args.lastIndexOf("-f");
  if (format > codec) args.splice(format, 2);
  const file = path.join(dir, `${tag}.mkv`);
  args[args.length - 1] = file;
  const r = await ffmpeg(args, dir);
  expect(r.code, `${tag}: ${r.err.slice(-800)}`).toBe(0);
  return frames(file);
}

const EFFECTS = [
  { type: "blur", params: { radius: 6 } },
  { type: "denoise", params: { strength: 5 } },
  { type: "sharpen", params: { sharpness: 1.2 } },
  { type: "grain", params: { grain: 20 } },
  { type: "vignette", params: { vignette: 0.4 } },
  { type: "clarity", params: { clarity: 0.4, dehaze: 0.2 } },
];
const video = (
  id: string,
  file: string,
  from: number,
  to: number,
  extra: Record<string, unknown> = {},
) => ({
  id,
  kind: "video",
  media_ref: media[file],
  source_in: 0,
  source_out: to - from,
  timeline_in: from,
  timeline_out: to,
  ...extra,
});

/** Four seconds of 1080p with every kind of layer the graph draws (see the header). */
function everything(): Timeline {
  return {
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [
      {
        id: "base",
        kind: "video",
        z: 0,
        clips: [
          video("a", "hd.mp4", 0, 2),
          video("b", "wide.mp4", 2, 4, { transition_in: { kind: "crossfade", duration: 0.5 } }),
        ],
      },
      {
        id: "box",
        kind: "video",
        z: 1,
        clips: [
          video("c", "uhd.mp4", 0, 2, {
            transform: { position: { x: 0.7, y: 0.3 }, scale: 0.4 },
            color: { contrast: 1.3, saturation: 1.4, temperature: 5000, vibrance: 0.25 },
            rotate: 12,
            crop: { left: 0.1, top: 0.05, right: 0, bottom: 0.1 },
            flip: { h: true, v: false },
            fade: { in: 0.3, out: 0.3 },
          }),
          video("d", "hd.mp4", 2, 4, {
            effects: EFFECTS,
            transform: { position: { x: 0.3, y: 0.7 }, scale: 0.5 },
          }),
        ],
      },
      {
        id: "blend",
        kind: "video",
        z: 2,
        clips: [
          video("e", "wide.mp4", 0.5, 3.5, {
            blend: "screen",
            opacity: 0.8,
            transform: {
              position: { x: 0.5, y: 0.5 },
              scale: [
                { t: 0, v: 0.3 },
                { t: 3, v: 0.6 },
              ],
            },
          }),
        ],
      },
      {
        id: "still",
        kind: "video",
        z: 3,
        clips: [
          {
            id: "f",
            kind: "image",
            media_ref: media["logo.png"],
            timeline_in: 1,
            timeline_out: 4,
            transform: { position: { x: 0.85, y: 0.15 }, scale: 0.2 },
          },
        ],
      },
      {
        id: "music",
        kind: "audio",
        z: 4,
        clips: [
          {
            id: "g",
            kind: "audio",
            media_ref: media["song.m4a"],
            source_in: 0,
            source_out: 4,
            timeline_in: 0,
            timeline_out: 4,
          },
        ],
      },
    ],
  } as Any as Timeline;
}

/** Two seconds of a 3840 x 2160 picture tiled by 16 layers of 4K video (the largest picture the exporter promises). */
function sixteen(): Timeline {
  return {
    canvas: { width: 3840, height: 2160, fps: 30 },
    tracks: Array.from({ length: 16 }, (_, index) => ({
      id: `t${index}`,
      kind: "video",
      z: index,
      clips: [
        video(`l${index}`, "uhd.mp4", 0, 2, {
          transform: {
            position: { x: 0.125 + 0.25 * (index % 4), y: 0.125 + 0.25 * Math.floor(index / 4) },
            scale: 0.25,
          },
        }),
      ],
    })),
  } as Any as Timeline;
}

const CHIP_STREAMED: ExportOptions = { engine: "partition-pipes-v1", mode: "fast", chip: "amd" };

describe.runIf(FF)("the decoder budget with the shipped ffmpeg", () => {
  it("draws every frame of a streamed export's parts and of a one-pass export exactly as today's commands do", async () => {
    const timeline = await loaded(everything());
    const ceiling = ceilingBytes(64 * GIB);
    const today = await parts(
      buildRenderCommand(timeline, "/out.mp4", CHIP_STREAMED),
      "streamed-today",
    );
    const within = await parts(
      buildRenderCommand(timeline, "/out.mp4", { ...CHIP_STREAMED, memoryCeiling: ceiling }),
      "streamed-within",
    );
    // The parts really are other commands: their graphs on ffmpeg's threads, their clips on more decoder threads.
    expect(today.args.every((args) => args.includes("-filter_complex_threads"))).toBe(true);
    expect(within.args.some((args) => args.includes("-filter_complex_threads"))).toBe(false);
    expect(within.drawn.flat().length).toBe(4 * 30);
    expect(within.drawn).toEqual(today.drawn);

    const onePass: ExportOptions = { engine: "file-sequence-v1" };
    const before = await handed(
      buildRenderCommand(timeline, "/out.mp4", onePass),
      "one-pass-today",
    );
    const after = await handed(
      buildRenderCommand(timeline, "/out.mp4", { ...onePass, memoryCeiling: ceiling }),
      "one-pass-within",
    );
    expect(after.length).toBe(4 * 30);
    expect(after).toEqual(before);
  }, 600_000);

  it("keeps a 4K export of 16 layers under its ceiling, holding no more beyond today's command than the budget counted its decoders at", async () => {
    const timeline = await loaded(sixteen());
    const built = buildRenderCommand(timeline, "/out.mp4", {
      ...CHIP_STREAMED,
      memoryCeiling: CEILING_CAP_BYTES,
    });
    const today = await parts(
      buildRenderCommand(timeline, "/out.mp4", CHIP_STREAMED),
      "sixteen-today",
    );
    const within = await parts(built, "sixteen-within");
    // The budget gave the 16 decoders more than one thread each, and every frame is today's.
    const threads = inputThreads(within.args[0]).filter((entry) => /uhd\.mp4$/.test(entry.input));
    expect(threads).toHaveLength(16);
    expect(threads.every((entry) => entry.threads !== null && entry.threads > 1)).toBe(true);
    expect(within.drawn).toEqual(today.drawn);
    expect(within.drawn.flat().length).toBe(2 * 30);
    console.log(
      `[decoder budget] 4K x 16 layers: part peak today ${today.peak} B, under an 8 GiB ceiling ${within.peak} B (decoder threads ${threads[0].threads})`,
    );
    // Where the system reads a process's peak (Windows, Linux; not macOS): under the ceiling, and what it held beyond today's command is no more
    // than the budget counted its decoders at (clips x threads x the decoded frame x FRAMES_PER_THREAD), which is itself inside the share.
    if (today.peak !== null && within.peak !== null) {
      const counted = 16 * threads[0].threads! * 3840 * 2160 * 1.5 * FRAMES_PER_THREAD;
      expect(counted).toBeLessThanOrEqual(CEILING_CAP_BYTES * DECODER_SHARE);
      expect(within.peak).toBeLessThanOrEqual(CEILING_CAP_BYTES);
      expect(within.peak - today.peak).toBeLessThanOrEqual(counted);
    }
  }, 600_000);
});

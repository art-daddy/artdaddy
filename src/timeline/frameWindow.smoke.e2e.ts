// Phase 2 (UJ-012): a look at ONE frame renders a window around that frame, never the timeline from
// frame 0, and it must still be exactly what the export shows at that instant. Every case renders the
// same timeline twice through buildRenderCommand: the full graph (lossless, the reference) and the
// frame window. It then compares raw YUV bytes. A difference of one source frame fails.
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/frameWindow.smoke.e2e.ts
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { ff, gifLoopAtEnd, mkCtx } from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { probePath } from "../tools/media";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import type { Timeline } from "./model";
import { buildRenderCommand, resolveClipSources, runRenderPlan, seekMarginFor } from "./render";

// Captions only prove anything if libass has the bundled fonts to draw with.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const W = 320;
const H = 180;
const FPS = 30;
const dir = path.join(os.tmpdir(), `artdaddy-framewin-${Date.now()}`);
let ctx: ClientToolContext;
const src: Record<string, string> = {};

/** ffmpeg's stdout as BYTES (the shared runner decodes stdout as text). */
function ffBytes(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath(), ["-hide_banner", "-loglevel", "error", ...args], {
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg ${code}: ${err}`)),
    );
  });
}

/** The ffmpeg the app ships. */
function ffmpegPath(): string {
  return shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg");
}

/** Frame `n` of a rendered file as raw yuv420p bytes. */
async function yuvOf(file: string, n: number): Promise<Buffer> {
  return ffBytes([
    "-i",
    file,
    "-vf",
    `select=eq(n\\,${n})`,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "yuv420p",
    "-",
  ]);
}

/** The export's own graph, rendered losslessly, then frame `n` of it. */
async function referenceFrames(
  tl: Timeline,
  frames: number[],
  tag: string,
): Promise<Map<number, Buffer>> {
  const out = path.join(dir, `${tag}_full.mkv`);
  const plan = buildRenderCommand(tl, out, {});
  const args = [...plan.args];
  const i = args.indexOf("-c:v");
  args.splice(i, 2, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast");
  const r = await runRenderPlan(ctx, { ...plan, args });
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  const got = new Map<number, Buffer>();
  for (const f of new Set(frames.flatMap((f) => [f, f + 1]))) got.set(f, await yuvOf(out, f));
  return got;
}

/** The frame window: one frame, written as raw yuv420p so nothing converts it. `seekMargin` and the layers' marks
 *  (art-daddy/backlog#273, a showinfo after each layer's cut) as a look asks for them. */
async function windowFrame(
  tl: Timeline,
  frame: number,
  tag: string,
  seekMargin?: number,
): Promise<Buffer> {
  const out = path.join(dir, `${tag}_w${frame}.yuv`);
  const plan = buildRenderCommand(
    tl,
    out,
    {},
    {
      frame,
      marks: true,
      outputArgs: ["-f", "rawvideo", "-pix_fmt", "yuv420p"],
      ...(seekMargin !== undefined ? { seekMargin: () => seekMargin } : {}),
    },
  );
  const r = await runRenderPlan(ctx, plan);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return fsp.readFile(out);
}

function maxDiff(a: Buffer, b: Buffer): number {
  if (a.length !== b.length) return Infinity;
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

/** Every sampled frame equals the export's; and the export's NEXT frame differs from it, so a window
 *  that landed one frame off could not pass. `moving: false` for content that does not move. */
async function expectSameAsExport(
  tag: string,
  tl: Timeline,
  frames: number[],
  o: { tolerance?: number; moving?: boolean; seekMargin?: number } = {},
): Promise<void> {
  const ref = await referenceFrames(tl, frames, tag);
  let distinguishable = 0;
  for (const f of frames) {
    const w = await windowFrame(tl, f, tag, o.seekMargin);
    expect(w.length, `${tag} frame ${f}: size`).toBe((W * H * 3) / 2);
    expect(maxDiff(w, ref.get(f)!), `${tag} frame ${f}`).toBeLessThanOrEqual(o.tolerance ?? 0);
    if (maxDiff(ref.get(f)!, ref.get(f + 1)!) > (o.tolerance ?? 0)) distinguishable++;
  }
  if (o.moving !== false) expect(distinguishable, `${tag}: frames must differ`).toBeGreaterThan(0);
}

const sec = (frames: number): number => frames / FPS;
const track = (id: string, z: number, clips: Any[], kind = "video"): Any => ({
  id,
  kind,
  z,
  clips,
});
const timeline = (tracks: Any[]): Timeline =>
  ({ canvas: { width: W, height: H, fps: FPS }, tracks }) as Timeline;
/** A video clip by FRAMES, in the seconds view buildRenderCommand reads. */
function vclip(media: string, tin: number, tout: number, srcIn = 0, extra: Any = {}): Any {
  const speed = extra.speed ?? 1;
  return {
    media_ref: media,
    timeline_in: sec(tin),
    timeline_out: sec(tout),
    source_in: sec(srcIn),
    source_out: sec(srcIn + (tout - tin) * speed),
    ...extra,
  };
}

it.each([
  { offset: 0, processed: false },
  { offset: 60, processed: true },
])(
  "animated cover clips to its changing box in full exports and frame windows: %j",
  async ({ offset, processed }) => {
    const white = path.join(dir, "cover-white.mp4");
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=white:s=${W}x${H}:r=${FPS}:d=2`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      white,
    ]);
    const scene = timeline([
      track("cover", 0, [
        vclip(white, offset, offset + 60, 0, {
          fit: "cover",
          ...(processed
            ? { color: { brightness: 0.1 }, effects: [{ type: "blur", params: { radius: 2 } }] }
            : {}),
          transform: {
            position: { x: 0.5, y: 0.5 },
            scale_x: [
              { t: 0, v: 0.5, ease: "hold" },
              { t: sec(30), v: 0.5, ease: "hold" },
            ],
            scale_y: [
              { t: 0, v: 0.5, ease: "hold" },
              { t: sec(30), v: 0.25, ease: "hold" },
            ],
          },
        }),
      ]),
    ]);
    const first = offset + 15;
    const second = offset + 45;
    const tag = `animated-cover-box-${offset}`;
    const full = await referenceFrames(scene, [first, second], tag);
    const luma = (frame: Buffer, column: number, row: number) => frame[row * W + column];
    expect(
      luma(full.get(first)!, 160, 50),
      "earlier taller box paints its interior",
    ).toBeGreaterThan(200);
    expect(
      luma(full.get(second)!, 160, 50),
      "later cover overflow must expose the black canvas",
    ).toBeLessThan(24);
    for (const frame of [first, second]) {
      expect(
        luma(full.get(frame)!, 160, 90),
        "inside the current box stays visible",
      ).toBeGreaterThan(200);
      expect(luma(full.get(frame)!, 160, 20), "outside the current box stays black").toBeLessThan(
        24,
      );
      expect(maxDiff(await windowFrame(scene, frame, tag), full.get(frame)!)).toBe(0);
    }
  },
  60_000,
);

it.each([
  { offset: 0, animatedSize: false },
  { offset: 60, animatedSize: true },
])(
  "rotation preserves the fitted picture beyond its original box: %j",
  async ({ offset, animatedSize }) => {
    const white = path.join(dir, "rotation-white.mp4");
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=white:s=${W}x${H}:r=${FPS}:d=3`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      white,
    ]);
    const scene = timeline([
      track("rotation", 0, [
        vclip(white, offset, offset + 90, 0, {
          fit: "cover",
          rotate: [
            { t: 0, v: 0, ease: "hold" },
            { t: sec(30), v: 45, ease: "hold" },
            { t: sec(60), v: -30, ease: "hold" },
          ],
          transform: {
            position: { x: 0.5, y: 0.5 },
            scale_x: 0.5,
            scale_y: animatedSize
              ? [
                  { t: 0, v: 0.5, ease: "hold" },
                  { t: sec(30), v: 0.25, ease: "hold" },
                  { t: sec(60), v: 0.5, ease: "hold" },
                ]
              : 0.25,
          },
        }),
      ]),
    ]);
    const frames = [offset + 15, offset + 45, offset + 75];
    const tag = `rotation-overflow-${offset}`;
    const full = await referenceFrames(scene, frames, tag);
    const luma = (frame: number, column: number, row: number) => full.get(frame)![row * W + column];
    expect(
      luma(frames[0], 200, 142),
      "upright picture does not paint outside its box",
    ).toBeLessThan(24);
    expect(
      luma(frames[1], 200, 142),
      "clockwise corner extends beyond the original box",
    ).toBeGreaterThan(200);
    const opposite = animatedSize ? { column: 206, row: 34 } : { column: 229, row: 55 };
    expect(
      luma(frames[0], opposite.column, opposite.row),
      "opposite corner starts outside the picture",
    ).toBeLessThan(24);
    expect(
      luma(frames[2], opposite.column, opposite.row),
      "negative rotation preserves the opposite corner",
    ).toBeGreaterThan(200);
    for (const frame of frames) {
      expect(luma(frame, 160, 90), "rotation retains the fitted centre").toBeGreaterThan(200);
      expect(maxDiff(await windowFrame(scene, frame, tag), full.get(frame)!)).toBe(0);
    }
  },
  60_000,
);

it("rotation keeps contain-fit padding transparent above another track", async () => {
  const white = path.join(dir, "contain-rotation-white.mp4");
  const green = path.join(dir, "contain-rotation-green.mp4");
  for (const [color, file] of [
    ["white", white],
    ["green", green],
  ])
    await ff([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:s=${W}x${H}:r=${FPS}:d=1`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      file,
    ]);
  const scene = timeline([
    track("background", 0, [vclip(green, 0, 30)]),
    track("contained", 1, [
      vclip(white, 0, 30, 0, {
        fit: "contain",
        rotate: 45,
        transform: { position: { x: 0.5, y: 0.5 }, scale_x: 0.5, scale_y: 0.25 },
      }),
    ]),
  ]);
  const frame = 15;
  const full = await referenceFrames(scene, [frame], "rotation-contain-alpha");
  const luma = full.get(frame)!;
  expect(luma[90 * W + 160], "fitted picture remains visible").toBeGreaterThan(200);
  expect(luma[140 * W + 210], "transparent rotated padding reveals the lower track").toBeCloseTo(
    luma[10 * W + 10],
    0,
  );
  expect(maxDiff(await windowFrame(scene, frame, "rotation-contain-alpha"), luma)).toBe(0);
}, 60_000);

beforeAll(async () => {
  await fsp.mkdir(dir, { recursive: true });
  ctx = mkCtx(dir);
  // Long GOPs, so a seek really has to decode forward from a keyframe that is seconds away.
  const enc = ["-c:v", "libx264", "-g", "120", "-pix_fmt", "yuv420p"];
  src.a = path.join(dir, "a.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${W}x${H}:rate=30:duration=14`,
    ...enc,
    src.a,
  ]);
  src.b = path.join(dir, "b.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${W}x${H}:rate=30:duration=14,hue=h=140`,
    ...enc,
    src.b,
  ]);
  src.c60 = path.join(dir, "c60.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${W}x${H}:rate=60:duration=14`,
    ...enc,
    src.c60,
  ]);
  src.still = path.join(dir, "still.png");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=480x360:rate=1",
    "-frames:v",
    "1",
    src.still,
  ]);
  // A screen recording with nothing to send for a second: frames 100-129 are missing, and the
  // export repeats frame 99 through the gap.
  src.vfr = path.join(dir, "vfr.mp4");
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=${W}x${H}:rate=30:duration=14`,
    "-vf",
    "select='not(between(n,100,129))'",
    "-fps_mode",
    "passthrough",
    ...enc,
    src.vfr,
  ]);
  // Animated stills: a moving square on transparency, keeping six frames of irregular delays
  // (7, 13, 5, 20, 7 cs + the last), as stickers are timed.
  const sticker = [
    "-f",
    "lavfi",
    "-i",
    `color=c=black@0:s=${W}x${H}:r=100:d=0.6,format=rgba[bg];color=c=red:s=40x40:r=100:d=0.6,format=rgba[sq];[bg][sq]overlay=x='n*5':y=70`,
    "-vf",
    "select='eq(n\\,0)+eq(n\\,7)+eq(n\\,20)+eq(n\\,25)+eq(n\\,45)+eq(n\\,52)'",
    "-fps_mode",
    "passthrough",
  ];
  src.gif = path.join(dir, "loops.gif");
  await ff(["-y", ...sticker, src.gif]);
  src.gifOnce = path.join(dir, "once.gif");
  await ff(["-y", ...sticker, "-loop", "-1", src.gifOnce]);
  // Its count kept at its end: ffmpeg holds the last picture through what follows it.
  src.gifTail = path.join(dir, "tail.gif");
  await gifLoopAtEnd(src.gifOnce, src.gifTail, 3);
  src.apng = path.join(dir, "loops_apng.png");
  await ff(["-y", ...sticker, "-f", "apng", "-plays", "0", src.apng]);
  src.webp = path.join(dir, "twice.webp");
  await ff(["-y", ...sticker, "-c:v", "libwebp_anim", "-lossless", "1", "-loop", "2", src.webp]);
}, 180_000);

afterAll(async () => {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

describe("a frame window is the export's frame at that instant", () => {
  it("plain cuts, deep into a clip and right at its edges", async () => {
    const tl = timeline([
      track("v", 0, [
        vclip(src.a, 0, 150, 0),
        vclip(src.b, 150, 300, 60),
        vclip(src.a, 300, 390, 240),
      ]),
    ]);
    await expectSameAsExport("cuts", tl, [0, 1, 74, 148, 149, 150, 151, 299, 300, 301, 389]);
  });

  it("a centred crossfade: inside the lead-in, at the cut, and after it", async () => {
    const b = vclip(src.b, 150, 300, 30, {
      transition_in: { kind: "crossfade", duration: sec(16) },
    });
    const tl = timeline([track("v", 0, [vclip(src.a, 0, 150, 0), b])]);
    await expectSameAsExport("xfade", tl, [100, 141, 142, 145, 149, 150, 151, 157, 158, 200, 299]);
  });

  it("whip, wipe and dip transitions", async () => {
    const tl = timeline([
      track("v", 0, [
        vclip(src.a, 0, 90, 0),
        vclip(src.b, 90, 180, 0, { transition_in: { kind: "whip", duration: sec(12) } }),
        vclip(src.a, 180, 270, 120, { transition_in: { kind: "wipe-l", duration: sec(10) } }),
        vclip(src.b, 270, 360, 200, { transition_in: { kind: "dip-to-black", duration: sec(14) } }),
      ]),
    ]);
    await expectSameAsExport("trans", tl, [86, 90, 93, 177, 182, 265, 268, 270, 275, 330]);
  });

  it("keyframed position, scale, opacity and rotation over a base layer", async () => {
    const top = vclip(src.b, 30, 270, 15, {
      transform: {
        position: {
          x: [
            { t: 0, v: 0.25 },
            { t: sec(240), v: 0.75 },
          ],
          y: 0.5,
        },
        scale: [
          { t: 0, v: 0.4 },
          { t: sec(240), v: 0.8 },
        ],
      },
      opacity: [
        { t: 0, v: 0.3 },
        { t: sec(120), v: 1 },
      ],
      rotate: [
        { t: 0, v: 0 },
        { t: sec(240), v: 45 },
      ],
    });
    const tl = timeline([track("base", 0, [vclip(src.a, 0, 300, 0)]), track("top", 1, [top])]);
    await expectSameAsExport("keys", tl, [30, 31, 77, 150, 151, 268, 269]);
  });

  it("speed 1.5 and speed 0.5 clips", async () => {
    const tl = timeline([
      track("v", 0, [
        vclip(src.a, 0, 120, 0, { speed: 1.5 }),
        vclip(src.b, 120, 240, 30, { speed: 0.5 }),
      ]),
    ]);
    await expectSameAsExport("speed", tl, [0, 1, 59, 118, 119, 120, 121, 200, 239]);
  });

  it("a 60 fps source on a 30 fps canvas, deep in", async () => {
    const tl = timeline([track("v", 0, [vclip(src.c60, 0, 330, 61)])]);
    await expectSameAsExport("fps60", tl, [0, 33, 101, 271, 329]);
  });

  it("a variable-frame-rate source, sampled inside a one-second gap in its frames", async () => {
    const tl = timeline([track("v", 0, [vclip(src.vfr, 0, 300, 0)])]);
    await expectSameAsExport("vfr", tl, [95, 105, 120, 129, 130, 131, 200]);
  });

  it("a still with a Ken Burns zoom", async () => {
    const tl = timeline([
      track("v", 0, [
        {
          media_ref: src.still,
          timeline_in: 0,
          timeline_out: sec(240),
          transform: {
            scale: [
              { t: 0, v: 1 },
              { t: sec(240), v: 1.6 },
            ],
          },
        },
      ]),
    ]);
    await expectSameAsExport("kenburns", tl, [0, 100, 101, 238, 239]);
  });

  // A look far into an animated still shows the one frame the export shows there (its timing read,
  // as inspect reads it), instead of replaying every pass before it: inside a pass, at a pass
  // boundary, through a GIF's trailing packet, after a play-once GIF has ended, held under the next
  // clip's crossfade at 1.15x, and in an APNG's lead-in.
  it("animated stills deep in, shown as the frame the export shows", async () => {
    const still = (media: string, tin: number, tout: number, extra: Any = {}): Any => ({
      media_ref: media,
      timeline_in: sec(tin),
      timeline_out: sec(tout),
      ...extra,
    });
    const tl = timeline([
      track("base", 0, [vclip(src.a, 0, 420, 0)]),
      track("gifs", 1, [
        still(src.gif, 0, 300),
        still(src.gifOnce, 300, 360, { speed: 1.15 }),
        still(src.webp, 360, 420, { transition_in: { kind: "crossfade", duration: sec(12) } }),
      ]),
      track("tail", 2, [
        still(src.gifTail, 0, 400, { transform: { scale: 0.5, position: { x: 0.75, y: 0.5 } } }),
      ]),
      track("apng", 3, [
        vclip(src.b, 0, 200, 0, { transform: { scale: 0.3, position: { x: 0.2, y: 0.2 } } }),
        still(src.apng, 200, 330, {
          transition_in: { kind: "crossfade", duration: sec(10) },
          transform: { scale: 0.3, position: { x: 0.2, y: 0.2 } },
        }),
      ]),
    ]);
    const resolved = await resolveClipSources(ctx, tl, { stillTiming: true });
    expect(resolved, "nothing unresolved").toEqual([]);
    for (const t of tl.tracks)
      for (const c of t.clips ?? [])
        if (String(c.media_ref).match(/\.(gif|webp)$|_apng\.png$/))
          expect((c as Any).still_timing, `${c.media_ref}: timing read`).toBeTruthy();
    // Each window must show the still as ONE frame (no replay), or this proves nothing new.
    const plan = buildRenderCommand(
      tl,
      path.join(dir, "x.yuv"),
      {},
      { frame: 283, outputArgs: ["-f", "rawvideo"] },
    );
    expect(plan.args.join(" ")).not.toContain("-stream_loop");
    expect(
      plan.filterComplex.match(/select='eq\(n,/g)?.length,
      "stills shown as one frame",
    ).toBeGreaterThanOrEqual(2);
    await expectSameAsExport(
      "animated",
      tl,
      [3, 17, 52, 53, 160, 283, 299, 300, 301, 330, 358, 359, 363, 366, 396, 399, 197, 203, 205],
    );
  });

  it("captions: plain, phrase-chunks and word-highlight, over video", async () => {
    const style = { color: "white", font: "Poppins", fontsize: 28 };
    const captions = track(
      "cap",
      1,
      [
        { kind: "text", text: "Plain caption", timeline_in: sec(30), timeline_out: sec(90), style },
        {
          kind: "text",
          content: [
            { text: "one two", t_in: 0, t_out: 1 },
            { text: "THREE", t_in: 1, t_out: 2, emphasis: true },
          ],
          timeline_in: sec(90),
          timeline_out: sec(150),
          animation: { build: "phrase-chunks", timing: "explicit" },
          style,
        },
        {
          kind: "text",
          content: [
            { text: "ALPHA", t_in: 0, t_out: 1 },
            { text: "BETA", t_in: 1, t_out: 2 },
          ],
          timeline_in: sec(150),
          timeline_out: sec(210),
          animation: {
            build: "word-highlight",
            timing: "explicit",
            emphasis: { kind: "color", color: "#ffd400" },
          },
          style,
        },
      ],
      "text",
    );
    const tl = timeline([track("v", 0, [vclip(src.a, 0, 240, 0)]), captions]);
    await expectSameAsExport("captions", tl, [30, 60, 89, 90, 119, 120, 150, 165, 195, 209]);
  });

  it("a blend mode, a glow and motion blur", async () => {
    const top = vclip(src.b, 0, 240, 40, { blend: "screen" });
    const glowy = vclip(src.a, 240, 330, 100, { glow: 0.6 });
    const blur = vclip(src.b, 330, 420, 200, {
      effects: [{ type: "motion", params: { frames: 6 } }],
    });
    const tl = timeline([
      track("base", 0, [vclip(src.a, 0, 240, 0), glowy, blur]),
      track("top", 1, [top]),
    ]);
    await expectSameAsExport("fx", tl, [10, 200, 239, 260, 329, 330, 333, 336, 400]);
  });

  it("a blend mode with opacity, threaded as the app renders it", async () => {
    const top = vclip(src.b, 0, 240, 40, { blend: "screen", opacity: 0.8 });
    const tl = timeline([track("base", 0, [vclip(src.a, 0, 240, 0)]), track("top", 1, [top])]);
    await expectSameAsExport("blendop", tl, [10, 100, 239]);
  });

  // Windows used to render such a clip from its first frame: rotate's size came from it. Since
  // UJ-007 everything before the zoom runs at the box's peak size, so a window seeks in like any other.
  it("a zooming clip that also rotates, deep in", async () => {
    const spin = vclip(src.b, 0, 330, 30, {
      transform: {
        scale: [
          { t: 0, v: 0.4 },
          { t: sec(330), v: 0.9 },
        ],
      },
      rotate: 20,
    });
    const tl = timeline([track("base", 0, [vclip(src.a, 0, 330, 0)]), track("top", 1, [spin])]);
    await expectSameAsExport("zoomrot", tl, [5, 160, 320]);
  });

  it("denoise is temporal, so a window may differ by a little, never by a frame", async () => {
    const tl = timeline([
      track("v", 0, [
        vclip(src.a, 0, 300, 0, { effects: [{ type: "denoise", params: { strength: 4 } }] }),
      ]),
    ]);
    await expectSameAsExport("denoise", tl, [12, 150, 290], { tolerance: 3 });
  });

  // Review of art-daddy/artdaddy#206, later item 1: a temporal effect reads the clip's own frames before the one shown,
  // and in slow motion each of them stays on screen for several project frames (four at 0.25x). A window keeps as many of
  // the clip's frames before the one shown as the export gives the effect, at any speed: in its seek and in its trim.
  it("slow motion with motion blur, near its start and deep in", async () => {
    const blur = (frames: number) => [{ type: "motion", params: { frames } }];
    const tl = timeline([
      track("v", 0, [
        vclip(src.a, 0, 60, 0),
        vclip(src.b, 60, 420, 30, { speed: 0.25, effects: blur(6) }),
        vclip(src.a, 420, 600, 100, { speed: 0.5, effects: blur(4) }),
      ]),
    ]);
    await expectSameAsExport("slowblur", tl, [61, 150, 151, 300, 301, 419, 420, 500, 599]);
  });

  // art-daddy/backlog#273: a look asks for a one-second seek margin for a source whose probe says its frames come at one
  // constant rate, and two for any other. With one second, every constant-rate case above still gives the export's frame.
  it("a one-second margin still gives the export's frame for constant-rate sources: cuts, transitions, 60 fps, speed", async () => {
    const one = { seekMargin: 1 };
    await expectSameAsExport(
      "m1-cuts",
      timeline([
        track("v", 0, [
          vclip(src.a, 0, 150, 0),
          vclip(src.b, 150, 300, 60),
          vclip(src.a, 300, 390, 240),
        ]),
      ]),
      [74, 148, 149, 150, 151, 299, 300, 389],
      one,
    );
    await expectSameAsExport(
      "m1-trans",
      timeline([
        track("v", 0, [
          vclip(src.a, 0, 90, 0),
          vclip(src.b, 90, 180, 0, { transition_in: { kind: "crossfade", duration: sec(16) } }),
          vclip(src.a, 180, 270, 120, { transition_in: { kind: "whip", duration: sec(12) } }),
          vclip(src.b, 270, 360, 200, {
            transition_in: { kind: "dip-to-white", duration: sec(14) },
          }),
        ]),
      ]),
      [83, 86, 90, 97, 177, 182, 265, 268, 270, 275, 330],
      one,
    );
    await expectSameAsExport(
      "m1-fps60",
      timeline([track("v", 0, [vclip(src.c60, 0, 330, 61)])]),
      [33, 101, 271, 329],
      one,
    );
    await expectSameAsExport(
      "m1-speed",
      timeline([
        track("v", 0, [
          vclip(src.a, 0, 120, 0, { speed: 1.5 }),
          vclip(src.b, 120, 240, 30, { speed: 0.5 }),
        ]),
      ]),
      [59, 118, 119, 120, 121, 200, 239],
      one,
    );
  });

  // ...and the probes say which is which: the screen recording above (a second with no frames) keeps two seconds.
  it("a look's probe asks for two seconds for the variable-rate source and one for a constant-rate one", async () => {
    const marginOf = async (file: string): Promise<number> =>
      seekMarginFor((await probePath(ctx.runner, file)).video as Any);
    expect(await marginOf(src.vfr)).toBe(2);
    expect(await marginOf(src.a)).toBe(1);
    expect(await marginOf(src.c60)).toBe(1);
  });

  // art-daddy/backlog#273: the field's 4-layer timeline (8 Dec): the same clip twice on two tracks, "cover" with a blur and
  // opacity 0.72 under "contain", the field's grade on both, and transitions on both tracks. Inside every transition the
  // window cuts each layer to the frames it can show before any work on their pixels, and still shows the export's frame.
  it("the field's 4-layer timeline, inside its crossfade, whip and dip, on both sides of every cut", async () => {
    const grade = { contrast: 1.05, saturation: 1.12, vibrance: 0.1 };
    const spans: Array<[number, number, number]> = [
      [0, 90, 30],
      [90, 200, 150],
      [200, 300, 60],
      [300, 400, 250],
    ];
    const kinds = [null, "crossfade", "whip", "dip-to-white"];
    const clips = (file: string, extra: Any): Any[] =>
      spans.map(([tin, tout, srcIn], i) =>
        vclip(file, tin, tout, srcIn, {
          color: grade,
          ...extra,
          ...(kinds[i] ? { transition_in: { kind: kinds[i], duration: sec(12) } } : {}),
        }),
      );
    const tl = timeline([
      track(
        "blur_bg",
        0,
        clips(src.a, {
          fit: "cover",
          opacity: 0.72,
          effects: [{ type: "blur", params: { radius: 6 } }],
          transform: { scale: 1.2 },
        }),
      ),
      track("v1", 1, clips(src.b, { fit: "contain", transform: { scale: 0.6 } })),
    ]);
    await expectSameAsExport(
      "field4",
      tl,
      [84, 89, 90, 95, 194, 199, 200, 205, 294, 299, 300, 305, 360],
    );
  });
});

// A picture with transparency reaches a model laid on a background that keeps what can be seen of it visible
// (art-daddy/backlog#346), through every tool that shows a model a still, and a picture with none reaches it exactly as
// it always did. Judged by what is SENT, decoded by the shipped ffmpeg: the bytes a generate_image or generate_video
// request would carry (stopped before the paid call), the video a video_ask request would carry (answered here, never
// sent), and the pictures inspect_media and inspect_color attach for the agent. Nothing here reaches a vendor.
//
//   npx vitest run --config vitest.smoke.config.ts src/media/seenPicture.smoke.e2e.ts
//
// Needs src-tauri/binaries (ffmpeg).
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/ai", async (orig) => ({
  ...(await orig<typeof import("../api/ai")>()),
  callAiProxy: vi.fn(),
}));
// A generation hands its paid call to a background job; here the job runs it at once, and the call stops at the
// request the app would send.
vi.mock("../tools/genJobs", async (orig) => ({
  ...(await orig<typeof import("../tools/genJobs")>()),
  submitGeneration: vi.fn(async (spec: { run: (order: unknown) => Promise<unknown> }) => {
    await spec
      .run({ orderId: "0123456789abcdef0123456789abcdef", orderAccepted: () => undefined })
      .catch(() => undefined);
    return { media_refs: [] };
  }),
}));

import { callAiProxy } from "../api/ai";
import { meanColour } from "../test/pictureChecks";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { registerGenerationTools } from "../tools/generation";
import { inspectColorTool, inspectMediaTool } from "../tools/inspect";
import { ClientToolRegistry } from "../tools/registry";
import { joinPath } from "../tools/store";
import { registerVideoTools } from "../tools/video";
import { ensureTimeline } from "../timeline/engine";

type Rec = Record<string, unknown>;
type Sent = { b64?: string; clip?: Uint8Array; ext?: string };

const ROOT = joinPath(os.tmpdir(), `artdaddy-seen-${Date.now()}`);
const sent = vi.mocked(callAiProxy);

/** 400 x 200 pictures: a 100-pixel square at (50, 50), the rest of the picture clear. */
const ICON = "iw*0.15:ih*0.3:iw*0.175:ih*0.35"; // well inside the square
const CLEAR = "iw*0.4:ih*0.8:iw*0.55:ih*0.1"; // well inside the clear part

/** A 400 x 200 RGBA PNG: clear everywhere, stored as `under` (the colour a file keeps under its clear parts, which a
 *  picture with no background used to show), with a `square` of colour at its alpha. */
async function clearPicture(name: string, under: string, square: string): Promise<string> {
  const out = joinPath(ROOT, "src", name);
  await ff([
    ...["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${under}@0:s=400x200,format=rgba`],
    ...["-vf", `drawbox=x=50:y=50:w=100:h=100:c=${square}:t=fill:replace=1`, "-frames:v", "1"],
    out,
  ]);
  return out;
}

/** A 400 x 200 picture with no transparency, as `pix` (rgb24 or rgba with every pixel opaque), or a JPEG. */
async function opaquePicture(name: string, pix: string): Promise<string> {
  const out = joinPath(ROOT, "src", name);
  await ff([
    ...["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=400x200:d=1"],
    ...["-vf", `format=${pix}`, "-frames:v", "1", "-update", "1"],
    out,
  ]);
  return out;
}

/** What today's recipe makes of `src` for a model, run directly: the bytes an opaque picture must still be sent as. */
async function todaysRecipe(src: string, maxDim: number, qv: number): Promise<Buffer> {
  const out = joinPath(ROOT, `today-${src.split("/").pop()}-${maxDim}.jpg`);
  await ff([
    ...["-y", "-hide_banner", "-loglevel", "error", "-i", src],
    ...["-vf", `scale=${maxDim}:${maxDim}:force_original_aspect_ratio=decrease`],
    ...["-frames:v", "1", "-q:v", String(qv), out],
  ]);
  return fsp.readFile(out);
}

let seq = 0;
/** The mean lightness (Y, 0..255) of a region of what was sent. */
async function lightness(bytes: Uint8Array, ext: string, crop: string): Promise<number> {
  const at = joinPath(ROOT, `sent-${++seq}${ext}`);
  await fsp.writeFile(at, bytes);
  return (await meanColour(at, crop)).y;
}

async function project(name: string): Promise<{ ctx: ClientToolContext; reg: ClientToolRegistry }> {
  const dir = joinPath(ROOT, name);
  await nodeFs.mkdir(dir);
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  const reg = new ClientToolRegistry();
  registerGenerationTools(reg, () => ctx);
  registerVideoTools(reg, () => ctx);
  return { ctx, reg };
}

/** The media of the one request the app made through `route`. */
function mediaSent(route: string): Record<string, Sent> {
  const calls = sent.mock.calls.filter((c) => c[0] === route);
  expect(calls, `requests through ${route}`).toHaveLength(1);
  return (calls[0][1] as { media: Record<string, Sent> }).media;
}
const bytesOf = (m: Sent): Uint8Array => m.clip ?? Buffer.from(m.b64 ?? "", "base64");

let blackOnClear = "";
let whiteOnClear = "";
let halfShown = "";

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(joinPath(ROOT, "src"));
  // A black logo on nothing, kept over black: sent as a JPEG with no background, it was a black square.
  blackOnClear = await clearPicture("black-logo.png", "black", "black@1");
  // A white logo on nothing, kept over white: laid on white, it would vanish the same way.
  whiteOnClear = await clearPicture("white-logo.png", "white", "white@1");
  // A black square that half shows.
  halfShown = await clearPicture("half-shown.png", "black", "black@0.5");
}, 60_000);

beforeEach(() => {
  sent
    .mockReset()
    .mockResolvedValue({ result: { ok: false, error: "the test stops here" } } as never);
});

afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

describe("a picture with transparency reaches a model with what shows of it visible", () => {
  it("generate_image references: a dark logo on white, a light one on black, a half-shown one half-way, as JPEGs", async () => {
    const { ctx, reg } = await project("refs");
    const refs = [
      await libRef(ctx, blackOnClear, "image"),
      await libRef(ctx, whiteOnClear, "image"),
      await libRef(ctx, halfShown, "image"),
    ];
    await reg.run("generate_image", { prompt: "this logo on a mug", reference_images: refs });
    const media = mediaSent("generate_image");
    for (const key of ["ref0", "ref1", "ref2"]) {
      expect(media[key].ext, key).toBe(".jpg");
      expect([...bytesOf(media[key]).subarray(0, 3)], key).toEqual([0xff, 0xd8, 0xff]);
    }
    const [black, white, half] = [bytesOf(media.ref0), bytesOf(media.ref1), bytesOf(media.ref2)];
    expect(await lightness(black, ".jpg", ICON)).toBeLessThan(40);
    expect(await lightness(black, ".jpg", CLEAR)).toBeGreaterThan(235);
    expect(await lightness(white, ".jpg", ICON)).toBeGreaterThan(215);
    expect(await lightness(white, ".jpg", CLEAR)).toBeLessThan(20);
    expect(Math.abs((await lightness(half, ".jpg", ICON)) - 128)).toBeLessThan(16);
    expect(await lightness(half, ".jpg", CLEAR)).toBeGreaterThan(235);
  });

  it("generate_video's first frame: the logo on white", async () => {
    const { ctx, reg } = await project("frame");
    const ref = await libRef(ctx, blackOnClear, "image");
    await reg.run("generate_video", { prompt: "the logo turns", start_frame: ref });
    const frame = mediaSent("generate_video").start_frame;
    expect(frame.ext).toBe(".jpg");
    expect(await lightness(bytesOf(frame), ".jpg", ICON)).toBeLessThan(40);
    expect(await lightness(bytesOf(frame), ".jpg", CLEAR)).toBeGreaterThan(235);
  });

  it("video_ask and video_find_moment on the picture: every frame of the video sent shows the logo on white", async () => {
    const { ctx, reg } = await project("video");
    const ref = await libRef(ctx, blackOnClear, "image");
    for (const [tool, args] of [
      ["video_ask", { media_ref: ref, prompt: "what is on it?" }],
      ["video_find_moment", { media_ref: ref, query: "the logo" }],
    ] as const) {
      sent.mockClear();
      await reg.run(tool, args);
      const route = sent.mock.calls.map((c) => String(c[0]))[0];
      const video = bytesOf(Object.values(mediaSent(route))[0]);
      expect(await lightness(video, ".mp4", ICON), tool).toBeLessThan(45);
      expect(await lightness(video, ".mp4", CLEAR), tool).toBeGreaterThan(215);
    }
  });

  it("inspect_media and inspect_color: the pictures the agent is shown", async () => {
    const { ctx } = await project("looks");
    const ref = await libRef(ctx, whiteOnClear, "image");
    const look = (await inspectMediaTool({ media_ref: ref }, ctx)) as Rec;
    const color = (await inspectColorTool({ media_ref: ref }, ctx)) as Rec;
    for (const [what, r] of [
      ["inspect_media", look],
      ["inspect_color", color],
    ] as const) {
      expect(r.ok, `${what}: ${String(r.error)}`).toBe(true);
      const shown = (r._attachments as { path: string }[])[0].path;
      const bytes = await fsp.readFile(
        shown.startsWith(ctx.store.projectDir) ? shown : joinPath(ctx.store.projectDir, shown),
      );
      // A grid is drawn over inspect_media's look, so its regions are judged with room for its lines.
      expect(await lightness(bytes, ".jpg", ICON), what).toBeGreaterThan(190);
      expect(await lightness(bytes, ".jpg", CLEAR), what).toBeLessThan(50);
    }
  });
});

describe("a picture with no transparency reaches a model exactly as before", () => {
  it("generate_image references: byte for byte what today's recipe makes, with or without an alpha channel", async () => {
    const { ctx, reg } = await project("opaque");
    const srcs = [
      await opaquePicture("plain.png", "rgb24"),
      await opaquePicture("all-opaque-alpha.png", "rgba"),
      await opaquePicture("photo.jpg", "yuvj420p"),
    ];
    const refs = [];
    for (const src of srcs) refs.push(await libRef(ctx, src, "image"));
    await reg.run("generate_image", { prompt: "these", reference_images: refs });
    const media = mediaSent("generate_image");
    for (let i = 0; i < srcs.length; i++) {
      const want = await todaysRecipe(srcs[i], 2048, 3); // quality 90
      expect(Buffer.from(bytesOf(media[`ref${i}`])).equals(want), srcs[i]).toBe(true);
      expect(media[`ref${i}`].ext).toBe(".jpg");
    }
  });
});

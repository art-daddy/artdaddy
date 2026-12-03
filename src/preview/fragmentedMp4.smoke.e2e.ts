// Fragmented MP4, the finding of #104's review (art-daddy/backlog#294). The preview's reader takes a video's sample index
// from its moov, and stops reading the index once it holds any samples. A fragmented MP4 keeps its index in movie
// fragments through the file, so the reader indexed only the fragments in the first megabyte it read: the picture
// stopped there, or, where no fragment had been read when the moov was, the file failed as `no_index`. An approved
// original had no copy behind it. With files the shipped ffmpeg makes past that first megabyte, H.264 and HEVC:
//  1. the reader itself cannot index any of them whole: these files exercise the bug (and a reader that one day reads
//     every fragment will say so here, and the approval can follow it);
//  2. where the H.264 and HEVC checks both pass, as on a Mac, each one is copied, the copy holds every frame in one
//     unfragmented index, and the preview plays the copy; the same video unfragmented plays from its original;
//  3. a fragmented video approved under the previous rule (an m2 marker) is looked at again and gets its copy.
//   npx vitest run --config vitest.smoke.config.ts src/preview/fragmentedMp4.smoke.e2e.ts
import { existsSync, promises as fsp, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { recordMedia } from "../api/editorEvents";
import { processImportedMedia } from "./mediaProxy";
import { PreviewFailureError } from "./previewFailure";
import { proxyKey, proxyRel, webNoName, webOkName } from "./proxyPaths";
import { resolvePreviewUrl, setAssetAccessGrant, setAssetUrlConverter } from "./resolve";
import { VideoSource } from "./videoSource";
import { parseMp4 } from "./__rotationFixtures";
import { ensureTimeline } from "../timeline/engine";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { joinPath } from "../tools/store";

// A web view whose H.264 and HEVC checks both pass, as a Mac's do (macOS CI, 3 Dec): the kinds they prove would play
// from their originals.
const ANSWERS = { h264: true, hevc: true };
vi.mock("./nativeDecode", async (orig) => ({
  ...(await orig<typeof import("./nativeDecode")>()),
  decodeAnswers: async () => ANSWERS,
}));
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordMedia: vi.fn(),
}));

const MIB = 1 << 20;
const SECONDS = 6;
const ROOT = joinPath(os.tmpdir(), `artdaddy-frag-${Date.now()}`);
const at = (name: string) => joinPath(ROOT, name);

/** 6 s of moving, noisy pictures at 320x180 and 30 fps, a keyframe a second (so a fragment a second): about 2.7 MB of
 *  H.264, past the first megabyte the reader reads. */
const PICTURE = ["-f", "lavfi", "-i", `testsrc2=s=320x180:r=30:d=${SECONDS}`];
const NOISE = ["-vf", "noise=alls=12:allf=t"];
const H264 = [
  "-c:v",
  "libx264",
  "-preset",
  "ultrafast",
  "-crf",
  "22",
  "-pix_fmt",
  "yuv420p",
  "-g",
  "30",
];
const HEVC = [
  ...["-c:v", "libx265", "-preset", "ultrafast", "-crf", "14", "-x265-params", "log-level=error"],
  ...["-tag:v", "hvc1", "-pix_fmt", "yuv420p", "-g", "30"],
];
const FRAGMENTED = ["-movflags", "+empty_moov+frag_keyframe"];

interface Made {
  name: string;
  what: string;
  codec: "h264" | "hevc";
  fragmented: boolean;
}

/** The top-level boxes of a file, with where each starts. */
function topBoxes(file: string): Array<{ type: string; start: number; size: number }> {
  const bytes = readFileSync(file);
  const out: Array<{ type: string; start: number; size: number }> = [];
  for (let pos = 0; pos + 8 <= bytes.length;) {
    let size = bytes.readUInt32BE(pos);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    if (size === 1) size = Number(bytes.readBigUInt64BE(pos + 8));
    if (size === 0) size = bytes.length - pos;
    out.push({ type, start: pos, size });
    pos += size;
  }
  return out;
}

const FILES: Made[] = [
  {
    name: "h264_frag.mp4",
    what: "H.264, -movflags +empty_moov+frag_keyframe, fragments past the first megabyte",
    codec: "h264",
    fragmented: true,
  },
  {
    name: "hevc_frag.mp4",
    what: "HEVC Main in hvc1, -movflags +empty_moov+frag_keyframe, fragments past the first megabyte",
    codec: "hevc",
    fragmented: true,
  },
  {
    name: "h264_frag_moov.mp4",
    what: "H.264, -movflags frag_keyframe: the first fragment's samples in the moov, the rest in fragments",
    codec: "h264",
    fragmented: true,
  },
  {
    name: "h264_frag_late.mp4",
    what: "H.264, -movflags +empty_moov+frag_keyframe, its first fragment late: past the moov that ends at the edge of the reader's second megabyte",
    codec: "h264",
    fragmented: true,
  },
  {
    name: "h264_faststart.mp4",
    what: "the same H.264 unfragmented, -movflags +faststart",
    codec: "h264",
    fragmented: false,
  },
  {
    name: "hevc_tail.mp4",
    what: "the same HEVC unfragmented, its moov after the media",
    codec: "hevc",
    fragmented: false,
  },
];

/** A metadata file whose comment is `length` characters: ffmpeg writes it into the moov, which grows by as much. */
function bigComment(length: number): string {
  const file = at(`comment_${length}.ffmeta`);
  writeFileSync(file, `;FFMETADATA1\ncomment=${"x".repeat(length)}\n`);
  return file;
}

/** The late file: a moov ending 100 bytes before the reader's second megabyte ends, so its first fragment lies across
 *  that edge. Its comment is sized from a first try, as ffmpeg's moov around it has its own size. */
async function makeLate(): Promise<void> {
  const make = async (length: number) => {
    await ff([
      ...["-y", "-v", "error", ...PICTURE, "-f", "ffmetadata", "-i", bigComment(length)],
      ...[
        "-map",
        "0:v",
        "-map_metadata",
        "1",
        ...NOISE,
        ...H264,
        ...FRAGMENTED,
        at("h264_frag_late.mp4"),
      ],
    ]);
    const moov = topBoxes(at("h264_frag_late.mp4")).find((b) => b.type === "moov")!;
    return moov.start + moov.size;
  };
  const tried = 2_000_000;
  const end = await make(tried);
  await make(tried + (2 * MIB - 100 - end));
}

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
  const make = (out: string, ...args: string[][]) =>
    ff(["-y", "-v", "error", ...PICTURE, ...NOISE, ...args.flat(), at(out)]);
  await make("h264_frag.mp4", H264, FRAGMENTED);
  await make("hevc_frag.mp4", HEVC, FRAGMENTED);
  await make("h264_frag_moov.mp4", H264, ["-movflags", "frag_keyframe"]);
  await make("h264_faststart.mp4", H264, ["-movflags", "+faststart"]);
  await make("hevc_tail.mp4", HEVC);
  await makeLate();
  setAssetAccessGrant(async () => {});
  setAssetUrlConverter((file) => `asset://${file}`);
}, 300_000);

afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** How many frames ffmpeg decodes from `file`, and how long it lasts. */
async function framesOf(file: string): Promise<{ frames: number; seconds: number }> {
  const r = await nodeRunner.run("ffprobe", [
    ...["-v", "error", "-count_frames", "-select_streams", "v:0"],
    ...["-show_entries", "stream=nb_read_frames:format=duration", "-of", "json", file],
  ]);
  const json = JSON.parse(r.stdout) as {
    streams: Array<{ nb_read_frames: string }>;
    format: { duration: string };
  };
  return { frames: Number(json.streams[0].nb_read_frames), seconds: Number(json.format.duration) };
}

/** What the preview's reader makes of `file`: where its picture ends, or why it failed. */
async function readerOf(file: string): Promise<{ end: number } | { failed: string }> {
  const data = readFileSync(file);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
    const start = Number(range[1]);
    const end = Math.min(Number(range[2]) + 1, data.length);
    return new Response(new Uint8Array(data.subarray(start, end)), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end - 1}/${data.length}` },
    });
  });
  const source = new VideoSource("video.mp4");
  try {
    await source.whenReady();
    return { end: source.end };
  } catch (error) {
    return { failed: error instanceof PreviewFailureError ? error.reason : String(error) };
  } finally {
    source.close();
    vi.unstubAllGlobals();
  }
}

let projects = 0;
async function project(): Promise<ClientToolContext> {
  const dir = joinPath(ROOT, `project${projects++}`);
  await nodeFs.mkdir(dir);
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  return ctx;
}

describe("the files are what they say", () => {
  it.each(FILES.map((f) => [f.what, f] as const))("%s", async (_what, made) => {
    const boxes = topBoxes(at(made.name));
    const moofs = boxes.filter((b) => b.type === "moof");
    const { info } = parseMp4(readFileSync(at(made.name)));
    expect(info.isFragmented, "mp4box reads it otherwise").toBe(made.fragmented);
    expect(info.videoTracks[0].codec.slice(0, 4)).toBe(made.codec === "h264" ? "avc1" : "hvc1");
    if (!made.fragmented) return expect(moofs).toEqual([]);
    // Past the first megabyte the reader reads: there are fragments it never reaches.
    expect(
      moofs.some((m) => m.start > MIB),
      "no fragment past the first megabyte",
    ).toBe(true);
    if (made.name === "h264_frag_late.mp4") {
      expect(moofs[0].start, "its first fragment is not late").toBeGreaterThan(MIB);
      expect(moofs[0].start).toBeLessThanOrEqual(2 * MIB);
      expect(
        moofs[0].start + moofs[0].size,
        "its first fragment does not cross the edge",
      ).toBeGreaterThan(2 * MIB);
    }
  });
});

describe("1. the preview's reader cannot index a fragmented file whole", () => {
  it.each(FILES.map((f) => [f.what, f] as const))("%s", async (_what, made) => {
    const { seconds } = await framesOf(at(made.name));
    const read = await readerOf(at(made.name));
    if (!made.fragmented) {
      expect(read).toEqual({ end: expect.closeTo(seconds, 1) });
      return;
    }
    // Its picture ends early, or nothing shows at all.
    if ("end" in read) expect(read.end).toBeLessThan(seconds - 0.5);
    else expect(read.failed).toBe("no_index");
    if (made.name === "h264_frag_late.mp4") expect(read).toEqual({ failed: "no_index" });
  });
});

describe("2. where both checks pass, a fragmented video plays from a whole copy; unfragmented, from its original", () => {
  it.each(FILES.map((f) => [f.what, f] as const))("%s", async (_what, made) => {
    const ctx = await project();
    const ref = await libRef(ctx, at(made.name), "video");
    const abs = (await ctx.store.resolveRef(ref))!;
    vi.mocked(recordMedia).mockClear();
    await processImportedMedia(ctx.store, ctx.runner, abs);
    const marked = (name: string) => existsSync(ctx.store.artifactPath(`proxies/${name}`));
    const copy = joinPath(ctx.store.projectDir, proxyRel(abs));
    const url = await resolvePreviewUrl(ctx.store, ref);
    expect(vi.mocked(recordMedia).mock.calls.map(([facts]) => facts)).toMatchObject([
      { codec: made.codec, proxy: made.fragmented ? "built" : "none" },
    ]);
    if (!made.fragmented) {
      expect(marked(webOkName(abs, ANSWERS)), "not approved").toBe(true);
      expect(existsSync(copy), "a copy was made").toBe(false);
      expect(url).toBe(`asset://${abs}`);
      return;
    }
    expect(marked(webOkName(abs, ANSWERS)), "approved").toBe(false);
    expect(marked(webNoName(abs, ANSWERS)), "no copy decided").toBe(true);
    expect(existsSync(copy), "no copy was made").toBe(true);
    expect(url, "the preview does not play the copy").toBe(`asset://${copy}`);
    // The copy holds every frame of the original, in one index the reader reads whole.
    const original = await framesOf(at(made.name));
    expect(await framesOf(copy)).toEqual({
      frames: original.frames,
      seconds: expect.closeTo(original.seconds, 1),
    });
    expect(parseMp4(readFileSync(copy)).info.isFragmented).toBe(false);
    expect(await readerOf(copy)).toEqual({ end: expect.closeTo(original.seconds, 1) });
  });
});

// m2 markers could approve a fragmented file: #101 (in staging) named them with the H.264 answer alone, earlier heads of
// #104 with both answers. Under the rule that copies fragmented files they approve nothing.
describe("3. a fragmented video approved under the previous rule is looked at again and gets its copy", () => {
  it.each([
    ["#101 in staging", "h264-1"],
    ["an earlier head of #104", "h264-1.hevc-1"],
  ])("approved by %s", async (_name, answers) => {
    const ctx = await project();
    const ref = await libRef(ctx, at("h264_frag.mp4"), "video");
    const abs = (await ctx.store.resolveRef(ref))!;
    const old = await ctx.store.prepareArtifact(`proxies/${proxyKey(abs)}.r4.m2.${answers}.webok`);
    await ctx.store.writeText(old, "");
    await processImportedMedia(ctx.store, ctx.runner, abs);
    const copy = joinPath(ctx.store.projectDir, proxyRel(abs));
    expect(existsSync(copy), "no copy was made").toBe(true);
    expect(existsSync(ctx.store.artifactPath(`proxies/${webNoName(abs, ANSWERS)}`))).toBe(true);
    expect(await resolvePreviewUrl(ctx.store, ref)).toBe(`asset://${copy}`);
  });
});

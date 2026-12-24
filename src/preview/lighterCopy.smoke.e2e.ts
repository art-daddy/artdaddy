// Lighter copies (lighterCopy.ts) as the ffmpeg that ships makes them, of files it made too. The unit tests play ffmpeg,
// and cannot tell a copy that shows its original's every moment from one that is a frame out. Here each frame is one flat
// grey, 13 levels from the next, so a frame of the copy says which one of the original's it is.
//   npx vitest run --config vitest.smoke.config.ts src/preview/lighterCopy.smoke.e2e.ts
import { existsSync, promises as fsp, readdirSync, readFileSync } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
import { joinPath } from "../tools/store";
import { parseMp4 } from "./__rotationFixtures";
import { finishedLighterCopy } from "./lighterCopy";
import { makeLighterCopy } from "./lighterMaker";
import { processImportedMedia } from "./mediaProxy";
import { webOkName } from "./proxyPaths";
import { VideoSource } from "./videoSource";

const ANSWERS = { h264: true, hevc: true };
vi.mock("./nativeDecode", async (orig) => ({
  ...(await orig<typeof import("./nativeDecode")>()),
  decodeAnswers: async () => ANSWERS,
}));
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordMedia: vi.fn(),
}));

const ROOT = joinPath(os.tmpdir(), `artdaddy-lighter-${Date.now()}`);
const at = (name: string) => joinPath(ROOT, name);
const COPIES = at("lighter/copies");
/** However full this PC's disk is. */
const roomy = { signal: new AbortController().signal, freeBytes: async () => null };

const FILES = [
  { what: "4K", name: "wide.mp4", shown: [3840, 2160], light: [1280, 720] },
  {
    what: "a portrait video that lies on its side in its file, with sound that is longer",
    name: "portrait.mp4",
    shown: [1440, 2560],
    light: [720, 1280],
  },
  {
    what: "frames that come unevenly",
    name: "uneven.mp4",
    shown: [2560, 1440],
    light: [1280, 720],
  },
  {
    what: "29.97 frames a second, a .mov",
    name: "ntsc.mov",
    shown: [2560, 1440],
    light: [1280, 720],
  },
];

interface Greys {
  seconds?: number;
  rate?: string;
  /** More filters, after the greys. */
  then?: string;
  sound?: boolean;
  timing?: string[];
}

/** A video of flat greys, made small and enlarged, its frames stored in another order than they are shown in. */
const greys = (
  name: string,
  size: string,
  { seconds = 2, rate = "30", then = "", sound = false, timing = [] }: Greys = {},
) =>
  ff([
    ...["-y", "-v", "error", "-f", "lavfi", "-i", `color=gray:s=32x18:r=${rate}:d=${seconds}`],
    ...(sound ? ["-f", "lavfi", "-i", "sine=frequency=440:duration=2.6", "-c:a", "aac"] : []),
    "-vf",
    `geq=lum='20+13*mod(N,16)':cb=128:cr=128,scale=${size}:flags=neighbor,format=yuv420p${then}`,
    ...["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-x264-params", "b-adapt=0"],
    ...["-g", "60", ...timing, at(name)],
  ]);

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
  nodeFs.lighterDir = async () => at("lighter");
  await greys("wide.mp4", "3840:2160");
  await greys("flat.mp4", "2560:1440", { sound: true });
  await greys("uneven.mp4", "2560:1440", {
    then: ",select='lt(n,20)+not(mod(n,7))+eq(n,41)'",
    timing: ["-fps_mode", "vfr", "-enc_time_base", "1:90000"],
  });
  await greys("ntsc.mov", "2560:1440", { rate: "30000/1001" });
  await greys("long.mp4", "3840:2160", { seconds: 20 });
  const flat = ["-i", at("flat.mp4"), "-c", "copy"];
  await ff(["-y", "-v", "error", "-display_rotation:v:0", "90", ...flat, at("portrait.mp4")]);
  await ff(["-y", "-v", "error", "-ss", "0.7", ...flat, at("trimmed.mp4")]);
}, 300_000);

afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

let projects = 0;
/** `name` in a project of its own, looked at by the app as any imported video is, and played from its original. */
async function imported(name: string) {
  const dir = at(`project${projects++}`);
  await nodeFs.mkdir(dir);
  const { store, runner } = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(store);
  const ref = await libRef({ store, runner }, at(name), "video");
  const abs = (await store.resolveRef(ref))!;
  await processImportedMedia(store, runner, abs);
  expect(
    existsSync(store.artifactPath(`proxies/${webOkName(abs, ANSWERS)}`)),
    "the preview does not play this original itself",
  ).toBe(true);
  return { store, runner, ref, identity: (await store.fileIdentity(abs))! };
}

/** The frames of a video as the preview's reader has them: the moment each is shown at, and the most frames between two
 *  whole pictures. */
function framesOf(file: string): { moments: number[]; longestRun: number } {
  const { mp4, info } = parseMp4(readFileSync(file));
  const samples = [...mp4.getTrackById(info.videoTracks[0].id).samples];
  samples.sort((a, b) => a.cts - b.cts);
  const whole = samples.flatMap((s, i) => (s.is_sync ? [i] : []));
  return {
    moments: samples.map((s) => (s.cts - samples[0].cts) / s.timescale),
    longestRun: Math.max(...whole.map((i, n) => (whole[n + 1] ?? samples.length) - i)),
  };
}

/** Where the picture of `file` ends, for the preview's reader. */
async function endOf(file: string): Promise<number> {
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
    return source.end;
  } finally {
    source.close();
    vi.unstubAllGlobals();
  }
}

/** The grey of each frame ffmpeg reads from `file`, in the order shown. */
async function greysOf(file: string): Promise<number[]> {
  const read = "scale=32:32,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-";
  const { code, stdout, stderr } = await nodeRunner.run("ffmpeg", [
    ...["-v", "error", "-i", file, "-an", "-vf", read, "-f", "null", "-"],
  ]);
  expect(code, stderr).toBe(0);
  return [...stdout.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
}

async function streamsOf(file: string): Promise<unknown> {
  const { stdout } = await nodeRunner.run("ffprobe", [
    ...["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", file],
  ]);
  return (JSON.parse(stdout) as { streams: unknown }).streams;
}

const inFolder = (): string[] => (existsSync(COPIES) ? readdirSync(COPIES).sort() : []);

describe("a lighter copy shows what its original shows, at every moment of it", () => {
  it.each(FILES.map((f) => [f.what, f] as const))("%s", async (_what, { name, shown, light }) => {
    const { store, runner, ref, identity } = await imported(name);
    const made = await makeLighterCopy(store, runner, ref, roomy);
    expect(made.outcome).toBe("made");
    const copy = (await finishedLighterCopy(store, identity))!;
    expect(copy.record).toEqual({ w: shown[0], h: shown[1], bytes: made.bytes });
    expect(await streamsOf(copy.path)).toEqual([
      { codec_type: "video", width: light[0], height: light[1] },
    ]);

    const original = framesOf(at(name));
    const { moments, longestRun } = framesOf(copy.path);
    expect(moments).toEqual(original.moments.map((s) => expect.closeTo(s, 3)));
    expect(longestRun).toBeLessThanOrEqual(15);
    expect(await endOf(copy.path)).toBeCloseTo(await endOf(at(name)), 3);

    const wanted = await greysOf(at(name));
    expect(wanted).toHaveLength(original.moments.length);
    const off = (await greysOf(copy.path)).map((grey, i) => Math.abs(grey - wanted[i]));
    expect(off).toHaveLength(wanted.length);
    expect(Math.max(...off), "another frame than the original's").toBeLessThan(5);

    expect((await makeLighterCopy(store, runner, ref, roomy)).outcome).toBe("there");
  });
});

describe("no copy is left where one would be wrong", () => {
  // The preview shows the trimmed frames and ffmpeg leaves them out, so its copy would be 0.7 s ahead of the original.
  it("a video trimmed by its edit list gets none, and is not tried twice", async () => {
    const { store, runner, ref, identity } = await imported("trimmed.mp4");
    const held = framesOf(at("trimmed.mp4")).moments.length;
    expect((await greysOf(at("trimmed.mp4"))).length, "it is not trimmed").toBeLessThan(held - 5);
    const videos = inFolder().filter((file) => file.endsWith(".mp4"));

    expect((await makeLighterCopy(store, runner, ref, roomy)).outcome).toBe("not-needed");
    expect(await finishedLighterCopy(store, identity)).toBeNull();
    expect(inFolder().filter((file) => file.endsWith(".mp4"))).toEqual(videos);

    const run = vi.fn(runner.run);
    expect((await makeLighterCopy(store, { run }, ref, roomy)).outcome).toBe("not-needed");
    expect(run).not.toHaveBeenCalled();
  });

  it("one stopped half way leaves nothing, and can be made afterwards", async () => {
    const { store, runner, ref } = await imported("long.mp4");
    const before = inFolder();
    const stop = new AbortController();
    const going = makeLighterCopy(store, runner, ref, { ...roomy, signal: stop.signal });
    await vi.waitFor(() => expect(inFolder()).not.toEqual(before), { timeout: 60_000 });
    stop.abort();
    expect((await going).outcome).toBe("stopped");
    expect(inFolder()).toEqual(before);
    expect((await makeLighterCopy(store, runner, ref, roomy)).outcome).toBe("made");
  });
});

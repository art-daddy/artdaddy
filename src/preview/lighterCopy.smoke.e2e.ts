// Lighter copies (lighterCopy.ts) as the ffmpeg that ships makes them, of files it made too. The unit tests play ffmpeg,
// and cannot tell a copy that shows its original's every moment from one that is a frame out. Here each frame is one flat
// grey, 13 levels from the next, so a frame of the copy says which one of the original's it is; and where a picture could
// be turned, its four corners differ.
//   npx vitest run --config vitest.smoke.config.ts src/preview/lighterCopy.smoke.e2e.ts
import { existsSync, promises as fsp, readdirSync, readFileSync } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { withCleanAperture } from "../test/mp4Boxes";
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
import type { CommandRunner } from "../tools/command";
import { joinPath } from "../tools/store";
import { classify, CORNERS, PALETTE, parseMp4 } from "./__rotationFixtures";
import { finishedLighterCopy } from "./lighterCopy";
import { makeLighterCopy } from "./lighterMaker";
import { processImportedMedia } from "./mediaProxy";
import { displaySize, mp4Orientation, textureUv, UPRIGHT } from "./orientation";
import { webOkName } from "./proxyPaths";
import { type PictureClock, VideoSource } from "./videoSource";

const ANSWERS = { h264: true, hevc: true };
vi.mock("./nativeDecode", async (orig) => ({
  ...(await orig<typeof import("./nativeDecode")>()),
  decodeAnswers: async () => ANSWERS,
}));
vi.mock("../api/editorEvents", async (orig) => ({
  ...(await orig<typeof import("../api/editorEvents")>()),
  recordMedia: vi.fn(),
}));
// All but one of the files here are small, so that this file is quick: they are taken for 4K.
vi.mock("./lighterCopy", async (orig) => {
  const real = await orig<typeof import("./lighterCopy")>();
  return {
    ...real,
    wantsLighterCopy: (video: Record<string, unknown>) =>
      real.wantsLighterCopy({ ...video, width: 3840, height: 2160 }),
  };
});

const ROOT = joinPath(os.tmpdir(), `artdaddy-lighter-${Date.now()}`);
const at = (name: string) => joinPath(ROOT, name);
const COPIES = at("lighter/copies");
/** However full this PC's disk is. */
const roomy = { signal: new AbortController().signal, freeBytes: async () => 1e15 };

interface Greys {
  seconds?: number;
  rate?: string;
  /** More filters, after the greys. */
  then?: string;
  timing?: string[];
}

/** A video of flat greys, its frames stored in another order than they are shown in. */
const greys = (
  name: string,
  size: string,
  { seconds = 2, rate = "30", then = "", timing = [] }: Greys = {},
) =>
  ff([
    ...["-y", "-v", "error", "-f", "lavfi", "-i", `color=gray:s=32x18:r=${rate}:d=${seconds}`],
    "-vf",
    `geq=lum='20+13*mod(N,16)':cb=128:cr=128,scale=${size}:flags=neighbor,format=yuv420p${then}`,
    ...["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-x264-params", "b-adapt=0"],
    ...["-g", "60", ...timing, at(name)],
  ]);

/** `from` written again as `to` without being encoded again, with these words before its name. */
const again = (from: string, to: string, ...before: string[]) =>
  ff(["-y", "-v", "error", ...before, "-i", at(from), "-c", "copy", at(to)]);

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
  nodeFs.lighterDir = async () => at("lighter");
  await greys("plain.mp4", "320:180");
}, 60_000);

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
  return { store, runner, ref, version: (await store.fileVersion(abs))! };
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

/** Where the picture of `file` ends, for the preview's reader, which counts a copy by the `clock` of its original. */
async function endOf(file: string, clock?: PictureClock): Promise<number> {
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
  const source = new VideoSource("video.mp4", undefined, undefined, clock);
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

/** How many pixels ffmpeg makes the first frame of `file`. */
async function pixelsOf(file: string): Promise<number> {
  const out = at("first.gray");
  await ff([
    ...["-y", "-v", "error", "-i", file, "-frames:v", "1"],
    ...["-f", "rawvideo", "-pix_fmt", "gray", out],
  ]);
  return readFileSync(out).length;
}

async function streamsOf(file: string): Promise<unknown> {
  const { stdout } = await nodeRunner.run("ffprobe", [
    ...["-v", "error", "-show_entries", "stream=codec_type,width,height", "-of", "json", file],
  ]);
  return (JSON.parse(stdout) as { streams: unknown }).streams;
}

/** The colours of the four corners of `file` as the preview shows it, and the size it shows it at. */
async function shownCorners(file: string): Promise<{ size: number[]; corners: string[] }> {
  const { mp4, info } = parseMp4(readFileSync(file));
  const [track] = info.videoTracks;
  const { width: w, height: h } = track.video;
  const out = at("stored.rgb");
  await ff([
    ...["-y", "-v", "error", "-noautorotate", "-i", file, "-frames:v", "1"],
    ...["-f", "rawvideo", "-pix_fmt", "rgb24", out],
  ]);
  const stored = readFileSync(out);
  expect(stored).toHaveLength(w * h * 3);
  const turn = mp4Orientation(mp4, track);
  const size = displaySize({ w, h }, turn);
  const corners = CORNERS.map(([across, down]) => {
    const [u, v] = textureUv(turn, across, down);
    const i = (Math.floor(v * h) * w + Math.floor(u * w)) * 3;
    return classify(stored.subarray(i, i + 3));
  });
  return { size: [size.w, size.h], corners };
}

const inFolder = (): string[] => (existsSync(COPIES) ? readdirSync(COPIES).sort() : []);
const videos = (): string[] => inFolder().filter((file) => file.endsWith(".mp4"));

/** A copy is made of `name`, `shown` at that size, and shows at every moment what `name` shows then. */
async function copied(name: string, shown: number[], light: number[]): Promise<string> {
  const { store, runner, ref, version } = await imported(name);
  const made = await makeLighterCopy(store, runner, ref, roomy);
  expect(made.outcome).toBe("made");
  const copy = (await finishedLighterCopy(store, version))!;
  expect(copy.record).toMatchObject({ w: shown[0], h: shown[1], bytes: made.bytes });
  expect(await streamsOf(copy.path)).toEqual([
    { codec_type: "video", width: light[0], height: light[1] },
  ]);

  const original = framesOf(at(name));
  const { moments, longestRun } = framesOf(copy.path);
  expect(moments).toEqual(original.moments.map((s) => expect.closeTo(s, 6)));
  expect(longestRun).toBeLessThanOrEqual(15);
  expect(await endOf(copy.path, copy.record.clock)).toBe(await endOf(at(name)));

  expect((await makeLighterCopy(store, runner, ref, roomy)).outcome).toBe("there");
  return copy.path;
}

describe("a lighter copy shows what its original shows, at every moment of it", () => {
  it.each<[string, string, () => Promise<void>]>([
    ["stored in another order than shown", "plain.mp4", async () => undefined],
    [
      "that come unevenly",
      "uneven.mp4",
      () =>
        greys("uneven.mp4", "320:180", {
          then: ",select='lt(n,20)+not(mod(n,7))+eq(n,41)'",
          timing: ["-fps_mode", "vfr", "-enc_time_base", "1:90000"],
        }),
    ],
    [
      "at 29.97 a second, in a .mov",
      "ntsc.mov",
      () => greys("ntsc.mov", "320:180", { rate: "30000/1001" }),
    ],
    [
      "at 23.976 a second, the first of them two frames after the file begins",
      "film.mp4",
      () => greys("film.mp4", "320:180", { rate: "24000/1001", timing: ["-use_editlist", "0"] }),
    ],
    [
      "at 23.976 a second, that begin after the sound",
      "late.mp4",
      async () => {
        await greys("film2.mp4", "320:180", { rate: "24000/1001" });
        await ff([
          ...["-y", "-v", "error", "-itsoffset", "0.25", "-i", at("film2.mp4")],
          ...["-f", "lavfi", "-i", "sine=frequency=440:duration=2.6"],
          ...["-c:v", "copy", "-c:a", "aac", at("late.mp4")],
        ]);
      },
    ],
  ])("small, with frames %s", async (_, name, make) => {
    await make();
    const wanted = await greysOf(at(name));
    expect(wanted).toHaveLength(framesOf(at(name)).moments.length);
    const copy = await copied(name, [320, 180], [320, 180]);
    const off = (await greysOf(copy)).map((grey, i) => Math.abs(grey - wanted[i]));
    expect(off).toHaveLength(wanted.length);
    expect(Math.max(...off), "another frame than the original's").toBeLessThan(5);
  });

  it.each([
    ["on its side", ["-display_rotation:v:0", "90"], [180, 320]],
    ["upside down", ["-display_rotation:v:0", "180"], [320, 180]],
    [
      "on its other side, in a mirror",
      ["-display_rotation:v:0", "270", "-display_hflip:v:0"],
      [180, 320],
    ],
  ])(
    "small, a picture that lies %s in its file, each corner in its place",
    async (what, turn, shown) => {
      const name = `corners ${what}.mp4`;
      const quarter = (colour: keyof typeof PALETTE) => [
        ...["-f", "lavfi", "-i", `color=c=${PALETTE[colour].hex}:s=160x90:r=30:d=1`],
      ];
      await ff([
        ...["-y", "-v", "error", ...quarter("red"), ...quarter("green"), ...quarter("blue")],
        ...[...quarter("white"), "-filter_complex", "[0][1]hstack[t];[2][3]hstack[b];[t][b]vstack"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", at("corners.mp4")],
      ]);
      await again("corners.mp4", name, ...turn);
      const original = await shownCorners(at(name));
      expect(original.size).toEqual(shown);
      expect(original.corners, "it is not turned").not.toEqual(["red", "green", "blue", "white"]);

      const copy = await copied(name, shown, shown);
      expect(await shownCorners(copy)).toEqual(original);
      const { mp4, info } = parseMp4(readFileSync(copy));
      expect(mp4Orientation(mp4, info.videoTracks[0])).toEqual(UPRIGHT);
    },
  );

  it("4K, at 720 on its shorter side", async () => {
    await greys("wide.mp4", "3840:2160", { seconds: 0.5 });
    await copied("wide.mp4", [3840, 2160], [1280, 720]);
  });
});

describe("no copy is left where one would be wrong (small)", () => {
  // What the preview shows of these is not what ffmpeg makes of them: it leaves out the frames before an edit list's
  // first, so its copy would run ahead of the original, turns a picture by any angle, and cuts off its edges.
  it.each<[string, string, (name: string) => Promise<unknown>, number, number]>([
    [
      "whose edit list hides its first two frames",
      "trimmed.mp4",
      (name) => again("plain.mp4", name, "-ss", "0.05"),
      2,
      320 * 180,
    ],
    [
      "that is turned by 45 degrees",
      "askew.mp4",
      (name) => again("plain.mp4", name, "-display_rotation:v:0", "45"),
      0,
      320 * 180,
    ],
    [
      "of which only the middle is meant to be seen",
      "framed.mp4",
      (name) => fsp.writeFile(at(name), withCleanAperture(readFileSync(at("plain.mp4")), 256, 144)),
      0,
      256 * 144,
    ],
  ])("a video %s gets none, and is not tried twice", async (_, name, write, hidden, pixels) => {
    await write(name);
    const held = framesOf(at(name)).moments.length;
    expect(await greysOf(at(name)), "ffmpeg shows other frames of it").toHaveLength(held - hidden);
    expect(await pixelsOf(at(name)), "ffmpeg shows another part of it").toBe(pixels);
    const { store, runner, ref, version } = await imported(name);
    const before = videos();
    const run = vi.fn(runner.run);
    const encodes = (): number => run.mock.calls.filter(([program]) => program === "ffmpeg").length;

    expect((await makeLighterCopy(store, { run }, ref, roomy)).outcome).toBe("not-needed");
    expect(await finishedLighterCopy(store, version)).toBeNull();
    expect([encodes(), videos()]).toEqual([0, before]);
    run.mockClear();
    expect((await makeLighterCopy(store, { run }, ref, roomy)).outcome).toBe("not-needed");
    expect(run).not.toHaveBeenCalled();
  });

  /** ffmpeg, given these words in place of `word` and what follows it. */
  const ffmpegWith = (word: string, ...words: string[]): CommandRunner => ({
    run: (program, args, ...rest) => {
      const i = program === "ffmpeg" ? args.indexOf(word) : -1;
      const given = i < 0 ? args : [...args.slice(0, i), ...words, ...args.slice(i + 2)];
      return nodeRunner.run(program, given, ...rest);
    },
  });

  it("one that ffmpeg ended early, at the most it may take, is not taken for whole", async () => {
    // Noise, whose copy is large: ffmpeg looks at what has reached the disk, 32 KB at a time.
    await greys("noisy.mp4", "320:180", { seconds: 1, then: ",noise=alls=60:allf=t" });
    const { store, ref, version } = await imported("noisy.mp4");
    const before = videos();
    const tight = ffmpegWith("-fs", "-fs", "100000");
    let written = NaN;
    const run: CommandRunner["run"] = async (program, args, ...rest) => {
      const result = await tight.run(program, args, ...rest);
      if (program === "ffmpeg") written = framesOf(args.at(-1)!).moments.length;
      return result;
    };
    expect((await makeLighterCopy(store, { run }, ref, roomy)).outcome).toBe("not-needed");
    expect(written, "ffmpeg did not end early").toBeLessThan(30);
    expect(await finishedLighterCopy(store, version)).toBeNull();
    expect(videos()).toEqual(before);
  });

  it("one stopped half way leaves nothing, and can be made afterwards", async () => {
    await greys("stopped.mp4", "320:180", { seconds: 4 });
    const { store, runner, ref } = await imported("stopped.mp4");
    const before = inFolder();
    const stop = new AbortController();
    // Read no faster than it plays, so that it can be caught half way.
    const slow = ffmpegWith("-i", "-re", "-i", at("stopped.mp4"));
    const going = makeLighterCopy(store, slow, ref, { ...roomy, signal: stop.signal });
    await vi.waitFor(() => expect(inFolder()).not.toEqual(before), { timeout: 20_000 });
    stop.abort();
    expect((await going).outcome).toBe("stopped");
    expect(inFolder()).toEqual(before);
    expect((await makeLighterCopy(store, runner, ref, roomy)).outcome).toBe("made");
  });
});

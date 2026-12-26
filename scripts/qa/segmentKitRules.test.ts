// The measuring kit's rules (segmentKitRules.ts, art-daddy/backlog#603) held against the commands the app really builds, and
// against runs that are wrong in one way each. What needs a chip and ffmpeg is the kit itself (`--trial`).
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { asIfMeasured } from "../../src/test/asIfMeasured";
import { PICTURE_RULE } from "../../src/test/pictureRule";
import { DECODED_FRAME_FIELD, parseFrameProbe } from "../../src/timeline/decodedFrames";
import { frameFactsOf } from "../../src/timeline/decoderBudget";
import { chipVideoArgs, SIZE_CLASS_LIMITS } from "../../src/timeline/exportEncoder";
import { SEGMENT_MIN_FPS } from "../../src/timeline/exportSegments";
import { toSecondsView } from "../../src/timeline/frames";
import { KEYFRAME_GRIDS } from "../../src/timeline/keyframeGrid";
import { buildRenderCommand, type RenderPlan } from "../../src/timeline/render";
import * as rules from "./segmentKitRules";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const SOURCES = [0, 1, 2, 3].map((which) => `C:/films/source${which}.mp4`);
/** The intervals the plans here are built with: AMD's own, and what the other two are expected to say. */
const INTERVALS = { nvidia: 250, intel: 256, amd: KEYFRAME_GRIDS.get("h264_amf")!.interval! };
const EDITS = rules.KIT_EDITS.flatMap((name) => [false, true].map((trial) => ({ name, trial, spec: rules.editSpec(name, trial) })));

const undos: Array<() => void> = [];
afterEach(() => {
  for (const undo of undos.splice(0)) undo();
});

/** The kit's edit as the app plans it once the maker is let in, or whole. */
function planOf(maker: rules.KitMaker, spec: rules.EditSpec, whole: boolean): RenderPlan {
  if (maker !== "amd") undos.push(asIfMeasured(maker, INTERVALS[maker]));
  const seen = parseFrameProbe(
    JSON.stringify({
      streams: [
        {
          ...{ width: spec.width, height: spec.height, pix_fmt: "yuv420p", color_range: "tv", chroma_location: "left" },
          ...{ color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709" },
        },
      ],
    }),
  );
  const timeline = rules.editTimeline(spec, SOURCES, "C:/films/music.wav") as Any;
  for (const clip of timeline.tracks[0].clips) clip[DECODED_FRAME_FIELD] = seen;
  const colour = new Map(SOURCES.map((path) => [path, frameFactsOf(seen)!]));
  return buildRenderCommand(toSecondsView(timeline), "film.partial", {
    ...{ engine: "auto", mode: "fast", chip: maker, quality: "medium" },
    lean: { zoom: true, fades: true, dip: true, stills: true, grade: true, decoders: true, colour },
    branding: { watermark: "/brand/mark.png", endcard: "/brand/card.mp4", endcardDuration: 2 },
    ...(whole ? { segments: false } : {}),
  } as Any);
}
const segmentsOf = (plan: RenderPlan): string[][] =>
  plan.steps!.filter(({ role }) => role === "segment").map(({ args }) => args);

describe("what a run is asked for", () => {
  it("measures both edits at Medium on whatever chip works, unless told otherwise", () => {
    expect(rules.readOptions([])).toEqual({
      ...{ maker: null, edits: ["hd", "4k"], tier: "medium", trial: false },
      ...{ ffmpeg: null, out: null, keep: false, help: false },
    });
    expect(rules.readOptions(["--maker", "intel", "--edit", "4k", "--tier=high", "--trial", "--keep"])).toMatchObject({
      ...{ maker: "intel", edits: ["4k"], tier: "high", trial: true, keep: true },
    });
  });

  it.each([
    [["--maker", "apple"], /--maker is one of nvidia, intel, amd, not apple/],
    [["--edit", "8k"], /--edit is one of/],
    [["--tier", "best"], /--tier is one of/],
    [["--fast"], /fast/],
    [["trial"], /trial/],
  ])("refuses %j", (argv, why) => {
    expect(() => rules.readOptions(argv)).toThrow(why);
  });

  it("explains every option it takes", () => {
    for (const name of ["maker", "edit", "tier", "trial", "ffmpeg", "out", "keep", "help"])
      expect(rules.HELP).toContain(`--${name}`);
  });
});

describe("the edits", () => {
  it.each(EDITS)("$name, trial $trial: clips that follow each other, each inside its source and from another one than the last", ({ spec }) => {
    const { tracks } = rules.editTimeline(spec, SOURCES, "music.wav") as Any;
    const [{ clips }, music] = tracks;
    expect(clips).toHaveLength(spec.cuts);
    for (const [at, clip] of clips.entries()) {
      expect(clip.timeline_in).toBe(at === 0 ? 0 : clips[at - 1].timeline_out);
      expect(clip.source_out - clip.source_in).toBe(clip.timeline_out - clip.timeline_in);
      expect(clip.source_in).toBeGreaterThanOrEqual(0);
      expect(clip.source_out).toBeLessThanOrEqual(rules.SOURCE_FRAMES);
      if (at > 0) expect(clip.media_ref).not.toBe(clips[at - 1].media_ref);
    }
    expect(music.clips[0].timeline_out).toBe(clips.at(-1).timeline_out);
  });

  it.each(EDITS.flatMap((edit) => rules.KIT_MAKERS.map((maker) => ({ ...edit, maker }))))(
    "$name, trial $trial, on $maker's chip: the app draws it whole in parts, and in pieces once the maker is let in",
    ({ maker, spec }) => {
      const whole = planOf(maker, spec, true);
      expect([whole.transport, whole.segments]).toEqual(["partition-pipes-v1", undefined]);
      const pieces = planOf(maker, spec, false);
      expect(pieces.encoder).toBe(`chip-${maker}`);
      expect(pieces.segments?.count).toBeGreaterThanOrEqual(2);
    },
  );

  it("are named by their length, picture and cuts", () => {
    expect(rules.titleOf(rules.editSpec("hd", false))).toBe("10 minutes, 1080 by 1920, 30 frames a second, 180 cuts");
    expect(rules.titleOf(rules.editSpec("4k", true))).toBe("80 seconds, 3840 by 2160, 30 frames a second, 8 cuts");
  });
});

describe("what one key frame interval has to hold for", () => {
  it.each(["high", "medium", "low"] as const)("measured at %s, it is read at the app's other qualities and frame rates too", (tier) => {
    const all = [{ fps: rules.KIT_FPS, tier }, ...rules.otherEncodes(tier)];
    expect(new Set(all.map((one) => `${one.fps} ${one.tier}`)).size).toBe(all.length);
    expect(new Set(all.map((one) => one.tier))).toEqual(new Set(["high", "medium", "low"]));
    const rates = all.map(({ fps }) => fps);
    // The Export dialog's own rates (ExportDialog.tsx).
    expect(rates).toEqual(expect.arrayContaining([24, 25, 30, 50, 60]));
    expect(Math.min(...rates)).toBe(SEGMENT_MIN_FPS);
    expect(Math.max(...rates)).toBe(Math.max(...Object.values(SIZE_CLASS_LIMITS).map(({ fps }) => fps)));
  });
});

describe("the app's commands, turned into checks", () => {
  const hd = rules.editSpec("hd", true);
  /** What a command sets after its video's `-map`, up to its first output file. */
  const valueOf = (args: readonly string[], name: string): string | null => {
    const at = args.indexOf(name, args.lastIndexOf("-c:v"));
    return at < 0 ? null : args[at + 1];
  };

  it.each(rules.KIT_MAKERS)("%s: a command that only draws the pictures reads and draws what the export does, and encodes nothing", (maker) => {
    const { codec, rate } = chipVideoArgs(maker, "medium");
    const whole = planOf(maker, hd, true).args;
    const segments = segmentsOf(planOf(maker, hd, false));
    for (const args of [whole, ...segments]) {
      const drawn = rules.picturesOnly(args, ["-f", "framemd5", "pictures.md5"]);
      const encode = args.lastIndexOf("-c:v");
      const reads = args.slice(0, encode).filter((arg, at, all) => arg !== "-progress" && all[at - 1] !== "-progress");
      // The sound's own `-map` moves to an output of its own.
      const kept = args === whole ? reads.slice(0, -2) : reads;
      if (args === whole) {
        const sound = reads.slice(-2);
        expect(sound[0]).toBe("-map");
        expect(drawn.slice(-9)).toEqual([...sound, "-c:a", "pcm_s16le", "-t", rules.lengthOf(whole), "-f", "null", "-"]);
      }
      expect(drawn.slice(0, kept.length)).toEqual(kept);
      for (const name of ["-pix_fmt", "-r", "-frames:v", "-t"]) expect(valueOf(drawn.slice(0, drawn.indexOf("-f", kept.length)), name)).toBe(rules.outputOption(args, name));
      const rest = drawn.slice(kept.length);
      for (const gone of [codec, ...rate.filter((arg) => arg.startsWith("-")), "-force_key_frames", "-forced-idr", "-forced_idr", "aac"])
        expect(rest).not.toContain(gone);
      expect(rest).toContain("pictures.md5");
    }
  });

  it.each(rules.KIT_MAKERS)("%s: every piece is encoded by the single's own options", (maker) => {
    const own = rules.encodeOptions(planOf(maker, hd, true).args);
    const { codec, rate } = chipVideoArgs(maker, "medium");
    expect(own).toEqual(expect.arrayContaining(["-c:v", codec, ...rate]));
    for (const args of segmentsOf(planOf(maker, hd, false))) expect(rules.encodeOptions(args)).toEqual(own);
  });

  it("the single's last command reads its parts and its sound from pipes, and is the app's own otherwise", () => {
    const { args } = planOf("amd", hd, true);
    const piped = rules.throughPipes(args, "parts.ffconcat", "\\\\.\\pipe\\sound");
    expect(piped).toHaveLength(args.length);
    expect(piped.flatMap((arg, at) => (arg === args[at] ? [] : [[args[at], arg]]))).toEqual([
      ...[["1", "0"], ["segments.ffconcat", "parts.ffconcat"], ["audio.nut", "\\\\.\\pipe\\sound"]],
    ]);
    expect(() => rules.throughPipes(args, "parts.ffconcat", null)).toThrow(/sound/);
    const [segment] = segmentsOf(planOf("amd", hd, false));
    expect(() => rules.throughPipes(segment, "parts.ffconcat", null)).toThrow(/does not read parts/);
  });

  it("a part writes to the pipe and keeps its progress out of it, and the list gives each part the length the app's own list gives it", () => {
    const { steps, assFiles } = planOf("amd", hd, true);
    expect(steps!.length).toBeGreaterThan(1);
    for (const step of steps!) {
      const piped = rules.intoPipe(step.args);
      expect(piped.filter((arg) => arg === "pipe:1")).toEqual(["pipe:1"]);
      expect(piped.at(-1)).toBe("pipe:1");
    }
    const lengthsIn = (list: string): number[] => [...list.matchAll(/^duration (.+)$/gm)].map(([, seconds]) => Number(seconds));
    const lengths = lengthsIn(rules.pipesConcat(steps!.map((step, at) => ({ pipe: `p${at}`, seconds: rules.lengthOf(step.args) }))));
    const own = lengthsIn(assFiles.find(({ name }) => name === "segments.ffconcat")!.content);
    expect(own).toHaveLength(steps!.length);
    expect(lengths).toHaveLength(own.length);
    for (const [at, seconds] of lengths.entries()) expect(seconds).toBeCloseTo(own[at], 5);
    // The end card is no part's: the last command draws it after them.
    expect(lengths.reduce((sum, seconds) => sum + seconds, 0)).toBeCloseTo((hd.cuts * hd.cutFrames) / rules.KIT_FPS, 4);
  });

  it("the comparison uses every picture it splits off exactly once, and writes every file the kit reads", () => {
    const args = rules.compareArgs({ single: "single.mp4", pieces: "pieces.mp4", threads: 2, every: 5 });
    const graph = args[args.indexOf("-filter_complex") + 1];
    const used = [...graph.matchAll(/(?:^|;)((?:\[[^\]]+\])+)/g)].flatMap(([, labels]) => labels.match(/\[[^\]]+\]/g)!);
    const made = [...graph.matchAll(/((?:\[[^\]]+\])+)(?:;|$)/g)].flatMap(([, labels]) => labels.match(/\[[^\]]+\]/g)!);
    const mapped = args.filter((arg, at) => args[at - 1] === "-map" && arg.startsWith("["));
    expect([...used.filter((label) => !/^\[\d:v\]$/.test(label)), ...mapped].sort()).toEqual(made.sort());
    for (const name of rules.SCORED) expect(graph).toContain(`stats_file=${name}.psnr`);
    for (const name of rules.SCORED) expect(graph).toContain(`log_path=${name}.json`);
    for (const name of rules.HASHED) expect(args).toContain(`${name}.md5`);
  });
});

describe("what ffmpeg and ffprobe answer", () => {
  it("reads the pictures in the order they are shown, not the order they are written", () => {
    const packets = rules.parsePackets(
      [
        "pts_time=0.000000|dts=-2|size=900|flags=K__",
        "pts_time=0.100000|dts=-1|size=300|flags=___",
        "pts_time=0.033333|dts=0|size=100|flags=___",
        "pts_time=0.066667|dts=1|size=100|flags=___",
        "pts_time=0.133333|dts=2|size=800|flags=K__",
        "",
      ].join("\r\n"),
    );
    expect(rules.videoFacts(packets, 30)).toEqual({ frames: 5, keys: [0, 4], offTime: 0, outOfOrder: 0, bytes: 2200 });
  });

  it("counts pictures that come at another time than theirs, have none, or are written out of order", () => {
    const line = (time: string, dts: string): string => `pts_time=${time}|dts=${dts}|size=10|flags=K__`;
    const facts = (...lines: string[]) => {
      const { frames, offTime, outOfOrder } = rules.videoFacts(rules.parsePackets(lines.join("\n")), 25);
      return [frames, offTime, outOfOrder];
    };
    expect(facts(line("0.000000", "0"), line("0.040000", "1"), line("0.080000", "2"))).toEqual([3, 0, 0]);
    expect(facts(line("0.000000", "0"), line("0.040000", "1"), line("0.120000", "2"))).toEqual([3, 1, 0]);
    expect(facts(line("0.000000", "0"), line("N/A", "1"), line("0.040000", "2"))).toEqual([3, 1, 0]);
    expect(facts(line("0.000000", "0"), line("0.040000", "2"), line("0.080000", "2"))).toEqual([3, 0, 1]);
    expect(facts(line("0.000000", "0"), line("0.040000", "N/A"), line("0.080000", "2"))).toEqual([3, 0, 2]);
  });

  it("finds the interval of evenly spaced key frames, and none where one is moved or left out", () => {
    const grid = fc.record({ step: fc.integer({ min: 2, max: 600 }), count: fc.integer({ min: 3, max: 12 }), rest: fc.nat(), at: fc.nat() });
    fc.assert(
      fc.property(grid, ({ step, count, rest, at }) => {
        const keys = Array.from({ length: count }, (_, k) => k * step);
        const frames = keys[count - 1] + 1 + (rest % step);
        expect(rules.intervalOf(keys, frames)).toBe(step);
        const moved = keys.map((key, k) => (k === 1 + (at % (count - 1)) ? key + 1 : key));
        expect(rules.intervalOf(moved, frames + 1)).toBeNull();
        expect(rules.intervalOf(keys, frames + step)).toBeNull();
      }),
    );
    expect(rules.intervalOf([0, 250], 400)).toBeNull();
    expect(rules.intervalOf([], 400)).toBeNull();
  });

  it("finds the first of two lists' differences, and never calls nothing the same", () => {
    fc.assert(
      fc.property(fc.array(fc.string(), { minLength: 1 }), fc.nat(), (list, seed) => {
        const at = seed % list.length;
        const size = list.length;
        expect(rules.compareLists(list, [...list])).toEqual({ counts: [size, size], same: true, equal: size, first: null });
        const other = list.map((one, k) => (k === at ? `${one}!` : one));
        expect(rules.compareLists(list, other)).toEqual({ counts: [size, size], same: false, equal: size - 1, first: at });
        expect(rules.compareLists(list, list.slice(0, at))).toEqual({ counts: [size, at], same: false, equal: at, first: at });
      }),
    );
    expect(rules.compareLists([], []).same).toBe(false);
  });

  it("reads checksums, distances and scores", () => {
    const md5 = ["#format: frame checksums", "0, 0, 0, 1, 1382400, 0cc1", "0, 1, 1, 1, 1382400,  9f2e", ""].join("\r\n");
    expect(rules.parseFrameHashes(md5)).toEqual(["0cc1", "9f2e"]);
    const psnr = [
      "n:1 mse_avg:0.00 mse_y:0.00 mse_u:0.00 mse_v:0.00 psnr_avg:inf psnr_y:inf psnr_u:inf psnr_v:inf ",
      "n:2 mse_avg:1.02 mse_y:1.20 mse_u:0.60 mse_v:0.70 psnr_avg:48.03 psnr_y:47.35 psnr_u:50.36 psnr_v:49.70 ",
    ];
    expect(rules.parsePsnr(psnr.join("\n"))).toEqual([{ y: 100, u: 100, v: 100 }, { y: 47.35, u: 50.36, v: 49.7 }]);
    const vmaf = { frames: [{ frameNum: 0, metrics: { vmaf: 97.5 } }, { frameNum: 5, metrics: { vmaf: 93 } }, { frameNum: 10, metrics: {} }] };
    expect(rules.parseVmaf(JSON.stringify(vmaf))).toEqual([{ frame: 0, score: 97.5 }, { frame: 5, score: 93 }]);
  });

  it("takes the most of each of the sampler's columns, and leaves out a line that was cut off", () => {
    expect(rules.parseSamples("2 100 900\r\n4 300 700\r\n3 200 800\r\n9 9")).toEqual({ processes: 4, workingBytes: 300, privateBytes: 900 });
  });

  it("reads how busy the processor was between two looks", () => {
    const cpu = (user: number, sys: number, idle: number) => ({ times: { user, nice: 0, sys, idle, irq: 0 } });
    expect(rules.busyShare([cpu(10, 10, 100), cpu(5, 5, 50)], [cpu(20, 15, 145), cpu(5, 5, 110)])).toBeCloseTo(15 / 120, 9);
  });
});

/** A run of ten minutes that meets every rule. */
function passing(edit: rules.KitEdit = "hd"): rules.EditResult {
  const file = { frames: 18_060, keys: [0, 250, 500], offTime: 0, outOfOrder: 0, seconds: 602, bytes: 9e8, soundMd5: "MD5=5ea" };
  const run = { workingBytes: 2e9, privateBytes: 3e9, processes: 4, kitCpuSeconds: 3 };
  const all = { counts: [18_060, 18_060] as [number, number], same: true, equal: 18_060, first: null };
  const none = { count: 0, first: [] };
  const near = { y: 41, u: 45, v: 46, vmaf: 96 };
  const spec = rules.editSpec(edit, false);
  return {
    ...{ edit, title: rules.titleOf(spec), picture: { width: spec.width, height: spec.height } },
    ...{ frames: 18_060, starts: [0, 9000], single: file, pieces: { ...file } },
    runs: [
      { arm: "single", seconds: 400, bytes: 9e8, sha256: "a", ...run },
      { arm: "pieces", seconds: 150, bytes: 9e8, sha256: "b", ...run },
      { arm: "pieces", seconds: 155, bytes: 9e8, sha256: "b", ...run },
      { arm: "single", seconds: 390, bytes: 9e8, sha256: "a", ...run },
    ],
    ...{ handed: all, unreadable: [], joined: all, decoded: { ...all, same: false, equal: 9000, first: 9000 } },
    ...{ settings: [], options: [], keys: { missing: none, extra: none, singleOffGrid: none, joinsOffGrid: none } },
    faithful: { single: near, pieces: { ...near, y: 40.8 } },
    joins: [
      { join: 9000, side: "after", single: 41, pieces: 39, apart: 44, vmafSingle: 96, vmafPieces: 95, vmafApart: 98 },
    ],
    against: { from: 9000, scored: 9060, mean: 98.5, lowest: 94, lowestAt: 9001 },
    ...{ atOnce: { accepted: 3, needed: 2 }, throughput: [{ encodes: 1, perSecond: 300 }] },
    ...{ ceilingBytes: 8e9, scratch: { bytes: 1.8e9, counted: 2.5e9 } },
  };
}
const unmet = (edit: rules.EditResult): string[] => rules.judge(edit).flatMap(({ name, pass }) => (pass ? [] : [name]));

/** Every way a rule can be broken, by the rule: each changes a passing run in one place. */
const BROKEN: Record<string, ((run: Any) => void)[]> = {
  "the same pictures": [(run) => (run.handed = rules.compareLists(["a", "b"], ["a", "c"])), (run) => (run.handed = rules.compareLists([], []))],
  "the same encoder options": [(run) => run.options.push("piece 1: -c:v other")],
  "the pieces, joined unchanged": [
    (run) => run.unreadable.push("piece 1: non-existing PPS 0 referenced"),
    (run) => (run.joined = rules.compareLists(["a", "b"], ["a"])),
  ],
  "one set of stream settings": [(run) => run.settings.push("piece 1: has_b_frames is 0, not 2")],
  "the same frames, times and length": [
    (run) => run.pieces.frames--,
    (run) => (run.single.frames = run.pieces.frames = 18_059),
    (run) => run.pieces.offTime++,
    (run) => run.pieces.outOfOrder++,
    (run) => (run.pieces.seconds += 0.034),
    (run) => (run.pieces.seconds = NaN),
  ],
  "the same key frames": ["missing", "extra", "singleOffGrid", "joinsOffGrid"].map(
    (which) => (run: Any) => (run.keys[which] = { count: 1, first: [9000] }),
  ),
  "the same sound": [(run) => (run.pieces.soundMd5 = "MD5=0"), (run) => (run.single.soundMd5 = run.pieces.soundMd5 = "")],
  "the same size": [(run) => (run.pieces.bytes *= 1.021), (run) => (run.pieces.bytes *= 0.979), (run) => (run.pieces.bytes = NaN)],
  "as faithful to the pictures": [
    ...["y", "u", "v", "vmaf"].map((name) => (run: Any) => (run.faithful.pieces[name] = run.faithful.single[name] - 0.26)),
    (run) => (run.faithful = { single: { y: 41, u: 40.1, v: 46, vmaf: 96 }, pieces: { y: 41, u: 39.9, v: 46, vmaf: 96 } }),
    (run) => (run.faithful.pieces.vmaf = NaN),
  ],
  "the same file each time": [(run) => (run.runs[2].sha256 = "c"), (run) => (run.runs[3].sha256 = "c")],
  faster: [(run) => (run.runs[2].seconds = 390), (run) => (run.runs[0].seconds = 150), (run) => (run.runs[1].seconds = NaN)],
  "inside its memory": [(run) => (run.runs[2].privateBytes = 8.1e9), (run) => (run.runs[1].privateBytes = run.runs[2].privateBytes = 0)],
  "enough encodes at once": [(run) => (run.atOnce.accepted = 1)],
  "inside its scratch space": [(run) => (run.scratch.bytes = 2.6e9), (run) => (run.scratch.bytes = 0)],
};

describe("what the PC says of itself", () => {
  it("a chip that does not encode is explained by its encoder's own words, each once, and not by what ffmpeg adds", () => {
    const after = (encoder: string): string[] => [
      `[vost#0:0/${encoder} @ 000001807294ca40] [enc:${encoder} @ 0000018070993140] Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.`,
      "[vf#0:0 @ 000001807294d140] Error sending frames to consumers: Operation not permitted",
      `[vost#0:0/${encoder} @ 000001807294ca40] Terminating thread with error: Invalid argument`,
      "[out#0/null @ 00000180709b14c0] Nothing was written into output file, because at least one of its streams received no packets.",
    ];
    const said = (encoder: string, own: string[]): string =>
      [...own.map((line) => `[${encoder} @ 000001807294cd80] ${line}`), ...after(encoder), ""].join("\r\n");
    const tooOld = [
      "Driver does not support the required nvenc API version. Required: 13.1 Found: 13.0",
      "The minimum required Nvidia driver for nvenc is 610.00 or newer",
    ];
    expect(rules.whyRefused("h264_nvenc", said("h264_nvenc", tooOld))).toBe(tooOld.join("; "));
    const missing = ["Error creating a MFX session: -9.", "The current mfx implementation is not supported, try next mfx implementation."];
    expect(rules.whyRefused("h264_qsv", said("h264_qsv", [...missing, missing[0]]))).toBe(missing.join("; "));
    expect(rules.whyRefused("h264_amf", "\r\nUnknown encoder 'h264_amf'\r\nError opening output files\r\n")).toBe("Unknown encoder 'h264_amf'");
    expect(rules.whyRefused("h264_amf", "")).toBe("");
  });

  it.each([
    ["Online", "Charging", true],
    ["Online", "NoSystemBattery", true],
    ["Unknown", "NoSystemBattery", true],
    ["Offline", "High", false],
    ["Unknown", "Unknown", null],
    ["", "", null],
  ])("%j with a battery that says %j: on mains power is %j", (line, battery, mains) => {
    expect(rules.onMains({ line, battery })).toBe(mains);
  });

  it("a second chip is named: one that was passed over with its reason, and one of the same maker", () => {
    const named = (...names: string[]): rules.VideoChip[] => names.map((name) => ({ name, driver: "1" }));
    const tooOld = "The minimum required Nvidia driver for nvenc is 610.00 or newer";
    const laptop = named("Intel(R) UHD Graphics 630", "NVIDIA GeForce GTX 1050 Ti");
    expect(rules.chipsOf("intel", laptop)).toEqual([laptop[0]]);
    expect(rules.otherChips("intel", laptop, [{ maker: "nvidia", why: tooOld }])).toEqual([
      `NVIDIA GeForce GTX 1050 Ti is in this PC too and does not encode here: ${tooOld}`,
    ]);
    // A maker whose chip this PC does not have is refused as well, and is no news.
    expect(rules.otherChips("amd", named("AMD Radeon 780M Graphics"), [{ maker: "nvidia", why: "Cannot load nvcuda.dll" }])).toEqual([]);
    const two = named("NVIDIA RTX A2000", "NVIDIA GeForce RTX 4090");
    expect(rules.otherChips("nvidia", two, [])).toEqual([expect.stringContaining("2 chips of this maker")]);
  });

  it("a copy of the repository is known by the commit in its folder's name, and a clone by none", () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    expect(rules.commitInName(`akaru-client-${commit}`)).toBe(commit);
    for (const folder of ["akaru-client", "akaru-client-main", `akaru-client-${commit.slice(0, 12)}`, `${commit}-old`])
      expect(rules.commitInName(folder), folder).toBeNull();
  });
});

describe("what counts as a pass", () => {
  it("has a run that meets every rule, and a broken one for each", () => {
    expect(unmet(passing())).toEqual([]);
    expect(Object.keys(BROKEN)).toEqual(rules.judge(passing()).map(({ name }) => name));
  });

  it.each(Object.entries(BROKEN).flatMap(([name, ways]) => ways.map((way, at) => ({ name, at, way }))))("$name, broken alone ($at)", ({ name, way }) => {
    const run = structuredClone(passing());
    way(run);
    expect(unmet(run)).toEqual([name]);
  });

  it("a colour plane under 40 dB in the single as well is judged by the single alone", () => {
    const run = structuredClone(passing());
    run.faithful = { single: { y: 41, u: 38, v: 46, vmaf: 96 }, pieces: { y: 41, u: 37.8, v: 46, vmaf: 96 } };
    expect(unmet(run)).toEqual([]);
  });

  it("what a join costs is found on the side where it is", () => {
    const level = (drops: number[]): rules.Distances => ({
      psnr: Array.from({ length: 300 }, (_, frame) => ({ y: drops.includes(frame) ? 25 : 40, u: 45, v: 45 })),
      vmaf: Array.from({ length: 60 }, (_, at) => ({ frame: 5 * at, score: drops.includes(5 * at) ? 80 : 95 })),
    });
    const whole = level([]);
    for (const [frame, join, side] of [[99, 100, "before"], [100, 100, "after"], [214, 200, "after"], [185, 200, "before"]] as const) {
      const dropped = level([frame]);
      const windows = rules.joinWindows([0, 100, 200], { single: whole, pieces: dropped, apart: dropped });
      expect(windows).toHaveLength(4);
      expect(rules.worstWindow(windows)).toMatchObject({ join, side, single: 40, pieces: 39, apart: 39 });
    }
    const [, after] = rules.joinWindows([0, 100], { single: whole, pieces: level([100]), apart: level([105, 110]) });
    expect([after.vmafSingle, after.vmafPieces, after.vmafApart]).toEqual([95, 90, 85]);
    expect(rules.worstWindow([])).toBeNull();
  });

  it("the pieces are scored against the single from the second piece on, where they can differ", () => {
    const scores = [10, 20, 97, 91, 99].map((score, at) => ({ frame: 5 * at, score }));
    expect(rules.againstSingle(scores, 10)).toEqual({ from: 10, scored: 3, mean: (97 + 91 + 99) / 3, lowest: 91, lowestAt: 15 });
  });

  it("writes the exporter's own picture rule beside the numbers, by its own numbers", () => {
    expect(rules.PICTURE_BAR).toEqual({ mean: PICTURE_RULE.vmafMean, lowest: PICTURE_RULE.vmafMin });
  });

  it("key frames of either file that the other lacks, and any off the grid", () => {
    expect(rules.keyFrames([0, 250, 500], [0, 250, 400, 650], [0, 400], 250)).toEqual({
      ...{ missing: { count: 1, first: [500] }, extra: { count: 2, first: [400, 650] } },
      ...{ singleOffGrid: { count: 0, first: [] }, joinsOffGrid: { count: 1, first: [400] } },
    });
  });

  it("names a setting that differs or is there once", () => {
    expect(rules.settingsDiffer({ level: 40, refs: 1 }, { level: 41, refs: 1, profile: "High" })).toEqual([
      ...["level is 41, not 40", "profile is High, not missing"],
    ]);
  });
});

const PC: rules.PcFacts = {
  ...{ chip: "NVIDIA GeForce RTX 3060", driver: "32.0.16.1088", processor: "Some CPU", threads: 8, memoryBytes: 16 * 1024 ** 3 },
  ...{ windows: "Microsoft Windows 11 Home 10.0.26100", ffmpeg: "ffmpeg version 8", mains: true, busy: 0.02 },
};
const resultOf = (edits: rules.EditResult[], more: Partial<rules.KitResult> = {}): rules.KitResult => ({
  ...{ version: 1, started: "2026-12-24T08:00:00.000Z", commit: "abc", trial: false, maker: "nvidia", tier: "medium" },
  ...{ encoder: "-c:v h264_nvenc", interval: 250, pc: PC, warnings: [], edits, stopped: null, ...more },
});

describe("the verdict and the report", () => {
  const failing = (): rules.EditResult => ({ ...passing("4k"), options: ["piece 1: other"] });
  it.each([
    ["every edit meets every rule", resultOf([passing("hd"), passing("4k")]), "PASS", /^every rule is met in every edit$/],
    ["one edit was not asked for", resultOf([passing("hd")]), "PASS", /met in hd; 4k is measured before the maker is let in/],
    ["one rule is not met in one edit", resultOf([passing("hd"), failing()]), "FAIL", /^not met: 4k: the same encoder options$/],
    ["it was a trial", resultOf([passing("hd"), failing()], { trial: true }), "TRIAL", /decides nothing; not met: 4k: the same encoder options/],
    ["it ended early", resultOf([passing("hd")], { stopped: "stopped by hand" }), "NOT MEASURED", /^stopped by hand$/],
    ["nothing was exported", resultOf([]), "NOT MEASURED", /nothing/],
  ])("%s", (_, result, word, text) => {
    const verdict = rules.verdictOf(result);
    expect(verdict.word).toBe(word);
    expect(verdict.text).toMatch(text);
    const report = rules.reportText(result);
    expect(report.startsWith(`${word}: segments on nvidia's chip, ${verdict.text}\n`)).toBe(true);
    // What to write into the app is offered by a pass alone.
    expect(report.includes("segmentedSeconds: [150.00, 155.00]")).toBe(word === "PASS");
    expect(report).not.toMatch(/undefined|NaN|Infinity|\[object/);
  });

  it("says what was not measured, and lists each rule once for every edit", () => {
    const run = passing();
    run.throughput = [{ encodes: 4, perSecond: NaN }];
    run.joins = [];
    const report = rules.reportText(resultOf([run, passing("4k")], { interval: null, warnings: ["ArtDaddy is open"] }));
    for (const { name } of rules.judge(run)) expect(report.split(`  PASS  ${name}: `)).toHaveLength(3);
    expect(report).toContain("4: not measured pictures a second");
    expect(report).toContain("warning    ArtDaddy is open");
    expect(report).not.toMatch(/undefined|NaN|Infinity/);
  });

  it("leaves this PC's folders out, however a path is written", () => {
    const folders = [["C:\\Users\\You (work)\\kit", "<repo>"], ["C:\\Users\\You (work)", "<home>"]] as const;
    const written = [
      ...["C:\\Users\\You (work)\\kit\\a.mp4", "c:/users/you (work)/kit/a.mp4", JSON.stringify("C:\\Users\\You (work)\\kit\\a.mp4")],
      ...["movie=C\\:/Users/You (work)/kit/a.mp4", "movie=C\\\\:/Users/You (work)/kit/a.mp4", "C:\\Users\\You (work)\\AppData\\b.exe"],
    ];
    const cleaned = written.map((text) => rules.withoutFolders(text, folders));
    expect(cleaned.join("\n")).not.toMatch(/you/i);
    expect(cleaned.map((text) => text.replace(/[\\/]+/g, "/"))).toEqual([
      ...["<repo>/a.mp4", "<repo>/a.mp4", '"<repo>/a.mp4"', "movie=<repo>/a.mp4", "movie=<repo>/a.mp4", "<home>/AppData/b.exe"],
    ]);
    expect(rules.withoutFolders("D:\\films\\kit", folders)).toBe("D:\\films\\kit");
  });
});

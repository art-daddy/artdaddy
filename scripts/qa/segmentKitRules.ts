/**
 * The rules of the segment measuring kit (`npm run kit:segments`, segmentKit.ts; art-daddy/backlog#603), and everything
 * in it that needs no ffmpeg: the edits it exports, how it turns the app's own commands into checks, how it reads
 * ffmpeg's answers, and what counts as a pass.
 *
 * Two words are used throughout. The SINGLE is the export as an unmeasured maker's chip draws it today: encoded once,
 * whole. The PIECES are the same export drawn as segments (src/timeline/exportSegments.ts) and joined by copying.
 * A maker's segments may be switched on (src/timeline/segmentMakers.ts) once `verdictOf` says PASS on that maker's chip.
 */
import { parseArgs } from "node:util";

import { NVIDIA_MIN_DRIVER } from "../../src/timeline/chipAdvice";
import type { ChipMaker, Tier } from "../../src/timeline/exportEncoder";
import { SEGMENT_MIN_FPS } from "../../src/timeline/exportSegments";
import type { Timeline } from "../../src/timeline/model";

// ---- What a run is asked for ----

/** The makers the kit can measure, in the order it looks for their chips when none is named. */
export const KIT_MAKERS = ["nvidia", "intel", "amd"] as const satisfies readonly ChipMaker[];
export type KitMaker = (typeof KIT_MAKERS)[number];

export const KIT_EDITS = ["hd", "4k"] as const;
export type KitEdit = (typeof KIT_EDITS)[number];

const TIERS = ["high", "medium", "low"] as const satisfies readonly Tier[];

export interface KitOptions {
  /** Null: the first of `KIT_MAKERS` whose chip encodes on this PC. */
  maker: KitMaker | null;
  edits: KitEdit[];
  tier: Tier;
  /** Short edits and shorter waits, to see that the kit works on this PC. Decides nothing. */
  trial: boolean;
  /** The ffmpeg to use; null looks for the one this repository pins, then the installed app's. */
  ffmpeg: string | null;
  /** Where the run makes its new folder of results; null is reports/qa/segment-kit. */
  out: string | null;
  /** Keep the exports and the scratch files. */
  keep: boolean;
  help: boolean;
}

function oneOf<T extends string>(option: string, value: string, allowed: readonly T[]): T {
  const found = allowed.find((name) => name === value);
  if (found === undefined) throw new Error(`--${option} is one of ${allowed.join(", ")}, not ${value}`);
  return found;
}

export function readOptions(argv: readonly string[]): KitOptions {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      maker: { type: "string" },
      edit: { type: "string", default: "all" },
      tier: { type: "string", default: "medium" },
      trial: { type: "boolean", default: false },
      ffmpeg: { type: "string" },
      out: { type: "string" },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const edit = oneOf("edit", values.edit, [...KIT_EDITS, "all"]);
  return {
    maker: values.maker === undefined ? null : oneOf("maker", values.maker, KIT_MAKERS),
    edits: edit === "all" ? [...KIT_EDITS] : [edit],
    tier: oneOf("tier", values.tier, TIERS),
    trial: values.trial,
    ffmpeg: values.ffmpeg ?? null,
    out: values.out ?? null,
    keep: values.keep,
    help: values.help,
  };
}

export const HELP = `Measures whether this PC's graphics chip may encode a long export in pieces (art-daddy/backlog#603).
It draws its own test films, exports each one twice whole and twice in pieces with the app's own ffmpeg commands,
compares the two files picture by picture, and writes a verdict. It fetches the app's ffmpeg when that is not here yet.
Nothing leaves this PC and no account is needed. An NVIDIA chip needs driver ${NVIDIA_MIN_DRIVER} or newer: the app's ffmpeg takes no older one.

From a clone of the repository or an unpacked copy of it (Node 20 or later, no Rust):
  npm ci                                              once
  npx vite-node scripts/qa/segmentKit.ts --trial      a few minutes: does the kit work here?
  npm run kit:segments                                hours: the measurement, on mains power, with ArtDaddy and all else closed

  --maker nvidia|intel|amd   whose chip encodes (the first of these that works here)
  --edit hd|4k|all           ten minutes of vertical HD with 180 cuts, ten minutes of 4K, or both (all)
  --tier high|medium|low     the export's quality (medium)
  --trial                    short edits; decides nothing
  --ffmpeg <file>            this ffmpeg (its ffprobe beside it), not the one the repository pins
  --out <folder>             where each run makes a new <maker>-<time> folder of results (reports/qa/segment-kit);
                             what is in <folder> already stays as it is
  --keep                     keep the exported films and the scratch files
  --help`;

// ---- The edits ----

export const KIT_FPS = 30;
/** How many frames each of an edit's sources is long: one minute. */
export const SOURCE_FRAMES = 1800;

export interface EditSpec {
  name: KitEdit;
  width: number;
  height: number;
  /** How many clips follow each other, and how many frames each of them shows. */
  cuts: number;
  cutFrames: number;
  /** The app's branding files for this shape of picture. */
  brand: "9x16" | "16x9";
}

export function editSpec(name: KitEdit, trial: boolean): EditSpec {
  return name === "hd"
    ? { name, width: 1080, height: 1920, cuts: trial ? 40 : 180, cutFrames: trial ? 60 : 100, brand: "9x16" }
    : { name, width: 3840, height: 2160, cuts: trial ? 8 : 60, cutFrames: 300, brand: "16x9" };
}

export function titleOf(spec: EditSpec): string {
  const seconds = (spec.cuts * spec.cutFrames) / KIT_FPS;
  const long = seconds % 60 ? `${seconds} seconds` : `${seconds / 60} minutes`;
  return `${long}, ${spec.width} by ${spec.height}, ${KIT_FPS} frames a second, ${spec.cuts} cuts`;
}

/**
 * The edit as the app stores one, its times in frames: clips that follow each other, each from another source than the
 * one before and from another place in it, over one piece of music.
 */
export function editTimeline(spec: EditSpec, sources: readonly string[], music: string): Timeline {
  const places = Math.floor(SOURCE_FRAMES / spec.cutFrames) - 1;
  const clips = Array.from({ length: spec.cuts }, (_, i) => {
    const from = ((i * 7) % places) * spec.cutFrames;
    return {
      id: `cut${i}`,
      kind: "video",
      media_ref: sources[i % sources.length],
      source_in: from,
      source_out: from + spec.cutFrames,
      timeline_in: i * spec.cutFrames,
      timeline_out: (i + 1) * spec.cutFrames,
    };
  });
  const frames = spec.cuts * spec.cutFrames;
  const song = {
    id: "song",
    kind: "audio",
    media_ref: music,
    source_in: 0,
    source_out: frames,
    timeline_in: 0,
    timeline_out: frames,
    volume: 0.5,
  };
  return {
    units: "frames",
    canvas: { width: spec.width, height: spec.height, fps: KIT_FPS },
    tracks: [
      { id: "video", kind: "video", z: 0, clips },
      { id: "music", kind: "audio", z: 1, clips: [song] },
    ],
  } as unknown as Timeline;
}

/** What else the app asks of a chip: other frame rates (the Export dialog's, the slowest it draws in pieces and the fastest a chip is given) and
 *  its other qualities. One interval stands for all of them (src/timeline/keyframeGrid.ts), so the kit reads it at each. */
export function otherEncodes(tier: Tier): { fps: number; tier: Tier }[] {
  return [
    ...[SEGMENT_MIN_FPS, 24, 25, 50, 60].map((fps) => ({ fps, tier })),
    ...TIERS.filter((one) => one !== tier).map((one) => ({ fps: KIT_FPS, tier: one })),
  ];
}

// ---- The app's own commands, turned into checks ----

/** Where a command's video encode is written: its last `-c:v`. Everything before it draws the pictures. */
function encodeAt(args: readonly string[]): number {
  const at = args.lastIndexOf("-c:v");
  if (at < 0) throw new Error(`a command without a video encode: ${args.join(" ")}`);
  return at;
}

/** The options that choose and set a command's video encoder: from `-c:v` up to its sound's. */
export function encodeOptions(args: readonly string[]): string[] {
  const from = encodeAt(args);
  const to = args.findIndex((arg, at) => at > from && (arg === "-an" || arg === "-c:a"));
  if (to < 0) throw new Error(`a video encode without an end: ${args.join(" ")}`);
  return args.slice(from, to);
}

/** The value of one of a command's output options, or null where it has none. */
export function outputOption(args: readonly string[], name: string): string | null {
  const at = args.indexOf(name, encodeAt(args));
  return at < 0 ? null : args[at + 1];
}

/** How many seconds a command draws, as the command writes it. */
export function lengthOf(args: readonly string[]): string {
  const at = args.lastIndexOf("-t");
  if (at < 0) throw new Error(`a command without a length: ${args.join(" ")}`);
  return args[at + 1];
}

/**
 * The same command without its encode: it draws the same pictures in the same format and writes them as they are to `to`
 * (a format and a file), so these are the pictures the encoder is handed. A sound it makes is still made, and thrown away,
 * so that everything it reads is read as in the export.
 */
export function picturesOnly(args: readonly string[], to: readonly string[]): string[] {
  const head = args.slice(0, encodeAt(args));
  const progress = head.indexOf("-progress");
  if (progress >= 0) head.splice(progress, 2);
  const own = (name: string): string[] => {
    const value = outputOption(args, name);
    return value === null ? [] : [name, value];
  };
  const pictures = [
    ...["-c:v", "rawvideo", ...own("-pix_fmt"), ...own("-r"), "-an", ...own("-frames:v")],
    ...["-t", lengthOf(args), ...to],
  ];
  if (outputOption(args, "-c:a") === null) return [...head, ...pictures];
  const sound = head.splice(-2);
  if (sound[0] !== "-map") throw new Error(`a sound without its -map: ${args.join(" ")}`);
  return [
    ...[...head, ...pictures, ...sound],
    ...["-c:a", "pcm_s16le", "-t", lengthOf(args), "-f", "null", "-"],
  ];
}

/**
 * The single's last command as the app runs it (src-tauri/src/jobs/stream.rs): its parts come through pipes, named in
 * `list` (pipes are no plain file names, hence `-safe 0`), and its sound through `sound`.
 */
export function throughPipes(args: readonly string[], list: string, sound: string | null): string[] {
  const out = [...args];
  const at = out.indexOf("segments.ffconcat");
  if (at < 5 || out.slice(at - 5, at).join(" ") !== "-f concat -safe 1 -i")
    throw new Error(`a command that does not read parts: ${args.join(" ")}`);
  out[at - 2] = "0";
  out[at] = list;
  const audio = out.indexOf("audio.nut");
  if (audio < 0 !== (sound === null)) throw new Error("the sound's command and its reader disagree");
  if (sound !== null) out[audio] = sound;
  return out;
}

/** A part's or the sound's command writing to its standard output, where the app takes it from. */
export function intoPipe(args: readonly string[]): string[] {
  const out = [...args];
  const progress = out.indexOf("-progress");
  if (progress >= 0) out[progress + 1] = "pipe:2";
  out[out.length - 1] = "pipe:1";
  return out;
}

/** The list the single's last command reads its parts from. */
export function pipesConcat(parts: readonly { pipe: string; seconds: string }[]): string {
  const lines = parts.flatMap(({ pipe, seconds }) => [
    `file 'file:${pipe}'`,
    `duration ${Number(seconds).toFixed(9)}`,
  ]);
  return ["ffconcat version 1.0", ...lines, ""].join("\n");
}

/** What the comparison scores: each export against the true pictures, and the pieces against the single. */
export const SCORED = ["single_true", "pieces_true", "pieces_single"] as const;
/** The pictures whose checksums the comparison writes: the true ones, then each export's decoded ones. */
export const HASHED = ["true", "single", "pieces"] as const;

/**
 * One ffmpeg that reads the true pictures from its standard input and both exports, frame by frame in order, and writes
 * `<SCORED>.psnr`, `<SCORED>.json` (VMAF, of every `every`th frame) and `<HASHED>.md5`.
 */
export function compareArgs(o: {
  single: string;
  pieces: string;
  threads: number;
  every: number;
}): string[] {
  const colour = "range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709";
  const alike = `settb=AVTB,setpts=N/(${KIT_FPS}*TB),format=yuv420p,setparams=${colour}`;
  const score = (seen: string, [first, second]: [string, string], name: string): string =>
    `[${seen}][${first}]psnr=stats_file=${name}.psnr[${name}];[${name}][${second}]libvmaf=log_fmt=json` +
    `:log_path=${name}.json:n_threads=${o.threads}:n_subsample=${o.every}[scored_${name}]`;
  const graph = [
    `[0:v]${alike},split=4[t0][t1][t2][t3]`,
    `[1:v]${alike},split=3[s0][s1][s2]`,
    `[2:v]${alike},split=2[p0][p1]`,
    score("s0", ["t0", "t1"], "single_true"),
    score("p0", ["t2", "t3"], "pieces_true"),
    score("p1", ["s1", "s2"], "pieces_single"),
  ];
  const as = ["-fps_mode", "passthrough"];
  return [
    ...["-y", "-hide_banner", "-loglevel", "warning", "-nostats", "-f", "nut", "-i", "pipe:0"],
    ...["-i", o.single, "-i", o.pieces, "-filter_complex", graph.join(";")],
    ...SCORED.flatMap((name) => ["-map", `[scored_${name}]`, ...as, "-f", "null", "-"]),
    ...HASHED.flatMap((name, input) => [
      ...["-map", `${input}:v:0`, ...as, "-c:v", "rawvideo", "-f", "framemd5", `${name}.md5`],
    ]),
  ];
}

// ---- What ffmpeg and ffprobe answer ----

const linesOf = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim() !== "");
export const mean = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** One encoded picture of a file; a number the file does not say is NaN. */
export interface Packet {
  time: number;
  dts: number;
  size: number;
  key: boolean;
}

/** Reads `ffprobe -show_entries packet=pts_time,dts,size,flags -of compact=p=0`: the packets in the file's own order. */
export function parsePackets(text: string): Packet[] {
  return linesOf(text).map((line) => {
    const field = (name: string): string =>
      line.split("|").find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1) ?? "none";
    return {
      time: Number(field("pts_time")),
      dts: Number(field("dts")),
      size: Number(field("size")),
      key: field("flags").includes("K"),
    };
  });
}

export interface VideoFacts {
  frames: number;
  /** The key frames, by frame number. */
  keys: number[];
  /** How many pictures are not at the time their place gives them (the first at 0, then one every 1/fps). */
  offTime: number;
  /** How many packets are not written after the one before by their decoding time. */
  outOfOrder: number;
  bytes: number;
}

export function videoFacts(packets: readonly Packet[], fps: number): VideoFacts {
  const shown = packets.filter(({ time }) => Number.isFinite(time)).sort((a, b) => a.time - b.time);
  // ffprobe writes a time to a millionth of a second.
  const onTime = shown.filter(({ time }, frame) => Math.abs(time - frame / fps) <= 2e-6);
  return {
    frames: packets.length,
    keys: shown.flatMap(({ key }, frame) => (key ? [frame] : [])),
    offTime: packets.length - onTime.length,
    outOfOrder: packets.filter(({ dts }, at) => at > 0 && !(dts > packets[at - 1].dts)).length,
    bytes: packets.reduce((sum, { size }) => sum + size, 0),
  };
}

/** How many frames apart a file's key frames are, where they are evenly spaced from its first frame to its end. */
export function intervalOf(keys: readonly number[], frames: number): number | null {
  const step = keys[1];
  const even = keys.length >= 3 && keys.every((key, at) => key === at * step);
  return even && frames - keys[keys.length - 1] <= step ? step : null;
}

/** Reads a `framemd5` file: each picture's checksum, in order. */
export function parseFrameHashes(text: string): string[] {
  const rows = linesOf(text).filter((line) => !line.startsWith("#"));
  return rows.map((line) => line.slice(line.lastIndexOf(",") + 1).trim());
}

export interface Comparison {
  /** How long the two lists are. */
  counts: [number, number];
  /** Something was compared, and nothing differs. */
  same: boolean;
  equal: number;
  /** The first place where they differ. */
  first: number | null;
}

export function compareLists(a: readonly string[], b: readonly string[]): Comparison {
  let equal = 0;
  let first: number | null = null;
  for (let at = 0; at < Math.max(a.length, b.length); at++) {
    if (at < a.length && at < b.length && a[at] === b[at]) equal++;
    else first ??= at;
  }
  return { counts: [a.length, b.length], same: equal > 0 && first === null, equal, first };
}

/** One picture's distance from another in decibels, for each plane. */
export interface Psnr {
  y: number;
  u: number;
  v: number;
}

/** Reads the psnr filter's `stats_file`. Two equal planes are infinitely close there and 100 here, so that they have a mean. */
export function parsePsnr(text: string): Psnr[] {
  const plane = (line: string, name: string): number => {
    const value = new RegExp(`\\bpsnr_${name}:(\\S+)`).exec(line)?.[1];
    return value === "inf" ? 100 : Number(value);
  };
  return linesOf(text).map((line) => ({
    y: plane(line, "y"),
    u: plane(line, "u"),
    v: plane(line, "v"),
  }));
}

export interface Scored {
  frame: number;
  score: number;
}

/** Reads libvmaf's JSON log: the frames it scored. */
export function parseVmaf(text: string): Scored[] {
  const log = JSON.parse(text) as { frames?: { frameNum: number; metrics?: { vmaf?: number } }[] };
  return (log.frames ?? []).flatMap(({ frameNum, metrics }) =>
    typeof metrics?.vmaf === "number" ? [{ frame: frameNum, score: metrics.vmaf }] : [],
  );
}

/** The most memory a run's programs held, from the sampler's lines: how many programs, bytes in RAM, bytes asked for. */
export function parseSamples(text: string): Pick<TimedRun, "processes" | "workingBytes" | "privateBytes"> {
  const rows = linesOf(text)
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 3 && row.every(Number.isFinite));
  const most = (column: number): number => rows.reduce((top, row) => Math.max(top, row[column]), 0);
  return { processes: most(0), workingBytes: most(1), privateBytes: most(2) };
}

/** `os.cpus()`, as far as it is read here. */
export type CpuTimes = readonly { times: Readonly<Record<string, number>> }[];

/** The share of the processor that was in use between two looks at `os.cpus()`. */
export function busyShare(before: CpuTimes, after: CpuTimes): number {
  const spent = (cpus: CpuTimes, names: readonly string[]): number =>
    cpus.reduce((sum, { times }) => names.reduce((all, name) => all + times[name], sum), 0);
  const passed = (names: readonly string[]): number => spent(after, names) - spent(before, names);
  return 1 - passed(["idle"]) / passed(["user", "nice", "sys", "idle", "irq"]);
}

/** Why an encoder would not start: what it wrote itself, each thing once. What ffmpeg adds after it names no cause. */
export function whyRefused(encoder: string, stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((line) => line.trim() !== "");
  const own = lines.filter((line) => line.startsWith(`[${encoder} @ `)).map((line) => line.slice(line.indexOf("] ") + 2));
  return [...new Set(own.length > 0 ? own : lines.slice(0, 1))].slice(0, 3).join("; ");
}

/** How Windows words a PC's power (System.Windows.Forms.PowerStatus): PowerLineStatus and BatteryChargeStatus. */
export interface PowerWords {
  line: string;
  battery: string;
}

/** Whether a PC runs on mains power; null where Windows does not say. One without a battery, as a virtual PC, has nothing else to run on. */
export function onMains({ line, battery }: PowerWords): boolean | null {
  if (line === "Online" || battery === "NoSystemBattery") return true;
  return line === "Offline" ? false : null;
}

/** A graphics chip, as Windows names it. */
export interface VideoChip {
  name: string;
  driver: string;
}

const CHIP_NAMES: Record<KitMaker, RegExp> = { nvidia: /nvidia/i, intel: /intel/i, amd: /amd|radeon/i };

/** A maker's chips among those Windows names. */
export const chipsOf = (maker: KitMaker, chips: readonly VideoChip[]): VideoChip[] =>
  chips.filter(({ name }) => CHIP_NAMES[maker].test(name));

/** What the report of a PC with several chips says beside the measured one: which chip was passed over, and why; and, where the maker has two
 *  here, that nobody knows which of them encoded. */
export function otherChips(
  maker: KitMaker,
  chips: readonly VideoChip[],
  refused: readonly { maker: KitMaker; why: string }[],
): string[] {
  const own = chipsOf(maker, chips).length;
  return [
    ...refused.flatMap((one) =>
      chipsOf(one.maker, chips).map(({ name }) => `${name} is in this PC too and does not encode here: ${one.why}`),
    ),
    ...(own > 1 ? [`this PC has ${own} chips of this maker, and which of them encoded is not known`] : []),
  ];
}

/** The commit an unpacked copy of the repository names its folder after, as `git archive` is told to and GitHub does; null in a clone. */
export const commitInName = (folder: string): string | null => /-([0-9a-f]{40})$/.exec(folder)?.[1] ?? null;

// ---- What the answers are put together into ----

/** Mean distances of a whole export from the true pictures. */
export interface Faithful extends Psnr {
  vmaf: number;
}

export function faithfulOf(psnr: readonly Psnr[], vmaf: readonly Scored[]): Faithful {
  return {
    y: mean(psnr.map(({ y }) => y)),
    u: mean(psnr.map(({ u }) => u)),
    v: mean(psnr.map(({ v }) => v)),
    vmaf: mean(vmaf.map(({ score }) => score)),
  };
}

/** How many pictures on each side of a join are looked at apart. */
export const JOIN_FRAMES = 15;

/** The pictures on one side of a join: how far they are from the true ones in each export, and from each other. */
export interface JoinWindow {
  /** The first frame of the piece that starts at this join. */
  join: number;
  side: "before" | "after";
  /** Mean luma distances in decibels: the single's and the pieces' from the true pictures, then the two exports' from each other. */
  single: number;
  pieces: number;
  apart: number;
  /** The same three as mean VMAF, of the frames it scored there (NaN: none). */
  vmafSingle: number;
  vmafPieces: number;
  vmafApart: number;
}

/** Two films' distances from each other, frame by frame. */
export interface Distances {
  psnr: readonly Psnr[];
  vmaf: readonly Scored[];
}

export function joinWindows(
  starts: readonly number[],
  of: { single: Distances; pieces: Distances; apart: Distances },
): JoinWindow[] {
  const luma = ({ psnr }: Distances, from: number): number =>
    mean(psnr.slice(from, from + JOIN_FRAMES).map(({ y }) => y));
  const vmaf = ({ vmaf: scores }: Distances, from: number): number =>
    mean(scores.flatMap(({ frame, score }) => (frame >= from && frame < from + JOIN_FRAMES ? [score] : [])));
  return starts
    .filter((join) => join > 0)
    .flatMap((join) =>
      (["before", "after"] as const).map((side) => {
        const from = side === "before" ? join - JOIN_FRAMES : join;
        return {
          ...{ join, side, single: luma(of.single, from), pieces: luma(of.pieces, from), apart: luma(of.apart, from) },
          ...{ vmafSingle: vmaf(of.single, from), vmafPieces: vmaf(of.pieces, from), vmafApart: vmaf(of.apart, from) },
        };
      }),
    );
}

/** The window where the pieces lose most on the single. */
export function worstWindow(windows: readonly JoinWindow[]): JoinWindow | null {
  const lost = (window: JoinWindow): number => window.single - window.pieces;
  return windows.reduce<JoinWindow | null>((worst, one) => (worst && lost(worst) >= lost(one) ? worst : one), null);
}

/** The pieces' pictures scored against the single's, from `from` on. */
export interface Against {
  from: number;
  scored: number;
  mean: number;
  lowest: number;
  lowestAt: number;
}

export function againstSingle(scores: readonly Scored[], from: number): Against {
  const counted = scores.filter(({ frame }) => frame >= from);
  const lowest = counted.reduce((low, one) => (one.score < low.score ? one : low), { frame: -1, score: Infinity });
  return {
    ...{ from, scored: counted.length, mean: mean(counted.map(({ score }) => score)) },
    ...{ lowest: lowest.score, lowestAt: lowest.frame },
  };
}

/** Some frames: how many, and the first of them. */
export interface Places {
  count: number;
  first: number[];
}

export interface KeyFrames {
  /** Key frames of the single that the joined file does not have, and the other way round. */
  missing: Places;
  extra: Places;
  /** The single's key frames, and the pieces' first frames, that are not on the grid the pieces are told. */
  singleOffGrid: Places;
  joinsOffGrid: Places;
}

export function keyFrames(
  single: readonly number[],
  joined: readonly number[],
  starts: readonly number[],
  interval: number,
): KeyFrames {
  const places = (frames: readonly number[]): Places => ({ count: frames.length, first: frames.slice(0, 5) });
  const offGrid = (frame: number): boolean => frame % interval !== 0;
  return {
    missing: places(single.filter((frame) => !joined.includes(frame))),
    extra: places(joined.filter((frame) => !single.includes(frame))),
    singleOffGrid: places(single.filter(offGrid)),
    joinsOffGrid: places(starts.filter(offGrid)),
  };
}

/** A video stream's settings as ffprobe names them, the hash of its decoder settings among them. */
export type StreamSettings = Readonly<Record<string, string | number>>;

/** In words: what differs between two streams that one decoder must read as one. */
export function settingsDiffer(first: StreamSettings, other: StreamSettings): string[] {
  const names = [...new Set([...Object.keys(first), ...Object.keys(other)])];
  return names
    .filter((name) => first[name] !== other[name])
    .map((name) => `${name} is ${other[name] ?? "missing"}, not ${first[name] ?? "missing"}`);
}

// ---- The result of a run ----

export interface TimedRun {
  arm: "single" | "pieces";
  seconds: number;
  bytes: number;
  sha256: string;
  /** The most its programs had asked for at once, the most of it that was in RAM, and how many ran together. */
  privateBytes: number;
  workingBytes: number;
  processes: number;
  /** Processor seconds the kit itself used: in the single it carries the parts from pipe to pipe, as the app does. */
  kitCpuSeconds: number;
}

export interface FileFacts extends Omit<VideoFacts, "bytes"> {
  /** The whole file's length and size, and the checksum of its decoded sound. */
  seconds: number;
  bytes: number;
  soundMd5: string;
}

export interface EditResult {
  edit: KitEdit;
  title: string;
  picture: { width: number; height: number };
  /** How many true pictures there are, and the first frame of every piece. */
  frames: number;
  starts: number[];
  runs: TimedRun[];
  single: FileFacts;
  pieces: FileFacts;
  /** The pictures the pieces' encoders are handed, against the ones the single's is. */
  handed: Comparison;
  /** Pieces ffmpeg does not read cleanly by themselves, and their pictures one after another against the joined file's. */
  unreadable: string[];
  joined: Comparison;
  /** The joined file's decoded pictures against the single's. */
  decoded: Comparison;
  /** What differs between the pieces' streams, and between the two files'. */
  settings: string[];
  /** Pieces that are not encoded by the single's own options. */
  options: string[];
  keys: KeyFrames;
  faithful: { single: Faithful; pieces: Faithful };
  joins: JoinWindow[];
  against: Against;
  atOnce: { accepted: number; needed: number };
  /** Pictures a second the chip encodes with one, two, ... encodes together. */
  throughput: { encodes: number; perSecond: number }[];
  ceilingBytes: number;
  scratch: { bytes: number; counted: number };
}

export interface PcFacts {
  chip: string;
  driver: string;
  processor: string;
  threads: number;
  memoryBytes: number;
  windows: string;
  ffmpeg: string;
  mains: boolean | null;
  /** The share of the processor that was in use before anything started. */
  busy: number;
}

export interface KitResult {
  version: 1;
  started: string;
  /** The checked-out commit, with a word when its files are changed. */
  commit: string;
  trial: boolean;
  maker: KitMaker;
  tier: Tier;
  /** The encoder and its options, as the app writes them, and how far apart its key frames are. */
  encoder: string;
  interval: number | null;
  pc: PcFacts;
  warnings: string[];
  edits: EditResult[];
  /** Why the run ended early; null when it did not. */
  stopped: string | null;
}

// ---- What counts as a pass ----

export const RULES = {
  /** How much less faithful than the single the pieces may be: decibels in each plane, and points of VMAF. */
  lost: 0.25,
  /** Decibels a colour plane keeps at the least, where the single keeps them. */
  colour: 40,
  /** The share by which the pieces' file may differ in size. */
  size: 0.02,
  /** Seconds by which the two files may differ in length. */
  length: 0.001,
} as const;

/** The picture rule of the exporter's own QA (src/test/pictureRule.ts). Written down for the record: it decides nothing here. */
export const PICTURE_BAR = { mean: 98, lowest: 95 } as const;

export interface Check {
  name: string;
  pass: boolean;
  text: string;
}

const GB = 1024 ** 3;
const fixed = (value: number, digits: number): string =>
  Number.isFinite(value) ? value.toFixed(digits) : "not measured";
const runsOf = (edit: EditResult, arm: TimedRun["arm"]): TimedRun[] => edit.runs.filter((run) => run.arm === arm);
const secondsOf = (runs: readonly TimedRun[]): string => runs.map(({ seconds }) => fixed(seconds, 1)).join(" and ");
const placesText = ({ count, first }: Places): string =>
  count === 0 ? "none" : `${count} (from frame ${first.join(", ")}${count > first.length ? ", ..." : ""})`;

function faithfulCheck({ faithful: { single, pieces } }: EditResult): Omit<Check, "name"> {
  const planes = ["y", "u", "v"] as const;
  const near = [...planes, "vmaf" as const].every((name) => pieces[name] >= single[name] - RULES.lost);
  const colour = planes.slice(1).every((name) => pieces[name] >= RULES.colour || single[name] < RULES.colour);
  const words = (of: Faithful): string =>
    `${planes.map((name) => fixed(of[name], 2)).join("/")} dB, VMAF ${fixed(of.vmaf, 2)}`;
  return { pass: near && colour, text: `in pieces ${words(pieces)}; whole ${words(single)}` };
}

function speedCheck(edit: EditResult): Omit<Check, "name"> {
  const [single, pieces] = [runsOf(edit, "single"), runsOf(edit, "pieces")];
  const slowest = Math.max(...pieces.map(({ seconds }) => seconds));
  const fastest = Math.min(...single.map(({ seconds }) => seconds));
  const [whole, parts] = [single, pieces].map((runs) => mean(runs.map(({ seconds }) => seconds)));
  return {
    pass: single.length >= 2 && pieces.length >= 2 && slowest < fastest,
    text: `in pieces ${secondsOf(pieces)} s, whole ${secondsOf(single)} s: ${fixed(100 * (1 - parts / whole), 0)}% less time`,
  };
}

/** Every rule and what was found. A number that was not measured is NaN and meets no rule. */
export function judge(edit: EditResult): Check[] {
  const { single, pieces, keys, atOnce, scratch } = edit;
  const same = ({ counts, equal, first }: Comparison): string =>
    `${equal} of ${Math.max(...counts)}${first === null ? "" : `, the first other one at frame ${first}`}`;
  const inOrder = (file: FileFacts): boolean =>
    file.frames === edit.frames && file.offTime === 0 && file.outOfOrder === 0;
  const shown = (file: FileFacts): string =>
    `${file.frames} pictures (${file.offTime} not at their time, ${file.outOfOrder} out of order) in ${fixed(file.seconds, 3)} s`;
  const larger = pieces.bytes / single.bytes - 1;
  const asked = Math.max(0, ...runsOf(edit, "pieces").map(({ privateBytes }) => privateBytes));
  const files = (["single", "pieces"] as const).map((arm) => runsOf(edit, arm).map(({ sha256 }) => sha256));
  const rules: Record<string, Omit<Check, "name">> = {
    "the same pictures": {
      pass: edit.handed.same,
      text: `${same(edit.handed)} pictures handed to the encoders are the single's`,
    },
    "the same encoder options": {
      pass: edit.options.length === 0,
      text: edit.options.join("; ") || "every piece is encoded by the single's own options",
    },
    "the pieces, joined unchanged": {
      pass: edit.unreadable.length === 0 && edit.joined.same,
      text: `${same(edit.joined)} pictures of the pieces are the joined file's${edit.unreadable.map((one) => `; ${one}`).join("")}`,
    },
    "one set of stream settings": {
      pass: edit.settings.length === 0,
      text: edit.settings.join("; ") || "the pieces have one set, and the joined file the single's",
    },
    "the same frames, times and length": {
      pass: inOrder(single) && inOrder(pieces) && Math.abs(pieces.seconds - single.seconds) <= RULES.length,
      text: `in pieces ${shown(pieces)}; whole ${shown(single)}; ${edit.frames} drawn`,
    },
    "the same key frames": {
      pass: Object.values(keys).every(({ count }) => count === 0),
      text:
        `the single's missing from the joined file: ${placesText(keys.missing)}; its own besides: ${placesText(keys.extra)}; ` +
        `off the grid: ${placesText(keys.singleOffGrid)} of the single's, ${placesText(keys.joinsOffGrid)} of the pieces' starts`,
    },
    "the same sound": {
      pass: single.soundMd5 !== "" && single.soundMd5 === pieces.soundMd5,
      text: single.soundMd5 === pieces.soundMd5 ? "the decoded sound is the single's" : "the decoded sound differs",
    },
    "the same size": {
      pass: Math.abs(larger) <= RULES.size,
      text: `in pieces ${pieces.bytes} bytes, whole ${single.bytes}: ${fixed(100 * larger, 2)}% more`,
    },
    "as faithful to the pictures": faithfulCheck(edit),
    "the same file each time": {
      pass: files.every((sums) => sums.length >= 2 && new Set(sums).size === 1),
      text: `different files among its runs: ${new Set(files[1]).size} in pieces, ${new Set(files[0]).size} whole`,
    },
    faster: speedCheck(edit),
    "inside its memory": {
      pass: asked > 0 && asked <= edit.ceilingBytes,
      text: `the pieces' programs asked for ${fixed(asked / GB, 2)} GB at the most and may use ${fixed(edit.ceilingBytes / GB, 2)} GB`,
    },
    "enough encodes at once": {
      pass: atOnce.accepted >= atOnce.needed,
      text: `the chip takes ${atOnce.accepted} at once (${atOnce.needed} are needed)`,
    },
    "inside its scratch space": {
      pass: scratch.bytes > 0 && scratch.bytes <= scratch.counted,
      text: `the pieces took ${fixed(scratch.bytes / GB, 2)} GB and are counted at ${fixed(scratch.counted / GB, 2)} GB`,
    },
  };
  return Object.entries(rules).map(([name, found]) => ({ name, ...found }));
}

export interface Verdict {
  word: "PASS" | "FAIL" | "TRIAL" | "NOT MEASURED";
  text: string;
}

export function verdictOf({ edits, stopped, trial }: Pick<KitResult, "edits" | "stopped" | "trial">): Verdict {
  if (stopped !== null) return { word: "NOT MEASURED", text: stopped };
  if (edits.length === 0) return { word: "NOT MEASURED", text: "nothing was exported" };
  const unmet = edits.flatMap((edit) =>
    judge(edit).flatMap(({ name, pass }) => (pass ? [] : [`${edit.edit}: ${name}`])),
  );
  if (trial) return { word: "TRIAL", text: `decides nothing; not met: ${unmet.join("; ") || "nothing"}` };
  if (unmet.length > 0) return { word: "FAIL", text: `not met: ${unmet.join("; ")}` };
  const left = KIT_EDITS.filter((name) => edits.every(({ edit }) => edit !== name));
  return {
    word: "PASS",
    text: left.length
      ? `every rule is met in ${edits.map(({ edit }) => edit).join(", ")}; ${left.join(", ")} is measured before the maker is let in`
      : "every rule is met in every edit",
  };
}

// ---- The report ----

/**
 * `text` with every mention of a folder written as its name instead, however the text writes the path: with single, doubled
 * (JSON) or forward slashes, its colon escaped (a filter graph), in capitals or not. Named one after another, so a folder
 * inside another one comes first.
 */
export function withoutFolders(text: string, folders: readonly (readonly [folder: string, name: string])[]): string {
  return folders.reduce((out, [folder, name]) => {
    const parts = folder.split(/[\\/]+/).filter((part) => part !== "");
    const written = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&").replace(/:$/, "\\\\*:"));
    return out.replace(new RegExp(written.join("[\\\\/]+"), "gi"), () => name);
  }, text);
}

/** Lines about one edit that no rule reads: what a person wants to know beside the verdict. */
function forTheRecord(edit: EditResult): string[] {
  const { joins, decoded, against, single, pieces, picture } = edit;
  const lost = ({ single: whole, pieces: parts }: JoinWindow): number => whole - parts;
  const worst = worstWindow(joins);
  const window = worst
    ? `the ${JOIN_FRAMES} pictures ${worst.side} frame ${worst.join} lose most on the single's: ${fixed(lost(worst), 2)} dB ` +
      `(${fixed(worst.pieces, 2)} against ${fixed(worst.single, 2)}), VMAF ${fixed(worst.vmafPieces, 2)} against ` +
      `${fixed(worst.vmafSingle, 2)}, and are ${fixed(worst.apart, 2)} dB from the single's own; ` +
      `${joins.filter((one) => lost(one) > RULES.lost).length} of ${joins.length} such windows lose more than ${RULES.lost} dB`
    : "none";
  const bar = against.mean >= PICTURE_BAR.mean && against.lowest >= PICTURE_BAR.lowest;
  const density = ({ bytes }: FileFacts): string =>
    fixed((8 * bytes) / (edit.frames * picture.width * picture.height), 3);
  const arms = ["single", "pieces"] as const;
  const each = (text: (runs: TimedRun[]) => string): string =>
    arms.map((arm) => `${text(runsOf(edit, arm))} ${arm === "single" ? "whole" : "in pieces"}`).join(", ");
  const most = (runs: TimedRun[], of: (run: TimedRun) => number): number => Math.max(...runs.map(of));
  return [
    `joins: ${window}`,
    `decoded: ${decoded.equal} of ${decoded.counts[0]} pictures are exactly the single's` +
      (decoded.first === null ? "" : `, the first other one is frame ${decoded.first}`),
    `against the single from frame ${against.from} on: VMAF ${fixed(against.mean, 2)} on average, ` +
      `${fixed(against.lowest, 2)} at the lowest (frame ${against.lowestAt}); the exporter's picture rule ` +
      `(${PICTURE_BAR.mean} and ${PICTURE_BAR.lowest}) is ${bar ? "met" : "not met"}`,
    `file: ${density(single)} bits a pixel whole, ${density(pieces)} in pieces`,
    `memory at the most: ${each((runs) => `${fixed(most(runs, (run) => run.workingBytes) / GB, 2)} GB in use and ${fixed(most(runs, (run) => run.privateBytes) / GB, 2)} GB asked for`)}`,
    `encodes together: ${edit.throughput.map(({ encodes, perSecond }) => `${encodes}: ${fixed(perSecond, 0)}`).join(", ")} pictures a second in all`,
    `between an arm's runs: ${each((runs) => `${fixed(100 * (most(runs, (run) => run.seconds) / Math.min(...runs.map(({ seconds }) => seconds)) - 1), 1)}%`)}`,
    `the kit's own processor time: ${each((runs) => `${fixed(most(runs, (run) => run.kitCpuSeconds), 0)} s`)}`,
  ];
}

/** What the change that lets this maker in writes, for the edit whose times it quotes. */
function dataOf(result: KitResult, edit: EditResult): string[] {
  const seconds = (arm: TimedRun["arm"]): string =>
    `[${runsOf(edit, arm).map((run) => fixed(run.seconds, 2)).join(", ")}]`;
  return [
    "What lets this maker in, for a person to decide:",
    `  src/timeline/segmentMakers.ts   ${result.maker}: measured: { chip: ${JSON.stringify(result.pc.chip)}, day: "${result.started.slice(0, 10)}",`,
    `                                  edit: ${JSON.stringify(edit.title)},`,
    `                                  wholeSeconds: ${seconds("single")}, segmentedSeconds: ${seconds("pieces")} }`,
    `  src/timeline/exportSegments.ts  "${result.maker}" in SEGMENT_MAKERS`,
    `  src/timeline/keyframeGrid.ts    interval: ${result.interval} for this encoder`,
  ];
}

export function reportText(result: KitResult): string {
  const { pc, edits, warnings } = result;
  const { word, text } = verdictOf(result);
  const lines = [
    `${word}: segments on ${result.maker}'s chip, ${text}`,
    "",
    `chip       ${pc.chip}, driver ${pc.driver}`,
    `computer   ${pc.processor}, ${pc.threads} threads, ${fixed(pc.memoryBytes / GB, 1)} GB, ${pc.windows}`,
    `power      ${pc.mains === null ? "not known" : pc.mains ? "mains" : "battery"}; ${fixed(100 * pc.busy, 0)}% of the processor in use before the start`,
    `ffmpeg     ${pc.ffmpeg}`,
    `encoder    ${result.encoder}; a key frame every ${result.interval ?? "(not measured)"} frames`,
    `run        ${result.started}, commit ${result.commit}, ${result.tier} quality${result.trial ? ", a trial" : ""}`,
    ...warnings.map((warning) => `warning    ${warning}`),
  ];
  for (const edit of edits) {
    lines.push("", `${edit.edit}: ${edit.title}, in ${edit.starts.length} pieces`);
    for (const { name, pass, text: found } of judge(edit)) lines.push(`  ${pass ? "PASS" : "FAIL"}  ${name}: ${found}`);
    lines.push("  For the record, no rule:", ...forTheRecord(edit).map((line) => `    ${line}`));
  }
  if (word === "PASS") lines.push("", ...dataOf(result, edits[0]));
  return `${lines.join("\n")}\n`;
}

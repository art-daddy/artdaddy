// What one look at footage did, for the telemetry: how many frames it made, how each came to exist, where the time went
// and what kind of source it read. Pure: marks in, a report out.
//
// A look is inspect_media or inspect_timeline reading frames out of a person's file. The slow ones (a minute, ten) kept
// coming back in new shapes because nothing recorded where a look spent its time: the call's total was all there was.
// This keeps the facts that tell them apart, all of them numbers or one short label (a codec such as "hevc"), never a
// file name, a path or what a picture shows.
import type { LookOutcome } from "../api/agentEvents";
import type { CommandRunner } from "./command";
import { lookProcessPhases, PROCESS_PHASES, timedLookArgs } from "./lookPhases";
import type { CallProgress } from "../store/liveWait";

export type LookTool = "inspect_media" | "inspect_timeline";

/** How one frame came to exist: `cached` (an earlier look's file was reused), `software` (decoded without the graphics
 *  chip), `gpu` (decoded by it), `retried` (the chip failed and software redid it) or `failed` (it could not be made). */
export type FrameMode = "cached" | "software" | "gpu" | "retried" | "failed";
const MODES: ReadonlySet<string> = new Set<FrameMode>([
  "cached",
  "software",
  "gpu",
  "retried",
  "failed",
]);

/** Rounded facts about a source video, from the probe the look already ran. Each is absent when unknown. */
export interface SourceFacts {
  codec?: string;
  width?: number;
  height?: number;
  dur_s?: number;
  kbps?: number;
  /** Frames a second, to two places. */
  fps?: number;
  /** The gap between two keyframes as the look saw it (the median of those it met), in milliseconds. */
  gop_ms?: number;
  /** The container as ffprobe names it first ("matroska", "mov"), one short label. */
  container?: string;
  /** Whether a seek in the file reads only near where it lands (`present`) or the file from its start (`missing`, a
   *  Matroska file without its Cues, for one): what decides how the look reads its frames (seekIndex.ts). Absent when the
   *  look did not ask (a small file, a still). */
  index?: SeekIndexWord;
  /** Megabytes the file's seek probe read. */
  seek_mb?: number;
}

/** What a seek in a file costs: `present` when it reads only near where it lands, `missing` when it reads the file from
 *  its start up to there. */
export type SeekIndexWord = "present" | "missing";
export const SEEK_INDEX_WORDS: readonly SeekIndexWord[] = ["present", "missing"];

/** How a look read its frames: `frames` one ffmpeg per frame, seeking to each (the way of a file with a seek index);
 *  `keyframes` one pass that decodes only keyframes near the times asked, each frame then at its own keyframe's time (a
 *  file with no seek index, a wide span); `exact` one pass that decodes the whole span and keeps the frames at the times
 *  asked (no seek index, a short span); `preview` the frames of the app's preview copy of the file (720p). */
export type LookMethod = "frames" | "keyframes" | "exact" | "preview";
export const LOOK_METHODS: readonly LookMethod[] = ["frames", "keyframes", "exact", "preview"];

/** Where one frame's time went, in milliseconds, each part measured where it happens: `wait_ms` waiting for a turn to
 *  run (a look pool), `prep_ms` before its process started (the command, files to stage), `run_ms` the process itself
 *  (its seek, decode and filters, which one ffmpeg does not tell apart), `write_ms` after it (moving its files into place,
 *  reading what it measured). */
export interface LookPhases {
  wait_ms?: number;
  prep_ms?: number;
  run_ms?: number;
  write_ms?: number;
}
const PHASES = ["wait_ms", "prep_ms", "run_ms", "write_ms"] as const;

export interface FrameStat {
  mode: FrameMode;
  ms: number;
  /** Sources this frame opened (a timeline frame composites several). One when not said. */
  layers?: number;
  source?: SourceFacts;
  phases?: LookPhases;
  /** What ffmpeg itself said decoded the frame: true the graphics chip, false the processor. Absent when it did not say
   *  (a frame reused from an earlier look, a run that did not print it). `mode` says only what was ASKED of it: ffmpeg
   *  falls back to the processor inside the same run when the chip cannot decode a stream, and still succeeds. */
  chip?: boolean;
}

/** Where the time of ALL the look's processes went, added up over them (lookPhases.ts), in milliseconds of process time:
 *  processes that ran side by side add up to more than the look's own time. `slot_ms` waiting for a slot of the app's
 *  pool of look processes (lookPool.ts); `probe_ms` ffprobe reading its sources' facts and seek index; then, for each
 *  ffmpeg, `open_ms` starting and opening, probing and seeking its files, `decode_ms` decoding up to the frame it keeps,
 *  `composite_ms` its filters (layers, effects, scaling, the grid), `encode_ms` encoding and writing the pictures and
 *  `close_ms` finishing after them. A process stopped before it said where its time went (Stop) is in none of them. */
export interface LookWork {
  slot_ms: number;
  probe_ms: number;
  open_ms: number;
  decode_ms: number;
  composite_ms: number;
  encode_ms: number;
  close_ms: number;
  /** Processor time of the look's ffmpeg processes (`-benchmark`), when they said it. */
  cpu_ms?: number;
  /** MB the look's ffmpeg processes read from their files, when they said it (a seek that reads a file from its start
   *  shows here: seeking is inside `open_ms`). */
  read_mb?: number;
}
export const LOOK_WORK_FIELDS = [
  "slot_ms",
  "probe_ms",
  ...PROCESS_PHASES,
  "cpu_ms",
  "read_mb",
] as const;

export interface LookReport extends Partial<LookWork> {
  tool: LookTool;
  outcome: LookOutcome;
  /** The whole look, from its start to its report. */
  ms: number;
  /** From the first frame starting to the last one ending: the lanes run side by side, so this is not their sum. */
  frames_ms: number;
  /** inspect_media: how long the look waited for its words and sound after its frames were made (up to the call's
   *  `wait_seconds`). Absent when it did not wait for them. */
  words_ms?: number;
  /** The slowest single frame that had to be made (a reused file costs nothing and is not counted). */
  slowest_ms: number;
  /** Frames the look wanted. The next four partition it with the frames made in software: every frame is exactly one. */
  frames: number;
  cached: number;
  gpu: number;
  retried: number;
  failed: number;
  /** The most sources any one frame opened. */
  layers: number;
  /** The source of the slowest frame that has facts (else any frame's, else the look's own). */
  source?: SourceFacts;
  /** Frames ffmpeg itself said the graphics chip decoded (`gpu` counts the frames the chip was ASKED for). Absent when no
   *  frame said either way. */
  gpu_seen?: number;
  /** The most OTHER looks that ran at the same time as this one, at any moment of it. Absent when nobody counted. */
  together?: number;
  /** How the frames were read (see {@link LookMethod}). Absent when the look did not say. */
  method?: LookMethod;
  /** Where the slowest made frame's time went (see {@link LookPhases}), each absent when not measured. */
  wait_ms?: number;
  prep_ms?: number;
  run_ms?: number;
  write_ms?: number;
}

const wholeMs = (n: unknown): number =>
  typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
const positive = (n: unknown): number | undefined =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;

/** A codec name as ffprobe spells it ("hevc", "h264", "prores", "pcm_s16le"). Anything that is not a short name of that
 *  alphabet (a path, a sentence) is dropped, never trimmed into something that merely looks like one. */
const CODEC = /^[a-z0-9][a-z0-9_.-]{0,19}$/;
export function codecLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.trim().toLowerCase();
  return CODEC.test(name) ? name : undefined;
}

/** The rounded facts of a source from a probe result (media.ts `probePath`): its video stream's codec and size, its
 *  length and its average data rate. Undefined when it says none of them. */
export function sourceFacts(probe: unknown): SourceFacts | undefined {
  if (probe === null || typeof probe !== "object") return undefined;
  const p = probe as Record<string, unknown>;
  const video =
    p.video !== null && typeof p.video === "object" ? (p.video as Record<string, unknown>) : null;
  const rawDur = typeof p.duration_s === "number" && p.duration_s > 0 ? p.duration_s : 0;
  const dur = positive(rawDur);
  const bytes = typeof p.size_bytes === "number" && p.size_bytes > 0 ? p.size_bytes : 0;
  const out: SourceFacts = {};
  const codec = codecLabel(video?.codec ?? video?.codec_name);
  if (codec) out.codec = codec;
  const width = positive(video?.width);
  const height = positive(video?.height);
  if (width) out.width = width;
  if (height) out.height = height;
  if (dur) out.dur_s = dur;
  const kbps = rawDur && bytes ? positive((bytes * 8) / 1000 / rawDur) : undefined;
  if (kbps) out.kbps = kbps;
  const rate = [video?.avg_fps, video?.fps].find(
    (r): r is number => typeof r === "number" && Number.isFinite(r) && r > 0 && r < 1000,
  );
  if (rate) out.fps = Math.round(rate * 100) / 100;
  const container = codecLabel(typeof p.format === "string" ? p.format.split(",")[0] : undefined);
  if (container) out.container = container;
  return Object.keys(out).length ? out : undefined;
}

/** The heavier of two sources to decode: the one with more pixels (an unknown size counts as none; a tie keeps the first). */
export function heavierSource(
  a: SourceFacts | undefined,
  b: SourceFacts | undefined,
): SourceFacts | undefined {
  if (!b) return a;
  if (!a) return b;
  const pixels = (s: SourceFacts): number => (s.width ?? 0) * (s.height ?? 0);
  return pixels(b) > pixels(a) ? b : a;
}

/** Collects the marks of ONE look and turns them into a report. The clock is injected and read through a monotone
 *  filter, so a clock that jumps back can make a time look short but never negative. Once `finish` has reported, the look
 *  is final: a late frame (a lane that ignored Stop) changes nothing. `onProgress` hears how many of the frames it means
 *  to make are finished, each time that changes, for the call's row in the chat; it changes nothing about the look. */
export class LookStats {
  private last: number;
  private readonly began: number;
  private asked = 0;
  private framesFrom: number | null = null;
  private framesTo: number | null = null;
  private readonly stats: FrameStat[] = [];
  private halted = false;
  private fallback: SourceFacts | undefined;
  private extraFacts: SourceFacts = {};
  private alongside = -1;
  private how: LookMethod | undefined;
  private report: LookReport | null = null;
  private work: LookWork | null = null;
  private wordsWait: number | undefined;

  constructor(
    readonly tool: LookTool,
    private readonly clock: () => number = Date.now,
    private readonly onProgress?: (progress: CallProgress) => void,
  ) {
    this.last = Math.round(clock());
    this.began = this.last;
  }

  private now(): number {
    const t = Math.round(this.clock());
    if (Number.isFinite(t) && t > this.last) this.last = t;
    return this.last;
  }

  /** Tell the listener how far the look is: every frame ended one way or another counts as done. */
  private tell(): void {
    if (!this.onProgress) return;
    const total = Math.max(this.asked, this.stats.length);
    if (total <= 0) return;
    try {
      this.onProgress({ done: this.stats.length, total, unit: "frames" });
    } catch {
      /* a row that cannot be updated must never cost a look its answer */
    }
  }

  /** Did the look do anything worth a report: ask for a frame, or make one? */
  get touched(): boolean {
    return this.asked > 0 || this.stats.length > 0;
  }

  /** The look means to make `n` frames. */
  plan(n: number): void {
    if (this.report) return;
    this.asked = Math.max(0, Math.round(Number.isFinite(n) ? n : 0));
    this.tell();
  }

  /** The source of any frame that does not say its own (a media look reads one file). */
  source(facts: SourceFacts | undefined): void {
    if (!this.report) this.fallback = facts;
  }

  /** More facts about the look's source, learnt while it reads its frames (the seek index, the keyframe gap): added to
   *  whichever source the report names. A fact said again replaces the earlier one. */
  sourceMore(facts: SourceFacts): void {
    if (this.report) return;
    const clean = Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined));
    this.extraFacts = { ...this.extraFacts, ...clean };
  }

  /** `n` other looks are running now. The report keeps the most it was told. */
  together(n: number): void {
    if (this.report || !Number.isFinite(n)) return;
    this.alongside = Math.max(this.alongside, Math.max(0, Math.round(n)));
  }

  /** How this look reads its frames (see {@link LookMethod}). The last said wins. */
  method(how: LookMethod): void {
    if (!this.report && LOOK_METHODS.includes(how)) this.how = how;
  }

  /** Frame making begins (the first call counts; lanes start together). */
  framesBegin(): void {
    if (this.report) return;
    if (this.framesFrom === null) this.framesFrom = this.now();
  }

  /** Frame making ends (the last call counts). */
  framesEnd(): void {
    if (!this.report) this.framesTo = this.now();
  }

  /** One frame is done, one way or another. Frames finish in any order. */
  frame(stat: FrameStat): void {
    if (this.report) return;
    const mode: FrameMode = MODES.has(stat.mode) ? stat.mode : "failed";
    const phases: LookPhases = {};
    for (const key of PHASES) {
      const v = stat.phases?.[key];
      if (typeof v === "number" && Number.isFinite(v)) phases[key] = wholeMs(v);
    }
    this.stats.push({
      mode,
      ms: wholeMs(stat.ms),
      layers: positive(stat.layers) ?? 1,
      ...(stat.source ? { source: stat.source } : {}),
      ...(Object.keys(phases).length ? { phases } : {}),
      ...(typeof stat.chip === "boolean" && mode !== "cached" && mode !== "failed"
        ? { chip: stat.chip }
        : {}),
    });
    this.tell();
  }

  /** The person pressed Stop (or the turn ended) before the look finished. */
  stopped(): void {
    if (!this.report) this.halted = true;
  }

  /** `base`, with every process run through it counted as this look's: what the look's own context runs on, from the
   *  tool's start (inspect.ts), so every process the look starts, whichever path started it, is counted. Each ffmpeg is
   *  timed as a look's is (lookPhases.ts `timedLookArgs`): the same pictures, a log that says where its time went. The
   *  app's pool tells this runner how long each process waited for a slot ({@link slotWaited}). */
  runner(base: CommandRunner): CommandRunner {
    const own: CommandRunner = {
      run: async (program, args, signal, cwd, onStdout) => {
        const ffmpeg = program === "ffmpeg";
        const command = ffmpeg ? timedLookArgs(args, onStdout !== undefined) : args;
        const began = this.clock();
        let stderr = "";
        try {
          const result = await base.run(program, command, signal, cwd, onStdout);
          stderr = result.stderr;
          return result;
        } finally {
          try {
            this.ran(program, command, stderr, this.clock() - began);
          } catch {
            /* telemetry must never cost a look its process */
          }
        }
      },
    };
    slotListeners.set(own, (ms) => this.add({ slot_ms: ms }));
    return own;
  }

  /** One process of the look ran for `ms`: ffprobe's time is the look probing its sources, ffmpeg's goes where its log
   *  says (lookPhases.ts); a process whose log said nothing (stopped) is in none. A process that ends after the report (one
   *  that ignored Stop) changes nothing: the report is a copy, made once. */
  private ran(program: string, args: readonly string[], stderr: string, ms: number): void {
    if (program === "ffprobe") return this.add({ probe_ms: ms });
    if (program !== "ffmpeg") return;
    const phases = lookProcessPhases(stderr, ms, args);
    if (phases) this.add(phases);
  }

  private add(part: Partial<LookWork>): void {
    const work: LookWork = (this.work ??= {
      slot_ms: 0,
      probe_ms: 0,
      open_ms: 0,
      decode_ms: 0,
      composite_ms: 0,
      encode_ms: 0,
      close_ms: 0,
    });
    for (const key of LOOK_WORK_FIELDS) {
      const value = part[key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const sum = (work[key] ?? 0) + Math.max(0, value);
      work[key] = key === "read_mb" ? Math.round(sum * 10) / 10 : Math.round(sum);
    }
  }

  /** inspect_media waited `ms` for its words and sound after its frames were made. */
  wordsWaited(ms: number): void {
    if (Number.isFinite(ms)) this.wordsWait = wholeMs(ms);
  }

  /** The report. Said once: later calls return the same one. */
  finish(): LookReport {
    if (this.report) return this.report;
    const at = this.now();
    const frames = Math.max(this.asked, this.stats.length);
    let cached = 0;
    let gpu = 0;
    let retried = 0;
    let failed = frames - this.stats.length; // a frame never reported did not come to exist
    for (const s of this.stats) {
      if (s.mode === "cached") cached += 1;
      else if (s.mode === "gpu") gpu += 1;
      else if (s.mode === "retried") retried += 1;
      else if (s.mode === "failed") failed += 1;
    }
    const made = frames - failed;
    const outcome: LookOutcome = this.halted
      ? "stopped"
      : frames === 0 || made === 0
        ? "failed"
        : failed === 0
          ? "done"
          : "partial";
    const slowFirst = this.stats.filter((s) => s.mode !== "cached").sort((a, b) => b.ms - a.ms);
    const withFacts = [...slowFirst, ...this.stats.filter((s) => s.mode === "cached")].find(
      (s) => s.source,
    );
    const named = withFacts?.source ?? this.fallback;
    const source =
      named || Object.keys(this.extraFacts).length ? { ...named, ...this.extraFacts } : undefined;
    const seen = this.stats.filter((s) => typeof s.chip === "boolean");
    const slowestMade = slowFirst.find((s) => s.mode !== "failed") ?? slowFirst[0];
    this.report = {
      tool: this.tool,
      outcome,
      ms: Math.max(0, at - this.began),
      frames_ms:
        this.framesFrom === null ? 0 : Math.max(0, (this.framesTo ?? at) - this.framesFrom),
      slowest_ms: slowFirst.length ? slowFirst[0].ms : 0,
      frames,
      cached,
      gpu,
      retried,
      failed,
      layers: this.stats.reduce((most, s) => Math.max(most, s.layers ?? 1), 0),
      ...(source ? { source } : {}),
      ...(seen.length ? { gpu_seen: seen.filter((s) => s.chip).length } : {}),
      ...(this.alongside >= 0 ? { together: this.alongside } : {}),
      ...(this.how ? { method: this.how } : {}),
      ...(slowestMade?.phases ?? {}),
      ...(this.work ?? {}),
      ...(this.wordsWait !== undefined ? { words_ms: this.wordsWait } : {}),
    };
    return this.report;
  }
}

/** Each look's runner (see {@link LookStats.runner}), by the runner itself: where the pool says how long a process waited. */
const slotListeners = new WeakMap<CommandRunner, (ms: number) => void>();

/** A process to be run through `runner` waited `ms` for a slot of the app's pool of look processes (lookPool.ts): told to
 *  the look `runner` belongs to, when it is a look's. */
export function slotWaited(runner: CommandRunner, ms: number): void {
  try {
    slotListeners.get(runner)?.(ms);
  } catch {
    /* telemetry must never cost a look its frames */
  }
}

/** Where a look's report goes: the tool context's `look` (set by the host, which knows the call and who made it). */
export interface LookSink {
  look?: (report: LookReport) => void;
}

/** Say what the look did, once, if it did anything. A failure to report is never the look's failure. */
export function reportLook(sink: LookSink, stats: LookStats, signal?: AbortSignal): void {
  try {
    if (signal?.aborted) stats.stopped();
    if (sink.look && stats.touched) sink.look(stats.finish());
  } catch {
    /* telemetry must never cost a look its answer */
  }
}

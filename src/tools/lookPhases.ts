// Where one ffmpeg process of a look spent its time, read from ffmpeg's own log (art-daddy/backlog#273).
//
// Every ffmpeg a look runs goes through the look's runner (lookReport.ts `LookStats.runner`), which starts it with
// `-benchmark` and the log flags `level+time` ({@link timedLookArgs}): each line then carries the wall clock to the
// millisecond, and the run ends with its processor time. In order, the log says when every input file was open, probed and
// seeked ("Input #N"), when a frame the look keeps came out of the decoders (a `showinfo` line: the look's graphs carry
// one after the decoders), when the first picture reached the encoder ("Output #0"), when the files were written (their
// statistics) and when the run ended. The phases are the gaps between those marks, so they add up to the run.
//
// Seeking is part of `open`: ffmpeg says where probing a file ends and its seek begins only at its `debug` level, whose
// output grows with every frame a seek decodes (one to five lines a frame: a file with one keyframe in 30 minutes would
// write some 400,000 lines for one frame). A seek that reads a file from its start shows in `read_mb` instead (one frame
// of an 81-minute VP9 file without its Cues read 260 MB; with them, 1.3 MB; 16 Dec 2026).
//
// Pure: a command in, a command out; a log in, numbers out.

/** Where one process's run went, whole milliseconds that add up to the run. */
export interface ProcessPhases {
  /** From the process's start until every input file was open, probed and seeked (the program starting included). */
  open_ms: number;
  /** From then until the frame the look keeps came out of the decoders (see {@link lookProcessPhases}). */
  decode_ms: number;
  /** From then until the first picture reached the encoder: the filters (layers, effects, scaling, the grid). */
  composite_ms: number;
  /** From then until the output files were written. */
  encode_ms: number;
  /** From then until the process ended (decoders and threads finishing). */
  close_ms: number;
  /** Processor time the process used, user and system together (`-benchmark`). */
  cpu_ms?: number;
  /** What the process read from its input files, MB of 1,000,000 bytes (said at the `verbose` level only). */
  read_mb?: number;
}

export const PROCESS_PHASES = [
  "open_ms",
  "decode_ms",
  "composite_ms",
  "encode_ms",
  "close_ms",
] as const;

// ffmpeg's level names and their numbers (libavutil/log.h).
const LEVELS: Readonly<Record<string, number>> = {
  quiet: -8,
  panic: 0,
  fatal: 8,
  error: 16,
  warning: 24,
  info: 32,
  verbose: 40,
  debug: 48,
  trace: 56,
};
const INFO = LEVELS.info;

/** The level a `-loglevel` value names (`level+verbose`, `info`, `40`), or null when it names only flags. */
function levelOf(value: string): number | null {
  const words = value.split("+").filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    if (words[i] in LEVELS) return LEVELS[words[i]];
    if (/^-?\d+$/.test(words[i])) return Number(words[i]);
  }
  return null;
}

/** The `-loglevel` value a look's run gets for `value`: `level` and `time` added (with `repeat` kept when it was asked,
 *  and `datetime` dropped, whose stamp carries the date too), and the level kept, but raised to `verbose` when it is below
 *  `info`, where the marks are. A level at `info` or above stays: a pass stays at `info`, where the packet filter of its
 *  input is quiet (keyframePass.ts `PASS_LOGLEVEL`). Flags alone keep ffmpeg's own level, `info`. */
export function timedLogLevel(value: string | undefined): string {
  const words = (value ?? "").split("+").filter(Boolean);
  const level = value === undefined ? INFO : (levelOf(value) ?? INFO);
  const named =
    level < INFO
      ? "verbose"
      : (Object.keys(LEVELS).find((name) => LEVELS[name] === level) ?? String(level));
  return [...(words.includes("repeat") ? ["repeat"] : []), "level", "time", named].join("+");
}

/** `args` of an ffmpeg run, timed as a look's are: `-benchmark`, and the log level of {@link timedLogLevel}. A `-progress`
 *  that nobody reads (`readsStdout` false) is dropped, since its pipe writes statistics of its own after the pictures.
 *  Everything else is kept, in its order: a timed run makes the same pictures. */
export function timedLookArgs(args: readonly string[], readsStdout: boolean): string[] {
  const out: string[] = [];
  let level: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const valued = i + 1 < args.length;
    if ((arg === "-loglevel" || arg === "-v") && valued) level = args[++i];
    else if (arg === "-progress" && !readsStdout && valued) i++;
    else if (arg !== "-benchmark") out.push(arg);
  }
  return ["-benchmark", "-loglevel", timedLogLevel(level), ...out];
}

/** A line's wall-clock stamp (`HH:MM:SS.mmm `, the `time` flag's). */
const STAMP = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3}) /;
const DAY_MS = 86_400_000;

/** The stamped lines of a log, each with its time, in ms, on one clock that does not go back: a line stamped more than half
 *  a day before the latest one was written after midnight, and it and every later line move a day on. */
export function stampedLines(stderr: string): Array<{ at: number; text: string }> {
  const out: Array<{ at: number; text: string }> = [];
  let day = 0;
  let latest = -Infinity;
  for (const raw of String(stderr ?? "").split(/\r?\n/)) {
    const m = STAMP.exec(raw);
    if (!m) continue;
    const [h, min, s, ms] = [m[1], m[2], m[3], m[4]].map(Number);
    if (h > 23 || min > 59 || s > 59) continue;
    let at = ((h * 60 + min) * 60 + s) * 1000 + ms + day;
    if (at < latest - DAY_MS / 2) {
      day += DAY_MS;
      at += DAY_MS;
    }
    latest = Math.max(latest, at);
    out.push({ at, text: raw.slice(m[0].length) });
  }
  return out;
}

// The marks, on a line without its stamp. ffmpeg's own lines (no context) say only their level.
const INPUT = /^\[info\] Input #\d+, /;
const OUTPUT = /^\[info\] Output #0, /;
const FRAME = /^\[Parsed_showinfo_\d+ @ [^\]]*\] \[info\] n:\s*\d+\s/;
/** A file the run wrote is closed (said at `verbose`, when the file is done). */
const WRITTEN = /^\[AVIOContext @ [^\]]*\] \[verbose\] Statistics: \d+ bytes written/;
/** An output's summary (said at `info` too, but only once the run is ending): the mark of a log that has no `verbose`. */
const SUMMARY = /^\[out#\d+\/[^\]]*\] \[info\] video:\d/;
const BENCH = /\bbench: utime=([\d.]+)s stime=([\d.]+)s/;
const READ = /\bStatistics: (\d+) bytes read\b/;

/** Whether `args` make a single picture (`-frames:v 1`): see {@link lookProcessPhases} for what its decoding is. */
function onePicture(args: readonly string[]): boolean {
  for (let i = 0; i + 1 < args.length; i++)
    if (["-frames:v", "-vframes", "-frames"].includes(args[i]) && args[i + 1] === "1") return true;
  return false;
}

/** Where a run of `runMs` milliseconds went, from its timed log (see the header), or null when the log carries no stamped
 *  line (a process that never started, a log without the `time` flag, a run stopped before it wrote anything).
 *
 *  Decoding ends, for a single picture, at the FIRST frame out of the decoders and past the look's cut: its graph runs in
 *  one thread that composites each layer as its frame comes, so a later layer's frame arriving later is as likely that
 *  thread busy with the layers before it as its own decoder (the field's 4-layer frame: 0.4 s decoding, 7.9 s of filters).
 *  For many pictures (a pass, an overview's batch) it ends at the LAST frame: they decode, filter and write each frame as
 *  it comes, and the decoding is what they wait on.
 *
 *  The phases add up to `runMs`: what the log cannot see (the program starting before its first line, and ending after
 *  its last) is part of `open_ms`, and a log that spans more than `runMs` (a coarse clock) is scaled to it. A mark the log
 *  never wrote is where the next one it did write is, or its end: a run that failed while it decoded spent the rest
 *  decoding. */
export function lookProcessPhases(
  stderr: string,
  runMs: number,
  args: readonly string[] = [],
): ProcessPhases | null {
  const lines = stampedLines(stderr);
  if (!lines.length) return null;
  const first = lines[0].at;
  const last = lines[lines.length - 1].at;
  let opened: number | undefined;
  let output: number | undefined;
  let wrote: number | undefined;
  let summary: number | undefined;
  const frames: number[] = [];
  let cpu: number | undefined;
  let read: number | undefined;
  for (const { at, text } of lines) {
    if (INPUT.test(text)) opened = at;
    else if (output === undefined && OUTPUT.test(text)) output = at;
    else if (FRAME.test(text)) frames.push(at);
    else if (WRITTEN.test(text)) wrote = at;
    else if (summary === undefined && SUMMARY.test(text)) summary = at;
    const bench = BENCH.exec(text);
    if (bench) cpu = (Number(bench[1]) + Number(bench[2])) * 1000;
    const bytes = READ.exec(text);
    if (bytes) read = (read ?? 0) + Number(bytes[1]);
  }
  const decoded = onePicture(args) ? frames[0] : frames[frames.length - 1];
  const marks = [opened, decoded, output, wrote ?? summary];
  for (let i = marks.length - 1; i >= 0; i--) marks[i] ??= marks[i + 1] ?? last;
  let floor = first;
  const at = marks.map((m) => (floor = Math.min(last, Math.max(floor, m as number))));
  const span = last - first;
  const run = Number.isFinite(runMs) && runMs > 0 ? runMs : span;
  const scale = span > run ? run / span : 1;
  const parts = [
    (at[0] - first) * scale + Math.max(0, run - span),
    (at[1] - at[0]) * scale,
    (at[2] - at[1]) * scale,
    (at[3] - at[2]) * scale,
    (last - at[3]) * scale,
  ];
  // Whole milliseconds that still add up to the run: each part ends where the rounded running total does.
  const rounded: number[] = [];
  let total = 0;
  for (const part of parts) {
    const before = Math.round(total);
    total += part;
    rounded.push(Math.round(total) - before);
  }
  const [open_ms, decode_ms, composite_ms, encode_ms, close_ms] = rounded;
  return {
    open_ms,
    decode_ms,
    composite_ms,
    encode_ms,
    close_ms,
    ...(cpu !== undefined && Number.isFinite(cpu) ? { cpu_ms: Math.round(cpu) } : {}),
    ...(read !== undefined ? { read_mb: Math.round(read / 1e5) / 10 } : {}),
  };
}

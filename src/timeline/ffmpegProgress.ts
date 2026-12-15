// Parsing ffmpeg's `-progress` stream.
//
// With `-progress pipe:1 -nostats` ffmpeg writes a block of `key=value` lines every ~0.5s,
// terminated by `progress=continue` (or `progress=end` on the last one). The stream arrives in
// arbitrary chunks, so a block can be split mid-line — the parser keeps a remainder rather than
// assuming chunk boundaries fall anywhere useful.
//
// One trap worth naming: ffmpeg's `out_time_ms` is MICROseconds, not milliseconds. It has been
// wrong for years and is kept for compatibility. `out_time_us` is the honest spelling of the same
// number, and `out_time` is the HH:MM:SS.ffffff form; we read the microsecond fields and convert.
import { stripActivityMarks } from "./exportActivity";

export interface RenderProgress {
  /** Output frames written so far. */
  frame: number;
  /** Encoding rate in frames/sec (0 when ffmpeg has not reported one). */
  fps: number;
  /** Milliseconds of OUTPUT written so far. */
  outMs: number;
  /** Multiple of realtime, e.g. 1.5 means 1.5s of video per second (0 = unknown). */
  speed: number;
  /** Bytes the output has grown to so far (`total_size`), what ffmpeg has really written; 0 when it has not said. */
  bytes: number;
  /** True for the final block. */
  done: boolean;
  /** For a render made in parts: which part this block belongs to (0-based) and how many parts there
   *  are, the last being the final encode. Absent for a render made in one process. */
  step?: number;
  steps?: number;
}

const num = (v: string | undefined): number => {
  if (!v) return 0;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** Split accumulated text into whole progress blocks plus the unfinished remainder. */
export function parseProgressBlocks(text: string): { records: RenderProgress[]; rest: string } {
  const records: RenderProgress[] = [];
  let fields: Record<string, string> = {};
  let consumed = 0;
  let cursor = 0;

  for (;;) {
    const nl = text.indexOf("\n", cursor);
    if (nl === -1) break;
    const line = text.slice(cursor, nl).trim();
    cursor = nl + 1;
    const eq = line.indexOf("=");
    if (eq > 0) {
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      fields[key] = value;
      // `progress` terminates a block. Everything before it belongs to this record.
      if (key === "progress") {
        // out_time_us and out_time_ms both carry MICROseconds; prefer whichever ffmpeg sent.
        const micros = fields.out_time_us ?? fields.out_time_ms;
        records.push({
          frame: Math.max(0, Math.round(num(fields.frame))),
          fps: Math.max(0, num(fields.fps)),
          outMs: Math.max(0, micros ? num(micros) / 1000 : hhmmssToMs(fields.out_time)),
          speed: Math.max(0, num((fields.speed ?? "").replace(/x$/, ""))),
          bytes: Math.max(0, Math.round(num(fields.total_size))),
          done: value === "end",
        });
        fields = {};
        consumed = cursor;
      }
    }
  }
  return { records, rest: text.slice(consumed) };
}

/** The line that ends a block, with its line break: a block that has not got its break yet is not whole (the parser above keeps it in the remainder). */
const BLOCK_END = /^progress=[^\r\n]*\r?\n/;

/** What a reader that joins a render already under way is to be given of the output kept so far. The app process keeps the last 64 KiB of a job's output: some 280 blocks, minutes of a
 *  render, handed over in one go when the page takes the export over after a reload. Read in one instant, those minutes would look like progress made in no time, and the rule that says the
 *  time left (exportTimeLeft.ts) would take the export for a fast one that then slowed down. So the reader gets the newest whole block (the share, the frame and the speed the card needs are in
 *  it) and what follows it (a block still being written), together with whatever lies between it and the block before it (a step marker), and none of the older blocks. Output with fewer than
 *  two whole blocks is returned as it is. */
export function newestProgressBlock(text: string): string {
  const ends = new RegExp(BLOCK_END.source, "gm");
  let newest = -1;
  let older = -1;
  for (let hit = ends.exec(text); hit !== null; hit = ends.exec(text)) {
    older = newest;
    newest = hit.index + hit[0].length;
  }
  return older < 0 ? text : text.slice(older);
}

/** `HH:MM:SS.ffffff` to milliseconds. ffmpeg emits `N/A` before the first frame lands. */
export function hhmmssToMs(t: string | undefined): number {
  if (!t) return 0;
  const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(t.trim());
  if (!m) return 0;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
}

/** What the app process prints on the job's output while it checks the job's sources (`artdaddy_verify=N`, see
 *  src-tauri/src/jobs.rs `VERIFY_BEAT`): a line of its own, which arrives between two reads of ffmpeg's stream and
 *  so can land in the middle of one of ffmpeg's lines. It carries nothing a progress reader wants, and glued into a
 *  line it would turn `out_time_us` into noise: it is taken out of a chunk before the chunk is joined to anything.
 *  The activity mark (`artdaddy_cpu=`, exportActivity.ts) is printed the same way and taken out the same way. */
const PROCESS_BEAT = /artdaddy_verify=\d+\r?\n/g;
const withoutBeats = (chunk: string): string => stripActivityMarks(chunk.replace(PROCESS_BEAT, ""));

/** A stateful feeder over the pure parser, for a stream of chunks. */
export function createProgressReader(
  onRecord: (p: RenderProgress) => void,
): (chunk: string) => void {
  let buffer = "";
  return (chunk: string) => {
    buffer += withoutBeats(chunk);
    const { records, rest } = parseProgressBlocks(buffer);
    buffer = rest;
    // A pathological producer (no newlines at all) must not grow this without bound.
    if (buffer.length > 64_000) buffer = buffer.slice(-8_000);
    for (const r of records) onRecord(r);
  };
}

export function createSequenceProgressReader(
  durations: readonly number[],
  onRecord: (p: RenderProgress) => void,
): (chunk: string) => void {
  let step = 0;
  let buffer = "";
  const readerFor = (index: number) =>
    createProgressReader((report) =>
      onRecord({
        ...report,
        outMs:
          durations.slice(0, index).reduce((total, duration) => total + duration * 1000, 0) +
          Math.min(report.outMs, (durations[index] ?? 0) * 1000),
        done: report.done && index === durations.length - 1,
        step: index,
        steps: durations.length,
      }),
    );
  let reader = readerFor(step);
  return (chunk) => {
    buffer += withoutBeats(chunk);
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    if (buffer.length > 64_000) buffer = buffer.slice(-8_000);
    for (const line of lines) {
      const marker = /^artdaddy_step=(\d+)$/.exec(line.trim());
      if (marker && Number(marker[1]) >= step && Number(marker[1]) < durations.length) {
        step = Number(marker[1]);
        reader = readerFor(step);
      } else reader(`${line}\n`);
    }
  };
}

/** A step mark the app process prints on a job's output (src-tauri/src/jobs.rs `start_step`, jobs/stream.rs): a line of its own that says
 *  which command of the job the text after it comes from. */
const STEP_MARK = /(?:^|\n)artdaddy_step=(\d+)\r?\n/;

/** Reads the output of a job whose steps run one after another or side by side: the text after a step mark is that step's, up to the next
 *  mark, forward or back (the app process marks each step as it starts, and every chunk of steps that run side by side), and each step's text
 *  goes to its own reader, which `readerOf` makes once per step (so a line cut between two of that step's chunks is kept, whatever another
 *  step printed between them). `onMark` hears each mark as it is read. Text before any mark is step 0's. */
export function createSteppedReader(
  readerOf: (step: number) => (chunk: string) => void,
  onMark: (step: number) => void = () => {},
): (chunk: string) => void {
  const readers = new Map<number, (chunk: string) => void>();
  let step = 0;
  const feed = (text: string): void => {
    if (!text) return;
    let reader = readers.get(step);
    if (!reader) {
      reader = readerOf(step);
      readers.set(step, reader);
    }
    reader(text);
  };
  return (chunk) => {
    let rest = chunk;
    for (let mark = STEP_MARK.exec(rest); mark; mark = STEP_MARK.exec(rest)) {
      feed(rest.slice(0, mark[0].startsWith("\n") ? mark.index + 1 : mark.index));
      step = Number(mark[1]);
      onMark(step);
      rest = rest.slice(mark.index + mark[0].length);
    }
    feed(rest);
  };
}

/** How far through, 0..1. Unknown total (a live/streamed input) reports 0 rather than guessing. */
export function progressFraction(outMs: number, totalMs: number): number {
  if (!(totalMs > 0) || !(outMs > 0)) return 0;
  // ffmpeg routinely overshoots the nominal duration by a frame or two.
  return Math.min(1, outMs / totalMs);
}

/** Seconds remaining, or null when there is not enough information to say.
 *
 *  Deliberately null rather than a guess: an ETA that appears instantly and is wrong is worse
 *  than one that appears a second late and is right. */
export function etaSeconds(outMs: number, totalMs: number, speed: number): number | null {
  if (!(totalMs > 0) || !(speed > 0)) return null;
  const remainingMs = totalMs - outMs;
  if (remainingMs <= 0) return 0;
  return remainingMs / 1000 / speed;
}

/** "2m 05s" / "45s" — short enough to sit next to a progress bar without reflowing it. */
export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  const s = Math.ceil(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

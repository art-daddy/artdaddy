// Asks ffmpeg itself what a picture looks like where the lean paths need to know (Phase 3a, fix 1): the pixel format it arrives in and its size after the
// graph's own pre-scale. ffmpeg reports them through `showinfo`; nothing about ffmpeg's rounding (force_divisible_by, aspect-preserving scale, an
// automatic rotation from the file's orientation) is re-implemented here, because the mask must be EXACTLY the size of the picture it is merged into.
// A probe that fails, times out or says something unexpected simply has no answer: the caller keeps 0.27.0's recipe for that clip.
import type { CommandRunner } from "../tools/command";
import { READ_DEADLINE_MS, readDeadline, readForExport, type ReadStop } from "./exportReads";
import type { LeanProbed, LeanProbeRequest } from "./leanOptions";

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_CONCURRENCY = 3;

interface ShowInfo {
  /** The filter instance (`Parsed_showinfo_<n>`) and the frame's own number in that instance. */
  instance: number;
  frame: number;
  fmt: string;
  width: number;
  height: number;
}

/** Every `showinfo` frame line of ffmpeg's log, in log order. */
export function parseShowinfo(log: string): ShowInfo[] {
  const out: ShowInfo[] = [];
  for (const line of log.split(/\r?\n/)) {
    const instance = /^\s*\[Parsed_showinfo_(\d+)\b/.exec(line)?.[1]; // a line that begins with the filter's own tag: ffmpeg also echoes the input's PATH in its log, and a path may hold a newline
    if (instance === undefined) continue;
    const frame = /\bn:\s*(\d+)\b/.exec(line)?.[1];
    const fmt = /\bfmt:(\S+)/.exec(line)?.[1];
    const size = /\bs:(\d+)x(\d+)\b/.exec(line);
    if (frame !== undefined && fmt && size)
      out.push({
        instance: Number(instance),
        frame: Number(frame),
        fmt,
        width: Number(size[1]),
        height: Number(size[2]),
      });
  }
  return out;
}

/** The stream mapping's line for the probed stream when ffmpeg's own decoder reads it: `Stream #0:1 -> #0:0 (h264 (native) -> wrapped_avframe ...`. */
const MAPPING = /^\s*Stream #0:\d+ -> #0:0 \(([\w-]+) \(native\) -> /;

/**
 * What the probe's two `showinfo` filters say about the FIRST frame, or null when the answer is not the two sizes of one frame. The probe lets two
 * frames through (`-frames:v 2`; a video can even let a third reach the filters), so each filter's frame number 0 is the one that counts.
 */
export function probedFromLog(log: string): LeanProbed | null {
  const lines = parseShowinfo(log);
  const first = new Map<number, ShowInfo>();
  for (const line of lines) {
    const seen = first.get(line.instance);
    if (!seen || line.frame < seen.frame) first.set(line.instance, line);
  }
  if (first.size !== 2) return null;
  const [before, after] = [...first.values()].sort((a, b) => a.instance - b.instance);
  if (before.frame !== 0 || after.frame !== 0) return null;
  const ok = (n: number): boolean => Number.isInteger(n) && n > 0 && n <= 32768;
  if (![before.width, before.height, after.width, after.height].every(ok)) return null;
  // A path with a newline could echo another mapping line: two names are no answer.
  const codecs = new Set(log.split(/\r?\n/).flatMap((line) => MAPPING.exec(line)?.[1] ?? []));
  return {
    fmt: before.fmt,
    source: [before.width, before.height],
    scaled: [after.width, after.height],
    codec: codecs.size === 1 ? [...codecs][0] : null,
    // one line per filter: a frame in another format makes ffmpeg build both filters again, and their numbers start again at 0
    single: lines.length === first.size,
  };
}

async function probeOne(
  runner: CommandRunner,
  request: LeanProbeRequest,
  signal: AbortSignal | undefined,
): Promise<LeanProbed | null> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PROBE_TIMEOUT_MS);
  const onAbort = (): void => timeout.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await runner.run(
      "ffmpeg",
      [
        "-hide_banner",
        "-nostdin",
        "-v",
        "info",
        "-an",
        "-i",
        request.path,
        // the graph's own `[N:v]` is the FIRST video stream; without this ffmpeg takes the best one, which for a file with two video streams can be another
        "-map",
        "0:v:0",
        "-vf",
        request.filters,
        // two: a file that gives one frame only is a single picture (LeanProbed `single`)
        "-frames:v",
        "2",
        "-f",
        "null",
        "-",
      ],
      timeout.signal,
    );
    if (result.code !== 0) return null;
    return probedFromLog(result.stderr);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** The whole probing phase gets this long (a probe that hangs or a slow disk must not hold an export back: every clip left without an answer keeps today's recipe). */
export const PROBE_DEADLINE_MS = READ_DEADLINE_MS;

/** Answer the builder's requests (distinct by key), a few at a time, within one overall deadline. A request with no answer is left out of the map. Never throws.
 *  Every probe is a read of the export's preparation (exportReads.ts `readForExport`): it ends at the deadline or at the export's Cancel (`cancel`,
 *  required), whatever its process does, and an answer after either is dropped. */
export async function probeLean(
  runner: CommandRunner,
  requests: readonly LeanProbeRequest[],
  cancel: AbortSignal | undefined,
  deadlineMs: number = PROBE_DEADLINE_MS,
): Promise<Map<string, LeanProbed>> {
  const distinct = [...new Map(requests.map((r) => [r.key, r])).values()];
  const answers = new Map<string, LeanProbed>();
  const deadline = readDeadline(deadlineMs);
  const stop: ReadStop = { deadline: deadline.signal, cancel };
  const over = (): boolean => deadline.signal.aborted || cancel?.aborted === true;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (over()) return;
      const request = distinct[next++];
      if (!request) return;
      const probed = await readForExport(stop, (signal) => probeOne(runner, request, signal), null);
      if (probed && !over()) answers.set(request.key, probed);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, distinct.length) }, worker));
  } finally {
    deadline.done();
  }
  return answers;
}

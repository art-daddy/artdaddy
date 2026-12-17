// Whether a seek in a file is cheap. A look seeks once per frame (mediaFrames.ts) and its overview once per tile
// (storyboard.ts), each in a process of its own that opens the file afresh. With a seek index (an MP4's sample tables, a
// Matroska file's Cues) a seek reads a few megabytes near where it lands; without one, ffmpeg reads the file from its start
// up to there, every time. On an 81-minute 1440p60 VP9 file a look stalled on in the field (9 Dec 2026) that is 2 GB a
// frame and 247 GB an overview: 14 to 36 s a look and minutes an overview, where the same file with its index takes 3 to 5
// s (looks-repro, 15 Dec 2026). Whether a file has one, ffprobe does not say; so this asks the file itself, once: one probe
// seeks a quarter of the way in and reads ten seconds of packets, ffmpeg says how many bytes it read, and a probe that read
// most of the file before that point found no index. The same packets give the gap between keyframes.
import type { ClientToolContext } from "./context";
import { shortHash } from "./media";
import type { SeekIndexWord } from "./lookReport";

/** A file smaller than this is read from its start quickly enough that it needs no probe: its frames are seeked. */
export const SMALL_FILE_BYTES = 128 * 1024 * 1024;
/** Where the probe seeks, as a share of the file's length. */
export const PROBE_AT = 0.25;
/** Seconds of packets the probe reads after its seek: enough to meet two keyframes of an ordinary file. */
export const PROBE_WINDOW_S = 10;
/** A probe that read at least this much more than the stretch it meant to read, and at least half of everything before
 *  its seek point, found no index. With one it reads a few megabytes. */
const SCAN_FLOOR_BYTES = 32 * 1024 * 1024;
/** Revision of the probe and its rule: part of the saved answer's name, so a changed rule probes again. */
const PROBE_REV = 1;

export interface SeekIndex {
  index: SeekIndexWord;
  /** Megabytes the probe read. */
  seek_mb: number;
  /** The median gap between the keyframes the probe met, ms. Absent when it met fewer than two. */
  gop_ms?: number;
}

/** The bytes ffmpeg or ffprobe says its input read ("Statistics: N bytes read", printed at `-v verbose` when it closes the
 *  file). The largest such line: an output says "bytes written". Null when none says. */
export function bytesRead(stderr: string): number | null {
  let most: number | null = null;
  for (const m of stderr.matchAll(/Statistics:\s*(\d+)\s+bytes read/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && (most === null || n > most)) most = n;
  }
  return most;
}

/** The times of the keyframes in ffprobe's `-show_entries packet=pts_time,flags -of csv=p=0` output, in order. */
export function keyframeTimes(csv: string): number[] {
  const out: number[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*([^,\s]*)/.exec(line);
    if (m && m[2].startsWith("K")) {
      const t = Number(m[1]);
      if (Number.isFinite(t)) out.push(t);
    }
  }
  return out.sort((a, b) => a - b);
}

/** The median of the gaps between consecutive keyframes, in whole milliseconds. Undefined with fewer than two. */
export function gopMs(keys: readonly number[]): number | undefined {
  const gaps: number[] = [];
  for (let i = 1; i < keys.length; i++) {
    const g = keys[i] - keys[i - 1];
    if (Number.isFinite(g) && g > 0) gaps.push(g);
  }
  if (!gaps.length) return undefined;
  gaps.sort((a, b) => a - b);
  const mid = gaps.length >> 1;
  const median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return Math.max(1, Math.round(median * 1000));
}

/** What a probe that read `readBytes` says about the index of a file of `size` bytes and `duration` seconds that it
 *  probed at `at` seconds for `window` seconds. A file read through from its start up to the seek point has none; one
 *  that read the stretch it asked for and little else has one. */
export function indexVerdict(o: {
  readBytes: number;
  size: number;
  duration: number;
  at: number;
  window: number;
}): SeekIndexWord {
  const { readBytes, size, duration, at, window } = o;
  if (!(size > 0) || !(duration > 0) || !(readBytes >= 0)) return "present";
  const share = (s: number): number => (size * Math.min(Math.max(s, 0), duration)) / duration;
  const before = share(at);
  const asked = share(Math.min(at + window, duration)) - before;
  return readBytes - asked > Math.max(SCAN_FLOOR_BYTES, before / 2) ? "missing" : "present";
}

const known = new Map<string, SeekIndex>();

/** A probe under way, shared by every look that asks about its file meanwhile. Each look stops waiting at its own Stop;
 *  the probe itself is stopped once no look waits for it, so a look's Stop never costs the others their answer, and
 *  leaves no process behind. */
interface Probing {
  answer: Promise<SeekIndex | null>;
  waiting: number;
  stop: AbortController;
}
const probing = new Map<string, Probing>();

/** Tests only. */
export function __resetSeekIndex(): void {
  known.clear();
  probing.clear();
}

/** Whether a seek in `path` (`size` bytes, `duration` seconds) reads only near where it lands. Asked of the file once:
 *  the answer is kept for the session and in the project's look cache. Null when it cannot be told (a small file, which
 *  needs no probe; a probe that failed or was stopped; this look stopped): the look then seeks as it always did. */
export async function seekIndexOf(
  ctx: ClientToolContext,
  path: string,
  size: number,
  duration: number,
): Promise<SeekIndex | null> {
  if (!(size >= SMALL_FILE_BYTES) || !(duration > PROBE_WINDOW_S * 2)) return null;
  const key = `${path}|${size}|r${PROBE_REV}`;
  const have = known.get(key);
  if (have) return have;
  if (ctx.signal?.aborted) return null;
  let shared = probing.get(key);
  if (!shared) {
    const stop = new AbortController();
    const entry: Probing = { stop, waiting: 0, answer: Promise.resolve(null) };
    entry.answer = probe({ ...ctx, signal: stop.signal }, path, size, duration, key)
      .catch(() => null)
      .finally(() => {
        if (probing.get(key) === entry) probing.delete(key);
      });
    probing.set(key, entry);
    shared = entry;
  }
  return waitFor(shared, key, ctx.signal);
}

/** One look's wait for a shared probe: the answer, or null at once when the look is stopped first. The last look to
 *  stop waiting stops the probe, and a look that asks after that starts a probe of its own. */
function waitFor(
  shared: Probing,
  key: string,
  signal: AbortSignal | undefined,
): Promise<SeekIndex | null> {
  shared.waiting += 1;
  return new Promise((resolve) => {
    let left = false;
    const leave = (answer: SeekIndex | null): void => {
      if (left) return;
      left = true;
      signal?.removeEventListener("abort", onStop);
      shared.waiting -= 1;
      resolve(answer);
    };
    const onStop = (): void => {
      leave(null);
      if (shared.waiting > 0) return;
      if (probing.get(key) === shared) probing.delete(key);
      shared.stop.abort();
    };
    signal?.addEventListener("abort", onStop, { once: true });
    void shared.answer.then(leave);
  });
}

async function probe(
  ctx: ClientToolContext,
  path: string,
  size: number,
  duration: number,
  key: string,
): Promise<SeekIndex | null> {
  const saved = await ctx.store
    .prepareArtifact(`inspect/ix_${shortHash(key)}.json`)
    .catch(() => null);
  if (saved && (await ctx.store.exists(saved).catch(() => false))) {
    try {
      const v = JSON.parse(await ctx.store.readText(saved)) as SeekIndex;
      if (v && (v.index === "present" || v.index === "missing")) {
        known.set(key, v);
        return v;
      }
    } catch {
      /* a damaged answer is asked again */
    }
  }
  if (ctx.signal?.aborted) return null;
  const at = duration * PROBE_AT;
  const r = await ctx.runner.run(
    "ffprobe",
    [
      "-v",
      "verbose",
      "-hide_banner",
      "-select_streams",
      "v:0",
      "-read_intervals",
      `${at.toFixed(3)}%+${PROBE_WINDOW_S}`,
      "-show_entries",
      "packet=pts_time,flags",
      "-of",
      "csv=p=0",
      path,
    ],
    ctx.signal,
  );
  const read = bytesRead(r.stderr);
  if (r.code !== 0 || read === null || ctx.signal?.aborted) return null;
  const gop = gopMs(keyframeTimes(r.stdout));
  const answer: SeekIndex = {
    index: indexVerdict({ readBytes: read, size, duration, at, window: PROBE_WINDOW_S }),
    seek_mb: Math.round(read / 1e6),
    ...(gop ? { gop_ms: gop } : {}),
  };
  known.set(key, answer);
  if (saved) await ctx.store.writeText(saved, JSON.stringify(answer)).catch(() => undefined);
  return answer;
}

// Preview audio, bounded by the CLIP rather than the file.
//
// Web Audio can only schedule an AudioBuffer, and decodeAudioData needs a whole container —
// so decoding a source directly costs O(the file), which is how a 1.84 GB recording crashed
// the app. Instead ffmpeg (already bundled) extracts just the span the clip actually plays
// into a small cached WAV, and that is what gets decoded. This is Premiere's "conform", and
// it is why a 5-second clip taken from a multi-GB source costs ~1 MB instead of ~1.8 GB.
//
// It also decouples preview from the container: ffmpeg reads Matroska/Opus (which the file
// above turned out to be, despite its .mp4 name) and hands back plain PCM.
//
// The extract is as long as the clip (about 11.5 MB a minute), so it is never read whole either:
// wavChunks.ts reads it by range, a chunk at a time (art-daddy/backlog#268).
//
// The sound engine and the timeline's waveform ask for the same window at the same moment. Each
// used to run `ffmpeg -y` straight into the cached file, so one could read it while another was
// still writing it, or had just emptied it, and the sound engine then kept that window silent for
// the session (art-daddy/backlog#146). So one run per file at a time, shared by everyone who asks,
// writes a temporary file that is renamed into place; and a file is reused only when it is whole.
// A run that fails, hangs, or outlives its project is an error its callers hear and can retry:
// "no sound" is kept only for a source with no sound in it.
//
// A trim, a split or an undo gives a clip a new window, and each new window used to be extracted
// afresh although its sound was already on disk: on a 3-hour video, 2 GB of it for every trim
// (art-daddy/backlog#289). An extract's name now says which source file (its path, size,
// when it was last written, the file system's record of it, and its first and last bytes: sourceKey) and
// which window it holds, so a window that lies inside one on disk, or inside one being made, is read from
// there and runs no ffmpeg. Where the platform has no record of the file, a change in its middle could go
// unseen, so only a window's own extract is read.
//
// That is right only where the longer extract holds, at every moment, the sound an extract of the window
// itself would hold there. So every extract is made with its frame N the source's sound N/48000 s after
// its window's start (inStep), whatever that sound does: it may start after the picture, stop for a
// while, or change its sample rate. Two things break it. The export closes a gap of up to 0.1 s in a
// clip's sound, counted from the clip's own start, and the preview does as the export does; so the sound
// after such a gap lies early in an extract that starts before the gap, and at its own time in one that
// starts after it. And where a file times its sound in whole milliseconds, two extracts that start at
// different moments put the same sound up to one apart (soundOf). So each run finds out how far into its
// window the sound lies where any other extract would have it, the extract's name keeps that, and only a
// window that starts before that point is read from it (serves). Every other window is extracted on its own.
import { type CommandRunner, stderrExcerpt } from "../tools/command";
import { currentProjectSession } from "../tools/coordinator";
import { shortHash } from "../tools/media";
import type { ProjectStoreAccess } from "../tools/store";
import { RangeIgnoredError } from "./rangeRead";
import { resolveSourceUrl } from "./resolve";
import { type Extract, HEAD_BYTES, WavReader, openExtract, wavFinished } from "./wavChunks";

/** The recipe an extract was made by, in its name: bump it when a change to the extraction changes what
 *  an extract holds, so one an older recipe made is never read again. */
const CONFORM_REV = 4;
/** How far before a window's start its run starts decoding. A decoder that starts mid-file drops what
 *  it decodes first (AAC: its first frame, 1024 samples), so a window decoded from its own start lost
 *  those of its first samples that fell in that frame, and its sound played up to 21 ms early, by an
 *  amount that changed with where the window started: a trim moved a clip's sound against its
 *  picture. Decoded from a second before and cut at the start by the timestamps, every window holds
 *  the source's sound at its own times, which a window read from a longer extract relies on. */
const PRE_ROLL_MS = 1_000;

/** The longest gap in a clip's sound the export closes, in seconds: it fills a longer one with silence
 *  (render.ts, `aresample=async=1`). */
const CLOSE_S = 0.1;
/** The same for sound a decoder already brought to one format (extract), where ffmpeg loses a few samples
 *  at the change of format: a gap of two samples or more is filled, so what follows keeps its time. */
const CLOSE_ONE_FORMAT_S = 0.00003;
/** How much sound past a window's end goes through the filters: the gaps closed in a window can bring
 *  sound forward by CLOSE_S at most, so the window is always filled to its end. */
const SPARE_MS = 200;
/** What a run says of a long silence it left seconds out of: those seconds times this, plus the frame of
 *  the extract they go back in at. */
const SECONDS_OUT = 1e10;

/** The filters that put a window's sound in step with the window: frame N of what comes out is the sound
 *  N/48000 s after its start. The window starts `intoMs` after the point the run starts decoding at.
 *
 *  The window is cut out first, so nothing before it can move it. Then each piece of its sound gets its
 *  place: its own, by its timestamps, or right after the sound before it where the gap or the overlap
 *  between them is at most `closeS`. The resampler does as the export's does: it puts silence where the
 *  places leave a gap, and drops what overlaps. (min_comp makes it pad a start under a millisecond late
 *  too: left out, the whole window would play that much early.)
 *
 *  The resampler makes the silence of a gap in one piece, in memory: 1.4 GB for an hour. So all but two or
 *  three seconds of a silence longer than 30 s, or than a hundredth of a long window (so there are never
 *  more than a hundred), are left out here and put back after (extract).
 *
 *  The expression also says what it did, one number a line on stderr (reportOf): 0 when ffmpeg sets the
 *  filters up; -1 minus the whole ms into the window at which the sound first leaves its own times; and
 *  the seconds left out of a long silence, with their place (SECONDS_OUT). */
function inStep(intoMs: number, durMs: number, closeS: number): string {
  const endMs = durMs + SPARE_MS;
  const longS = Math.max(30, durMs / 100_000);
  // Places are in samples from the window's start. The numbered registers keep their values from one
  // piece of sound to the next. The last evaluation is of the end of the stream, not of a piece.
  const place = [
    // 0: where the sound so far ends. 1: where this piece belongs. 2: the gap between them, below 0
    // for an overlap. 3: whether the piece keeps its own place.
    `st(1,PTS-round(${intoMs}*SR/1000))`,
    "st(2,ld(1)-ld(0))",
    `st(3,not(N)+gt(abs(ld(2)),${closeS}*SR))`,
    "if(not(N),print(0,16))",
    // 4: whether the sound has left its own times: at a gap that is closed, or at any overlap.
    "if(N*not(ld(4))*ld(2)*(not(ld(3))+lt(ld(2),0))," +
      "st(4,1);print(-1-floor(min(ld(0),ld(1))/SR*1000),16))",
    // 5: the whole seconds left out of the silence before this piece. 6: all those left out so far.
    `st(5,if(gt(ld(2),${longS}*SR)*lt(ld(1),${endMs}*SR/1000),floor(ld(2)/SR)-2,0))`,
    `if(ld(5),print(ld(5)*${SECONDS_OUT}+round(ld(0)*48000/SR)+24000,16))`,
    "st(6,ld(6)+ld(5)*SR)",
    // 7: where the piece goes.
    "st(7,if(ld(3),ld(1),ld(0)))",
    "st(0,ld(7)+S)",
    "ld(7)-ld(6)",
  ].join(";");
  return (
    `atrim=start=${seconds(intoMs)}:end=${seconds(intoMs + endMs)},asetpts='${place}',` +
    `aresample=48000:async=1:min_comp=0.000001:min_hard_comp=${closeS}:first_pts=0`
  );
}

/** Milliseconds as ffmpeg takes them. */
const seconds = (ms: number): string => (ms / 1000).toFixed(3);

/** What a run said of the sound it made (inStep). */
interface Report {
  /** How many times ffmpeg set the filters up: again, from nothing, wherever the sound's format changes. */
  starts: number;
  /** The long silences seconds were left out of, in order, and the frame each one's go back in at. */
  out: { seconds: number; at: number }[];
  /** How many whole ms into the window the sound first leaves its own times, or may have: ffmpeg says
   *  itself where it takes a jump in the timestamps for an error and removes it. */
  brokenMs: number;
}

function reportOf(stderr: string): Report {
  const said = Array.from(stderr.matchAll(/^\[Eval @ [^\]]*\] (\S+)\s*$/gm), (m) => Number(m[1]));
  const unknown =
    said.some(Number.isNaN) || /timestamp discontinuity|invalid dropping/.test(stderr);
  return {
    starts: said.filter((n) => n === 0).length,
    out: said
      .filter((n) => n >= SECONDS_OUT)
      .map((n) => ({ seconds: Math.floor(n / SECONDS_OUT), at: n % SECONDS_OUT })),
    brokenMs: unknown ? 0 : Math.min(Infinity, ...said.filter((n) => n < 0).map((n) => -1 - n)),
  };
}

/** A window of a source, in whole milliseconds: what an extract is made of, and what a clip asks for. */
interface MsWindow {
  fromMs: number;
  durMs: number;
}

/** The name, without its ending, of the extracts by this recipe of the window `w` of the source file
 *  `source` names (sourceKey). The window is in the name, so one look at the folder finds every extract
 *  of a source and what each holds. */
const extractName = (source: string, w: MsWindow): string =>
  `audio_r${CONFORM_REV}_${source}_${w.fromMs}_${w.durMs}`;
/** The name of a finished extract by this recipe, which ends in how far it is sure (Made), and nothing
 *  else: one an older recipe made, or a run's temporary file, never matches. */
const EXTRACT_NAME = new RegExp(
  `^audio_r${CONFORM_REV}_([0-9a-f]{12})_(\\d{1,12})_(\\d{1,12})_(\\d{1,12})\\.wav$`,
);

/** Whether the window `w` holds all of `ask`. */
const holds = (w: MsWindow, ask: MsWindow): boolean =>
  w.fromMs <= ask.fromMs && ask.fromMs + ask.durMs <= w.fromMs + w.durMs;
const sameWindow = (a: MsWindow, b: MsWindow): boolean =>
  a.fromMs === b.fromMs && a.durMs === b.durMs;

/** How many bytes at each end of a source file name its extracts (sourceKey). */
const ENDS_BYTES = 64 * 1024;

/** What names a source file's extracts: its path; its size and last write where the platform can tell
 *  them; the file system's record of it (fileRecord), whose change time a rewrite moves even when the
 *  size and the write time are put back; and a digest of its first and last ENDS_BYTES. All read on
 *  every ask, without reading the file between its ends, so no extract of a file is read for another
 *  file put at the same path, nor for the same file changed only in its middle. `recorded` is false
 *  where there is no record, and then such a change could go unseen. Not seen at all: a change between
 *  the ends that leaves the record as it was (on Windows, one written through a memory-mapped view). */
async function sourceKey(
  store: ProjectStoreAccess,
  abs: string,
): Promise<{ key: string; recorded: boolean }> {
  const stamp = await store.fileStamp?.(abs).catch(() => null);
  const size = stamp?.size;
  const record = await store.fileRecord?.(abs);
  const head = await store.readHead?.(abs, ENDS_BYTES).catch(() => null);
  const tail =
    typeof size === "number" && size > ENDS_BYTES
      ? await store.readRange?.(abs, size - ENDS_BYTES, ENDS_BYTES).catch(() => null)
      : null;
  const said = [abs, size ?? "", stamp?.mtimeMs ?? "", record ?? "", digest(head), digest(tail)];
  return { key: shortHash(said.join("|")), recorded: !!record };
}

/** A 32-bit FNV-1a of `bytes`, with their length; "" where they could not be read. */
function digest(bytes: Uint8Array | null | undefined): string {
  if (!bytes) return "";
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return `${bytes.length}:${h.toString(16)}`;
}

/** A run is taken for stuck only when the file it writes has not grown for this long: its callers
 *  hear it failed, it is stopped, and the next caller starts afresh. ffmpeg writes this recipe's
 *  output in 32 KiB pieces, at 192,000 bytes a second of sound (48 kHz, two channels, 16 bits), so a
 *  run that makes sound even only as fast as it plays grows its file about every 0.17 s. The longest
 *  quiet stretch of a healthy run is its start (opening, probing and seeking the source, before the
 *  first piece), which a minute covers on a slow disk. */
const STALL_MS = 60_000;
/** How often a run's file is measured. */
const PROGRESS_POLL_MS = 1_000;
/** A far backstop on a run's whole length however it progresses, never the measure of a healthy one:
 *  two minutes plus four times the window's length, so a run at a quarter of real time still ends. */
export const conformDeadlineMs = (seconds: number): number => 120_000 + seconds * 4_000;
/** How often a run looks whether the project it was started for is still open. */
const SESSION_POLL_MS = 250;

/** The clip's sound could not be made: a failure to try again later, never "no sound". */
export class ConformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConformError";
  }
}

/** Where the sound of a window asked for is: the extract `wav`, from `skipMs` into it, `lengthMs`
 *  long. `exact` when the extract is of that very window, so all of the file is its sound. */
export interface WindowSound {
  wav: string;
  skipMs: number;
  lengthMs: number;
  exact: boolean;
}

/** An extract on disk, whole, and the window of its source it holds. */
interface Made {
  wav: string;
  of: MsWindow;
  /** How many ms from its start on a window read from it may start: up to there it holds what an extract
   *  of that window would. 0 when only its very own window may be read from it. */
  sureMs: number;
}

/** Whether the sound of the window `ask` may be read from the extract `made`: it is of that very window, or
 *  it holds that window and is sure where it starts. The one rule for reading a window from another's
 *  extract, whether that is found on disk or waited for. */
const serves = (made: Made, ask: MsWindow): boolean =>
  sameWindow(made.of, ask) || (holds(made.of, ask) && ask.fromMs - made.of.fromMs < made.sureMs);

/** What a source file's sound is to an extract (soundOf): there is none; its clock is fine enough that two
 *  extracts put the same sound within one frame of 48 kHz of each other; or it is too coarse for that, or
 *  not known. */
type Sound = "none" | "fine" | "coarse";

/** A run finding or making an extract that holds its window. */
interface Run extends MsWindow {
  /** The project session and the source file it extracts from: only a run of the same can hold a
   *  window asked for. */
  group: string;
  /** Known long before the run ends. Never rejects. */
  sound: Promise<Sound>;
  /** Null when the source has no sound. */
  done: Promise<Made | null>;
}
/** The runs finding or making an extract, by project session, source file and window. A caller whose
 *  window is the same, or lies inside one being made, waits for that run rather than start a second
 *  ffmpeg; a caller after the project was closed and opened again is in another session, so it never
 *  waits on a run from before. */
const making = new Map<string, Run>();

/** How the preview gets an ffmpeg it can run. Overridable so tests (and the web build, which
 *  has no sidecar) can decline without reaching for Tauri. */
let runnerFor: () => Promise<CommandRunner | null> = async () => {
  const { platform } = await import("../platform");
  if (!platform.capabilities.localTools) return null;
  const { TauriCommandRunner } = await import("../tools/tauri");
  return new TauriCommandRunner();
};

/** DI hook: swap the ffmpeg used to conform preview audio (null = no conform available). */
export function setPreviewAudioRunner(fn: () => Promise<CommandRunner | null>): void {
  runnerFor = fn;
}

/** The ffmpeg every preview consumer conforms with, or null where there is none. */
export function previewRunner(): Promise<CommandRunner | null> {
  return runnerFor().catch(() => null);
}

export interface ConformDeps {
  store: ProjectStoreAccess;
  runner: CommandRunner;
}

/** Where the sound of `[inSec, outSec)` of `src` is: an extract on disk that holds that window, and
 *  where in it. An extract of the same source file, made or being made, that this window may be read
 *  from (serves) is used as it is, so a trim, a split or an undo inside a window already extracted runs
 *  no ffmpeg (art-daddy/backlog#289); otherwise this window is extracted once and reused after. With
 *  `own`, only an extract of this very window will do, for a reader that cannot read a part of a file;
 *  and only that where the platform has no record of the source (sourceKey).
 *  Null when the span has no audio (a source with no sound track, or an offline file, which a relink
 *  retries), which the caller must treat as "nothing to play". The file is handed out only once it
 *  is whole: a caller that asks while it is being made waits for that run. A run that fails, or
 *  that hangs or outlives its project, rejects with a ConformError for every caller of its window,
 *  and the next caller starts a fresh run; a caller of a window inside it starts its own window's
 *  run at once instead, and rejects only when that one fails too. */
export async function conformWindow(
  deps: ConformDeps,
  src: string,
  inSec: number,
  outSec: number,
  own = false,
): Promise<WindowSound | null> {
  const abs = await deps.store.resolveRef(src);
  if (!abs) return null;
  // Whole milliseconds, the start and the end each rounded on its own, so the halves of a split meet
  // where the window they were cut from has the cut, and lie inside it.
  const fromMs = Math.round(Math.max(0, inSec) * 1000);
  const ask: MsWindow = { fromMs, durMs: Math.round(Math.max(0, outSec) * 1000) - fromMs };
  if (!(ask.durMs > 0)) return null;
  const { key: source, recorded } = await sourceKey(deps.store, abs);
  const only = own || !recorded;
  const at = await deps.store.prepareArtifact(`preview/${extractName(source, ask)}`);
  const there = await onDisk(deps.store, at, source, ask, only);
  if (!live(deps.store)) throw new ConformError("the project was closed");
  if (there) return located(there, ask);
  // Looked up and claimed with no await between, so two callers can never both start a run for one
  // window, nor one for a window that lies inside a window being made.
  const session = currentProjectSession(deps.store.projectDir);
  const group = `${deps.store.projectDir}\u0000${session}\u0000${source}`;
  const id = `${group}\u0000${ask.fromMs}\u0000${ask.durMs}${only ? "\u0000own" : ""}`;
  const start = (): Run => {
    let sound!: Promise<Sound>;
    const done = guarded(deps.store, abs, ask.durMs / 1000, async (signal, writing) => {
      // An extract the window may be read from may have been finished since the look above.
      const found = onDisk(deps.store, at, source, ask, only);
      sound = found.then((made) => (made ? "fine" : soundOf(deps, abs, signal)));
      return (await found) ?? (await extract(deps, abs, ask, at, sound, signal, writing));
    });
    const run: Run = { ...ask, group, sound, done };
    void done
      .catch(() => undefined)
      .finally(() => {
        if (making.get(id) === run) making.delete(id);
      });
    making.set(id, run);
    return run;
  };
  // This window's own run settles it, for every caller. A longer window's may not: this window may start
  // where that extract is not sure; or that run fails, on a part of the source this window never reaches,
  // or for being as long as it is (too slow, stuck). Then this window is tried on its own, at once.
  for (let alone = only; ; alone = true) {
    const run = making.get(id) ?? (alone ? undefined : covering(group, ask)) ?? start();
    try {
      // From a source with a coarse clock only a window with the same start is read (extract), so a
      // later one does not wait for the end of a run that cannot serve it.
      const later = run.fromMs !== ask.fromMs;
      if (later && (await Promise.race([run.sound, run.done])) === "coarse") continue;
      const got = await run.done;
      if (!got || serves(got, ask)) return got && located(got, ask);
    } catch (e) {
      if (sameWindow(run, ask) || !live(deps.store)) throw e;
    }
  }
}

/** Where in the extract `got` the window `ask`, which it holds, is. */
function located(got: Made, ask: MsWindow): WindowSound {
  const skipMs = ask.fromMs - got.of.fromMs;
  const exact = skipMs === 0 && got.of.durMs === ask.durMs;
  return { wav: got.wav, skipMs, lengthMs: ask.durMs, exact };
}

/** The shortest run being made of the same source whose window holds `ask`. */
function covering(group: string, ask: MsWindow): Run | undefined {
  let best: Run | undefined;
  for (const run of making.values())
    if (run.group === group && holds(run, ask) && !(best && best.durMs <= run.durMs)) best = run;
  return best;
}

/** The shortest whole extract of the source `source` on disk that the window `ask` may be read from (this
 *  very window's own when it is there: no other that holds it is as short), or with `only` this very
 *  window's only. `at` is where this window's own would be, so its folder is where they all are. Null
 *  where there is none, or the platform cannot list a folder. A file a run died in, or that a run is
 *  still writing under its temporary name, is not taken. */
async function onDisk(
  store: ProjectStoreAccess,
  at: string,
  source: string,
  ask: MsWindow,
  only: boolean,
): Promise<Made | null> {
  const dir = at.slice(0, at.lastIndexOf("/"));
  const found: Made[] = [];
  for (const e of (await store.readDir?.(dir).catch(() => null)) ?? []) {
    const m = e.isDirectory ? null : EXTRACT_NAME.exec(e.name);
    if (!m || m[1] !== source) continue;
    const [fromMs, durMs, sureMs] = m.slice(2).map(Number);
    const made: Made = { wav: `${dir}/${e.name}`, of: { fromMs, durMs }, sureMs };
    if (only ? sameWindow(made.of, ask) : serves(made, ask)) found.push(made);
  }
  found.sort((a, b) => a.of.durMs - b.of.durMs || a.of.fromMs - b.of.fromMs);
  for (const f of found) if (await whole(store, f.wav)) return f;
  return null;
}

/** False once the project the store was opened for has been closed (or closed and opened again). */
const live = (store: ProjectStoreAccess): boolean => store.sessionLive?.() !== false;

/** `work` watched until it ends. Whichever comes first settles every caller: its end; the file it
 *  writes (`writing` names it, anew for each it starts) not growing for STALL_MS; its project closing;
 *  or the far backstop of conformDeadlineMs. All but the first also stop it: its signal aborts, so
 *  ffmpeg is killed, and a run that finishes anyway renames nothing into place (extract). Where the
 *  platform cannot measure a file (no size for the source either), only the backstop judges how long it
 *  runs. */
function guarded<T>(
  store: ProjectStoreAccess,
  source: string,
  seconds: number,
  work: (signal: AbortSignal, writing: (path: string) => void) => Promise<T>,
): Promise<T> {
  const stop = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const quit = (why: string): void => {
      if (stop.signal.aborted) return;
      const e = new ConformError(why);
      stop.abort(e);
      done();
      reject(e);
    };
    const limit = conformDeadlineMs(seconds);
    const deadline = setTimeout(() => quit(`no sound after ${Math.round(limit / 1000)} s`), limit);
    const watch = setInterval(() => {
      if (!live(store)) quit("the project was closed");
    }, SESSION_POLL_MS);
    let output: string | null = null;
    let size = -1;
    let quietSince = Date.now();
    let measurable: boolean | null = null;
    let measuring = false;
    const measure = async (): Promise<void> => {
      measurable ??= typeof (await store.byteSize?.(source).catch(() => null)) === "number";
      if (!measurable) return;
      const now = output === null ? null : await store.byteSize(output).catch(() => null);
      if (now !== null && now > size) {
        size = now;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= STALL_MS) {
        quit(`its file did not grow for ${STALL_MS / 1000} s`);
      }
    };
    const progress = setInterval(() => {
      if (measuring || stop.signal.aborted) return;
      measuring = true;
      void measure().finally(() => (measuring = false));
    }, PROGRESS_POLL_MS);
    const done = (): void => {
      clearTimeout(deadline);
      clearInterval(watch);
      clearInterval(progress);
    };
    const writing = (path: string): void => {
      output = path;
      size = -1;
      quietSince = Date.now();
    };
    work(stop.signal, writing).then(
      (v) => {
        done();
        resolve(v);
      },
      (e) => {
        done();
        reject(e);
      },
    );
  });
}

/** What every run writes: 48 kHz, two channels, 16 bits. */
const STEREO_48K = ["-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le"];

/** Extract the sound of `window` of the source file `abs` into an extract named after `at`. Null when the
 *  source has no sound.
 *
 *  Every step writes a temporary file of its own, and the last one is renamed into place only when every
 *  step ended cleanly and nothing stopped them, so the file a reader is handed is never one ffmpeg is
 *  still writing, and a run that fails, dies or was given up on leaves nothing a later call would take
 *  for a finished extract. */
async function extract(
  deps: ConformDeps,
  abs: string,
  window: MsWindow,
  at: string,
  sound: Promise<Sound>,
  signal: AbortSignal,
  writing: (path: string) => void,
): Promise<Made | null> {
  const temps: string[] = [];
  /** One run of ffmpeg that writes the window's sound: its file, and what it said on stderr. */
  const step = async (args: string[]): Promise<{ file: string; stderr: string }> => {
    const file = `${at}.tmp-${Math.random().toString(36).slice(2, 8)}.wav`;
    temps.push(file);
    writing(file);
    // Every line is printed, a repeated one too: the filters' report may hold the same line twice.
    const said = ["-y", "-hide_banner", "-loglevel", "repeat+warning"];
    // Past 4 GiB (over six hours) a WAV's header needs RF64's 64-bit sizes.
    const wav = [...STEREO_48K, "-rf64", "auto", file];
    const all = [...said, ...args, "-t", seconds(window.durMs), ...wav];
    return { file, stderr: await ffmpeg(deps, all, file, signal) };
  };
  try {
    // -ss BEFORE -i seeks by index instead of decoding up to the point, so the cost is the window, not
    // the offset into a long recording. It lands PRE_ROLL_MS early (never at 0: a seek to the start
    // drops the first frame too), and the filters cut that stretch off, to the sample.
    const seekMs = window.fromMs - PRE_ROLL_MS;
    const intoMs = seekMs > 0 ? PRE_ROLL_MS : window.fromMs;
    const source = [...(seekMs > 0 ? ["-ss", seconds(seekMs)] : []), "-i", abs, "-vn"];
    let made = await step([...source, "-af", inStep(intoMs, window.durMs, CLOSE_S)]);
    let report = reportOf(made.stderr);
    const oneFormat = report.starts <= 1;
    if (!oneFormat) {
      // ffmpeg sets its filters up anew where the sound changes its rate or its channels, and they then
      // count from nothing again. So the window is made once more from sound already brought to one
      // format, by a decoder that reads what a first output wrote (-dec): its filters are set up once.
      await deps.store.remove(made.file).catch(() => undefined);
      const all = ["-t", seconds(intoMs + window.durMs + SPARE_MS), ...STEREO_48K];
      const filters = `[dec:0]${inStep(intoMs, window.durMs, CLOSE_ONE_FORMAT_S)}[a]`;
      made = await step([
        ...[...source, ...all, "-f", "null", "-"],
        ...["-dec", "0:0", "-filter_complex", filters, "-map", "[a]"],
      ]);
      report = reportOf(made.stderr);
    }
    if (report.out.length > 0) {
      // Each repeats a second of the silence that was left, so only that second is held in memory. Its
      // timestamps run ahead of its samples, and -t cuts by them, so they are counted anew.
      const back = report.out.map((o) => `aloop=loop=${o.seconds}:size=48000:start=${o.at}`);
      made = await step(["-i", made.file, "-af", [...back, "asetpts=N"].join(",")]);
    }
    // At least 1: two extracts that start at the same moment decode and place the same sound alike,
    // whatever its clock and its gaps. Not where its format changes: a window that ends before the change
    // is made by the first run alone, which closes gaps the second fills.
    const inTime = (await sound) === "fine" ? report.brokenMs : 0;
    const sureMs =
      oneFormat && report.starts === 1 ? Math.min(window.durMs, Math.max(1, inTime)) : 0;
    const wav = `${at}_${sureMs}.wav`;
    if (signal.aborted) throw signal.reason;
    await deps.store.rename(made.file, wav).catch((e) => {
      console.warn(`[conform] rename failed ${made.file} -> ${wav}: ${String(e)}`);
      throw new ConformError("the clip's sound could not be put in place");
    });
    return { wav, of: window, sureMs };
  } catch (e) {
    if (signal.aborted) throw signal.reason;
    // A source with no sound track makes ffmpeg fail too: that is "no sound". Anything else (a failed
    // run, a rename the platform refused, as Windows does a file another process holds) is a failure
    // the caller tries again later.
    if ((await sound) === "none") return null;
    throw e;
  } finally {
    for (const file of temps) await deps.store.remove(file).catch(() => undefined);
  }
}

/** Run ffmpeg with `args`, which write `file`: what it said on stderr. Rejects when it was stopped, when it
 *  failed, or when it left no file. */
async function ffmpeg(
  deps: ConformDeps,
  args: string[],
  file: string,
  signal: AbortSignal,
): Promise<string> {
  const r = await deps.runner
    .run("ffmpeg", args, signal)
    .catch((e) => ({ code: -1, stdout: "", stderr: String(e) }));
  if (signal.aborted) throw signal.reason;
  if (r.code === 0 && (await deps.store.exists(file))) return r.stderr;
  const why = stderrExcerpt(r.stderr, 300);
  console.warn(`[conform] ffmpeg failed file=${file} code=${r.code} stderr=${why}`);
  throw new ConformError("the clip's sound could not be extracted");
}

/** What the sound of `abs` is to an extract, asked of the file itself, anew for every extract: its answer
 *  turns a failed run into "no sound", so it must be about the file as it is now. A probe that cannot
 *  answer says "coarse", so that a failure stays one, and nothing is read from an extract that may not
 *  hold it.
 *
 *  A run starts at a whole ms and decodes from up to a second before its window, so two windows' runs round
 *  the same sound's times differently. With a clock that counts samples, or one of at least 48 kHz, they
 *  come to within a frame of 48 kHz of each other; at a rate that has no whole number of samples in a ms,
 *  only from 44.1 kHz up. Matroska and WebM count in whole ms: there two runs can differ by half of one. */
async function soundOf(deps: ConformDeps, abs: string, signal: AbortSignal): Promise<Sound> {
  try {
    const show = ["-show_entries", "stream=sample_rate,time_base", "-of", "csv=p=0"];
    const args = ["-v", "error", "-select_streams", "a", ...show, abs];
    const r = await deps.runner.run("ffprobe", args, signal);
    if (r.code !== 0) return "coarse";
    const tracks = r.stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
    if (tracks.length === 0) return "none";
    const fine = tracks.every((line) => {
      const [, rate, clock] = (/^([1-9]\d*),1\/(\d+)$/.exec(line.trim()) ?? []).map(Number);
      const counts = clock >= 48_000 || clock % rate === 0;
      return counts && (rate >= 44_100 || rate % 1000 === 0);
    });
    return fine ? "fine" : "coarse";
  } catch {
    return "coarse";
  }
}

/** Whether `wav` is there, finished and complete (wavFinished). One a run died in, one cut short since, or
 *  one whose size or bytes the platform cannot tell is not: its window is extracted again. */
async function whole(store: ProjectStoreAccess, wav: string): Promise<boolean> {
  const size = await store.byteSize?.(wav).catch(() => null);
  const head = await store.readHead?.(wav, HEAD_BYTES).catch(() => null);
  if (typeof size !== "number" || !head) return false;
  return wavFinished(async (from, to) => {
    if (to < head.length || head.length >= size) return head.subarray(from, to + 1);
    const part = await store.readRange?.(wav, from, to + 1 - from).catch(() => null);
    return part ?? new Uint8Array(0);
  }, size);
}

/** The sound of `[inSec, outSec)` of `src`, opened for reading: the one way the preview's readers
 *  (the sound engine, the timeline's waveform) get a clip's sound (see openExtract for how it may be
 *  read). Null when the span has no sound. A window read from a longer extract is read by range, only
 *  its part of that file; where the file server will not serve ranges, the window gets an extract of
 *  its own, which openExtract may read whole. A read that fails, because the file went away after it
 *  was made or could not be read, is tried once more on a fresh conform; a second failure is
 *  thrown, so the caller can try again later instead of keeping the clip silent. */
export async function openWindowSound(
  deps: ConformDeps,
  src: string,
  inSec: number,
  outSec: number,
): Promise<Extract | null> {
  let own = false;
  for (let failed = false; ;) {
    const got = await conformWindow(deps, src, inSec, outSec, own);
    if (!got) return null;
    const url = await resolveSourceUrl(deps.store, got.wav);
    if (!url) return null;
    try {
      if (!got.exact) return await openPart(url, got);
      return await openExtract(url, async () => (await deps.store.byteSize?.(got.wav)) ?? null);
    } catch (e) {
      // Not a failure of the file: a part of a longer one cannot be read here (see above).
      if (e instanceof RangeIgnoredError && !own) {
        own = true;
        continue;
      }
      if (failed) throw e;
      failed = true;
    }
  }
}

/** The window `got` locates, read from the longer extract at `url` that holds it. Null when the
 *  extract ends before the window starts (its source ends there), as the window's own would hold
 *  nothing. Rejects with RangeIgnoredError where the file server will not serve byte ranges. */
async function openPart(url: string, got: WindowSound): Promise<Extract | null> {
  const reader = await WavReader.open(url);
  if (!reader) return null;
  const frames = (ms: number): number => Math.round((ms * reader.format.rate) / 1000);
  // Both ends from the extract's start, so the parts of a split meet at one frame at any rate.
  const from = frames(got.skipMs);
  const part = reader.slice(from, frames(got.skipMs + got.lengthMs) - from);
  return part ? { kind: "chunks", reader: part } : null;
}

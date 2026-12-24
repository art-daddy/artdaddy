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
// afresh although its sound was already on disk: on a 3-hour video, 2.2 GB and minutes of ffmpeg for
// every trim (art-daddy/backlog#289). An extract's name now says which source file (its path, size
// and when it was last written) and which window it holds, so a window that lies inside one on disk,
// or inside one being made, is read from there and runs no ffmpeg. Only a window that reaches past
// every extract of its source is extracted, and only that window.
//
// Reading a window from a longer extract takes frame N of that file to be N/48000 s after its window's
// start, so every extract is made that way, whatever the source's sound does: a phone or screen
// recording whose sound starts after its picture, or stops for a while in the middle, gets silence
// there, as the export gives it (IN_STEP). An extract used to start at the first sound there was and
// close every hole, so the clip played that sound early, and a trim read from it played another
// second of the source than the export does (art-daddy/backlog#289, review F1). A file put back at the
// same path with the same size and write time is told apart by its first and last bytes (sourceKey).
import { transcode } from "../media/transcode";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { currentProjectSession } from "../tools/coordinator";
import { shortHash } from "../tools/media";
import type { ProjectStoreAccess } from "../tools/store";
import { RangeIgnoredError } from "./rangeRead";
import { resolveSourceUrl } from "./resolve";
import { type Extract, HEAD_BYTES, WavReader, openExtract, wavFinished } from "./wavChunks";

/** The recipe an extract was made by, in its name: bump it when a change to the extraction changes what
 *  an extract holds, so one an older recipe made is never read again. 3: silence where the source's
 *  sound starts late or has a hole (IN_STEP). */
const CONFORM_REV = 3;

/** How far before a window's start its run starts decoding. A decoder that starts mid-file drops what
 *  it decodes first (AAC: its first frame, 1024 samples), so a window decoded from its own start lost
 *  those of its first samples that fell in that frame, and its sound played up to 21 ms early, by an
 *  amount that changed with where the window started: a trim moved a clip's sound against its
 *  picture. Decoded from a second before and cut at the start by the timestamps, every window holds
 *  the source's sound at its own times, which a window read from a longer extract relies on. */
const PRE_ROLL_MS = 1_000;

/** The filter every extract's sound goes through, the export's own first step for a clip's sound
 *  (render.ts): the sound's timestamps say where it lies, not the order it comes in. Where it starts
 *  after the window's start, silence comes first; a hole of 0.1 s or more in it is filled with silence
 *  (a shorter one is closed, as the export closes it). So frame N of an extract is N/48000 s after its
 *  window's start, whatever the source, and so is frame N of a window read from a longer extract.
 *  Where the sound has no such gap it adds nothing to a window. `-ss` before `-i` makes the seek point
 *  0 (the file's start with no seek) and cuts the frames decoded before it there, to the sample, so the
 *  sound starts at 0; where a seek leaves it starting a little later (a decoder drops the first frame
 *  it decodes after a seek, AAC), the silence put there lies in the pre-roll the cut at the window's
 *  start drops. min_comp is lower than the export's 1 ms so that a start under a millisecond late is
 *  padded too: left unpadded, the whole window would play that much early. async=1 only ever adds
 *  silence or drops sound across a gap, it never stretches or squeezes it (that is async above 1), and
 *  the 48 kHz 16-bit conversion is the one converter it replaces, the same one ffmpeg put there before:
 *  at 48 kHz no sample of a window changes; at another rate the conversion now starts at the seek point
 *  rather than at the first frame decoded, which can move a window extracted on its own by a fraction
 *  of a sample. apad would pad only the end; adelay needs the start probed first, and fills no hole. */
const IN_STEP = "aresample=48000:async=1:min_comp=0.000001:first_pts=0";

/** A window of a source, in whole milliseconds: what an extract is made of, and what a clip asks for. */
interface MsWindow {
  fromMs: number;
  durMs: number;
}

/** The name of the extract, by this recipe, of the window `w` of the source file `source` names
 *  (sourceKey). The window is in the name, so one look at the folder finds every extract of a source
 *  and what each holds. */
const extractName = (source: string, w: MsWindow): string =>
  `audio_r${CONFORM_REV}_${source}_${w.fromMs}_${w.durMs}.wav`;
/** The name of an extract by this recipe, and nothing else: one an older recipe made, or a run's
 *  temporary file (transcode), never matches. */
const EXTRACT_NAME = new RegExp(
  `^audio_r${CONFORM_REV}_([0-9a-f]{12})_(\\d{1,12})_(\\d{1,12})\\.wav$`,
);

/** Whether the window `w` holds all of `ask`. */
const holds = (w: MsWindow, ask: MsWindow): boolean =>
  w.fromMs <= ask.fromMs && ask.fromMs + ask.durMs <= w.fromMs + w.durMs;

/** How many bytes at each end of a source file name its extracts (sourceKey). */
const ENDS_BYTES = 64 * 1024;

/** What names a source file's extracts: its path; its size and last write where the platform can tell
 *  them; and a digest of its first and last ENDS_BYTES, read on every ask, so no extract of a file is
 *  read for another file put at the same path, even one put back with the same size and write time
 *  (restored from a backup, copied by a tool that keeps the time): its header or its index, at one end
 *  or the other, differs. A file that matches in all of these, both ends byte for byte, is taken for
 *  the same file. */
async function sourceKey(store: ProjectStoreAccess, abs: string): Promise<string> {
  const stamp = await store.fileStamp?.(abs).catch(() => null);
  const size = stamp?.size;
  const head = await store.readHead?.(abs, ENDS_BYTES).catch(() => null);
  const tail =
    typeof size === "number" && size > ENDS_BYTES
      ? await store.readRange?.(abs, size - ENDS_BYTES, ENDS_BYTES).catch(() => null)
      : null;
  return shortHash(`${abs}|${size ?? ""}|${stamp?.mtimeMs ?? ""}|${digest(head)}|${digest(tail)}`);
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
}

/** A run finding or making an extract that holds its window. */
interface Run extends MsWindow {
  /** The project session and the source file it extracts from: only a run of the same can hold a
   *  window asked for. */
  group: string;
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
 *  where in it. An extract of the same source file, made or being made, whose window holds this one
 *  is used as it is, so a trim, a split or an undo inside a window already extracted runs no ffmpeg
 *  (art-daddy/backlog#289); otherwise this window is extracted once and reused after. With `own`,
 *  only an extract of this very window will do, for a reader that cannot read a part of a file. Null
 *  when the span has no audio (a source with no sound track, or an offline file, which a relink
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
  const source = await sourceKey(deps.store, abs);
  const wav = await deps.store.prepareArtifact(`preview/${extractName(source, ask)}`);
  const there = own ? null : await onDisk(deps.store, wav, source, ask);
  if (!live(deps.store)) throw new ConformError("the project was closed");
  if (there) return located(there, ask);
  // Looked up and claimed with no await between, so two callers can never both start a run for one
  // window, nor one for a window that lies inside a window being made.
  const session = currentProjectSession(deps.store.projectDir);
  const group = `${deps.store.projectDir}\u0000${session}\u0000${source}`;
  const id = `${group}\u0000${ask.fromMs}\u0000${ask.durMs}${own ? "\u0000own" : ""}`;
  const start = (): Run => {
    const done = guarded(deps.store, abs, ask.durMs / 1000, async (signal, writing) => {
      // An extract that holds the window may have been finished since the look above.
      const now = own ? null : await onDisk(deps.store, wav, source, ask);
      if (now) return now;
      return (await extract(deps, abs, ask, wav, signal, writing)) ? { wav, of: ask } : null;
    });
    const run: Run = { ...ask, group, done };
    void done
      .catch(() => undefined)
      .finally(() => {
        if (making.get(id) === run) making.delete(id);
      });
    making.set(id, run);
    return run;
  };
  // A run of a longer window failing is not this window's failure: it may have failed on a part of the
  // source this window never reaches, or for being as long as it is (too slow, stuck). So this window
  // is then tried on its own, at once, once (review F7). A run of this very window failing is its
  // failure, for every caller.
  for (let retried = false; ; retried = true) {
    const joined = making.get(id) ?? (own || retried ? undefined : covering(group, ask));
    const job = joined ?? start();
    try {
      const got = await job.done;
      return got && located(got, ask);
    } catch (e) {
      const longer =
        joined !== undefined && (joined.fromMs !== ask.fromMs || joined.durMs !== ask.durMs);
      if (!longer || retried || !live(deps.store)) throw e;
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

/** The shortest whole extract of the source `source` on disk whose window holds `ask` (this very
 *  window's own when it is there: no other that holds it is as short). `wav` is where this window's
 *  own would be, so its folder is where they all are. Null where there is none, or the platform
 *  cannot list a folder. A file a run died in, or that a run is still writing under its temporary
 *  name, is not taken. */
async function onDisk(
  store: ProjectStoreAccess,
  wav: string,
  source: string,
  ask: MsWindow,
): Promise<Made | null> {
  const dir = wav.slice(0, wav.lastIndexOf("/"));
  const found: Made[] = [];
  for (const e of (await store.readDir?.(dir).catch(() => null)) ?? []) {
    const m = e.isDirectory ? null : EXTRACT_NAME.exec(e.name);
    if (!m || m[1] !== source) continue;
    const of: MsWindow = { fromMs: Number(m[2]), durMs: Number(m[3]) };
    if (holds(of, ask)) found.push({ wav: `${dir}/${e.name}`, of });
  }
  found.sort((a, b) => a.of.durMs - b.of.durMs || a.of.fromMs - b.of.fromMs);
  for (const f of found) if (await whole(store, f.wav)) return f;
  return null;
}

/** False once the project the store was opened for has been closed (or closed and opened again). */
const live = (store: ProjectStoreAccess): boolean => store.sessionLive?.() !== false;

/** `work` watched until it ends. Whichever comes first settles every caller: its end; the file it
 *  writes (`writing` names it) not growing for STALL_MS; its project closing; or the far backstop
 *  of conformDeadlineMs. All but the first also stop it: its signal aborts, so ffmpeg is killed, and
 *  a run that finishes anyway renames nothing into place (transcode). Where the platform cannot
 *  measure a file (no size for the source either), only the backstop judges how long it runs. */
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
    work(stop.signal, (path) => (output = path)).then(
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

async function extract(
  deps: ConformDeps,
  abs: string,
  window: MsWindow,
  wav: string,
  signal: AbortSignal,
  writing: (path: string) => void,
): Promise<string | null> {
  if (await whole(deps.store, wav)) return wav;
  // Written to a temporary file of its own and renamed onto `wav` only on a clean exit that was
  // not stopped (transcode), so the file a reader is handed is never one ffmpeg is still writing,
  // and a run that fails, dies or was given up on leaves nothing a later call would take for a
  // finished extract. The temporary file is the run's last argument: its growth is the run's
  // progress.
  const runner: CommandRunner = {
    run: (program, args, ...rest) => {
      writing(args[args.length - 1]);
      return deps.runner.run(program, args, ...rest);
    },
  };
  // -ss BEFORE -i seeks by index instead of decoding up to the point, so the cost is the window, not
  // the offset into a long recording. It lands PRE_ROLL_MS early (never at 0: a seek to the start
  // drops the first frame too), and -ss after -i decodes that stretch and drops it, to the sample.
  // ffmpeg applies -af before that cut, so the silence IN_STEP adds is cut with the sound it lies
  // among, by the same timestamps.
  const seekMs = window.fromMs - PRE_ROLL_MS;
  const intoMs = seekMs > 0 ? PRE_ROLL_MS : window.fromMs;
  const made = await transcode(
    deps.store,
    runner,
    wav,
    [
      ...(seekMs > 0 ? ["-ss", (seekMs / 1000).toFixed(3)] : []),
      "-i",
      abs,
      ...(intoMs > 0 ? ["-ss", (intoMs / 1000).toFixed(3)] : []),
      "-t",
      (window.durMs / 1000).toFixed(3),
      "-vn",
      "-af",
      IN_STEP,
      "-ac",
      "2",
      "-ar",
      "48000",
      "-c:a",
      "pcm_s16le",
    ],
    signal,
  );
  if (made) return wav;
  if (signal.aborted) throw signal.reason;
  // Nothing was put in place. A source with no sound track makes ffmpeg exit non-zero with no
  // output: that is "no sound". Anything else (a failed run, a rename the platform refused, as
  // Windows does a file another process holds) is a failure the caller tries again later.
  if (!(await hasSound(deps, abs))) return null;
  throw new ConformError("the clip's sound could not be extracted");
}

/** Whether `abs` has a sound track, asked of the probe placement asks (sourceHasAudio). A probe that
 *  cannot answer counts as yes, so the failure is taken for ffmpeg's, not the media's. */
async function hasSound(deps: ConformDeps, abs: string): Promise<boolean> {
  try {
    const { sourceHasAudio } = await import("../timeline/placement");
    const ctx = { runner: deps.runner, store: deps.store } as unknown as ClientToolContext;
    return await sourceHasAudio(ctx, abs);
  } catch {
    return true;
  }
}

/** Whether `wav` is there and finished. A file an older version wrote in place can be one a run
 *  died in, or one a second run tore; it is made again rather than reused. Where the platform
 *  cannot read a file's head or size, a file that is there is taken as it is. */
async function whole(store: ProjectStoreAccess, wav: string): Promise<boolean> {
  if (!(await store.exists(wav))) return false;
  const size = await store.byteSize?.(wav).catch(() => null);
  const head = await store.readHead?.(wav, HEAD_BYTES).catch(() => null);
  if (typeof size !== "number" || !head) return true;
  return wavFinished(head, size);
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

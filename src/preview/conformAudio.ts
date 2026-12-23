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
import { transcode } from "../media/transcode";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { currentProjectSession } from "../tools/coordinator";
import { shortHash } from "../tools/media";
import type { ProjectStoreAccess } from "../tools/store";
import { RangeIgnoredError } from "./rangeRead";
import { resolveSourceUrl } from "./resolve";
import { type Extract, HEAD_BYTES, WavReader, openExtract, wavFinished } from "./wavChunks";

/** Bump when the extraction arguments change, so stale cached WAVs are not reused. */
const CONFORM_REV = 2;

/** How far before a window's start its run starts decoding. A decoder that starts mid-file drops what
 *  it decodes first (AAC: its first frame, 1024 samples), so a window decoded from its own start lost
 *  those of its first samples that fell in that frame, and its sound played up to 21 ms early, by an
 *  amount that changed with where the window started: a trim moved a clip's sound against its
 *  picture. Decoded from a second before and cut at the start by the timestamps, every window holds
 *  the source's sound at its own times, which a window read from a longer extract relies on. */
const PRE_ROLL_MS = 1_000;

/** A window of a source, in whole milliseconds: what an extract is made of, and what a clip asks for. */
interface MsWindow {
  fromMs: number;
  durMs: number;
}

/** The name of the extract of the window `w` of the source file `source` names (sourceKey). The
 *  window is in the name, so one look at the folder finds every extract of a source and what each
 *  holds. */
const extractName = (source: string, w: MsWindow): string =>
  `audio_${source}_${w.fromMs}_${w.durMs}.wav`;
/** An extract's name, and nothing else: a run's temporary file (transcode) never matches. */
const EXTRACT_NAME = /^audio_([0-9a-f]{12})_(\d{1,12})_(\d{1,12})\.wav$/;

/** Whether the window `w` holds all of `ask`. */
const holds = (w: MsWindow, ask: MsWindow): boolean =>
  w.fromMs <= ask.fromMs && ask.fromMs + ask.durMs <= w.fromMs + w.durMs;

/** What names a source file's extracts: its path, and its size and last write where the platform can
 *  tell them, so a file replaced at the same path never plays the sound of the one it replaced. */
async function sourceKey(store: ProjectStoreAccess, abs: string): Promise<string> {
  const stamp = await store.fileStamp?.(abs).catch(() => null);
  return shortHash(`${abs}|${stamp?.size ?? ""}|${stamp?.mtimeMs ?? ""}|r${CONFORM_REV}`);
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
 *  that hangs or outlives its project, rejects with a ConformError for every caller, and the next
 *  caller starts a fresh run. */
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
  let job = making.get(id) ?? (own ? undefined : covering(group, ask));
  if (!job) {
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
    job = run;
  }
  const got = await job.done;
  return got && located(got, ask);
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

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
import { transcode } from "../media/transcode";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { currentProjectSession } from "../tools/coordinator";
import { shortHash } from "../tools/media";
import type { ProjectStoreAccess } from "../tools/store";
import { resolveSourceUrl } from "./resolve";
import { type Extract, HEAD_BYTES, openExtract, wavFinished } from "./wavChunks";

/** Bump when the extraction arguments change, so stale cached WAVs are not reused. */
const CONFORM_REV = 1;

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

/** The run making each extract, by project session and file. A second caller waits for it rather
 *  than start a second ffmpeg on the same file; a caller after the project was closed and opened
 *  again is in another session, so it never waits on a run from before. */
const making = new Map<string, Promise<string | null>>();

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

/** Absolute path of the WAV holding `[inSec, outSec)` of `src`'s audio, extracting it once
 *  and reusing it after. Null when the span has no audio (a source with no sound track, or an
 *  offline file, which a relink retries), which the caller must treat as "nothing to play". The
 *  path is handed out only once the file is whole: a caller that asks while the file is being made
 *  waits for that run. A run that fails, or that hangs or outlives its project, rejects with a
 *  ConformError for every caller, and the next caller starts a fresh run. */
export async function conformWindow(
  deps: ConformDeps,
  src: string,
  inSec: number,
  outSec: number,
): Promise<string | null> {
  const abs = await deps.store.resolveRef(src);
  if (!abs) return null;
  const from = Math.max(0, inSec);
  const dur = Math.max(0, outSec - from);
  if (dur <= 0) return null;
  const key = shortHash(`${abs}|${from.toFixed(3)}|${dur.toFixed(3)}|r${CONFORM_REV}`);
  const wav = await deps.store.prepareArtifact(`preview/audio_${key}.wav`);
  if (!live(deps.store)) throw new ConformError("the project was closed");
  // Looked up and claimed with no await between, so two callers can never both start a run.
  const id = `${deps.store.projectDir}\u0000${currentProjectSession(deps.store.projectDir)}\u0000${wav}`;
  let job = making.get(id);
  if (!job) {
    const run = guarded(deps.store, abs, dur, (signal, writing) =>
      extract(deps, abs, from, dur, wav, signal, writing),
    );
    void run
      .catch(() => undefined)
      .finally(() => {
        if (making.get(id) === run) making.delete(id);
      });
    making.set(id, run);
    job = run;
  }
  return job;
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
  from: number,
  dur: number,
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
  const made = await transcode(
    deps.store,
    runner,
    wav,
    [
      // -ss BEFORE -i seeks by index instead of decoding up to the point, so the cost is the
      // window, not the offset into a long recording.
      "-ss",
      from.toFixed(3),
      "-t",
      dur.toFixed(3),
      "-i",
      abs,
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
 *  read). Null when the span has no sound. A read that fails, because the file went away after it
 *  was made or could not be read, is tried once more on a fresh conform; a second failure is
 *  thrown, so the caller can try again later instead of keeping the clip silent. */
export async function openWindowSound(
  deps: ConformDeps,
  src: string,
  inSec: number,
  outSec: number,
): Promise<Extract | null> {
  for (let attempt = 0; ; attempt++) {
    const wav = await conformWindow(deps, src, inSec, outSec);
    if (!wav) return null;
    const url = await resolveSourceUrl(deps.store, wav);
    if (!url) return null;
    try {
      return await openExtract(url, async () => (await deps.store.byteSize?.(wav)) ?? null);
    } catch (e) {
      if (attempt > 0) throw e;
    }
  }
}

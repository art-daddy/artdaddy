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
import { transcode } from "../media/transcode";
import type { CommandRunner } from "../tools/command";
import { shortHash } from "../tools/media";
import type { ProjectStoreAccess } from "../tools/store";
import { resolveSourceUrl } from "./resolve";
import { type Extract, HEAD_BYTES, openExtract, wavFinished } from "./wavChunks";

/** Bump when the extraction arguments change, so stale cached WAVs are not reused. */
const CONFORM_REV = 1;

/** The run making each extract, by project and file. A second caller waits for it rather than
 *  start a second ffmpeg on the same file. */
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
 *  and reusing it after. Null when the span has no audio (a silent video), which the caller
 *  must treat as "nothing to play" rather than "not ready yet". The path is handed out only once
 *  the file is whole: a caller that asks while the file is being made waits for that run. */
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
  // Looked up and claimed with no await between, so two callers can never both start a run.
  const id = `${deps.store.projectDir}\u0000${wav}`;
  let job = making.get(id);
  if (!job) {
    job = extract(deps, abs, from, dur, wav).finally(() => making.delete(id));
    making.set(id, job);
  }
  return job;
}

async function extract(
  deps: ConformDeps,
  abs: string,
  from: number,
  dur: number,
  wav: string,
): Promise<string | null> {
  if (await whole(deps.store, wav)) return wav;
  // Written to a temporary file and renamed onto `wav` only on a clean exit (transcode), so the
  // file a reader is handed is never one ffmpeg is still writing, and a run that fails or dies
  // leaves nothing a later call would take for a finished extract.
  const made = await transcode(deps.store, deps.runner, wav, [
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
  ]);
  // A source with no audio track exits non-zero and writes nothing; that is a legitimate
  // answer ("silent"), not a failure to retry forever.
  return made ? wav : null;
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

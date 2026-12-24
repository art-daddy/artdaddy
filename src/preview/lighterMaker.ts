// Makes one video's LIGHTER COPY (lighterCopy.ts): its picture at 720 on the shorter side, without sound, in the app's
// own folder for them. Called by the background lane only (store/lighterLane.ts), one at a time.
//
// On screen a copy stands for its original, so one that ends early, or that was made of a file since changed, must never
// be found. ffmpeg writes it under a temporary name (media/transcode.ts); it gets its own when ffmpeg has ended well; it
// is checked for being whole; and only then its record is written. Without the record no reader finds it.
import { kindOf } from "../media/formats";
import { transcode } from "../media/transcode";
import { resolveExportResources } from "../platform/host";
import type { RenderProgress } from "../timeline/ffmpegProgress";
import type { CommandRunner } from "../tools/command";
import { numOrNull, probePath } from "../tools/media";
import { joinPath, type LibraryClip, type ProjectStoreAccess } from "../tools/store";
import { COPY_PICTURE } from "./copyRecipe";
import {
  finishedLighterCopy,
  LIGHTER_FOLDER,
  LIGHTER_FREE_FLOOR_BYTES,
  LIGHTER_SHORT_SIDE,
  lighterKey,
  type LighterRecord,
  lighterRel,
  wantsLighterCopy,
} from "./lighterCopy";
import { decodeAnswers } from "./nativeDecode";
import { webNoRel, webOkRel } from "./proxyPaths";

/** What became of one that was asked for:
 *  - `made` now, or `there` already;
 *  - `not-needed`: this file gets none (too small, not of a kind a copy shows as it is, or played from a copy already);
 *  - `later`: not now (its file is away, nobody has looked at it yet, or the disk is too full);
 *  - `stopped` by the caller's signal;
 *  - `failed`. */
export type LighterOutcome = "made" | "there" | "not-needed" | "later" | "stopped" | "failed";

export interface LighterResult {
  outcome: LighterOutcome;
  /** What the copy takes on disk, when there is one. */
  bytes: number;
}

export interface LighterOptions {
  signal: AbortSignal;
  /** The library's row for the file, when the caller holds it (tools/store.ts `fileIdentity`). */
  known?: LibraryClip;
  /** The bytes free where `path` is, or null when that cannot be told. */
  freeBytes?: (path: string) => Promise<number | null>;
}

const freeWhere = async (path: string): Promise<number | null> =>
  (await resolveExportResources(path)).destination_free_bytes;

const only = (outcome: LighterOutcome): LighterResult => ({ outcome, bytes: 0 });

/** Make the lighter copy of `source` unless it is there, is not wanted, or cannot be made now. */
export async function makeLighterCopy(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  source: string,
  { signal, known, freeBytes = freeWhere }: LighterOptions,
): Promise<LighterResult> {
  const abs = await store.resolveRef(source);
  if (!abs) return only("later");
  if (kindOf(abs) !== "video") return only("not-needed");
  const identity = await store.fileIdentity(abs, known);
  const cache = await store.lighterCopies();
  if (!identity || !cache) return only("not-needed");
  const there = await finishedLighterCopy(store, identity);
  if (there) return { outcome: "there", bytes: there.record.bytes };
  const key = lighterKey(identity);
  if ((await cache.get(LIGHTER_FOLDER, key)) === NONE) return only("not-needed");

  // Only for an original the preview plays itself (mediaProxy.ts marks each video it looked at): one it cannot play has
  // a copy already, as light as this one would be. And only where the web view decodes H.264 right, or it could not
  // show this copy either.
  const answers = await decodeAnswers();
  if (!answers.h264) return only("not-needed");
  const marked = (rel: string): Promise<boolean> => store.exists(joinPath(store.projectDir, rel));
  if (!(await marked(webOkRel(abs, answers))))
    return only((await marked(webNoRel(abs, answers))) ? "not-needed" : "later");

  const probe = await probePath(runner, abs, { decodeFacts: true, signal });
  if (signal.aborted) return only("stopped");
  if (probe.ok !== true) return only("failed");
  const video = probe.video as Record<string, unknown> | null;
  if (!video || !wantsLighterCopy(video)) return only("not-needed");

  const rel = lighterRel(identity);
  const dest = await cache.placeFor(rel);
  if (!dest) return only("failed");
  const free = await freeBytes(dest);
  if (free !== null && free < LIGHTER_FREE_FLOOR_BYTES) return only("later");
  if (signal.aborted) return only("stopped");

  let last = null as RenderProgress | null;
  const written = await transcode(store, runner, dest, copyArgs(abs), signal, (p) => {
    last = p;
  });
  if (!written) return only(signal.aborted ? "stopped" : "failed");
  // From here on it is finished whatever the signal says: what is left takes a moment, and minutes are behind it.
  const same = (await store.fileIdentity(abs, known)) === identity;
  if (!same || !isWhole(probe, video, last)) {
    await cache.discard(rel);
    // Without ffmpeg's last word (a message lost on its way, tools/tauri.ts) nothing is known of the file itself.
    if (!same || !last?.done) return only("failed");
    // ffmpeg ended well and would write the same again: kept in mind, or every opening of the project would spend
    // those minutes anew.
    await cache.put(LIGHTER_FOLDER, key, NONE);
    return only("not-needed");
  }
  // Counted before its record is written, so that of the two it is the one used longer ago (lighterCopy.ts).
  const bytes = await cache.adopt(rel);
  if (bytes === null) return only("failed");
  const record: LighterRecord = { w: Number(video.width), h: Number(video.height), bytes };
  const kept = await cache.put(LIGHTER_FOLDER, key, record);
  return kept ? { outcome: "made", bytes } : only("failed");
}

/** Kept in the place of a record, for a file whose copy comes out short. */
const NONE = "none";

/** The shorter side comes down to LIGHTER_SHORT_SIDE and the other follows, both even. ffmpeg has turned the picture
 *  upright by then, so a phone's portrait video is 720 wide. */
const SCALE = `scale='if(gt(iw,ih),-2,min(${LIGHTER_SHORT_SIDE},iw))':'if(gt(iw,ih),min(${LIGHTER_SHORT_SIDE},ih),-2)'`;

function copyArgs(abs: string): string[] {
  return [
    "-i",
    abs,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    SCALE,
    ...COPY_PICTURE,
    // Every frame at its own moment, none added or dropped, however unevenly they come (a phone's): what the copy shows
    // at any time is what the original shows then.
    "-fps_mode",
    "passthrough",
    "-enc_time_base",
    "demux",
    "-movflags",
    "+faststart",
  ];
}

/** Whether ffmpeg wrote every frame the file holds, or where the file does not say how many, a picture as long as its
 *  own. It can end well with less:
 *   - a recording cut off in the middle;
 *   - a video trimmed by its edit list (a phone's trim). ffmpeg leaves out what is trimmed away, and the preview, which
 *     reads the frames themselves, does not: at any moment such a copy would show another picture than its original.
 *  Where the file says neither, there is nothing to check by. */
function isWhole(
  probe: Record<string, unknown>,
  video: Record<string, unknown>,
  last: RenderProgress | null,
): boolean {
  const frames = numOrNull(video.nb_frames);
  if (frames !== null) return !!last && last.frame >= frames - 2;
  // The file's own length stands in for its video's only where there is no sound, which may be the longer one.
  const seconds =
    numOrNull(video.duration_s) ?? (probe.has_audio ? null : numOrNull(probe.duration_s));
  if (seconds === null) return true;
  const fps = numOrNull(video.avg_fps) || numOrNull(video.fps) || 0;
  return !!last && last.outMs / 1000 >= seconds - Math.max(0.5, fps > 0 ? 5 / fps : 0);
}

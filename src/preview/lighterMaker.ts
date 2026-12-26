// Makes one video's LIGHTER COPY (lighterCopy.ts): its picture at 720 on the shorter side, without sound, in the app's
// own folder for them. Called by the background lane only (store/lighterLane.ts), one at a time.
//
// On screen a copy stands for its original, so one that shows another picture at some moment, or that was made of a file
// since changed, must never be found. ffmpeg writes it under a temporary name (media/transcode.ts); it gets its own when
// ffmpeg has ended well; its pictures are held against the original's, one by one (pictureTimes.ts); and only then its
// record is written. Without the record no reader finds it.
import { kindOf } from "../media/formats";
import { transcode } from "../media/transcode";
import { resolveExportResources } from "../platform/host";
import { LIGHTER_BUDGET_BYTES } from "../tools/appCache";
import { type CommandRunner, copyRunner } from "../tools/command";
import { probePath } from "../tools/media";
import { joinPath, type LibraryClip, type ProjectStoreAccess } from "../tools/store";
import { COPY_PICTURE } from "./copyRecipe";
import {
  finishedLighterCopy,
  LIGHTER_FOLDER,
  LIGHTER_KEEP_FREE_BYTES,
  LIGHTER_SHORT_SIDE,
  lighterKey,
  type LighterRecord,
  lighterRel,
  wantsLighterCopy,
} from "./lighterCopy";
import { decodeAnswers } from "./nativeDecode";
import { type PictureTimes, pictureTimes, samePictures } from "./pictureTimes";
import { webNoRel, webOkRel } from "./proxyPaths";

/** What became of one that was asked for:
 *  - `made` now, or `there` already;
 *  - `not-needed`: this file gets none (too small, not of a kind a copy shows as it is, or played from a copy already);
 *  - `later`: not now (its file is away, nobody has looked at it yet, or there is no room);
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
  /** The library's row for the file, when the caller holds it (tools/store.ts `fileVersion`). */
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
  const cache = await store.lighterCopies();
  if (!cache) return only("not-needed");
  const version = await store.fileVersion(abs, known);
  if (!version) return only("later");
  const there = await finishedLighterCopy(store, version);
  if (there) return { outcome: "there", bytes: there.record.bytes };
  const key = lighterKey(version);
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

  // Kept in mind, or every opening of the project would find it out anew.
  const never = async (): Promise<LighterResult> => {
    await cache.put(LIGHTER_FOLDER, key, NONE);
    return only("not-needed");
  };
  const original = await pictureTimes(store, abs).catch(() => undefined);
  if (original === undefined) return only("failed");
  if (original === null) return never();

  const most = mostBytes(original);
  if (most > LIGHTER_BUDGET_BYTES) return only("not-needed");
  const rel = lighterRel(version);
  const dest = await cache.placeFor(rel);
  if (!dest) return only("failed");
  const roomy = async (): Promise<boolean> => {
    const free = await freeBytes(dest).catch(() => null);
    return free !== null && free >= most + LIGHTER_KEEP_FREE_BYTES;
  };
  if (!(await roomy()) || !(await cache.makeRoom(rel, most))) return only("later");
  if (signal.aborted) return only("stopped");

  const written = await transcode(store, copyRunner(runner), dest, copyArgs(abs, most), signal);
  if (!written) {
    if (signal.aborted) return only("stopped");
    return only((await roomy()) ? "failed" : "later");
  }
  // From here on it is finished whatever the signal says: what is left takes a moment, and minutes are behind it.
  const copy = await pictureTimes(store, dest).catch(() => undefined);
  if (copy === undefined || (await store.fileVersion(abs, known)) !== version) {
    await cache.discard(rel);
    return only("failed");
  }
  if (!copy || !samePictures(original, copy)) {
    // ffmpeg ended well and would write the same again.
    await cache.discard(rel);
    return never();
  }
  // Counted before its record is written, so that of the two it is the one used longer ago (lighterCopy.ts).
  const bytes = await cache.adopt(rel);
  if (bytes === null) return only("failed");
  const { w, h, clock } = original;
  const record: LighterRecord = { w, h, clock, bytes };
  const kept = await cache.put(LIGHTER_FOLDER, key, record);
  return kept ? { outcome: "made", bytes } : only("failed");
}

/** Kept in the place of a record, for a file no copy can stand for. */
const NONE = "none";

/** The most a copy may take, which ffmpeg is held to and room is made for: its picture at 8 megabits a second for as long
 *  as the original's lasts, the index of its frames, and a little for one of a few seconds. */
function mostBytes({ clock }: PictureTimes): number {
  return Math.ceil(((clock.end - clock.start) / clock.timescale) * 1_050_000) + 4_000_000;
}

/** The shorter side comes down to LIGHTER_SHORT_SIDE and the other follows, both even. ffmpeg has turned the picture
 *  upright by then, so a phone's portrait video is 720 wide. */
const SCALE = `scale='if(gt(iw,ih),-2,min(${LIGHTER_SHORT_SIDE},iw))':'if(gt(iw,ih),min(${LIGHTER_SHORT_SIDE},ih),-2)'`;

function copyArgs(abs: string, most: number): string[] {
  return [
    "-i",
    abs,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    SCALE,
    ...COPY_PICTURE,
    "-maxrate",
    "8M",
    "-bufsize",
    "16M",
    "-fs",
    String(most),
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

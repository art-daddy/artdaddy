// The LIGHTER COPY of a large video: which videos get one, what it is called, and who may never read one
// (art-daddy/backlog#335).
//
// A video above 1080p (4K, 1440p) can be more than a weak PC decodes while it plays. With the setting on
// (lighterSwitch.ts, off unless a person turned it on), the app makes a second, small file of such a video's picture in
// the background (lighterMaker.ts: 720 on its shorter side, no sound), and the preview decodes that one instead.
//
// The rule: a lighter copy is a picture source for the compositor on screen, and for nothing else. Every other reader
// (an export, a look the assistant takes, the words, the sound, the media window) gets the original, and a copy can go at
// any moment with only the sharpness of the screen changing. It is kept from both sides:
//  - handed out in one place: preview/resolve.ts `resolveLighterPicture`, which only the preview's client asks, gives
//    an address the web view can show and never a path;
//  - refused at every door a process is started by (tools/tauri.ts `launchSpec`, and what goes with an export's job in
//    tools/jobSupervisor.ts): a command that would READ one is refused by its name, whatever led there.
//
// A leaf module: the two doors import it.
import { shortHash } from "../tools/hash";
import { copyStandsFor } from "../tools/lookLean";
import type { ProjectStoreAccess } from "../tools/store";

/** The fewest pixels a video has to have for a copy to be worth it: 2560 x 1440. Full HD and what lies near it (DCI 2K,
 *  an ultra-wide 2560 x 1080, a phone's 1080 x 2400) plays as it is. */
export const LIGHTER_MIN_PIXELS = 2560 * 1440;
/** The copy's shorter side, in pixels. */
export const LIGHTER_SHORT_SIDE = 720;
/** No copy is started with less than this free where it would go. */
export const LIGHTER_FREE_FLOOR_BYTES = 10 * 1024 ** 3;
/** Raise it when a copy made by an earlier version must not be shown any more (another size, another recipe:
 *  copyRecipe.ts). The older copies are never asked for again and go as the longest unused. */
export const LIGHTER_REVISION = 1;

/** Pixel formats that can hold a clear part. The copy has none: what lies under the clip would be covered on screen. */
const CAN_BE_CLEAR = /^(?:yuva|gbrap|ya\d|rgba|bgra|argb|abgr|pal8)/;

/** Whether a video of these facts (tools/media.ts `probePath` with the decode facts) gets a copy: large enough, of a
 *  kind an 8-bit copy shows as it is (tools/lookLean.ts `copyStandsFor`: no HDR, no wide gamut), and without clear
 *  parts. What is not known counts as no. */
export function wantsLighterCopy(video: Record<string, unknown> | null | undefined): boolean {
  if (!video) return false;
  const pixels = Number(video.width) * Number(video.height);
  if (!(pixels >= LIGHTER_MIN_PIXELS)) return false;
  return copyStandsFor(video) && !CAN_BE_CLEAR.test(String(video.pix_fmt).trim().toLowerCase());
}

/** The folder of the copies and their records, inside their cache. */
export const LIGHTER_FOLDER = "copies";

/** What a copy's record is kept under: the file's identity (tools/store.ts `fileIdentity`: which file, its size and,
 *  where it can change, when it was written), so a file edited in place never finds the copy of what it was. */
export function lighterKey(identity: string): string {
  return `r${LIGHTER_REVISION}\u0000${identity}`;
}

/** The copy's place in its cache. Its first 24 digits are those of its record's file (tools/appCache.ts), so the two
 *  lie side by side. */
export function lighterRel(identity: string): string {
  const key = lighterKey(identity);
  const digits = `${shortHash(key)}${shortHash(`${key}\u0001`)}`;
  return `${LIGHTER_FOLDER}/${digits}.lighter.r${LIGHTER_REVISION}.mp4`;
}

/** What is kept about a finished copy, written LAST: a copy without it is not finished. */
export interface LighterRecord {
  /** The size the original is shown at, which stays the clip's size on the canvas. */
  w: number;
  h: number;
  /** The copy's own size on disk: another one there is not the file this record was written for. */
  bytes: number;
}

function isRecord(value: unknown): value is LighterRecord {
  const r = value as Partial<LighterRecord> | null;
  return !!r && [r.w, r.h, r.bytes].every((n) => typeof n === "number" && n > 0 && n < Infinity);
}

/** The finished copy of the file `identity`: where it is, the folder it is in, and its record. Null when there is none,
 *  or no place for one on this filesystem. Asking counts as a use of it. */
export async function finishedLighterCopy(
  store: ProjectStoreAccess,
  identity: string,
): Promise<{ path: string; folder: string; record: LighterRecord } | null> {
  const cache = await store.lighterCopies();
  if (!cache) return null;
  const rel = lighterRel(identity);
  // The copy before its record: the one used longer ago goes first when room is needed. A record left alone is a few
  // bytes that say nothing (its copy is not there); a copy left alone would only take room.
  await cache.touch(rel);
  const record = await cache.get<LighterRecord>(LIGHTER_FOLDER, lighterKey(identity));
  if (!isRecord(record)) return null;
  const path = cache.pathOf(rel);
  if ((await store.byteSize(path)) !== record.bytes) return null;
  return { path, folder: cache.root, record };
}

/** A copy's file name, finished or still being written (media/transcode.ts names that one `….tmp-<random>.mp4`), of any
 *  revision. It has no character ffmpeg's filter language would escape, so it is found inside a filter graph too. */
const NAME = /[0-9a-f]{24}\.lighter\.r\d+(?:\.tmp-[0-9a-z]+)?\.mp4/i;

/** Whether `text` (an argument, a list of files, a filter graph) names a lighter copy. */
export function namesLighterCopy(text: string): boolean {
  return NAME.test(text);
}

const REFUSAL =
  "it names a lighter copy, which is a picture for the screen only: the original is what a command reads";

/** Throws when any of `texts` names a lighter copy: for what goes to a process beside its arguments. */
export function refuseNamedLighterCopy(...texts: readonly string[]): void {
  if (texts.some(namesLighterCopy)) throw new Error(REFUSAL);
}

/** Throws when `args` would have `program` READ a lighter copy. Naming one is allowed in one place, the end of an
 *  ffmpeg command, which is where its output is named: that is how a copy is made (lighterMaker.ts). */
export function refuseLighterCopy(program: string, args: readonly string[]): void {
  const last = args.length - 1;
  const writes = program === "ffmpeg" && args[last - 1] !== "-i";
  refuseNamedLighterCopy(...(writes ? args.slice(0, last) : args));
}

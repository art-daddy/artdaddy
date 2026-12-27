// A file the background indexer can never read, marked once (art-daddy/backlog#746). A recording cut off before its
// index fails "moov atom not found ... Invalid data found when processing input" on every try, and so did a Mac's hidden
// companion file an older version took in as a clip: three tries a pass on every project open told us nothing new and
// cost the person's machine the work each time.
//
// The mark is kept in the app cache (appCache.ts), beside the transcripts and loudness figures, so it outlives the
// project open and is never written into a project. It is a cache entry with the cache's rules:
//  - Key: the pass, the file's identity (store.ts `fileIdentity`: its id or path, size and when it was written) and
//    the app's release. A file that is replaced or repaired, or an update that may read it, gets one more try.
//  - One entry per pass: a stream that cannot be decoded for the transcript may still give a preview copy, and two
//    passes marking the same file at once never overwrite each other.
//  - Nothing clears it: it ends when the file or the release changes, or when the cache evicts it (another try).
//  - It only keeps the indexer from asking BY ITSELF. A request for the file (a look, the assistant, Retry on the
//    status bar) is never refused by a mark: it runs, and fails again with why.
//  - Nothing here throws: a mark that cannot be read is no mark, and the file gets its tries as before.
import type { ProjectStoreAccess } from "./store";

/** The indexer's passes a file can be marked for. */
export type UnusablePass = "proxy" | "transcript" | "loudness";

const NAMESPACE = "unusable";

/** ffmpeg's own words for a file it cannot open as media: the same bytes fail the same way every time. */
const NEVER_READABLE = [/moov atom not found/i, /invalid data found when processing input/i];

/** Words that say the failure was the machine's or the moment's, not the file's: with any of them in the text the
 *  file may well read next time, so it is not marked, whatever else the text says. */
const MAY_PASS = [
  /no space|not enough space|disk (?:is )?full|\bENOSPC\b|os error (?:28|112)\b/i,
  /permission denied|access (?:is )?denied|\bEACCES\b|\bEPERM\b|os error (?:5|13)\b/i,
  /used by another process|resource busy|\bEBUSY\b|os error (?:32|33)\b/i,
  /no such file|cannot find the (?:file|path)|\bENOENT\b|os error [23]\b/i,
  /out of memory|cannot allocate|\bENOMEM\b/i,
  /timed? ?out|\bETIMEDOUT\b/i,
  /input\/output error|\bI\/O error|\bEIO\b/i,
  /cancel|abort|stopped/i,
];

/** The text of whatever a job threw or returned as its error: a string, an Error, or anything with a message. Any
 *  other value says nothing of the file. Never throws. */
function textOf(err: unknown): string {
  try {
    if (typeof err === "string") return err;
    const message = (err as { message?: unknown } | null)?.message;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

/** Did this job fail because of the file itself, in a way that no later try can change? Only ffmpeg's own words for a
 *  file it cannot open say so; anything that also names a passing cause (a full disk, a file in use, a drive that went
 *  away, a stop) is not. A failure this cannot tell about is not the file's: it keeps its tries. */
export function isPermanentMediaFailure(err: unknown): boolean {
  const text = textOf(err);
  if (!text || !NEVER_READABLE.some((re) => re.test(text))) return false;
  return !MAY_PASS.some((re) => re.test(text));
}

/** The release this app was built as: an update gets one more try at every marked file. */
function appRelease(): string {
  return typeof __ARTDADDY_RELEASE__ === "string" ? __ARTDADDY_RELEASE__ : "";
}

/** The cache key of `source`'s mark for `pass`, or null when the file cannot be named (offline, no stat, no cache). */
async function markKey(
  store: ProjectStoreAccess,
  source: string,
  pass: UnusablePass,
  release: string,
): Promise<string | null> {
  if (typeof store.resolveRef !== "function" || typeof store.fileIdentity !== "function")
    return null;
  const abs = (await store.resolveRef(source)) ?? null;
  if (!abs) return null;
  const identity = await store.fileIdentity(abs);
  return identity ? `unusable:v1:${release}:${pass}:${identity}` : null;
}

/** Mark `source` as never readable for `pass`, as it is now and under this release. False when the mark could not be
 *  kept (no cache here, the file is gone): the file then gets its tries as before. Never throws. */
export async function markUnusable(
  store: ProjectStoreAccess,
  source: string,
  pass: UnusablePass,
  release = appRelease(),
  now = Date.now(),
): Promise<boolean> {
  try {
    const key = await markKey(store, source, pass, release);
    const cache = key && typeof store.appCache === "function" ? await store.appCache() : null;
    if (!key || !cache) return false;
    return await cache.put(NAMESPACE, key, { at: now });
  } catch {
    return false;
  }
}

/** Is `source`, as it is now, marked as never readable for `pass` under this release? Never throws: a mark that
 *  cannot be read is no mark. */
export async function isMarkedUnusable(
  store: ProjectStoreAccess,
  source: string,
  pass: UnusablePass,
  release = appRelease(),
): Promise<boolean> {
  try {
    const key = await markKey(store, source, pass, release);
    const cache = key && typeof store.appCache === "function" ? await store.appCache() : null;
    if (!key || !cache) return false;
    return (await cache.get<{ at?: unknown }>(NAMESPACE, key)) !== null;
  } catch {
    return false;
  }
}

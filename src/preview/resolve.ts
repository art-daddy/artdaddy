// Resolve a clip `source` (library id / filename / alias / project-relative /
// absolute path) to a URL the webview can actually fetch. On desktop this is a
// Tauri asset URL (convertFileSrc); the ref→absolute-path step reuses the same
// ProjectStoreAccess.resolveRef the tools use, so the preview and the render see
// identical files. Results are cached per (projectDir, source). Main-thread only
// (needs the store + Tauri api); the worker receives already-resolved URLs.
import type { ProjectStoreAccess } from "../tools/store";
import { INTERNAL_DIR, joinPath } from "../tools/store";
import { extAlternation, needsPreviewProxy } from "../media/formats";
import { parsePackIndex } from "../media/stillFrames";
import {
  animIndexRel,
  animPackRel,
  imageProxyRel,
  posterRel,
  proxyRel,
  webNoRel,
  webOkRel,
} from "./proxyPaths";
import { decodeAnswers, unexaminedMayPlay } from "./nativeDecode";
import { finishedLighterCopy, lookedLike } from "./lighterCopy";
import {
  announceLighterCopies,
  giveUpLighterCopy,
  lighterCopiesOn,
  lighterCopyGivenUp,
  lighterRevision,
} from "./lighterSwitch";
import { onMediaDerived } from "./mediaDerived";
import type { LighterShown, StillAnimation } from "./protocol";

export type AssetUrlConverter = (absPath: string) => string | Promise<string>;

// Default: Tauri's asset protocol. Dynamically imported so the browser bundle /
// unit tests never load the Tauri api; tests inject a fake via setAssetUrlConverter.
let convertAsset: AssetUrlConverter = async (p) => {
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  return convertFileSrc(p);
};

/** DI hook (tests / future web adapter): override how an absolute path becomes a URL. */
export function setAssetUrlConverter(fn: AssetUrlConverter): void {
  convertAsset = fn;
}

/** Widens the asset protocol's scope to one file, or to a folder and everything in it. */
export type AssetAccessGrant = (path: string, directory: boolean) => Promise<void>;

let grantAccess: AssetAccessGrant = async (path, directory) => {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("allow_preview_path", { path, directory });
};

/** DI hook (tests): override how the preview is given access to a file. */
export function setAssetAccessGrant(fn: AssetAccessGrant): void {
  grantAccess = fn;
}

// What this run has opened. The scope lives in the Rust process, so a cleared URL cache does not
// close anything and nothing here needs asking twice.
const opened = new Set<string>();

/** Test hook. */
export function _resetAssetAccess(): void {
  opened.clear();
}

async function openToPreview(path: string, directory: boolean): Promise<void> {
  const key = `${directory}\u0000${path}`;
  if (opened.has(key)) return;
  try {
    await grantAccess(path, directory);
    opened.add(key);
  } catch (e) {
    // Best-effort: the URL still goes out, and inside the static scope it plays anyway.
    console.warn(`[resolve] could not open ${path} to the preview`, e);
  }
}

/** The library is the gate (UJ-027). The asset protocol serves only the app's data folder and the
 *  home folder by itself, so footage on a second drive or a camera card, or a project kept there,
 *  played black after every restart. What the open project holds is opened before its URL goes
 *  out: its own folder (library copies, the cache, renders) or a file its library links. */
async function openIfHeld(store: ProjectStoreAccess, abs: string): Promise<void> {
  if (store.resolveWritable(abs) !== null) await openToPreview(store.projectDir, true);
  else if (await store.linksFile(abs)) await openToPreview(abs, false);
}

const PASSTHROUGH = /^(https?|blob|data|asset|tauri):/i;
const cache = new Map<string, string>();
// Separate from `cache` because it memoises a different question: not "what URL is this ref" but
// "is there a proxy standing in for it". Answering that costs a resolveRef plus an `exists` over
// Tauri IPC, and the preview client re-resolves EVERY source whenever the timeline object changes
// -- which is every edit and every pointermove of a drag. Uncached, dragging one clip on a
// four-source timeline meant tens of filesystem round-trips a second, with the worker unable to
// draw the new timeline until all of them came back.
const previewCache = new Map<string, string | null>();
// Same reason: asked for every source on every timeline change. Cleared with the others when a
// stand-in lands, which is when a still's frames appear.
const animCache = new Map<string, StillAnimation | null>();
// And for the lighter copies ({@link resolveLighterPicture}), whose answers also end with their own revision, and with
// the version of the file they were given for.
const lighterCache = new Map<string, LighterAnswer>();
let lighterCachedAt = -1;
const sourceUrlListeners = new Set<() => void>();
let resolutionRevision = 0;

export function onSourceUrlsChanged(listener: () => void): () => void {
  sourceUrlListeners.add(listener);
  return () => {
    sourceUrlListeners.delete(listener);
  };
}

/** Resolve a clip source to a fetchable URL, or null if nothing resolves. */
export async function resolveSourceUrl(
  store: ProjectStoreAccess,
  source: string,
): Promise<string | null> {
  const s = (source ?? "").trim();
  if (!s) return null;
  if (PASSTHROUGH.test(s)) return s;
  const key = `${store.projectDir}\u0000${s}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const revision = resolutionRevision;
  const abs = await store.resolveRef(s);
  if (revision !== resolutionRevision) return resolveSourceUrl(store, s);
  if (!abs) return null;
  await openIfHeld(store, abs);
  const url = await convertAsset(abs);
  if (revision !== resolutionRevision) return resolveSourceUrl(store, s);
  cache.set(key, url);
  return url;
}

/** The thumbnail the project picker shows for the project at `projectDir`. */
export async function projectThumbnailUrl(projectDir: string): Promise<string> {
  await openToPreview(projectDir, true);
  return convertAsset(joinPath(projectDir, INTERNAL_DIR, "thumbnail.jpg"));
}

/** Drop cached resolutions (e.g. after media is re-imported). */
export function clearSourceUrlCache(): void {
  resolutionRevision++;
  cache.clear();
  previewCache.clear();
  animCache.clear();
  lighterCache.clear();
  for (const listener of [...sourceUrlListeners]) listener();
}

onMediaDerived(clearSourceUrlCache);

const PREVIEW_VID_RE = new RegExp(`\\.(${extAlternation("video")})$`, "i");

/** Like {@link resolveSourceUrl}, but prefers a generated H.264 PREVIEW PROXY
 *  when one exists (for sources the WebCodecs preview can't decode, e.g. HEVC),
 *  unless this session's decode answers approve the original; and null (the
 *  poster stands in) for a video whose copy is decided but not made yet, or not
 *  looked at yet where a decode check failed in a way that could show a wrong picture.
 *  The timeline's clip source is unchanged — this only changes what the preview
 *  fetches; the server still renders from the original. */
export async function resolvePreviewUrl(
  store: ProjectStoreAccess,
  source: string,
  /** Told when this begins to wait for the session's decode checks, and when it no longer does. */
  checking?: (waiting: boolean) => void,
): Promise<string | null> {
  const s = (source ?? "").trim();
  const key = `${store.projectDir}\u0000${s}`;
  const memo = previewCache.get(key);
  if (memo !== undefined) return memo;
  const revision = resolutionRevision;
  const url = await resolvePreviewUrlUncached(store, s, checking);
  if (revision !== resolutionRevision) return resolvePreviewUrl(store, s, checking);
  previewCache.set(key, url);
  return url;
}

async function resolvePreviewUrlUncached(
  store: ProjectStoreAccess,
  s: string,
  checking?: (waiting: boolean) => void,
): Promise<string | null> {
  if (s && !PASSTHROUGH.test(s)) {
    // Key off the RESOLVED path, not the ref: a clip stores a bare library id, which
    // has no extension to test and hashes to a key no generator ever wrote. The
    // generator keys by the catalog path, and canonicalSource() reduces the absolute
    // form to that same `library/<id>.<ext>` — so both sides agree for an id, a
    // project-relative path, or an absolute one.
    const abs = (await store.resolveRef(s)) ?? s;
    if (PREVIEW_VID_RE.test(abs)) {
      const proxyAbs = joinPath(store.projectDir, proxyRel(abs));
      checking?.(true);
      const answers = await decodeAnswers();
      checking?.(false);
      const has = (rel: string): Promise<boolean> => store.exists(joinPath(store.projectDir, rel));
      const copied = await store.exists(proxyAbs);
      // An original approved under this session's answers plays as it is, over a copy made while this web view
      // was judged unable to play it (a failing check, art-daddy/backlog#294). Otherwise:
      if (!(await has(webOkRel(abs, answers)))) {
        if (copied) {
          console.debug(`[resolve] preview via proxy ${proxyAbs}`);
          return resolveSourceUrl(store, proxyAbs);
        }
        // Looked at, and the preview cannot play it: its copy is on its way, and the poster stands in.
        if (await has(webNoRel(abs, answers))) return null;
        // Not looked at yet: tried as it is only where no check failed in a way that could show a wrong picture.
        if (!(await unexaminedMayPlay(answers))) return null;
      }
      console.debug(`[resolve] using original ${s}`);
    } else if (needsPreviewProxy(abs)) {
      // A still with no browser decoder (TIFF/HEIC) draws nothing from its original, and an SVG
      // is shown as the PNG drawn from it, the one picture every consumer reads.
      const pngAbs = joinPath(store.projectDir, imageProxyRel(abs));
      if (await store.exists(pngAbs)) return resolveSourceUrl(store, pngAbs);
      console.debug(`[resolve] no image proxy (looked ${pngAbs}); using original ${s}`);
    }
  }
  return resolveSourceUrl(store, s);
}

/** A lighter copy as the compositor is given it: where to fetch it, and how its original is shown. */
export interface LighterPicture extends LighterShown {
  url: string;
}

/** What was answered for a source, and what its file looked like right before (lighterCopy.ts `lookedLike`). */
interface LighterAnswer {
  picture: LighterPicture | null;
  /** The file, where another look at it can change the answer: a copy is shown, or the file was not there. */
  file: string | null;
  looked: string | null;
  at: number;
}

const NO_PICTURE: LighterAnswer = { picture: null, file: null, looked: null, at: 0 };

/** An answer stands this long before its file is looked at again. A drag asks for every source on each move. */
const LOOK_AGAIN_MS = 1000;

/** Which file each lighter copy handed out is of, by its address: {@link lighterPictureFailed}. */
const lighterFiles = new Map<string, string>();

/** The LIGHTER COPY of a video's picture (lighterCopy.ts), for the compositor on screen and for nobody else: only
 *  previewClient.ts may ask for one (lighterCopy.guard.test.ts), and it is given an address, never a path.
 *
 *  `url` is what {@link resolvePreviewUrl} answered for the source: a copy stands in only for an original that plays as
 *  it is. Null with the switch off, without a finished copy of the file as it is now, and whenever anything about it
 *  cannot be told; the original is then what is decoded. Never throws. */
export async function resolveLighterPicture(
  store: ProjectStoreAccess,
  source: string,
  url: string,
): Promise<LighterPicture | null> {
  const s = (source ?? "").trim();
  if (!lighterCopiesOn() || !s || PASSTHROUGH.test(s)) return null;
  const asked = lighterRevision();
  if (lighterCachedAt !== asked) lighterCache.clear();
  lighterCachedAt = asked;
  const key = `${store.projectDir}\u0000${s}\u0000${url}`;
  const revision = resolutionRevision;
  let answer = lighterCache.get(key);
  if (!answer || !(await stillStands(store, answer)))
    answer = await findLighterPicture(store, s, url).catch(() => NO_PICTURE);
  if (revision !== resolutionRevision || asked !== lighterRevision())
    return resolveLighterPicture(store, s, url);
  lighterCache.set(key, answer);
  return answer.picture;
}

/** Looks again at the files whose copies are shown in the project of `store`, for whoever goes on showing one without
 *  asking (previewClient.ts). A file that was written since is news to every reader. Never throws. */
export async function checkLighterPictures(store: ProjectStoreAccess): Promise<void> {
  if (!lighterCopiesOn()) return;
  for (const [key, answer] of [...lighterCache])
    if (answer.picture && key.startsWith(`${store.projectDir}\u0000`))
      if (!(await stillStands(store, answer))) return announceLighterCopies();
}

/** Whether the file still is the one `answer` was given for. */
async function stillStands(store: ProjectStoreAccess, answer: LighterAnswer): Promise<boolean> {
  if (answer.file === null || Math.abs(Date.now() - answer.at) < LOOK_AGAIN_MS) return true;
  const looked = await lookedLike(store, answer.file).catch(() => null);
  if (looked !== answer.looked) return false;
  answer.at = Date.now();
  return true;
}

async function findLighterPicture(
  store: ProjectStoreAccess,
  s: string,
  url: string,
): Promise<LighterAnswer> {
  const abs = await store.resolveRef(s);
  if (!abs || !PREVIEW_VID_RE.test(abs)) return NO_PICTURE;
  // Another address than the original's: it plays from its preview copy, which is as light.
  if (url !== (await resolveSourceUrl(store, s))) return NO_PICTURE;
  const looked = await lookedLike(store, abs);
  if (looked === null) return { picture: null, file: abs, looked, at: Date.now() };
  const version = await store.fileVersion(abs);
  if (!version || lighterCopyGivenUp(version)) return NO_PICTURE;
  const copy = await finishedLighterCopy(store, version);
  if (!copy) return NO_PICTURE;
  await openToPreview(copy.folder, true);
  const address = await convertAsset(copy.path);
  lighterFiles.set(address, version);
  const { w, h, clock } = copy.record;
  return { picture: { url: address, w, h, clock }, file: abs, looked, at: Date.now() };
}

/** The lighter copy at `url` could not be read or decoded: its original is what plays from now on, in every project. */
export function lighterPictureFailed(url: string): void {
  const version = lighterFiles.get(url);
  if (version) giveUpLighterCopy(version);
  announceLighterCopies();
}

/** The generated first-frame POSTER for a video source, if one has been made.
 *
 *  Decoding the first real frame is not instant: the index has to be read and the decoder run
 *  from a keyframe. Until then a video layer has no texture and the compositor shows its black
 *  base — so pressing play on a cold timeline moved the playhead over several seconds of black.
 *  The poster already exists on disk for the timeline thumbnail; this lets the preview stand it
 *  in until a real frame arrives. Null when there is none, which keeps it strictly best-effort. */
export async function resolvePosterUrl(
  store: ProjectStoreAccess,
  source: string,
): Promise<string | null> {
  const s = (source ?? "").trim();
  if (!s || PASSTHROUGH.test(s)) return null;
  const key = `${store.projectDir}\u0000poster\u0000${s}`;
  const memo = previewCache.get(key);
  if (memo !== undefined) return memo;
  const revision = resolutionRevision;
  const abs = (await store.resolveRef(s)) ?? s;
  const posterAbs = joinPath(store.projectDir, posterRel(abs));
  const url = (await store.exists(posterAbs)) ? await resolveSourceUrl(store, posterAbs) : null;
  if (revision !== resolutionRevision) return resolvePosterUrl(store, s);
  previewCache.set(key, url);
  return url;
}

/** The frames an animated still is drawn with, once its pack exists (stillFramePack.ts): where to
 *  fetch them and when each one shows. Null for anything else, and until the pack lands. */
export async function resolveStillAnimation(
  store: ProjectStoreAccess,
  source: string,
): Promise<StillAnimation | null> {
  const s = (source ?? "").trim();
  if (!s || PASSTHROUGH.test(s)) return null;
  const key = `${store.projectDir}\u0000anim\u0000${s}`;
  if (animCache.has(key)) return animCache.get(key)!;
  const revision = resolutionRevision;
  const abs = (await store.resolveRef(s)) ?? s;
  const indexAbs = joinPath(store.projectDir, animIndexRel(abs));
  let found: StillAnimation | null = null;
  if (await store.exists(indexAbs)) {
    const index = parsePackIndex(await store.readText(indexAbs).catch(() => ""));
    const url = index
      ? await resolveSourceUrl(store, joinPath(store.projectDir, animPackRel(abs)))
      : null;
    if (index && url) found = { url, timing: index.timing };
  }
  if (revision !== resolutionRevision) return resolveStillAnimation(store, s);
  animCache.set(key, found);
  return found;
}

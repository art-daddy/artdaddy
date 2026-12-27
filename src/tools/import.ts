// import_media (client tool): bring external media into the project library and
// return a stable `media_ref` id — the portable handle other tools take, so the
// model never has to pass a filesystem path downstream. Three sources: an HTTPS
// `url` or base64 `bytes` are COPIED into the content-addressed library; a local
// `path` (a file, or a directory of media) is LINKED in place — read-only, never
// copied, deletion/GC never follow it (NLE-style referenced media). The id is
// `media_<sha256(bytes)[:12]>`, matching the backend library so the desktop client
// + server agree on ids (byte-identical media dedups to one entry/file).
import { isWebUrl } from "../../scripts/webUrl.mjs";
import { ArtDaddyError } from "../lib/errors";
import type { ClientToolContext } from "./context";
import type { ClientToolRegistry } from "./registry";
import {
  INTERNAL_DIR,
  joinPath,
  type DirEntry,
  type LibraryClip,
  type ProjectStoreAccess,
} from "./store";
import { isMutationRejected, runProjectMutation } from "./coordinator";
import {
  MutationAbortedError,
  ProjectClosingError,
  type MutationOrigin,
} from "../project/MutationGate";
import { encodeVideoForGemini } from "./geminiEncode";
import { undecodableImageReason } from "./imageDims";
import { missingIndexReason } from "../media/mp4Index";
import {
  appleDoubleLeftOut,
  appleDoubleText,
  isAppleDoubleHead,
  isAppleDoubleName,
} from "../media/appleDouble";
import { drawSvgBytes, stillPicturePath } from "../media/stillPicture";
import type { DrawnSvg } from "../media/svgDraw";
import {
  isSvgStill,
  SVG_MAX_BYTES,
  SVG_NOT_ONE,
  svgByContent,
  svgSniff,
  svgTooBig,
  type SvgProblem,
} from "../media/svgPicture";
import { ImportRefusal, importDoor, importReasonOf } from "../media/importReasons";
import { reportMediaImport } from "../api/appEvents";
import { recordImport, type ImportReason } from "../api/editorEvents";
import { projectIdOfDir } from "./dataRoot";
import {
  checkLibraryReadable,
  holdLibraryAnnouncements,
  openLibraryForAppend,
  writeLibraryCatalog,
} from "./libraryCatalog";
import type { CallProgress } from "../store/liveWait";
import { stoppedAnswer } from "../lib/stopped";
import { projectReferences } from "./mediaGc";
import { indexImportedSource, transcriptQueueStatus, type QueueStatus } from "./transcriptQueue";
import {
  acceptedMediaSummary,
  AUDIO_EXTS,
  extOf as typeExtOf,
  filesInWords,
  IMAGE_EXTS,
  SUBTITLE_EXTS,
  unsupportedMediaMessage,
  unsupportedTypeText,
  VIDEO_EXTS,
  type MediaKind,
} from "../media/formats";

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };

const VIDEO_EXT = new Set(VIDEO_EXTS.map((e) => `.${e}`));
const IMAGE_EXT = new Set(IMAGE_EXTS.map((e) => `.${e}`));
const AUDIO_EXT = new Set(AUDIO_EXTS.map((e) => `.${e}`));
const SUBTITLE_EXT = new Set(SUBTITLE_EXTS.map((e) => `.${e}`));
export const MIME_EXT: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/aac": ".aac",
  "audio/mp4": ".m4a",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  // Names servers also send for the same types.
  "video/x-m4v": ".m4v",
  "video/x-matroska": ".mkv",
  "video/x-msvideo": ".avi",
  "audio/mp3": ".mp3",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/vnd.wave": ".wav",
  "audio/x-m4a": ".m4a",
  "audio/x-flac": ".flac",
  "audio/opus": ".opus",
  "audio/aiff": ".aiff",
  "audio/x-aiff": ".aiff",
  "image/jpg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/tiff": ".tiff",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "application/x-subrip": ".srt",
  "text/vtt": ".vtt",
};
/** What a server sends when it does not say what a file is. */
const UNTYPED = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
  "application/download",
  "application/x-download",
  "application/force-download",
]);

/** The extension a MIME type names when it is media we take, else "". */
function mediaExtOf(mimeType: string): string {
  const ext = MIME_EXT[mimeType.split(";")[0].trim().toLowerCase()] ?? "";
  return kindOf(ext) ? ext : "";
}

/** Whether a server's answer can be the file at all, from the type it declared, before any of it is
 *  read. Nothing the caller says (its mimeType, the name, a kind) can make a declared web page,
 *  document or data into a picture, video or sound: only an answer that declares a media type, or
 *  says nothing about its type, goes on to be named and filed. */
function answerCanBeMedia(type: string, kind: MediaKind | null): boolean {
  if (UNTYPED.has(type) || /^(video|audio|image)\//.test(type)) return true;
  if (["application/mp4", "application/ogg", "application/x-subrip", "text/vtt"].includes(type))
    return true;
  // Subtitle files are plain text, and many servers say so.
  return type === "text/plain" && kind === "subtitle";
}

/** A caller's name for an import, with the extension of what the file is when the name has none.
 *  The name is a label ("Morning Run, A. Composer (CC BY 4.0)"); the kind comes from the caller's
 *  mimeType, else the type the server sent, else, when the server did not say, the link's own
 *  extension. A name that already ends in a media extension is kept as it is. */
function mediaName(label: string, mime: string, served = "", link = ""): string {
  if (kindOf(extOf(label))) return label;
  const type = served.split(";")[0].trim().toLowerCase();
  const linkExt = extOf(link);
  const ext =
    mediaExtOf(mime) || mediaExtOf(type) || (UNTYPED.has(type) && kindOf(linkExt) ? linkExt : "");
  return label + ext;
}

function extOf(name: string): string {
  const m = /\.[a-z0-9]+$/i.exec(name.replace(/\\/g, "/"));
  return m ? m[0].toLowerCase() : "";
}
function kindOf(ext: string): MediaKind | null {
  if (VIDEO_EXT.has(ext)) return "video";
  if (IMAGE_EXT.has(ext)) return "image";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (SUBTITLE_EXT.has(ext)) return "subtitle";
  return null;
}
/** The kind a file's first bytes say, for a file whose name says none: an SVG is a picture whatever it is called
 *  (media/svgPicture.ts svgSniff), and so is a file whose first bytes may still be one's. The door decides again from
 *  all of it, and refuses one that is not an SVG after all (svgByContent). */
function kindByContent(head: Uint8Array, whole: boolean): MediaKind | null {
  return svgSniff(head, whole) === "not-svg" ? null : "image";
}
/** kindByContent of a file on disk, from its first bytes (all of it when it is shorter than those). */
async function kindOfFile(store: ProjectStoreAccess, path: string): Promise<MediaKind | null> {
  const head = await store.readHead(path, HEAD_BYTES);
  return head ? kindByContent(head, head.length < HEAD_BYTES) : null;
}
function baseName(p: string): string {
  return p.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "";
}

async function sha256Hex12(bytes: Uint8Array): Promise<string> {
  return (await sha256Hex(bytes)).slice(0, 12);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Ceilings on the two COPY sources. A referenced local file has no cap — we never read it.
 *  A download is stopped MID-TRANSFER rather than after the fact, so an oversized or
 *  mislabelled URL can't fill the user's disk before we notice. */
const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_INLINE_B64_CHARS = 15 * 1024 * 1024; // ~11 MB binary

/** Spool a response body to a temp file a chunk at a time, abandoning it the moment it exceeds
 *  `max`. Content-Length is a claim, not a promise, so the running total is what decides.
 *
 *  Never assembled in the heap: `readCapped` held the chunks AND the reassembled copy, so a
 *  download peaked at twice its own size — 10 GB at the 5 GB ceiling. Returns null if oversized. */
async function downloadToDisk(
  store: ProjectStoreAccess,
  resp: Response,
  max: number,
): Promise<StagedFile | null> {
  const reader = resp.body?.getReader();
  if (!reader) return null;
  const tmp = await store.prepareArtifact(
    `tmp/dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        await store.remove(tmp).catch(() => {});
        return null;
      }
      await store.appendBytes(tmp, value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) {
    await store.remove(tmp).catch(() => {});
    return null;
  }
  return stageByPath(store, tmp, true);
}

/** Read a response body, abandoning it the moment it exceeds `max`. Returns null if it did.
 *  The web fallback, where there is no disk to spool to. */
async function readCapped(resp: Response, max: number): Promise<Uint8Array | null> {
  const reader = resp.body?.getReader();
  if (!reader) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    return buf.length > max ? null : buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/^data:[^,]*,/, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Uint8Array -> base64, chunked so large media never blows the call stack. */
function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

interface LibEntry {
  id: string;
  path: string;
  filename: string;
  kind: string;
  existed: boolean;
}

/** What a file's place in the queue comes to for the one line. A queued file with nothing ahead of it and nothing
 *  holding it back is taken by the engine at once, so it is said to have started. */
type Standing = "started" | "queued" | "later" | "unavailable";

function standing(s: QueueStatus): Standing {
  if (s.state === "running") return "started";
  if (s.state === "queued") return !s.held_by && (s.ahead ?? 0) === 0 ? "started" : "queued";
  return s.state === "left_for_later" ? "later" : "unavailable";
}

/** One line for the assistant on what is happening to the words of the audio and video it has just imported (the
 *  owner's decision of 20 Nov 2026). Nothing in it asks the assistant to do anything. */
export function transcriptionLine(statuses: readonly QueueStatus[]): string | undefined {
  if (statuses.length === 0) return undefined;
  if (statuses.length > 1) {
    const count = (what: Standing): number => statuses.filter((s) => standing(s) === what).length;
    const parts = (
      [
        ["started", "started"],
        ["queued", "queued"],
        ["later", "left for later"],
        ["unavailable", "not available on this PC"],
      ] as const
    )
      .filter(([what]) => count(what) > 0)
      .map(([what, words]) => `${count(what)} ${words}`);
    return `Transcription in the background, for ${statuses.length} audio and video files: ${parts.join(", ")}.`;
  }
  const [s] = statuses;
  switch (standing(s)) {
    case "started":
      return "Transcription of this file has started in the background.";
    case "queued":
      if (s.held_by === "export")
        return "Transcription of this file is queued behind the export that is running, and starts when it ends.";
      if (s.held_by === "look")
        return "Transcription of this file is queued behind a transcription that was asked for, and starts when it ends.";
      return `Transcription of this file is queued in the background, ${s.ahead ?? 0} ahead of it.`;
    case "later":
      return "Transcription of this file is not started by itself: this PC would need more than 10 minutes for all of it. The parts a tool asks for are transcribed when asked.";
    case "unavailable":
      return "Transcription is not available on this PC: the speech engine cannot start.";
  }
}

/** The `transcription` field of an agent's import: its files are handed to the project's index now, as the editor's
 *  own door does for a file the person imports (a source indexed before is not queued again), so the line is about the
 *  queue as it is and not as the next sweep will make it. Empty when nothing is known: no index to ask, no sound to
 *  transcribe, or a file that was imported before and is done. Never throws. */
async function transcriptionField(
  store: ProjectStoreAccess,
  entries: readonly LibEntry[],
): Promise<{ transcription?: string }> {
  try {
    const statuses: QueueStatus[] = [];
    for (const entry of entries) {
      if (entry.kind !== "video" && entry.kind !== "audio") continue;
      if (!indexImportedSource(store.projectDir, entry.path)) return {};
      const status = transcriptQueueStatus(store.projectDir, entry.path, "", null);
      if (status) statuses.push(status);
    }
    const line = transcriptionLine(statuses);
    return line ? { transcription: line } : {};
  } catch {
    return {};
  }
}

/** A file ALREADY ON DISK, described without loading it. `arrayBuffer()` on a 1 GB
 *  import killed the renderer, so the bytes never enter the webview at all: the id and
 *  size come from a native streaming hash and only the header is materialised. */
export interface StagedFile {
  id12: string;
  size: number;
  /** Leading bytes, enough for the image-header check. */
  head: Uint8Array;
  /** Where the content is until it is committed: the one place a check that needs all of it (an SVG's drawing)
   *  reads it from. */
  path: string;
  /** Whether the import may delete it: a spool or a copy made for the import alone (a download, a dropped file, a
   *  tool's output copied for the library). A file that is not the import's own (a recording's take, its only copy) is
   *  never deleted by it: {@link discard} leaves it, and moved into the library for a row that is then not written, it
   *  is moved back to {@link path}, or the failure says where it was left. */
  readonly owned: boolean;
  /** Put the content at `dest` (a move). Not called for an external (referenced) import. */
  commit(dest: string): Promise<void>;
  /** Drop anything staged when the import is rejected: only what is the import's {@link owned} own. */
  discard(): Promise<void>;
}

function isStaged(v: Uint8Array | StagedFile): v is StagedFile {
  return !(v instanceof Uint8Array);
}

/** A file that is not the import's own ({@link StagedFile.owned}) was moved into the library for a row that was not
 *  written, and could not be moved back: it was left in the project's library folder, and this says so, by the file's
 *  name there and never a path. Why the row was not written is the `cause`. */
export class ImportBytesKeptError extends ArtDaddyError {
  readonly code = "import_bytes_kept";
  constructor(
    readonly fileName: string,
    cause: unknown,
  ) {
    super(
      `The file could not be added to the library, nor put back where it was: it was kept in the project's library folder as ${fileName}.`,
      { cause },
    );
    this.name = "ImportBytesKeptError";
  }
}

/** The waits before a move back is tried again: a file that just arrived may be held for a moment by another program
 *  (a virus scan, an indexer). */
const MOVE_BACK_WAITS_MS = [20, 60, 150] as const;

/** Move the file at `from` back to `to`; false when it is still not there once the waits are over. */
async function moveBack(store: ProjectStoreAccess, from: string, to: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      await store.rename(from, to);
      return true;
    } catch {
      // A move that was made though it was reported failed is not tried again.
      if (
        !(await store.exists(from).catch(() => true)) &&
        (await store.exists(to).catch(() => false))
      )
        return true;
      if (attempt === MOVE_BACK_WAITS_MS.length) return false;
      await new Promise((resolve) => setTimeout(resolve, MOVE_BACK_WAITS_MS[attempt]));
    }
  }
}

/** Leading bytes: enough for the image-header check, nothing like enough to hurt. */
const HEAD_BYTES = 64 * 1024;

/** Describe a file already on disk WITHOUT loading it: the id and size come from a native
 *  streaming hash and only the header is materialised. `owned` means WE staged it for this import
 *  alone, so it is ours to move or delete; one that is not owned is moved at most, never deleted
 *  ({@link StagedFile.owned}). A referenced import is never copied, so its commit is never reached.
 *
 *  Lives here, beside the only consumer of StagedFile, so the import tool and the drop path
 *  describe a file the same way instead of keeping a copy each. */
export async function stageByPath(
  store: ProjectStoreAccess,
  path: string,
  owned: boolean,
  onRead?: (read: number, total: number) => void,
): Promise<StagedFile> {
  const probe = await store.probeMedia(path, HEAD_BYTES, onRead);
  if (!probe) throw new Error("this platform cannot import without loading the file");
  return {
    id12: probe.id12,
    size: probe.size,
    head: probe.head,
    path,
    owned,
    // Rename, not copy: the bytes are already in the project, so this is a metadata
    // operation rather than a second pass over a gigabyte.
    commit: (dest) => store.rename(path, dest),
    discard: async () => {
      if (owned) await store.remove(path);
    },
  };
}

/** A file LINKED in place, in the form `registerLibraryClip` takes. Wherever the platform can hash a
 *  file natively, it is described by path (`stageByPath`), so its bytes never cross into the webview
 *  and its size does not matter. Only a platform with no native hash (tests, the web build) reads
 *  the file whole, and the store's read ceiling still refuses anything media-sized there. Never moved
 *  or copied: the library records where the file already is. A file a tool wrote goes through
 *  `registerOwnedOutput` instead. */
export async function fileForLibrary(
  store: ProjectStoreAccess,
  path: string,
  onRead?: (read: number, total: number) => void,
): Promise<Uint8Array | StagedFile> {
  return store.canStreamImport ? stageByPath(store, path, false, onRead) : store.readBytes(path);
}

/** Where ONE execution of a tool writes its output: a folder of its own in the project's cache, made
 *  new for that execution. No other call knows the folder and nothing was in it before, so a file
 *  found there afterwards was written by this execution, and no other call can replace it while it
 *  is hashed and handed to the library. Only an output made here can be given to
 *  `registerOwnedOutput`, and only once. */
export interface OwnedOutput {
  readonly path: string;
  readonly folder: string;
}
const ownedOutputs = new WeakSet<OwnedOutput>();

function runId(): string {
  const c = globalThis.crypto;
  return c && typeof c.randomUUID === "function"
    ? c.randomUUID().replace(/-/g, "")
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export async function prepareOwnedOutput(
  store: ProjectStoreAccess,
  tool: string,
  filename: string,
): Promise<OwnedOutput> {
  const rel = `${tool}/run-${runId()}`;
  const out: OwnedOutput = {
    path: await store.prepareArtifact(`${rel}/${filename}`),
    folder: store.artifactPath(rel),
  };
  if (await store.exists(out.path)) throw new Error(`the output folder for ${filename} is not new`);
  ownedOutputs.add(out);
  return out;
}

/** Remove an execution's run folder, on one of the ways the execution ends: its command failed or wrote
 *  nothing to keep, its output's row is in the library, or the person stopped it. Only the execution
 *  itself removes its folder: no sweep judges run folders, because a text output's folder is what its
 *  `output_ref` reads (a chat, or an MCP client's own history, may still hold it), a run in progress
 *  may be another machine's, and an output whose filing failed is kept there. */
export async function dropOwnedOutput(store: ProjectStoreAccess, out: OwnedOutput): Promise<void> {
  ownedOutputs.delete(out);
  await store.remove(out.folder).catch(() => undefined);
}

/** A native copy of an execution's output, made beside it and hashed: the id is the hash of the very
 *  bytes that will be moved into the library, and the output itself is not touched. Null where the
 *  platform cannot copy, hash and rename natively. */
async function stageOwnedCopy(store: ProjectStoreAccess, path: string): Promise<StagedFile | null> {
  if (!store.canStreamImport || !store.canRename || !store.canCopyFile) return null;
  const copy = `${path}.library`;
  const drop = () => store.remove(copy).catch(() => undefined);
  try {
    await store.copyFile(path, copy);
    const probe = await store.probeMedia(copy, HEAD_BYTES);
    const size = await store.byteSize(path);
    if (!probe || (size !== null && probe.size !== size))
      throw new Error("the copy of the output for the library is incomplete");
    return {
      id12: probe.id12,
      size: probe.size,
      head: probe.head,
      path: copy,
      owned: true,
      commit: (dest) => store.rename(copy, dest),
      discard: drop,
    };
  } catch (e) {
    await drop();
    throw e;
  }
}

/** Why filing failed, in our words for what the operating system said. */
const FILING_WHY: Partial<Record<ImportReason, string>> = {
  disk_full: "the drive is full. Free some space on it, then run the tool again",
  permission: "the system refused access to the project's folder",
  file_in_use: "another program was using a file in the project's folder. Run the tool again",
  file_missing: "a file it needed went missing. Run the tool again",
};

/** What the caller is told when a finished output could not be filed: that, and why, never the error's
 *  own text, which names files and folders (a tool reply never carries a path). A refusal (an output
 *  that cannot be used as media) already says why, in words that name only the file. */
function filingFailed(filename: string, copied: boolean, e: unknown): Error {
  if (e instanceof ImportRefusal) return e;
  const why =
    FILING_WHY[importReasonOf(e)] ??
    (copied
      ? "the library could not be updated. Run the tool again"
      : "its copy for the library could not be made. Run the tool again");
  return new Error(
    `'${filename}' was made, but adding it to the library failed: ${why}. It has no media_ref.`,
  );
}

/** Add the media file one execution wrote (`prepareOwnedOutput`) to the library and return its entry.
 *  Filing COPIES it. Where the platform can copy and hash natively, a copy is made beside the output,
 *  hashed by streaming and moved into the library, so the bytes never cross into the webview, whatever
 *  their size; elsewhere (tests, the web build) the output is read whole, under the store's read
 *  ceiling. The output stays in its run folder until its catalog row is written, and the folder goes
 *  only then: while it is filed, the output is on the disk twice.
 *  - The person stops it (a Stop or a cancel, the project closing, a newer message): nothing of it is
 *    kept. Its folder goes, and registration removes any library copy no row names.
 *  - Any other failure (the copy, the move, the catalog write, a full drive): the run folder is kept,
 *    so what the tool made survives, and the caller is told why, with no path.
 *  A crash in between leaves the run folder: nothing sweeps run folders. */
export async function registerOwnedOutput(
  store: ProjectStoreAccess,
  out: OwnedOutput,
  filename: string,
  kind: string,
  source?: Record<string, unknown>,
  opts?: { origin?: MutationOrigin; signal?: AbortSignal },
): Promise<LibEntry> {
  if (!ownedOutputs.delete(out))
    throw new Error("only an output this execution created can be added to the library");
  let staged: StagedFile | null = null;
  let copied = false;
  let entry: LibEntry;
  try {
    staged = await stageOwnedCopy(store, out.path);
    const src = staged ?? (await store.readBytes(out.path));
    copied = true;
    entry = await registerLibraryClip(store, src, filename, kind, source, undefined, opts);
  } catch (e) {
    await staged?.discard();
    // The gate refuses a commit the person stopped (Stop, the project closing, a newer message); a
    // Stop or a cancel can also land while the copy is made, which nothing refuses.
    if (opts?.signal?.aborted === true || isMutationRejected(e)) {
      await dropOwnedOutput(store, out);
      throw isMutationRejected(e)
        ? e
        : new MutationAbortedError(`stopped before '${filename}' was added to the library`);
    }
    throw filingFailed(filename, copied, e);
  }
  await dropOwnedOutput(store, out);
  return entry;
}

/** Tell the UI the library changed. Lives beside the catalog's one write, which announces every
 *  committed change; exported for the UI doors that change the library without writing it. */
export { notifyLibraryChanged } from "./libraryCatalog";

/** Content-address media bytes into `<project>/library/<id><ext>` and register
 *  them in `internals/library.json`. Idempotent by content hash: identical bytes
 *  return the SAME id with no duplicate file or catalog entry. `opts.notes` starts a new entry's notes. */
export async function registerLibraryClip(
  store: ProjectStoreAccess,
  bytes: Uint8Array | StagedFile,
  filename: string,
  kind: string,
  source?: Record<string, unknown>,
  externalPath?: string,
  opts?: { origin?: MutationOrigin; signal?: AbortSignal; notes?: string },
): Promise<LibEntry> {
  // Reported from the one door every asset enters by, because a refused import ends the
  // session before a prompt ever exists -- the trace just stops, and that is indistinguishable
  // from losing interest. Wrapped rather than placed at the call sites so a new producer
  // cannot forget to say whether its import worked.
  //
  // `via` is derived HERE from arguments this boundary already holds, so a new producer cannot
  // forget it either, and it is one word of a closed list (media/importReasons.ts): a label a
  // caller supplied is never sent as it came. REFERENCE wins over the provenance kind: a referenced
  // import is the one whose bytes can vanish underneath the library later, so it is the fact worth keeping.
  // A refusal is reported as a WORD for why, never as the error's text, which names the file. The file's name is handed to
  // recordImport, which lets nothing of it leave but its own name and type, and those only once the build tells them.
  const via = importDoor(externalPath, source);
  const project = projectIdOfDir(store.projectDir);
  const bytesIn = isStaged(bytes) ? bytes.size : bytes.length;
  // The kind the door settles on: an SVG is a picture whatever a caller called it (decided below, from its content).
  const decided = { kind };
  const started = typeof performance === "undefined" ? Date.now() : performance.now();
  const took = (): number =>
    Math.max(0, (typeof performance === "undefined" ? Date.now() : performance.now()) - started);
  try {
    const entry = await registerLibraryClipInner(
      store,
      bytes,
      filename,
      decided,
      source,
      externalPath,
      opts,
    );
    reportMediaImport(true, project, "", via);
    recordImport({ ok: true, media: decided.kind, via, bytes: bytesIn, ms: took() }, project);
    return entry;
  } catch (e) {
    // A project closing mid-import is a lifecycle event, not a rejection worth counting as one.
    if (!(e instanceof ProjectClosingError) && !isMutationRejected(e)) {
      const reason = importReasonOf(e);
      reportMediaImport(false, project, reason, via);
      recordImport(
        { ok: false, reason, media: decided.kind, via, bytes: bytesIn, ms: took(), name: filename },
        project,
      );
    }
    throw e;
  }
}

/** Whether what the door was handed is an SVG, decided ONCE, here, from what is in it (media/svgPicture.ts
 *  svgByContent), never from its name or its type, which a caller chooses. An SVG is drawn now, or refused with why. A
 *  file whose name or type says SVG but whose content is not one is refused too: every reader tells an SVG by the name
 *  of the file it reads (media/stillPicture.ts), so a name and a content that disagree would be read two ways. So is
 *  one that starts like an SVG, with notes that run past its first bytes, and is not one, or is too large to be one:
 *  nothing else ArtDaddy takes starts that way. Null when it is not an SVG and nothing calls it one. */
async function svgAtDoor(
  store: ProjectStoreAccess,
  staged: StagedFile | null,
  raw: Uint8Array | null,
  filename: string,
  externalPath: string | undefined,
): Promise<{ bytes: Uint8Array; drawn: DrawnSvg } | null> {
  const size = staged ? staged.size : raw!.length;
  const called = extOf(filename) === ".svg" || (!!externalPath && extOf(externalPath) === ".svg");
  const refuse = async (problem: SvgProblem): Promise<never> => {
    await staged?.discard();
    throw new ImportRefusal(
      problem.tooBig ? "image_too_large" : "other",
      `'${filename || "picture"}' can't be used as a picture: ${problem.why}.`,
    );
  };
  /** All of it, read once: an SVG is at most SVG_MAX_BYTES, and the drawing needs every byte. */
  const whole = async (): Promise<Uint8Array> => {
    if (raw) return raw;
    try {
      return await store.readBytes(staged!.path);
    } catch (e) {
      await staged!.discard();
      throw e;
    }
  };
  const head = staged ? staged.head : raw!.subarray(0, HEAD_BYTES);
  const told = await svgByContent(head, size, whole);
  // A file named as an SVG is refused in the words for one; any other only when it starts like one and is not.
  if ("why" in told) return refuse(called ? (told.tooBig ? svgTooBig(size) : SVG_NOT_ONE) : told);
  if (told.sniff === "not-svg") return called ? refuse(SVG_NOT_ONE) : null;
  if (size > SVG_MAX_BYTES) return refuse(svgTooBig(size));
  const bytes = told.bytes ?? (await whole());
  const drawn = await drawSvgBytes(bytes);
  if ("why" in drawn) return refuse(drawn);
  return { bytes, drawn };
}

async function registerLibraryClipInner(
  store: ProjectStoreAccess,
  bytes: Uint8Array | StagedFile,
  filename: string,
  decided: { kind: string },
  source?: Record<string, unknown>,
  externalPath?: string,
  opts?: { origin?: MutationOrigin; signal?: AbortSignal; notes?: string },
): Promise<LibEntry> {
  const staged = isStaged(bytes) ? bytes : null;
  const raw = staged ? null : (bytes as Uint8Array);
  const head = staged ? staged.head : raw!;
  const size = staged ? staged.size : raw!.length;
  // The hidden file a Mac makes beside each file it copies (`._clip.MOV`, media/appleDouble.ts) is never media, whichever
  // producer brings it: told by the name it is given or linked from, or, under any name, by what it holds. Refused before
  // anything is drawn, staged or published.
  const hiddenName = [filename, externalPath ?? ""].find((n) => isAppleDoubleName(n));
  if (hiddenName !== undefined || isAppleDoubleHead(head)) {
    await staged?.discard();
    throw new ImportRefusal(
      "unsupported_type",
      appleDoubleText(hiddenName ?? (filename || externalPath || "file")),
    );
  }
  // An SVG is never read as it is (media/svgPicture.ts): whether a file is one is decided HERE, from what is in it, and
  // its picture is drawn here, before it may enter the library, so one that cannot be drawn is refused with why and
  // every consumer finds the PNG already made.
  const svg = await svgAtDoor(store, staged, raw, filename, externalPath);
  if (svg) decided.kind = "image";
  const kind = decided.kind;
  // Every producer (import, drag-drop, download, generation, screenshot, ffmpeg output) publishes
  // its catalog row HERE, so this is where "a library asset is renderable" has to hold. An image
  // ffmpeg cannot decode is worse than a missing one: under `-loop 1` it yields no frames and no
  // error, so the render spins instead of failing. Rejected BEFORE any bytes are staged.
  if (kind === "image" && !svg) {
    const reason = undecodableImageReason(head);
    if (reason) {
      await staged?.discard();
      throw new ImportRefusal(
        "image_too_large",
        `'${filename || "image"}' can't be used as media: ${reason}.`,
      );
    }
  }
  if (kind === "video" || kind === "audio") {
    const reason = missingIndexReason(head, size);
    if (reason) {
      await staged?.discard();
      throw new ImportRefusal(
        "no_index",
        `'${filename || kind}' can't be used as media: ${reason}, like a recording that stopped before it was saved ` +
          `or a copy that did not finish. Use a complete copy, or repair it in the app that made it first.`,
      );
    }
  }
  const id = `media_${staged ? staged.id12 : await sha256Hex12(raw!)}`;
  // Every reader tells an SVG by the name of the file it reads, so an SVG is always kept under a name that says so.
  const ext = svg ? ".svg" : extOf(filename) || defaultExt(kind);
  // EXTERNAL (referenced-in-place): record the absolute source path, copy nothing. A linked SVG that the readers would
  // not take for one by its own name (media/svgPicture.ts isSvgStill: a name ending in .svg, `.svg` alone is none) is
  // copied in under a name that does.
  const external =
    typeof externalPath === "string" &&
    externalPath.trim().length > 0 &&
    !(svg && !isSvgStill(externalPath));
  const rel = external ? externalPath!.replace(/\\/g, "/") : `library/${id}${ext}`;
  const dest = external ? null : joinPath(store.projectDir, rel);
  if (svg) {
    // The picture before the row, as the bytes are: a row is never published for an SVG whose picture is not there.
    try {
      await store.writeBytesAtomic(await stillPicturePath(store, dest ?? rel), svg.drawn.png);
    } catch (e) {
      await staged?.discard();
      throw e;
    }
  }
  // The bytes are put in place INSIDE the project's mutation gate, with the catalog row (below). A delete and a rescan
  // run in the same gate, so neither sees a library file appear under it, and an import never reuses bytes a delete is
  // removing, nor publishes a row for bytes a delete removed meanwhile (art-daddy/backlog#824). Content-addressed, so
  // the commit is a rename or a small write and the gate is held briefly. `wroteBytes` tracks whether THIS call
  // created the file, so a rejected publish cleans up only its own bytes; `bytesSettled`, whether what was spooled has
  // been used or dropped.
  let wroteBytes = false;
  let bytesSettled = false;
  /** Where the bytes put in place were moved from, when that file is not the import's own ({@link StagedFile.owned}). */
  let movedFrom: string | null = null;
  const placeBytes = async (): Promise<void> => {
    if (dest && !(await store.exists(dest))) {
      // Atomic temp+rename so a crash mid-write never leaves a PARTIAL file (which exists() would treat
      // as a complete copy, making a re-import skip the corrupt file). An SVG's bytes were read whole to draw it, and
      // are written from that read: a linked one copied in is never moved away from where the person keeps it.
      if (svg) {
        await store.writeBytesAtomic(dest, svg.bytes);
        wroteBytes = true;
        await staged?.discard();
      } else if (staged) {
        await staged.commit(dest);
        if (!staged.owned) movedFrom = staged.path;
      } else await store.writeBytesAtomic(dest, raw!);
      wroteBytes = true;
    } else {
      // Duplicate content, or referenced in place: nothing to copy, so drop what was spooled.
      await staged?.discard();
    }
    bytesSettled = true;
  };
  // A publish that did not happen leaves no bytes of its own behind. Run in the gate, so no other import can take them
  // for its own meanwhile; even so, they go only when nothing the project keeps names them, by the one answer the
  // close sweeps use: the catalog, the timeline and every chat, and none of them damaged or kept aside
  // (art-daddy/backlog#26). Best-effort for the import's own bytes: a failure to remove them never masks the rejection.
  // Bytes MOVED in from a file that is not the import's own (a recording's take, its only copy) are never removed: they
  // go back where they came from unless the project names them now, and bytes that cannot go back stay where they are,
  // with a failure that says where ({@link ImportBytesKeptError}, the rejection its cause) in place of the rejection.
  const dropOwnBytes = async (failure: unknown): Promise<void> => {
    if (!wroteBytes || !dest) return;
    const name = dest.slice(dest.lastIndexOf("/") + 1);
    let named: boolean | null = null;
    try {
      const refs = await projectReferences(store);
      named = refs.names(name) || refs.clips.some((c) => c && c.id === id);
    } catch {
      /* a project file cannot say what it names: the import's own bytes stay for the close sweep */
    }
    if (movedFrom === null) {
      if (named === false) await store.remove(dest).catch(() => undefined);
      return;
    }
    if (named !== true && (await moveBack(store, dest, movedFrom))) return;
    throw new ImportBytesKeptError(name, failure);
  };

  // The catalog row is authoritative document state, so its READ-MODIFY-WRITE commits through the
  // SHARED project-mutation executor (the AUTHORITY document's MutationGate) — the SAME boundary as
  // timeline + library_op edits — NOT a private lock. During close the gate REJECTS it (blocker 1: a
  // late import/download/generate job could otherwise publish a catalog row after close); the origin +
  // signal fence rejects a superseded/Stopped agent publish; and the write honors sessionLive so a
  // stale store (a zombie job whose session ended post-eviction, past the drain window) is abandoned
  // even on the no-document fallback. registerLibraryClip never nests inside a lease, so no self-deadlock.
  // The catalog is read once for the append, once the bytes are in place, and one that cannot be read refuses
  // it: before the bytes go in, with nothing written (libraryCatalog.ts; review-230 r4 of backlog#740, blocker 1).
  try {
    const entry = await runProjectMutation(
      store.projectDir,
      "library.import",
      async (_doc, gctx) => {
        try {
          // A library that cannot be read refuses a copy before its bytes are put in place, so nothing is written
          // (checkLibraryReadable). The library is opened for the row only once they are there: their waits (is the
          // file there, the copy itself) let a writer outside this gate commit, as an export that a reopened
          // project's recovery links under the lock of a project without its document does, and a row appended to
          // the library as it was before them would drop that writer's row.
          if (dest) await checkLibraryReadable(store);
          await placeBytes();
          const library = await openLibraryForAppend(store);
          const already = library.find(id);
          if (source?.kind === "export") {
            const expected = source.identity as
              { sha256?: unknown; size?: unknown } | null | undefined;
            if (
              !external ||
              typeof source.job_id !== "string" ||
              !source.job_id.trim() ||
              typeof expected?.sha256 !== "string" ||
              !/^[a-f0-9]{64}$/.test(expected.sha256) ||
              typeof expected.size !== "number" ||
              !Number.isSafeInteger(expected.size) ||
              expected.size < 0
            )
              throw new Error("export registration requires its published artifact identity");
            if (size !== expected.size || id !== `media_${expected.sha256.slice(0, 12)}`)
              throw new Error("delivered export changed before library registration");
            const paths = [rel];
            if (already) {
              const existing = await store.resolveMediaRef(id);
              if (!existing) throw new Error("existing export media reference is unavailable");
              paths.push(existing);
            }
            for (const currentPath of new Set(paths)) {
              let actual: { sha256: string; size: number } | null = await store.probeMedia(
                currentPath,
                0,
              );
              if (!actual) {
                const current = await store.readBytes(currentPath);
                actual = { sha256: await sha256Hex(current), size: current.length };
              }
              if (actual.sha256 !== expected.sha256 || actual.size !== expected.size)
                throw new Error(
                  "delivered export media identity changed before library registration",
                );
            }
          }
          if (already)
            return {
              id,
              path: String(already.path ?? rel),
              filename: String(already.filename ?? filename),
              kind,
              existed: true,
            };

          const row: LibraryClip = {
            id,
            filename: filename || `${id}${ext}`,
            path: rel,
            kind,
            ...(external ? { external: true } : {}),
            size_bytes: size,
            added_by: external ? "import_reference" : "import_media",
            added_at: Date.now() / 1000,
            ...(source ? { source } : {}),
            ...(opts?.notes ? { notes: opts.notes } : {}),
          };
          // sessionLive guard: a write for a closed/superseded session is ABANDONED (returns false), not
          // torn — reject cleanly so the bytes this call put in place are cleaned below.
          const committed = await library.append(row);
          if (!committed)
            throw new ProjectClosingError("library.import abandoned — the project session ended");
          gctx?.markCommitted(); // a real catalog change advances the document revision
          return { id, path: rel, filename: filename || `${id}${ext}`, kind, existed: false };
        } catch (e) {
          // The catalog was NOT written (the library could not be read: before the bytes were put in place, or after,
          // when it stopped being readable meanwhile; the bytes could not be put in place; or the sessionLive guard
          // abandoned the atomic write before its rename).
          await dropOwnBytes(e);
          throw e;
        }
      },
      { origin: opts?.origin, signal: opts?.signal },
    );
    return entry;
  } catch (e) {
    // Rejected late publish (closing / superseded / aborted / stale session): the gate rejects before
    // the commit runs, so nothing was put in place, as a library that could not be read refuses before the
    // bytes are placed; drop what was spooled rather than orphan it (owner Q3).
    // Best-effort — a cleanup failure never masks the original rejection.
    if (!bytesSettled) await staged?.discard().catch(() => undefined);
    throw e;
  }
}

/** A clip whose bytes are still being produced. Absent `status` means ready, so every catalog
 *  row written before this existed reads correctly. */
export type ClipStatus = "generating" | "failed";

/** Placeholder ids are NOT content-addressed. The bytes do not exist yet, and the id has to
 *  survive unchanged from submit to completion — every clip the agent places meanwhile points at
 *  it, so a hash computed later would strand them. */
export function newPendingMediaId(): string {
  const c = globalThis.crypto;
  const rand =
    c && typeof c.randomUUID === "function"
      ? c.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(0, 12);
  return `media_gen_${rand}`;
}

function defaultExt(kind: string): string {
  if (kind === "image") return ".png";
  if (kind === "audio") return ".mp3";
  if (kind === "subtitle") return ".srt";
  return ".mp4";
}

/** Publish a catalog row for media that is still generating, so the agent can reference (and
 *  place) it immediately. The row carries its FUTURE path: finalizing writes the bytes there and
 *  clears the status, so nothing that already points at the id has to change. */
export async function registerPendingClip(
  store: ProjectStoreAccess,
  spec: {
    id: string;
    filename: string;
    kind: string;
    duration_s?: number;
    source?: Record<string, unknown>;
  },
  opts?: { origin?: MutationOrigin; signal?: AbortSignal },
): Promise<{ id: string; path: string }> {
  const ext = extOf(spec.filename) || defaultExt(spec.kind);
  const rel = `library/${spec.id}${ext}`;
  return runProjectMutation(
    store.projectDir,
    "library.pending",
    async (_doc, gctx) => {
      const cat = await readCatalog(store);
      cat.clips ??= [];
      if (!cat.clips.some((c) => c && c.id === spec.id)) {
        cat.clips.push({
          id: spec.id,
          filename: spec.filename || `${spec.id}${ext}`,
          path: rel,
          kind: spec.kind,
          status: "generating" satisfies ClipStatus,
          added_by: "generation",
          added_at: Date.now() / 1000,
          ...(spec.duration_s != null ? { duration_s: spec.duration_s } : {}),
          ...(spec.source ? { source: spec.source } : {}),
        });
      }
      await commitCatalog(store, cat);
      gctx?.markCommitted();
      return { id: spec.id, path: rel };
    },
    { origin: opts?.origin, signal: opts?.signal },
  );
}

/** Land the real bytes on a placeholder, under the SAME id. Runs the same renderability check
 *  registerLibraryClip does — a generated image ffmpeg cannot decode is exactly as fatal as an
 *  imported one, and this is the second way into the library. */
export async function finalizePendingClip(
  store: ProjectStoreAccess,
  id: string,
  bytes: Uint8Array,
  opts?: { origin?: MutationOrigin; signal?: AbortSignal; meta?: Record<string, unknown> },
): Promise<{ id: string; path: string }> {
  const cat = await readCatalog(store);
  const row = (cat.clips ?? []).find((c) => c && c.id === id);
  if (!row) throw new Error(`no pending media ${id}`);
  const kind = String(row.kind ?? "video");
  // Whether a file is an SVG is told from what is in it, and every reader tells an SVG by its file's name: a generation
  // that came back as an SVG would sit under this row's name and be read as something it is not.
  const told = await svgByContent(bytes.subarray(0, HEAD_BYTES), bytes.length, async () => bytes);
  if ("why" in told) throw new Error(`the generated ${kind} can't be used as media: ${told.why}.`);
  if (told.sniff === "svg")
    throw new Error(
      `the generated ${kind} can't be used as media: it came back as an SVG drawing, which ArtDaddy does not take from a generation.`,
    );
  if (kind === "image") {
    const reason = undecodableImageReason(bytes);
    if (reason) throw new Error(`generated image can't be used as media: ${reason}.`);
  }
  const rel = String(row.path ?? `library/${id}${defaultExt(kind)}`);
  if (kind === "video" || kind === "audio") {
    const reason = missingIndexReason(bytes, bytes.length);
    if (reason) throw new Error(`the generated ${kind} arrived incomplete: ${reason}.`);
  }
  // Bytes first, catalog second: a crash between them leaves an unreferenced file (harmless,
  // swept by the media GC) rather than a row promising media that is not there.
  await store.writeBytesAtomic(joinPath(store.projectDir, rel), bytes);
  return runProjectMutation(
    store.projectDir,
    "library.finalize",
    async (_doc, gctx) => {
      const fresh = await readCatalog(store);
      const target = (fresh.clips ?? []).find((c) => c && c.id === id);
      if (!target) throw new Error(`no pending media ${id}`);
      delete target.status;
      delete target.error;
      target.size_bytes = bytes.length;
      // Facts that exist ONLY in the provider's response (generated lyrics, measured duration).
      // Going async would otherwise drop them, and nothing can recover them from the file.
      if (opts?.meta)
        target.source = { ...((target.source as Record<string, unknown>) ?? {}), ...opts.meta };
      await commitCatalog(store, fresh);
      gctx?.markCommitted();
      return { id, path: rel };
    },
    { origin: opts?.origin, signal: opts?.signal },
  );
}

/** Mark a placeholder as failed. The row is KEPT: clips the agent already placed still point at
 *  it, and deleting it would silently remove them from the timeline. */
export async function failPendingClip(
  store: ProjectStoreAccess,
  id: string,
  error: string,
  opts?: { origin?: MutationOrigin; signal?: AbortSignal },
): Promise<void> {
  await runProjectMutation(
    store.projectDir,
    "library.fail",
    async (_doc, gctx) => {
      const cat = await readCatalog(store);
      const row = (cat.clips ?? []).find((c) => c && c.id === id);
      if (!row) return;
      row.status = "failed" satisfies ClipStatus;
      row.error = error;
      await commitCatalog(store, cat);
      gctx?.markCommitted();
    },
    { origin: opts?.origin, signal: opts?.signal },
  );
}

/** Where a placeholder stands: still being made, failed, finished (its bytes landed), or not in the library at all. */
export async function pendingMediaState(
  store: ProjectStoreAccess,
  id: string,
): Promise<"generating" | "failed" | "ready" | "missing"> {
  const cat = await readCatalog(store);
  const row = (cat.clips ?? []).find((c) => c && c.id === id);
  if (!row) return "missing";
  return row.status === "generating" ? "generating" : row.status === "failed" ? "failed" : "ready";
}

/** Finish placeholders whose bytes reached disk but whose catalog flip never did — the job
 *  landed while the project was closed, so the mutation gate refused the row. Bytes are written
 *  before the flip precisely so this is recoverable. Returns the ids it completed. */
export async function reconcilePendingMedia(store: ProjectStoreAccess): Promise<string[]> {
  return runProjectMutation(store.projectDir, "library.reconcile", async (_doc, gctx) => {
    const fresh = await readCatalog(store);
    const done: string[] = [];
    for (const row of fresh.clips ?? []) {
      if (!row || row.status !== "generating") continue;
      const rel = String(row.path ?? "");
      if (!rel || !(await store.exists(joinPath(store.projectDir, rel)))) continue;
      delete row.status;
      delete row.error;
      done.push(String(row.id));
    }
    if (!done.length) return done;
    await commitCatalog(store, fresh);
    gctx?.markCommitted();
    return done;
  });
}

/** Fail the placeholders still marked as being made that nothing is making any more. A generation that failed (or was cut short)
 *  while its project was closed could not say so in the catalog, because the gate refuses a write from a session that ended, so its
 *  clip would spin for ever. ``owns`` says which placeholders a running job still owns; one whose file has arrived is finished, not
 *  lost, and is left to ``reconcilePendingMedia``. Only generation placeholders are ever touched. Returns the ids it failed. */
export async function failUnownedPendingClips(
  store: ProjectStoreAccess,
  owns: (id: string) => boolean,
  why: (id: string) => string,
): Promise<string[]> {
  return runProjectMutation(store.projectDir, "library.orphans", async (_doc, gctx) => {
    const fresh = await readCatalog(store);
    const failed: string[] = [];
    for (const row of fresh.clips ?? []) {
      if (!row || row.status !== "generating" || row.added_by !== "generation") continue;
      const id = String(row.id);
      if (owns(id)) continue;
      const rel = String(row.path ?? "");
      if (rel && (await store.exists(joinPath(store.projectDir, rel)))) continue;
      row.status = "failed" satisfies ClipStatus;
      row.error = why(id);
      failed.push(id);
    }
    if (!failed.length) return failed;
    await commitCatalog(store, fresh);
    gctx?.markCommitted();
    return failed;
  });
}

interface Catalog {
  version?: number;
  clips?: Record<string, unknown>[];
  folders?: unknown[];
}
function catalogPath(store: ProjectStoreAccess): string {
  return joinPath(store.projectDir, INTERNAL_DIR, "library.json");
}

function readCatalog(store: ProjectStoreAccess): Promise<Catalog> {
  return store.readJson<Catalog>(catalogPath(store), { version: 1, clips: [], folders: [] });
}

async function commitCatalog(store: ProjectStoreAccess, cat: Catalog): Promise<void> {
  if (!(await writeLibraryCatalog(store, cat)))
    throw new ProjectClosingError("library write abandoned — the project session ended");
}

/** Join an EXTERNAL directory path with a child name (POSIX slashes — Tauri's fs
 *  accepts forward slashes on every platform, and registerLibraryClip normalizes
 *  the recorded path the same way). NOT project-constrained: import is the one
 *  sanctioned reader of paths outside the project. */
function joinExternal(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

/** Tell a caller how far its call has got. A watcher that cannot be told must never cost the import. */
function tellCaller(progress: ((p: CallProgress) => void) | undefined, p: CallProgress): void {
  try {
    progress?.(p);
  } catch {
    /* never cost the import */
  }
}

/** import_media `source.path`: LINK a local file — or every media file in a local
 *  directory — into the library IN PLACE (read-only reference, never copied). Bytes
 *  are read ONLY to compute the content-hash id; the recorded path stays the external
 *  source, so deletion/GC never follow it. import is the ONLY tool allowed to read a
 *  path OUTSIDE the project (store.readBytes/readDir pass straight to fs); resolveWritable
 *  is deliberately NOT used — it would reject an out-of-project path. */
async function importFromPath(
  store: ProjectStoreAccess,
  path: string,
  args: Args,
  mime: string,
  note: string | undefined,
  opts?: {
    origin?: MutationOrigin;
    signal?: AbortSignal;
    /** Told as each file of a folder settles and as the bytes of a file are hashed (tools/context.ts
     *  `progress`). */
    progress?: (progress: CallProgress) => void;
  },
): Promise<Result> {
  if (!(await store.exists(path))) return { ok: false, error: `no file or directory at '${path}'` };
  const provenance =
    args.provenance && typeof args.provenance === "object"
      ? (args.provenance as Record<string, unknown>)
      : undefined;

  // Is this a directory? Ask the filesystem, don't read the file to find out. Loading the bytes
  // and watching the binary read fail with EISDIR was a whole-file read used as a stat: a 428 MB
  // clip measured 3.5 GB of peak RSS on the way through the webview boundary, and >1 GB froze a
  // 16 GB machine. other NLEs answers the same question with fileExists(isDirectory:).
  const isDir = await store.isDirectory(path);
  if (!isDir) {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    let filename = name || baseName(path);
    // The hidden file a Mac makes beside each file it copies is never media: refused by its name, before a byte is read.
    const hidden = [filename, path].find((n) => isAppleDoubleName(n));
    if (hidden !== undefined) return { ok: false, error: appleDoubleText(hidden) };
    if (!extOf(filename) && mime && MIME_EXT[mime]) filename += MIME_EXT[mime];
    const explicitKind =
      args.kind === "video" || args.kind === "image" || args.kind === "audio" ? args.kind : null;
    const kind =
      explicitKind ??
      kindOf(extOf(filename)) ??
      kindOf(extOf(path)) ??
      (await kindOfFile(store, path));
    if (!kind) {
      return { ok: false, error: unsupportedMediaMessage(filename) };
    }
    // Referenced in place, so the bytes are never copied — they only need hashing for a stable
    // media_ref, which the native probe does by streaming. `readBytes` is the fallback for
    // platforms with no probe, and its own ceiling refuses anything media-sized. The bytes hashed
    // are told as they go: one film can take longer to hash than an outside agent waits (#747).
    if (opts?.signal?.aborted) return stoppedAnswer();
    let src: Uint8Array | StagedFile;
    try {
      src = await fileForLibrary(store, path, (read) =>
        tellCaller(opts?.progress, { done: 0, total: 1, unit: "files", work: read }),
      );
    } catch (e) {
      if (opts?.signal?.aborted) return stoppedAnswer();
      return { ok: false, error: `could not read '${path}': ${(e as Error)?.message ?? e}` };
    }
    if (opts?.signal?.aborted) return stoppedAnswer();
    if (src instanceof Uint8Array && !src.length)
      return { ok: false, error: `linked file '${path}' was empty` };
    let entry: LibEntry;
    try {
      entry = await registerLibraryClip(store, src, filename, kind, provenance, path, opts);
    } catch (e) {
      if (opts?.signal?.aborted) return stoppedAnswer();
      if (isMutationRejected(e))
        return { ok: false, error: "link: not written — the project is closing" };
      throw e;
    }
    // An SVG whose own file name does not end in .svg is copied in rather than linked (registerLibraryClip).
    const linked = !entry.path.startsWith("library/");
    const copied =
      !linked && isSvgStill(entry.path) && !isSvgStill(path)
        ? `'${entry.filename}' is an SVG picture whose file name does not end in .svg, so it was copied into the ` +
          `project's library instead of being linked where it is.`
        : "";
    const notes = [note, copied].filter(Boolean).join(" ");
    return {
      ok: true,
      media_ref: entry.id,
      filename: entry.filename,
      kind: entry.kind,
      existed: entry.existed,
      external: linked,
      ...(notes ? { note: notes } : {}),
      ...(await transcriptionField(store, [entry])),
    };
  }

  // DIRECTORY: link every immediate media file in place (non-recursive), skipping non-media.
  let entries: DirEntry[];
  try {
    entries = await store.readDir(path);
  } catch (e) {
    return { ok: false, error: `couldn't read '${path}' as a file or directory: ${String(e)}` };
  }
  const files = entries.filter((e) => !e.isDirectory);
  // A Mac leaves a hidden `._` file beside each file it copies (media/appleDouble.ts): never media, so never linked nor counted
  // as a type ArtDaddy cannot use. The ones named like media are said, so a card of clips does not look half imported.
  const visible = files.filter((e) => !isAppleDoubleName(e.name));
  const hidden = files
    .filter((e) => isAppleDoubleName(e.name) && kindOf(extOf(e.name)) !== null)
    .map((e) => e.name);
  const hiddenText = hidden.length ? appleDoubleLeftOut(hidden) : "";
  const mediaFiles = visible.filter((e) => kindOf(extOf(e.name)) !== null);
  // What it skips is said in the words every door uses, so a folder of camera raw is not just "nothing supported".
  const skipped = visible
    .filter((e) => kindOf(extOf(e.name)) === null && typeExtOf(e.name) !== "")
    .map((e) => e.name);
  const skippedText = skipped.length ? unsupportedTypeText(skipped) : "";
  if (!mediaFiles.length) {
    return {
      ok: false,
      error: `no supported media files in directory '${path}' (only the files directly inside it are looked at, not its subfolders).${skippedText ? ` ${skippedText}` : ""}${hiddenText ? ` ${hiddenText}` : ""} ArtDaddy imports ${acceptedMediaSummary()}.`,
    };
  }
  const imported: Result[] = [];
  const libEntries: LibEntry[] = [];
  const failed: { filename: string; error: string }[] = [];
  // Each file's catalog write announces, and every announcement re-reads the project in the
  // editor, the library panel and the chat: held to one a second for the folder (backlog#740).
  // Each file is reported as it settles, and the bytes hashed as they go, so a caller's wait can
  // tell a long folder, or one long film, from a stuck one (backlog#747).
  const total = mediaFiles.length;
  let settled = 0;
  /** Bytes hashed: of the files settled, and of the one being hashed. Only ever grows. */
  let hashed = 0;
  let reading = 0;
  const tell = (): void =>
    tellCaller(opts?.progress, { done: settled, total, unit: "files", work: hashed + reading });
  const onRead = (read: number): void => {
    if (!(read > reading)) return;
    reading = read;
    tell();
  };
  // Stop ends the folder where it is: no file after it is hashed or written, what is already in the
  // library stays there, and the answer is Stop's (lib/stopped.ts), not one failure per file left.
  let stopped = false;
  const stopping = (): boolean => (stopped ||= opts?.signal?.aborted === true);
  const release = holdLibraryAnnouncements();
  try {
    tell();
    for (const e of mediaFiles) {
      if (stopping()) break;
      const child = joinExternal(path, e.name);
      reading = 0;
      try {
        const src = await fileForLibrary(store, child, onRead);
        if (stopping()) break;
        const size = isStaged(src) ? src.size : src.length;
        reading = Math.max(reading, size);
        if (size === 0) failed.push({ filename: e.name, error: "empty file" });
        else {
          const kind = kindOf(extOf(e.name))!;
          const entry = await registerLibraryClip(
            store,
            src,
            e.name,
            kind,
            provenance,
            child,
            opts,
          );
          libEntries.push(entry);
          imported.push({
            media_ref: entry.id,
            filename: entry.filename,
            kind: entry.kind,
            existed: entry.existed,
          });
        }
      } catch (err) {
        if (stopping()) break; // Stop's own abort: this file did not fail
        failed.push({ filename: e.name, error: String(err) });
      }
      hashed += reading;
      reading = 0;
      settled += 1;
      tell();
    }
  } finally {
    release();
  }
  if (stopped) {
    return {
      ...stoppedAnswer(),
      imported,
      count: imported.length,
      ...(failed.length ? { failed } : {}),
      note:
        `Stopped after ${settled} of ${total} files: ${imported.length} linked into the library stay ` +
        `there, and the rest of '${path}' was not linked.`,
    };
  }
  if (!imported.length) {
    return {
      ok: false,
      error: `failed to link any media from '${path}'`,
      ...(failed.length ? { failed } : {}),
    };
  }
  const notes = [
    note,
    skipped.length ? `Not imported from this folder: ${filesInWords(skipped)}. ${skippedText}` : "",
    hiddenText,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    imported,
    count: imported.length,
    external: true,
    ...(failed.length ? { failed } : {}),
    ...(notes ? { note: notes } : {}),
    ...(await transcriptionField(store, libEntries)),
  };
}

/** import_media: bring an external asset — an HTTPS `url` or base64 `bytes` (COPIED into
 *  the library) or a local file/directory `path` (LINKED in place) — into the library,
 *  returning a `media_ref` id (a directory returns one per media file). */
export async function importMediaTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;
  const source = args.source && typeof args.source === "object" ? (args.source as Args) : null;
  if (!source) return { ok: false, error: "a 'source' object is required" };
  const pathIn = typeof source.path === "string" ? source.path.trim() : "";
  let url = typeof source.url === "string" ? source.url.trim() : "";
  let bytesB64 = typeof source.bytes === "string" ? source.bytes : "";
  const mime = typeof source.mimeType === "string" ? source.mimeType : "";
  const provided = [
    ["path", Boolean(pathIn)],
    ["url", Boolean(url)],
    ["bytes", Boolean(bytesB64)],
  ]
    .filter(([, v]) => v)
    .map(([k]) => k as string);
  if (provided.length === 0) {
    return {
      ok: false,
      error:
        "source must set url, bytes, or path — url downloads an HTTPS link; bytes is inline base64 data; path LINKS a local file or directory of media in place (read-only, never copied).",
    };
  }

  // `path` is the most concrete source: a local link-in-place (no download, no copy). If set, it
  // wins over url/bytes — note the drop rather than rejecting a multi-source call.
  if (pathIn) {
    const dropped = provided.filter((k) => k !== "path");
    const linkNote = dropped.length
      ? `used path (linked in place); ignored ${dropped.join(" and ")} — set just one source.`
      : undefined;
    return importFromPath(ctx.store, pathIn, args, mime, linkNote, {
      origin: ctx.origin,
      signal: ctx.signal,
      progress: ctx.progress,
    });
  }
  // url/bytes are alternative COPY sources (path was handled above). Keep the most concrete USABLE
  // one (url > bytes) — bytes is decode-checked, so garbage bytes falls back to url; url is trusted
  // (no network pre-flight). Note the drop rather than rejecting a multi-source call.
  let importNote: string | undefined;
  if (provided.length > 1) {
    let bytesOk = false;
    if (bytesB64) {
      try {
        bytesOk = b64ToBytes(bytesB64).length > 0;
      } catch {
        bytesOk = false;
      }
    }
    const usable: Record<string, boolean> = { url: Boolean(url), bytes: bytesOk };
    const kept = ["url", "bytes"].find((k) => provided.includes(k) && usable[k]) ?? "";
    if (!kept) {
      return {
        ok: false,
        error:
          "the provided source wasn't usable — bytes wasn't valid base64 (url, if given, would have been used).",
      };
    }
    if (kept !== "url") url = "";
    if (kept !== "bytes") bytesB64 = "";
    const dropped = provided.filter((k) => k !== kept);
    importNote =
      provided[0] !== kept
        ? `${provided[0]} was unusable (not decodable), so I imported from ${kept} instead.`
        : `used ${kept}; ignored ${dropped.join(" and ")} — set just one source (url downloads, bytes is inline base64).`;
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";
  // An explicit kind (generated media persisted via the gateway) is authoritative; otherwise the
  // kind is inferred from the filename's extension (user imports), and where the name says nothing,
  // from what is in it: an SVG is a picture whatever it is called.
  const explicitKind =
    args.kind === "video" || args.kind === "image" || args.kind === "audio" ? args.kind : null;

  // A desktop download spools to a StagedFile on disk; only the web fallback yields a buffer.
  let bytes: Uint8Array | StagedFile;
  let filename: string;
  try {
    if (url) {
      if (!isWebUrl(url))
        return {
          ok: false,
          error: `source.url must be an http(s) link, not ${url.slice(0, 120)}. A local file comes in with source.path.`,
        };
      let resp: Response;
      try {
        resp = await fetch(url);
      } catch (e) {
        // The app asks from inside its own window, so a server that does not allow that (or a link that does not
        // answer) fails here with no status at all: "Failed to fetch" told the caller nothing.
        return {
          ok: false,
          error:
            `couldn't download that link (${(e as Error)?.message ?? String(e)}): the address may be wrong, or the ` +
            `server does not allow downloads from the app. For a video page (YouTube and similar) use download_video; ` +
            `otherwise download the file yourself and import it with source.path.`,
        };
      }
      if (!resp.ok) return { ok: false, error: `download failed: HTTP ${resp.status}` };
      const declared = Number(resp.headers.get("content-length") ?? 0);
      if (declared > MAX_DOWNLOAD_BYTES)
        return {
          ok: false,
          error: `that download is ${(declared / 1e9).toFixed(1)} GB; the limit is 5 GB. Download it yourself and import the file.`,
        };
      // What the file is is known from the answer's headers, so a link that is not media is refused
      // before a byte of it is written to disk, whatever the caller's mimeType or name claims. One
      // that nothing names is told by what is in it once it is here, as every import is (an SVG is a
      // picture whatever it is called).
      const type = (resp.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const linkPath = new URL(url).pathname;
      filename = mediaName(name || baseName(linkPath), mime, type, linkPath);
      if (!answerCanBeMedia(type, explicitKind ?? kindOf(extOf(filename)))) {
        await resp.body?.cancel().catch(() => {});
        return {
          ok: false,
          error:
            `that link sent ${type}, not a picture, video, sound or subtitle file, so there is nothing to import. ` +
            `Use the file's own link; for a video page (YouTube and similar) use download_video.`,
        };
      }
      // Desktop spools to disk; only the web fallback, which has none, builds a buffer.
      const capped = ctx.store.canStreamImport
        ? await downloadToDisk(ctx.store, resp, MAX_DOWNLOAD_BYTES)
        : await readCapped(resp, MAX_DOWNLOAD_BYTES);
      if (!capped)
        return {
          ok: false,
          error:
            "download stopped: the file is over the 5 GB limit. Download it yourself and import the file.",
        };
      bytes = capped;
    } else {
      if (bytesB64.length > MAX_INLINE_B64_CHARS)
        return {
          ok: false,
          error: `source.bytes is too large (${bytesB64.length} chars; max ${MAX_INLINE_B64_CHARS}). Use url or path for anything larger.`,
        };
      bytes = b64ToBytes(bytesB64);
      filename = mediaName(name, mime);
    }
  } catch (e) {
    return { ok: false, error: `import failed: ${String(e)}` };
  }
  // A staged download reports its size without a buffer to measure.
  if (!(isStaged(bytes) ? bytes.size : bytes.length))
    return { ok: false, error: "imported media was empty" };
  if (!filename) filename = `import${MIME_EXT[mime] ?? ""}`;

  const kind =
    explicitKind ??
    kindOf(extOf(filename)) ??
    (isStaged(bytes)
      ? kindByContent(bytes.head, bytes.head.length >= bytes.size)
      : kindByContent(bytes.subarray(0, HEAD_BYTES), bytes.length <= HEAD_BYTES));
  if (!kind) {
    // A download that turns out to be nothing ArtDaddy takes leaves nothing of itself behind.
    if (isStaged(bytes)) await bytes.discard().catch(() => {});
    return { ok: false, error: unsupportedMediaMessage(filename) };
  }
  const provenance =
    args.provenance && typeof args.provenance === "object"
      ? (args.provenance as Record<string, unknown>)
      : undefined;

  let entry: LibEntry;
  try {
    entry = await registerLibraryClip(ctx.store, bytes, filename, kind, provenance, undefined, {
      origin: ctx.origin,
      signal: ctx.signal,
    });
  } catch (e) {
    if (isMutationRejected(e))
      return { ok: false, error: "import_media: not written — the project is closing" };
    throw e;
  }
  return {
    ok: true,
    media_ref: entry.id,
    filename: entry.filename,
    kind: entry.kind,
    existed: entry.existed,
    ...(importNote ? { note: importNote } : {}),
    ...(await transcriptionField(ctx.store, [entry])),
  };
}

/** read_media (INTERNAL — gateway<->client only, NOT in the model contract):
 *  resolve a library ref / project-relative path to its raw bytes (base64) so a
 *  server-side call can receive the media OVER THE WIRE instead of reading the
 *  client's disk. The inverse of import_media; keeps the server from ever
 *  touching client-owned files (remote-backend safe). When `encode` is
 *  "gemini_video" and the ref is a video, pre-encode it into a compact
 *  downscaled/fps-sampled/muted MP4 first (the client twin of the server's
 *  _encode_for_gemini_cached) so we ship a small clip instead of the full
 *  source; the response is flagged `encoded: "gemini_video"`. */
export async function readMediaTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;
  const ref = typeof args.ref === "string" ? args.ref.trim() : "";
  if (!ref) return { ok: false, error: "ref is required" };
  const abs = await ctx.store.resolveRef(ref);
  if (!abs) return { ok: false, error: `not found: ${ref}` };
  try {
    const encode = typeof args.encode === "string" ? args.encode : "";
    if (encode === "gemini_video" && kindOf(extOf(abs)) === "video") {
      const enc = await encodeVideoForGemini(ctx, abs, { fps: 4, maxDim: 720, keepAudio: false });
      const bytes = await ctx.store.readBytes(enc);
      return {
        ok: true,
        bytes: bytesToB64(bytes),
        ext: ".mp4",
        size_bytes: bytes.length,
        encoded: "gemini_video",
      };
    }
    const bytes = await ctx.store.readBytes(abs);
    return { ok: true, bytes: bytesToB64(bytes), ext: extOf(abs), size_bytes: bytes.length };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

export function registerImportTools(
  registry: ClientToolRegistry,
  getCtx: () => ClientToolContext | null,
): void {
  registry.register("import_media", (a) => importMediaTool(a, getCtx()));
  // NB: read_media is an INTERNAL bytes-bridge helper (readMediaTool), never a
  // model tool — deliberately NOT registered. Call readMediaTool() directly.
}

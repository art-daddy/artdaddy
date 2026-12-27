import { desktopStore } from "./desktop";
import { platform } from "../platform";
import { registerLibraryClip, stageByPath, type StagedFile } from "../tools/import";
import { recordImport, type ImportDoor } from "../api/editorEvents";
import { reportMediaImport } from "../api/appEvents";
import { joinPath, type ProjectStoreAccess } from "../tools/store";
import { useProjectNotice } from "../store/projectNotice";
import type { Footage } from "../store/firstPrompt";
import { withImportBatch, withImportJob } from "../store/importJobs";
import { noteArrived, noteNotArrived } from "../store/notArrived";
import { ImportRefusal } from "../media/importReasons";
import { appleDoubleLeftOut, appleDoubleText, isAppleDoubleName } from "../media/appleDouble";
import {
  AUDIO_EXTS,
  IMAGE_EXTS,
  SUBTITLE_EXTS,
  VIDEO_EXTS,
  filesInWords,
  isKnownUnsupported,
  kindOf as classify,
  unsupportedTypeText,
  type MediaKind,
} from "../media/formats";

// Media extensions we accept for drag-and-drop import (matches FileTree).
export const MEDIA_RE = new RegExp(
  `\\.(${[...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS, ...SUBTITLE_EXTS].join("|")})$`,
  "i",
);

/** MIME type → extension, for naming clipboard-pasted media (which often has no
 *  filename). Keeps audio/mpeg → .mp3 etc. so the library entry gets a real ext. */
export const MIME_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/ogg": ".ogg",
};

/**
 * Media files carried by a paste or a web drop, named so the library gets a REAL extension.
 *
 * Two rules that each cost a silent misimport:
 *  - macOS puts a QuickLook PREVIEW of a copied video on the pasteboard NEXT TO it, so an
 *    `image/*` flavour is used only when nothing richer is offered — otherwise pasting a video
 *    imported a .jpeg still of its first frame, which then lands on a lane as a 1-frame sliver.
 *  - an extension is MAPPED, never invented from the MIME subtype: `video/quicktime` is `.mov`,
 *    and `.quicktime` is not a format anything downstream can read. A flavour that maps to no
 *    supported extension is dropped rather than imported under a name that only looks valid.
 */
export function filesFromItems(items: DataTransferItemList | null | undefined): File[] {
  // Array.from, not spread: it accepts an ARRAY-LIKE, so this never depends on the collection
  // carrying a Symbol.iterator. (Chromium and WebKit both iterate it today — measured in
  // e2e/ui/osdrop.spec.ts — so this is cheap insurance, not a fix for a known break.)
  const media = Array.from(items ?? []).filter(
    (it) => it.kind === "file" && /^(image|video|audio)\//.test(it.type),
  );
  const toFiles = (list: DataTransferItem[]): File[] =>
    list
      .map((it, i) => {
        const raw = it.getAsFile();
        if (!raw) return null;
        if (raw.name && MEDIA_RE.test(raw.name)) return raw;
        const ext = MIME_EXT[raw.type];
        return ext ? new File([raw], `paste-${Date.now()}-${i}${ext}`, { type: raw.type }) : null;
      })
      .filter((f): f is File => f !== null);
  // Fall back to the preview when the richer flavour cannot be materialised (a macOS file
  // promise often yields no bytes) — a still beats importing nothing at all.
  const rich = toFiles(media.filter((it) => !it.type.startsWith("image/")));
  return rich.length ? rich : toFiles(media);
}

/** The kind of a file a person brings in, from its name. A type ArtDaddy knows it cannot use (camera raw, a document, a LUT:
 *  media/formats.ts) is refused here, before a byte is read, in the words every door uses, and so is the hidden `._` file a
 *  Mac makes beside each file it copies (media/appleDouble.ts). Any other name is filed as it always was: by its extension,
 *  else as a video, which ffmpeg then opens by what it holds (a valid MP4 called `footage`). */
function kindToImport(name: string, projectId: string, via: ImportDoor): MediaKind {
  if (isAppleDoubleName(name)) {
    recordRefusals([name], projectId, via);
    throw new ImportRefusal("unsupported_type", appleDoubleText(name));
  }
  if (isKnownUnsupported(name)) {
    recordRefusals([name], projectId, via);
    throw new ImportRefusal("unsupported_type", unsupportedTypeText(name));
  }
  return classify(name) ?? "video";
}

/** Nudge the file tree to refetch after an import triggered from anywhere
 *  (the tree listens for this on `window`). Re-exported: `registerLibraryClip` owns the announcing
 *  now, so nothing here has to remember to call it. */
export { notifyLibraryChanged as notifyFilesChanged } from "../tools/import";

/** The ONE place a drop is told apart: the files that are media, which the caller goes on to import, and a record of each that
 *  is not, reported (one item per file, and one marker for the whole drop) as `unsupported_type`. The record is handed each
 *  file's name or path, and recordImport lets nothing of it leave but the file's own name and type, and those only once the
 *  build tells them (IMPORT_NAMES_SHIPPED); never a folder.
 *  A type ArtDaddy knows it cannot use (camera raw, a document, a LUT) is also named to the person, in the words every door
 *  uses (media/formats.ts), and so is a hidden `._` file a Mac made beside a clip (media/appleDouble.ts), which is never media
 *  whatever its name ends in; anything else is turned away as it always was. Every door a person can drop files on goes
 *  through one of these two (a test fails on one that filters by itself), so a new door cannot forget what it turned away.
 *  `projectId` is the project the drop was for, "" on the start screen. */
export function acceptDroppedPaths(paths: readonly string[], projectId: string): string[] {
  const media = paths.filter((p) => isMediaName(p));
  refuseUnsupported(
    paths.filter((p) => !isMediaName(p)),
    projectId,
    "reference",
  );
  return media;
}
export function acceptDroppedFiles(files: readonly File[], projectId: string): File[] {
  const media = files.filter((f) => isMediaName(f.name));
  refuseUnsupported(
    files.filter((f) => !isMediaName(f.name)).map((f) => f.name),
    projectId,
    "copy",
  );
  return media;
}

/** A dropped file is media by its name: a media extension, and not the Mac's hidden companion of one. */
function isMediaName(nameOrPath: string): boolean {
  return MEDIA_RE.test(nameOrPath) && !isAppleDoubleName(nameOrPath);
}

/** `via` is how the file WOULD have come in: linked in place for a dropped path, copied for a file the browser handed over.
 *  `refused` holds each one's path or name as it was dropped. The person is told once, in one notice, of the types ArtDaddy
 *  knows it cannot use and of the hidden files named like media (a `._` beside a document is left out without a word). The
 *  agent is told of each refused file with the person's next message (store/notArrived.ts), but of no hidden `._` file, as
 *  after a pick (leaveOutAppleDouble): it would ask the person to attach again a file that must not come. */
function refuseUnsupported(refused: readonly string[], projectId: string, via: ImportDoor): void {
  if (!refused.length) return;
  recordRefusals(refused, projectId, via);
  noteNotArrived(
    projectId,
    refused.filter((p) => !isAppleDoubleName(shownName(p))),
  );
  const names = refused.map(shownName);
  const known = names.filter((n) => !isAppleDoubleName(n) && isKnownUnsupported(n));
  const hidden = names.filter((n) => isAppleDoubleName(n) && MEDIA_RE.test(n));
  const told = [
    known.length ? `Couldn't import ${filesInWords(known)}: ${unsupportedTypeText(known)}` : "",
    hidden.length ? appleDoubleLeftOut(hidden) : "",
  ].filter(Boolean);
  if (told.length) useProjectNotice.getState().notify(told.join(" "));
}

/** The paths a person picked in a dialog, less the hidden `._` files a Mac made beside them: a dialog filters by extension,
 *  and `._C0001.MP4` has one, so a select-all on a card picks every one with the clips. Each left out is reported as a refused
 *  import, and the person is told once. Returns the rest, in the order picked. */
export function leaveOutAppleDouble(
  paths: readonly string[],
  projectId: string,
  via: ImportDoor,
): string[] {
  const hidden = paths.filter((p) => isAppleDoubleName(p));
  if (!hidden.length) return [...paths];
  recordRefusals(hidden, projectId, via);
  useProjectNotice.getState().notify(appleDoubleLeftOut(hidden.map(shownName)));
  return paths.filter((p) => !isAppleDoubleName(p));
}

/** One item per refused file and one marker for the whole refusal, as the word `unsupported_type`. Each item is handed the
 *  file's name or path; the marker never is. */
function recordRefusals(refused: readonly string[], projectId: string, via: ImportDoor): void {
  for (const name of refused)
    recordImport({ ok: false, reason: "unsupported_type", media: "unknown", via, name }, projectId);
  reportMediaImport(false, projectId, "unsupported_type", via);
}

/** The last part of a dropped path, as the person knows it (a folder's own name, not "" for a trailing separator). */
function shownName(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || path
  );
}

export interface Uploaded {
  /** Where the file is on this computer: the project's copy, or the linked file itself. Stays on this computer. */
  path: string;
  name: string;
  /** Library path: project-relative (library/<id><ext>) for a copied file, the file's absolute path on this computer
   *  for a linked one. Never what a message names the file by: that is `id` (components/chatMedia.ts). */
  rel: string;
  /** Library id (media_...): the ref every tool takes, and the one a chat attachment carries. */
  id: string;
}

/** Filename with any directory components stripped (mirrors the server's
 *  `Path(filename).name`), so a dropped path can't write outside uploads/. */
function baseName(name: string): string {
  return name.replace(/\\/g, "/").split("/").pop() || "upload.bin";
}

/** One file a person brings in, by any door. It is no longer one that did not come through once it is brought in again,
 *  and if it does not come through now the person's next message tells the agent so by name (store/notArrived.ts,
 *  art-daddy/backlog#1043): an agent told nothing took a clip already in the library for "the one I just attached". */
async function bringingIn<T>(projectId: string, file: string, work: () => Promise<T>): Promise<T> {
  noteArrived(projectId, [file]);
  try {
    return await work();
  } catch (e) {
    noteNotArrived(projectId, [file]);
    throw e;
  }
}

/** Spool size. Big enough that a 1 GB file is ~128 writes, small enough that the
 *  webview never holds a buffer worth crashing over. */
const CHUNK = 8 * 1024 * 1024;

/** Import one file into the project's library, returning its absolute path +
 *  the portable project-relative ref. On desktop (a `store` is available) the
 *  bytes are content-addressed straight into the co-located library — no HTTP
 *  round-trip; on web the server takes the multipart upload. `store` is
 *  injectable for tests. */
export async function importFile(
  projectId: string,
  file: File,
  store: ProjectStoreAccess | null = desktopStore(projectId),
): Promise<Uploaded> {
  return bringingIn(projectId, file.name, () => copyIn(projectId, file, store));
}

async function copyIn(
  projectId: string,
  file: File,
  store: ProjectStoreAccess | null,
): Promise<Uploaded> {
  if (!store) throw new Error("no project store: media import requires the desktop client");
  const name = baseName(file.name);
  const kind = kindToImport(name, projectId, "copy");
  // `await file.arrayBuffer()` materialises the WHOLE file in the webview's heap, and a
  // 1 GB import took the renderer down with it. Spool it to disk in chunks instead and
  // let the native side hash it; only the header is ever held in JS.
  const src = store.canStreamImport
    ? await stageLargeFile(store, file)
    : new Uint8Array(await file.arrayBuffer());
  const entry = await registerLibraryClip(store, src, name, kind);
  return { path: joinPath(store.projectDir, entry.path), name, rel: entry.path, id: entry.id };
}

/** Write `file` to a temp path a chunk at a time, then describe it from disk. */
async function stageLargeFile(store: ProjectStoreAccess, file: File): Promise<StagedFile> {
  const tmp = joinPath(store.projectDir, `library/.incoming-${crypto.randomUUID()}`);
  const reader = file.stream().getReader();
  try {
    let pending: Uint8Array[] = [];
    let held = 0;
    const flush = async () => {
      if (!held) return;
      const buf = new Uint8Array(held);
      let at = 0;
      for (const p of pending) {
        buf.set(p, at);
        at += p.length;
      }
      pending = [];
      held = 0;
      await store.appendBytes(tmp, buf);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending.push(value);
      held += value.length;
      if (held >= CHUNK) await flush();
    }
    await flush();
  } finally {
    reader.releaseLock();
  }
  return stagedFromPath(store, tmp, true);
}

/** Describe a file already on disk. `owned` means WE spooled it, so it is ours to move
 *  or delete; a referenced import is never copied, so its commit is never reached. */
async function stagedFromPath(
  store: ProjectStoreAccess,
  path: string,
  owned: boolean,
): Promise<StagedFile> {
  return stageByPath(store, path, owned);
}

/** Media extensions offered by the OS picker (same set the drop filter accepts). */
export const MEDIA_EXTS = [...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS];

/**
 * Pick media with the OS dialog, returning only the paths: nothing is imported. Returns null on WEB, where the
 * caller must fall back to its hidden `<input type=file>`. The start screen picks before a project exists, so
 * it cannot import yet.
 *
 * Desktop must NOT use that input. The window runs with `dragDropEnabled: true` (the OS-drop
 * feature depends on it), and on macOS Tauri's native drag-drop handler stops a file input from
 * ever opening its dialog — the button does nothing at all, silently, while Windows is fine.
 * The menu's Import Media already went through the dialog; the chat attach button and the
 * library's + did not, which is exactly the pair that was reported dead.
 *
 * A Mac's hidden `._` files picked with the clips are left out here, and the person is told (leaveOutAppleDouble).
 * `projectId` is the project the pick is for, "" on the start screen.
 */
export async function pickMediaPaths(title: string, projectId = ""): Promise<string[] | null> {
  if (platform.name !== "tauri") return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    multiple: true,
    title,
    filters: [{ name: "Media", extensions: MEDIA_EXTS }],
  });
  if (!picked) return []; // cancelled — not a failure, and nothing to report
  return leaveOutAppleDouble(Array.isArray(picked) ? picked : [picked], projectId, "reference");
}

/**
 * Pick media with the OS dialog and import it. Returns null on WEB, where the caller must fall
 * back to its hidden `<input type=file>` (see pickMediaPaths).
 *
 * Files are LINKED in place, matching the menu: a desktop import is never copied.
 */
export async function importViaDialog(
  projectId: string,
  title: string,
): Promise<Uploaded[] | null> {
  const paths = await pickMediaPaths(title, projectId);
  if (paths === null) return null;
  if (paths.length === 0) return [];
  return importPaths(projectId, paths);
}

/** Import several files BY REFERENCE, reporting whatever failed. The OS picker, the library
 *  drop and the chat drop all want exactly this, and each had grown its own loop — one of them
 *  swallowed every failure, which is the dead-button silence this module exists to prevent. */
export async function importPaths(projectId: string, paths: string[]): Promise<Uploaded[]> {
  const out: Uploaded[] = [];
  const failed: string[] = [];
  let reason = "";
  // The whole batch is known to the agent from this instant (store/importJobs.ts), not one file at a time as the loop reaches each (UJ-088).
  await withImportBatch(desktopStore(projectId)?.projectDir, paths, async (file) => {
    for (const p of paths) {
      try {
        out.push(await file(p, () => withImportJob(p, () => importFileByReference(projectId, p))));
      } catch (e) {
        failed.push(baseName(p));
        reason = e instanceof Error ? e.message : String(e);
      }
    }
  });
  if (failed.length) notifyImportFailure(failed, reason);
  return out;
}

/** Import the footage chosen on the start screen into the (now open) project, reporting whatever failed. The
 *  desktop's paths are linked in place; the web build's files are uploaded. Returns what landed. */
export async function importFootage(
  projectId: string,
  footage: readonly Footage[],
): Promise<Uploaded[]> {
  const paths = footage.flatMap((f) => ("path" in f ? [f.path] : []));
  const files = footage.flatMap((f) => ("file" in f ? [f.file] : []));
  return [
    ...(paths.length ? await importPaths(projectId, paths) : []),
    ...(files.length ? await uploadFiles(projectId, files) : []),
  ];
}

/** Import a file BY REFERENCE (desktop only): the media stays where it is on
 *  disk — the library records its ABSOLUTE path instead of copying the bytes in.
 *  Needs the real path (a browser `File` has none), so this is the Tauri
 *  file-dialog / path flow, not the drag-drop `File[]` flow. The source bytes are
 *  still hashed once for a stable `media_ref` (dedups against a copied twin).
 *  `store` is injectable for tests. */
export async function importFileByReference(
  projectId: string,
  absPath: string,
  store: ProjectStoreAccess | null = desktopStore(projectId),
): Promise<Uploaded> {
  return bringingIn(projectId, absPath, () => linkIn(projectId, absPath, store));
}

async function linkIn(
  projectId: string,
  absPath: string,
  store: ProjectStoreAccess | null,
): Promise<Uploaded> {
  if (!store) throw new Error("no project store: media import requires the desktop client");
  const name = baseName(absPath);
  const kind = kindToImport(name, projectId, "reference");
  // Referenced in place: the bytes are never copied, so reading the whole file just to
  // hash it was pure cost — and fatal at 1 GB. The native probe streams it.
  const src = store.canStreamImport
    ? await stagedFromPath(store, absPath, false)
    : await store.readBytes(absPath);
  const entry = await registerLibraryClip(store, src, name, kind, undefined, absPath);
  return { path: absPath, name, rel: entry.path, id: entry.id };
}

/** One message per batch, naming what failed. Silence here is indistinguishable from a dead
 *  button, which is how a broken import reached users as "nothing happens". */
function notifyImportFailure(failed: string[], reason: string): void {
  useProjectNotice
    .getState()
    .notify(
      failed.length === 1
        ? `Couldn't import ${failed[0]}: ${reason}`
        : `Couldn't import ${failed.length} files (${failed.join(", ")}): ${reason}`,
    );
}

/** Import files into the project and return the ones that landed. Sequential so a big
 *  multi-file drop doesn't hammer the backend.
 *
 *  A failure is REPORTED, never swallowed. This is the one boundary every picker, paste and
 *  drop goes through, so reporting here is the only version of the rule a future caller cannot
 *  forget — and silence here is indistinguishable from a dead button, which is exactly how a
 *  broken attach reached users as "nothing happens". The rest of the batch still imports. */
export async function uploadFiles(projectId: string, files: File[]): Promise<Uploaded[]> {
  const out: Uploaded[] = [];
  const failed: string[] = [];
  let reason = "";
  // Known to the agent from this instant, by name (a File has no path): see importPaths.
  await withImportBatch(
    desktopStore(projectId)?.projectDir,
    files.map((f) => f.name),
    async (file) => {
      for (const f of files) {
        try {
          out.push(await file(f.name, () => importFile(projectId, f)));
        } catch (e) {
          failed.push(baseName(f.name));
          reason = e instanceof Error ? e.message : String(e);
        }
      }
    },
  );
  if (failed.length) notifyImportFailure(failed, reason);
  return out;
}

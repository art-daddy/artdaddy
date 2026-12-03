// Referenced media lives outside the project, so the user can move or delete it at any time.
// Premiere's model: the clip stays, shows as OFFLINE, and one "Link Media" pass relinks a whole
// moved folder — you locate ONE file and the rest are matched by name in the folder you picked.
// Both writes here commit through the project's mutation gate like every other catalog change.
import { kindOf } from "../media/formats";
import { isSvgStill, SVG_MAX_BYTES, svgByContent } from "../media/svgPicture";
import { isMutationRejected, runProjectMutation } from "../tools/coordinator";
import { mediaIdOf } from "../tools/hash";
import { libraryCatalogPath, writeLibraryCatalog } from "../tools/libraryCatalog";
import type { LibraryClip, ProjectStoreAccess } from "../tools/store";
import { joinPath } from "../tools/store";

interface Catalog {
  clips?: LibraryClip[];
  [k: string]: unknown;
}

function baseName(p: string): string {
  return p.replace(/\\/g, "/").split("/").pop() || p;
}
function dirName(p: string): string {
  const n = p.replace(/\\/g, "/");
  return n.slice(0, n.lastIndexOf("/")) || n;
}

async function readCatalog(store: ProjectStoreAccess): Promise<Catalog> {
  return store.readJson<Catalog>(libraryCatalogPath(store), { clips: [] });
}

const CLOSING = "the project is closing, so nothing was changed";

/** Leading bytes read to tell whether a file is an SVG. */
const HEAD_BYTES = 64 * 1024;

/** Why the file at `path` would be read as something it is not, or null. Whether a file is an SVG is told from what is
 *  in it (media/svgPicture.ts svgByContent), and every reader tells an SVG by its file's name, so the two must agree. */
async function svgNameMismatch(store: ProjectStoreAccess, path: string): Promise<string | null> {
  const head = await store.readHead(path, HEAD_BYTES);
  if (!head) return null; // unreadable: the checks that open it say so
  // All of it, when its notes run past its head: bounded by what an SVG may be (a file whose size cannot be told is read
  // no further than that, which is all of any SVG).
  const size = head.length < HEAD_BYTES ? head.length : await store.byteSize(path);
  let told: Awaited<ReturnType<typeof svgByContent>>;
  try {
    told = await svgByContent(head, size ?? SVG_MAX_BYTES, async () =>
      size === null
        ? ((await store.readHead(path, SVG_MAX_BYTES)) ?? new Uint8Array())
        : store.readBytes(path),
    );
  } catch {
    return `'${baseName(path)}' cannot be read.`;
  }
  if ("why" in told) return `'${baseName(path)}' can't be used: ${told.why}.`;
  if (told.sniff === "svg" && !isSvgStill(path))
    return `'${baseName(path)}' is an SVG picture, but its file name does not end in .svg, so it would not be read as one. Rename it to end in .svg, then relink it.`;
  if (told.sniff === "not-svg" && isSvgStill(path))
    return `'${baseName(path)}' is named as an SVG picture, but what is in it is not one.`;
  return null;
}

/** Where a row may point at the SVG `file`: the library's copy of it (`library/<id>.svg`, written here when it is not
 *  there), when it holds the very bytes the row `id` was brought in with; else null. The library keeps every SVG as a
 *  copy named by its bytes (tools/import.ts), so its drawn picture and everything made from that are named by its
 *  content: a changed SVG is a new picture, brought in by import. */
async function svgCopyFor(
  store: ProjectStoreAccess,
  file: string,
  id: string,
): Promise<string | null> {
  const size = await store.byteSize(file);
  if (size !== null && size > SVG_MAX_BYTES) return null; // larger than the door lets any SVG in
  let bytes: Uint8Array;
  try {
    bytes = await store.readBytes(file);
  } catch {
    return null;
  }
  if ((await mediaIdOf(bytes)) !== id) return null;
  const rel = `library/${id}.svg`;
  const dest = joinPath(store.projectDir, rel);
  if (!(await store.exists(dest))) await store.writeBytesAtomic(dest, bytes);
  return rel;
}

/** Point `clip` at `where`: a linked file, or the library's copy of an SVG (svgCopyFor), which links nothing. */
function pointAt(clip: LibraryClip, where: string): void {
  clip.path = where;
  if (where.startsWith("library/")) delete clip.external;
}

/** The offline media under the playhead, so the stage can say WHY it is black.
 *  Without this a clip whose source walked away is pixel-identical to a gap, and the
 *  only place that says otherwise is a panel the user has to think to open. */
export function offlineUnderPlayhead(
  timeline: {
    tracks?: { clips?: { media_ref?: string; timeline_in: number; timeline_out: number }[] }[];
  } | null,
  frame: number,
  offline: readonly string[] | undefined,
): string[] {
  if (!timeline?.tracks?.length || !offline?.length) return [];
  const gone = new Set(offline);
  const hit: string[] = [];
  for (const track of timeline.tracks) {
    for (const clip of track.clips ?? []) {
      const ref = clip.media_ref;
      // Half-open, matching every other span check here: a clip ending at F does not cover F.
      if (!ref || !gone.has(ref) || frame < clip.timeline_in || frame >= clip.timeline_out)
        continue;
      if (!hit.includes(ref)) hit.push(ref);
    }
  }
  return hit;
}

export type RelinkResult =
  | {
      ok: true;
      /** Ids that now point at a file that exists. */
      relinked: string[];
      /** Still offline after the pass. */
      remaining: number;
    }
  | { ok: false; error: string };

/** Point `mediaId` at `newPath`, then sweep every OTHER offline clip against the folder
 *  `newPath` came from, matching on filename. One dialog fixes a moved folder. The picked file must
 *  be there and of the same kind: an audio track pointed at a photo would fail every render. An SVG
 *  must hold the very bytes the row was brought in with, and the row then names their copy in the
 *  library, as every SVG's (svgCopyFor). */
export async function relinkMedia(
  store: ProjectStoreAccess,
  mediaId: string,
  newPath: string,
): Promise<RelinkResult> {
  const picked = newPath.replace(/\\/g, "/");
  try {
    return await runProjectMutation(store.projectDir, "library.relink", async (_doc, gctx) => {
      const cat = await readCatalog(store);
      const clips = cat.clips ?? [];
      const target = clips.find((c) => c.id === mediaId && c.external);
      if (!target) return { ok: false, error: `${mediaId} is not linked media` } as const;
      const name = String(target.filename || baseName(target.path));
      if (!(await store.exists(picked)))
        return { ok: false, error: `'${baseName(picked)}' is not there any more` } as const;
      const mismatch = await svgNameMismatch(store, picked);
      if (mismatch) return { ok: false, error: mismatch } as const;
      // A name the person gave it may say no kind ("Logo"): the file it was imported from still does.
      const want = kindOf(name) ?? kindOf(target.path);
      if (want && kindOf(picked) !== want)
        return {
          ok: false,
          error: `'${baseName(picked)}' is not ${want === "audio" || want === "image" ? "an" : "a"} ${want} file, so it cannot stand in for '${name}'.`,
        } as const;
      // An SVG stands in only for the bytes the row was brought in with, as their copy in the library.
      const pickedAs = isSvgStill(picked) ? await svgCopyFor(store, picked, target.id) : picked;
      if (pickedAs === null)
        return {
          ok: false,
          error:
            `'${baseName(picked)}' holds another picture than the one '${name}' was brought in with. An SVG is kept ` +
            "as a copy of what it held then, so import the changed file as a new picture.",
        } as const;

      const relinked: string[] = [];
      const folder = dirName(picked);
      for (const clip of clips) {
        if (clip === target) {
          pointAt(clip, pickedAs);
          relinked.push(clip.id);
          continue;
        }
        if (!(await store.isOffline(clip))) continue; // online, copied in, or not made yet
        // The name the file had when it was imported is the only handle we have on it.
        const candidate = `${folder}/${baseName(String(clip.filename || clip.path))}`;
        // An SVG is matched only by a file that is one and is named as one, and anything else only by a file that is not.
        if (
          (await store.exists(candidate)) &&
          isSvgStill(candidate) === isSvgStill(clip.path) &&
          !(await svgNameMismatch(store, candidate))
        ) {
          // ...and an SVG only by the bytes it was brought in with: one holding others stays offline.
          const found = isSvgStill(candidate)
            ? await svgCopyFor(store, candidate, clip.id)
            : candidate;
          if (found === null) continue;
          pointAt(clip, found);
          relinked.push(clip.id);
        }
      }
      if (!(await writeLibraryCatalog(store, cat))) return { ok: false, error: CLOSING } as const;
      gctx?.markCommitted();
      return { ok: true, relinked, remaining: (await store.libraryOffline()).length } as const;
    });
  } catch (e) {
    if (isMutationRejected(e)) return { ok: false, error: CLOSING };
    throw e;
  }
}

/** Copy a referenced file INTO the project, so the project stops depending on where the
 *  original lives. The id is content-addressed and does not change, so nothing that
 *  points at this media has to be rewritten. The bytes are copied before the catalog's turn at
 *  the gate; refused there, the copy is an unreferenced file the media GC collects. */
export async function copyIntoProject(
  store: ProjectStoreAccess,
  mediaId: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const clip = ((await readCatalog(store)).clips ?? []).find((c) => c.id === mediaId);
  if (!clip) return { ok: false, error: `unknown media ${mediaId}` };
  if (!clip.external) return { ok: true, path: clip.path }; // already inside the project
  const src = clip.path;
  if (await store.isOffline(clip))
    return { ok: false, error: `'${baseName(src)}' is offline — relink it before copying it in` };

  const ext = (/\.[a-z0-9]+$/i.exec(baseName(src)) ?? [""])[0].toLowerCase();
  let rel = `library/${clip.id}${ext}`;
  if (isSvgStill(src)) {
    // Kept only as the copy of the bytes it was brought in with, named by them (svgCopyFor).
    const copy = await svgCopyFor(store, src, clip.id);
    if (!copy)
      return {
        ok: false,
        error:
          `'${baseName(src)}' has changed since it was brought in, so it is no longer the picture this item ` +
          "shows. Import it as a new picture.",
      };
    rel = copy;
  } else {
    const dest = joinPath(store.projectDir, rel);
    if (!(await store.exists(dest))) await store.copyFile(src, dest);
  }
  try {
    return await runProjectMutation(store.projectDir, "library.copy_in", async (_doc, gctx) => {
      const cat = await readCatalog(store);
      const row = (cat.clips ?? []).find((c) => c.id === mediaId);
      if (!row) return { ok: false, error: `unknown media ${mediaId}` } as const;
      if (!row.external) return { ok: true, path: row.path } as const;
      if (row.path !== src)
        return {
          ok: false,
          error: `'${baseName(src)}' was relinked meanwhile; copy it again`,
        } as const;
      row.path = rel;
      delete row.external;
      if (!(await writeLibraryCatalog(store, cat))) return { ok: false, error: CLOSING } as const;
      gctx?.markCommitted();
      return { ok: true, path: rel } as const;
    });
  } catch (e) {
    if (isMutationRejected(e)) return { ok: false, error: CLOSING };
    throw e;
  }
}

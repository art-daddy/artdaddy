// Referenced media lives outside the project, so the user can move or delete it at any time.
// Premiere's model: the clip stays, shows as OFFLINE, and one "Link Media" pass relinks a whole
// moved folder — you locate ONE file and the rest are matched by name in the folder you picked.
// Both writes here commit through the project's mutation gate like every other catalog change.
import { kindOf } from "../media/formats";
import { isSvgStill, SVG_MAX_BYTES, svgByContent } from "../media/svgPicture";
import { isMutationRejected, runProjectMutation } from "../tools/coordinator";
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
 *  be there and of the same kind: an audio track pointed at a photo would fail every render. */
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

      const relinked: string[] = [];
      const folder = dirName(picked);
      for (const clip of clips) {
        if (clip === target) {
          clip.path = picked;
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
          clip.path = candidate;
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
 *  points at this media has to be rewritten. The bytes are copied under a temp name before the
 *  catalog's turn at the gate, and moved under the library's name in that turn, with the row: a
 *  delete or a rescan never finds a library file no row names (art-daddy/backlog#824). Refused
 *  there, the temp is removed; one a crash leaves is cleared by the temp sweep. */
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
  const rel = `library/${clip.id}${ext}`;
  const dest = joinPath(store.projectDir, rel);
  // A platform that cannot rename copies straight to the library's name, as before.
  const temp = store.canRename ? `${dest}.tmp-${Math.random().toString(36).slice(2, 8)}` : null;
  let copied: string | null = null;
  if (!(await store.exists(dest))) {
    try {
      await store.copyFile(src, temp ?? dest);
    } catch (e) {
      if (temp) await store.remove(temp).catch(() => undefined);
      throw e;
    }
    copied = temp ?? dest;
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
      // Whether THIS turn put the bytes under the library's name, so a turn that records nothing takes them out again.
      let placed = false;
      if (!(await store.exists(dest))) {
        if (!temp || copied !== temp)
          return {
            ok: false,
            error: `the copy of '${baseName(src)}' in the project went missing; copy it again`,
          } as const;
        await store.rename(temp, dest);
        copied = null;
        placed = true;
      }
      row.path = rel;
      delete row.external;
      let wrote = false;
      try {
        wrote = await writeLibraryCatalog(store, cat);
      } finally {
        if (!wrote && placed) await store.remove(dest).catch(() => undefined);
      }
      if (!wrote) return { ok: false, error: CLOSING } as const;
      gctx?.markCommitted();
      return { ok: true, path: rel } as const;
    });
  } catch (e) {
    if (isMutationRejected(e)) return { ok: false, error: CLOSING };
    throw e;
  } finally {
    // A temp the turn did not move into place: the entry was deleted, relinked or already copied in meanwhile, or the
    // project closed.
    if (temp && copied === temp) await store.remove(temp).catch(() => undefined);
  }
}

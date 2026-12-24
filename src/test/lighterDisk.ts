// A disk with a place for the lighter copies of videos (preview/lighterCopy.ts), and a finished copy put there the way its
// maker leaves one: for tests about who finds a copy, and who never does.
import { LIGHTER_FOLDER, lighterKey, lighterRel } from "../preview/lighterCopy";
import type { FsLike, ProjectStoreAccess } from "../tools/store";
import { ProjectDisk } from "./projectDisk";

/** The app's folder for the copies, outside every project. */
export const LIGHTER_ROOT = "C:/Users/me/AppData/Local/app/lighter";

export class LighterDisk extends ProjectDisk {
  /** Sizes said of files whose bytes only stand in for theirs, by {@link ProjectDisk.key}. */
  readonly sizes = new Map<string, number>();
  lighterDir = async (): Promise<string> => LIGHTER_ROOT.replace(/\//g, "\\"); // as Windows says it

  override async stat(path: string): ReturnType<ProjectDisk["stat"]> {
    const st = await super.stat(path);
    return { ...st, size: this.sizes.get(ProjectDisk.key(path)) ?? st.size };
  }
}

/** A finished copy of the file `identity` (tools/store.ts `fileIdentity`), with `record` in place of the true one when
 *  given. Returns where it lies. */
export async function putLighterCopy(
  fs: FsLike,
  store: ProjectStoreAccess,
  identity: string,
  record?: unknown,
): Promise<string> {
  const cache = await store.lighterCopies();
  if (!cache) throw new Error("this disk has no place for lighter copies");
  const rel = lighterRel(identity);
  await fs.writeTextFile(cache.pathOf(rel), `the lighter picture of ${identity}`);
  const bytes = await cache.adopt(rel);
  await cache.put(
    LIGHTER_FOLDER,
    lighterKey(identity),
    record === undefined ? { w: 3840, h: 2160, bytes } : record,
  );
  return cache.pathOf(rel);
}

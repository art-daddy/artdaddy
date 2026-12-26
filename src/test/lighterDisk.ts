// A disk with a place for the lighter copies of videos (preview/lighterCopy.ts), and a finished copy put there the way its
// maker leaves one: for tests about who finds a copy, and who never does.
import { LIGHTER_FOLDER, lighterKey, lighterRel } from "../preview/lighterCopy";
import type { PictureClock } from "../preview/videoSource";
import type { FsLike, ProjectStoreAccess } from "../tools/store";
import { ProjectDisk } from "./projectDisk";

/** The app's folder for the copies, outside every project. */
export const LIGHTER_ROOT = "C:/Users/me/AppData/Local/app/lighter";

/** The clock of the video {@link putLighterCopy} says a copy is of: twelve seconds at 30 a second. */
export const LIGHTER_CLOCK: PictureClock = { timescale: 15360, start: 0, end: 184320 };

export class LighterDisk extends ProjectDisk {
  /** Sizes said of files whose bytes only stand in for theirs, by {@link ProjectDisk.key}. */
  readonly sizes = new Map<string, number>();
  /** When each file was written, by the same key: every write a tenth of a second after the last. */
  readonly written = new Map<string, number>();
  private time = 1_800_000_000_000;
  lighterDir = async (): Promise<string> => LIGHTER_ROOT.replace(/\//g, "\\"); // as Windows says it

  /** The same files, as an app that is started again finds them. */
  restarted(): LighterDisk {
    const disk = new LighterDisk();
    for (const [path, bytes] of this.files) disk.put(path, bytes);
    for (const [path, at] of this.written) disk.written.set(path, at);
    for (const [path, size] of this.sizes) disk.sizes.set(path, size);
    return disk;
  }

  override put(path: string, contents: string | Uint8Array): void {
    super.put(path, contents);
    this.written.set(ProjectDisk.key(path), (this.time += 100));
  }

  override async rename(from: string, to: string): Promise<void> {
    const written = this.written.get(ProjectDisk.key(from));
    await super.rename(from, to);
    if (written !== undefined) this.written.set(ProjectDisk.key(to), written);
  }

  override async stat(path: string): ReturnType<ProjectDisk["stat"]> {
    const st = await super.stat(path);
    const key = ProjectDisk.key(path);
    return { ...st, size: this.sizes.get(key) ?? st.size, mtimeMs: this.written.get(key) };
  }
}

/** A finished copy of a file in `version` (tools/store.ts `fileVersion`), with `record` in place of the true one when
 *  given. Returns where it lies. */
export async function putLighterCopy(
  fs: FsLike,
  store: ProjectStoreAccess,
  version: string,
  record?: unknown,
): Promise<string> {
  const cache = await store.lighterCopies();
  if (!cache) throw new Error("this disk has no place for lighter copies");
  const rel = lighterRel(version);
  await fs.writeTextFile(cache.pathOf(rel), `the lighter picture of ${version}`);
  const bytes = await cache.adopt(rel);
  await cache.put(
    LIGHTER_FOLDER,
    lighterKey(version),
    record === undefined ? { w: 3840, h: 2160, clock: LIGHTER_CLOCK, bytes } : record,
  );
  return cache.pathOf(rel);
}

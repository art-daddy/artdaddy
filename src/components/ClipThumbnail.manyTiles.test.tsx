// With a big library a finished picture costs its own tile a look, and no other tile anything. Every tile still without a
// picture used to look its film up again at each finished picture, and a look reads the whole library file
// (art-daddy/backlog#740). The real store and the real resolver, over a disk that counts what it is asked.
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { announceMediaDerived } from "../preview/mediaDerived";
import { posterRel } from "../preview/proxyPaths";
import { clearSourceUrlCache, setAssetAccessGrant, setAssetUrlConverter } from "../preview/resolve";
import { DIR, MemFs } from "../test/timelineKit";
import type { Clip } from "../timeline/model";
import { clipAbs, joinPath, ProjectStoreAccess, type LibraryClip } from "../tools/store";
import { ClipThumbnail } from "./ClipThumbnail";

const LIBRARY = joinPath(DIR, "internals", "library.json");

class Disk extends MemFs {
  libraryReads = 0;
  questions = 0;
  override async exists(p: string): Promise<boolean> {
    this.questions += 1;
    return super.exists(p);
  }
  override async readTextFile(p: string): Promise<string> {
    if (joinPath(p) === LIBRARY) this.libraryReads += 1;
    return super.readTextFile(p);
  }
}

const copied = (id: string): LibraryClip => ({ id, path: `library/${id}.mp4`, kind: "video" });
const linked = (id: string, path: string): LibraryClip => ({
  id,
  path,
  kind: "video",
  external: true,
});

const saveLibrary = (store: ProjectStoreAccess, clips: LibraryClip[]) =>
  store.writeTextAtomic(LIBRARY, JSON.stringify({ version: 1, clips }));

async function project(clips: LibraryClip[], disk = new Disk()) {
  const store = new ProjectStoreAccess(DIR, disk);
  for (const clip of clips) await disk.writeTextFile(clipAbs(DIR, clip), "film");
  await saveLibrary(store, clips);
  return { disk, store };
}

const posterOf = (path: string) => joinPath(DIR, posterRel(path));
const urlOf = (path: string) => `asset://${posterOf(path)}`;

/** Every look under way ends: this disk answers within one turn of the event loop. */
const settle = () => act(() => new Promise<void>((done) => setImmediate(done)));

/** One tile per ref; what it gives back says what each tile shows, in order. */
async function tiles(store: ProjectStoreAccess, refs: string[]) {
  const { container } = render(
    <>
      {refs.map((media_ref, i) => (
        <div key={i} data-tile>
          <ClipThumbnail
            store={store}
            clip={{ id: `c${i}`, media_ref, kind: "video" } as unknown as Clip}
            kind="video"
          />
        </div>
      ))}
    </>,
  );
  await settle();
  return () =>
    [...container.querySelectorAll("[data-tile]")].map(
      (tile) => tile.querySelector("img")?.getAttribute("src") ?? null,
    );
}

/** A film's picture is made: on disk first, then told, by the path the film's library row holds. */
async function pictureMade(disk: Disk, path: string): Promise<void> {
  await disk.writeTextFile(posterOf(path), "picture");
  announceMediaDerived(path);
  await settle();
}

beforeEach(() => {
  clearSourceUrlCache();
  setAssetAccessGrant(async () => {});
  setAssetUrlConverter((path) => `asset://${path}`);
});

describe("the tiles of a big library", () => {
  it("300 pictures made one after another cost a few questions each, not one from every tile", async () => {
    const films = Array.from({ length: 300 }, (_, i) =>
      linked(`media_${i}`, i % 2 ? `E:\\DCIM\\GX01${i}.MP4` : `D:/Rushes/day 2/C${i}.MP4`),
    );
    const { disk, store } = await project(films);
    const shown = await tiles(
      store,
      films.map((film) => film.id),
    );
    expect(shown()).toEqual(films.map(() => null));

    const most = { libraryReads: 4 * films.length, questions: 12 * films.length };
    for (const film of films) {
      await pictureMade(disk, film.path);
      // Already over: at one look per tile and picture the rest would take minutes.
      if (disk.libraryReads > most.libraryReads || disk.questions > most.questions) break;
    }

    expect(disk.libraryReads).toBeLessThanOrEqual(most.libraryReads);
    expect(disk.questions).toBeLessThanOrEqual(most.questions);
    expect(shown()).toEqual(films.map((film) => urlOf(film.path)));
  });

  // A picture is told by the path the library row holds; a tile names the film in any of the ways a clip may.
  it.each([
    ["its library id", "media_b", "library/media_b.mp4"],
    ["its path in the project", "library/media_b.mp4", "library/media_b.mp4"],
    ["its whole path, other slashes", "C:\\proj\\library\\media_b.mp4", "library/media_b.mp4"],
    ["a linked film's library id", "media_card", "E:\\DCIM\\GX010042.MP4"],
    ["a linked film's path, other slashes", "E:/DCIM/GX010042.MP4", "E:\\DCIM\\GX010042.MP4"],
  ])("a picture comes up on every tile that holds %s, and on no other", async (_by, ref, path) => {
    const { disk, store } = await project([
      copied("media_a"),
      copied("media_b"),
      linked("media_card", "E:\\DCIM\\GX010042.MP4"),
    ]);
    const shown = await tiles(store, [ref, "media_a", ref]);
    expect(shown()).toEqual([null, null, null]);

    await pictureMade(disk, path);
    expect(shown()).toEqual([urlOf(path), null, urlOf(path)]);
  });

  it("a film moved elsewhere keeps its picture until the one of its new place is made", async () => {
    const before = "D:/Rushes/take.mp4";
    const after = "E:/Archive/take.mp4";
    const { disk, store } = await project([linked("media_take", before)]);
    await disk.writeTextFile(after, "film");
    const shown = await tiles(store, ["media_take"]);
    await pictureMade(disk, before);
    expect(shown()).toEqual([urlOf(before)]);

    // The library row is relinked, and the editor tells of it before any picture of the new place is made.
    await saveLibrary(store, [linked("media_take", after)]);
    announceMediaDerived(after, ["media_take"]);
    await settle();
    expect(shown()).toEqual([urlOf(before)]);

    await pictureMade(disk, after);
    expect(shown()).toEqual([urlOf(after)]);

    // News of the old place that comes late is not this film's any more.
    await pictureMade(disk, before);
    expect(shown()).toEqual([urlOf(after)]);
  });

  it("a picture made while its tile is still looking comes up too", async () => {
    const film = copied("media_a");
    let answer!: () => void;
    const answered = new Promise<void>((done) => (answer = done));
    class SlowDisk extends Disk {
      /** Tells late that the picture was not there when it was asked. */
      override async exists(p: string): Promise<boolean> {
        const there = await super.exists(p);
        if (!there && joinPath(p) === posterOf(film.path)) await answered;
        return there;
      }
    }
    const { disk, store } = await project([film], new SlowDisk());
    const shown = await tiles(store, [film.id]);

    await pictureMade(disk, film.path);
    answer();
    await settle();
    expect(shown()).toEqual([urlOf(film.path)]);
  });
});

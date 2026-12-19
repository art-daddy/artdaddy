// Two windows of the app can hold one project open, and each hears only its own announcements. A window that appended
// a film to the library as another window had left it announced only the row it added, and its views added that row
// to what they showed, the library from before the other window's change: window A showed a and seed while window B
// had replaced seed with b, and once A appended c the disk held a, b and c while A showed a, c and seed (review-230
// r4 of backlog#740, blocker 2). Review r5 found two more orderings with the same end: A's library panel, hidden and
// opened again after B linked b, then B's removal of b that left the library byte for byte what A had written; and B
// linking b and removing seed after A's append of c landed but before A announced it. Each time A's panel showed a
// film the library no longer held, which nothing could open, or missed one it did. The rule: after each window's own
// write, its views show what the disk holds, and every film they show is one its store finds.
import { describe, expect, it, vi } from "vitest";

import * as followOne from "../lib/libraryFollow";
import { treeNodes } from "../lib/libraryNodes";
import { MemFs } from "../test/timelineKit";
import * as catalogOne from "./libraryCatalog";
import * as storeOne from "./store";

type LibraryClip = storeOne.LibraryClip;

const DIR = "C:/proj";
const CATALOG = storeOne.joinPath(DIR, storeOne.INTERNAL_DIR, "library.json");

const film = (name: string): LibraryClip => ({
  id: `media_${name}`,
  filename: `${name}.mp4`,
  path: `D:/films/${name}.mp4`,
  kind: "video",
  external: true,
});
const ids = (...names: string[]): string[] => names.map((n) => `media_${n}`);

/** A window's own events: what one window of the app announces, another never hears. */
class Events {
  private readonly heard = new Map<string, Set<(e: Event) => void>>();
  addEventListener(type: string, fn: (e: Event) => void): void {
    const fns = this.heard.get(type) ?? new Set();
    fns.add(fn);
    this.heard.set(type, fns);
  }
  removeEventListener(type: string, fn: (e: Event) => void): void {
    this.heard.get(type)?.delete(fn);
  }
  dispatchEvent(e: Event): boolean {
    for (const fn of [...(this.heard.get(e.type) ?? [])]) fn(e);
    return true;
  }
}

interface Modules {
  catalog: typeof catalogOne;
  follow: typeof followOne;
  store: typeof storeOne;
}

/** A window: its own copy of the code that writes and follows the library, its own events, and its file list. */
interface AppWindow {
  name: string;
  events: Events;
  catalog: Modules["catalog"];
  follow: Modules["follow"];
  store: storeOne.ProjectStoreAccess;
  /** The ids its file list shows. */
  shown: string[];
  /** How many times its file list was told the library. */
  told: number;
  stop: () => void;
}

/** The windows acting, the innermost last: one window can act while another's write is landing. */
const acting: AppWindow[] = [];

/** Run `act` as `w`: the events are `w`'s while it runs and until `w`'s file list has been told what it did. */
async function within(w: AppWindow, act: () => Promise<unknown>): Promise<void> {
  const told = w.told;
  acting.push(w);
  vi.stubGlobal("window", w.events);
  try {
    await act();
    await vi.waitFor(
      () => expect(w.told, `${w.name}'s file list heard nothing`).toBeGreaterThan(told),
      {
        timeout: 5_000,
        interval: 5,
      },
    );
  } finally {
    acting.pop();
    const outer = acting[acting.length - 1];
    if (outer) vi.stubGlobal("window", outer.events);
    else vi.unstubAllGlobals();
  }
}

/** Open `w`'s file list, as the library panel does when it is shown: it reads the library and follows it. */
async function show(w: AppWindow): Promise<void> {
  await within(w, async () => {
    w.stop = w.follow.followProjectFiles(
      "p1",
      {
        tree: (t) => {
          w.told += 1;
          w.shown = treeNodes(t)
            .map((n) => n.path)
            .sort();
        },
      },
      () => w.store,
    );
  });
}

async function open(name: string, mods: Modules, disk: MemFs): Promise<AppWindow> {
  const w: AppWindow = {
    name,
    events: new Events(),
    catalog: mods.catalog,
    follow: mods.follow,
    store: new mods.store.ProjectStoreAccess(DIR, disk),
    shown: [],
    told: 0,
    stop: () => {},
  };
  await show(w);
  return w;
}

/** A window's own copy of the code, as each window of the app runs one. */
async function fresh(): Promise<Modules> {
  vi.resetModules();
  return {
    catalog: await import("./libraryCatalog"),
    follow: await import("../lib/libraryFollow"),
    store: await import("./store"),
  };
}

/** A disk on which something can happen the moment a write of the library lands, before the window that wrote it
 *  does anything more: before it announces the write. */
class LandingDisk extends MemFs {
  private landing: (() => Promise<void>) | null = null;
  /** Run `act` once, as soon as the next write of the library has landed. */
  onceLanded(act: () => Promise<void>): void {
    this.landing = act;
  }
  override async writeTextFile(p: string, c: string): Promise<void> {
    await super.writeTextFile(p, c);
    const act = this.landing;
    if (!act || storeOne.joinPath(p) !== CATALOG) return;
    this.landing = null;
    await act();
  }
}

/** A library holding `seed`, with every film's file on disk. */
function diskWithSeed<D extends MemFs>(disk: D): D {
  for (const name of ["seed", "a", "b", "c", "d"]) disk.files.set(film(name).path, "bytes");
  disk.files.set(
    CATALOG,
    JSON.stringify({ version: 1, clips: [film("seed")], folders: [] }, null, 2),
  );
  return disk;
}

/** After `w`'s own write: the library on disk holds `held`, in that order; `w` shows those films, and they are what
 *  `w`'s store resolves of every film it shows or the disk holds. */
async function agreed(w: AppWindow, disk: MemFs, held: string[], when: string): Promise<void> {
  expect(onDisk(disk), `the library on disk ${when}`).toEqual(held);
  const resolved: string[] = [];
  for (const id of new Set([...w.shown, ...held]))
    if ((await w.store.resolveMediaRef(id)) !== null) resolved.push(id);
  const sorted = [...held].sort();
  expect(
    { shown: w.shown, resolved: resolved.sort() },
    `${w.name}'s file list and what its store resolves ${when}`,
  ).toEqual({ shown: sorted, resolved: sorted });
}

/** `w` links the film `name`, as a folder link adds each film. */
async function link(w: AppWindow, name: string): Promise<void> {
  const library = await w.catalog.openLibraryForAppend(w.store);
  expect(await library.append(film(name)), `${w.name} linked ${name}`).toBe(true);
}

/** `w` removes the film `name` from the library, as removing it from the library panel does. */
async function unlink(w: AppWindow, name: string): Promise<void> {
  const cat = JSON.parse(await w.store.readText(CATALOG)) as { clips: LibraryClip[] };
  cat.clips = cat.clips.filter((c) => c.id !== `media_${name}`);
  expect(await w.catalog.writeLibraryCatalog(w.store, cat), `${w.name} removed ${name}`).toBe(true);
}

const onDisk = (disk: MemFs): string[] =>
  (JSON.parse(disk.files.get(CATALOG)!) as { clips: LibraryClip[] }).clips.map((c) => String(c.id));

describe("two windows on one library", () => {
  it("each shows what the disk holds after its own write, whatever the other wrote before it", async () => {
    const disk = new MemFs();
    for (const name of ["seed", "a", "b", "c", "d"]) disk.files.set(film(name).path, "bytes");
    disk.files.set(
      CATALOG,
      JSON.stringify({ version: 1, clips: [film("seed")], folders: [] }, null, 2),
    );
    const one = await open(
      "window 1",
      { catalog: catalogOne, follow: followOne, store: storeOne },
      disk,
    );
    // Window 2 runs its own copy of the code, as a second window of the app does.
    vi.resetModules();
    const two = await open(
      "window 2",
      {
        catalog: await import("./libraryCatalog"),
        follow: await import("../lib/libraryFollow"),
        store: await import("./store"),
      },
      disk,
    );
    try {
      expect(one.shown).toEqual(ids("seed"));
      expect(two.shown).toEqual(ids("seed"));

      await within(two, () => link(two, "a"));
      expect.soft(two.shown, "window 2 once it linked a").toEqual(ids("a", "seed"));

      await within(one, () => link(one, "b"));
      expect(onDisk(disk)).toEqual(ids("seed", "a", "b"));
      expect.soft(one.shown, "window 1 once it linked b").toEqual(ids("a", "b", "seed"));

      await within(one, () => unlink(one, "seed"));
      expect(onDisk(disk)).toEqual(ids("a", "b"));
      expect.soft(one.shown, "window 1 once it removed seed").toEqual(ids("a", "b"));

      await within(two, () => link(two, "c"));
      expect(onDisk(disk)).toEqual(ids("a", "b", "c"));
      expect.soft(two.shown, "window 2 once it linked c").toEqual(ids("a", "b", "c"));

      await within(one, () => link(one, "d"));
      expect(onDisk(disk)).toEqual(ids("a", "b", "c", "d"));
      expect.soft(one.shown, "window 1 once it linked d").toEqual(ids("a", "b", "c", "d"));
    } finally {
      one.stop();
      two.stop();
    }
  });

  it("shows the library on disk after its own write, when its panel was opened again and the other window undid a change byte for byte", async () => {
    const disk = diskWithSeed(new MemFs());
    const one = await open("window 1", await fresh(), disk);
    const two = await open("window 2", await fresh(), disk);
    try {
      await within(one, () => link(one, "a"));
      const written = disk.files.get(CATALOG);
      await within(two, () => link(two, "b"));
      // Window 1's library panel is hidden and opened again: it reads the library as window 2 left it.
      one.stop();
      await show(one);
      expect(one.shown, "window 1's panel, opened again").toEqual(ids("a", "b", "seed"));
      await within(two, () => unlink(two, "b"));
      expect(disk.files.get(CATALOG), "the library once window 2 removed b").toBe(written);
      await within(one, () => link(one, "c"));
      await agreed(one, disk, ids("seed", "a", "c"), "once window 1 linked c");
    } finally {
      one.stop();
      two.stop();
    }
  });

  it("shows the library on disk after its own write, when the other window wrote between that write and its announcement", async () => {
    const disk = diskWithSeed(new LandingDisk());
    const one = await open("window 1", await fresh(), disk);
    const two = await open("window 2", await fresh(), disk);
    try {
      await within(one, () => link(one, "a"));
      expect(one.shown, "window 1 once it linked a").toEqual(ids("a", "seed"));
      let between = false;
      disk.onceLanded(async () => {
        await within(two, async () => {
          await link(two, "b");
          await unlink(two, "seed");
        });
        between = true;
      });
      await within(one, () => link(one, "c"));
      expect(between, "window 2 linked b and removed seed before window 1 announced c").toBe(true);
      await agreed(one, disk, ids("a", "c", "b"), "once window 1 linked c");
    } finally {
      one.stop();
      two.stop();
    }
  });
});

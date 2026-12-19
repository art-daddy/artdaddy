// A folder of films linked into an open project, end to end (art-daddy/backlog#740 and #747). Each linked film's
// catalog write announces the library, and on every announcement the editor and the file list re-read the project and
// ask whether each linked file is still there. Asked one file at a time, each question is a command the desktop
// window's own thread waits for: a 255-film folder asked about 1 + 2 + ... + 255 files, twice over, and the window
// froze while the import went on. The import also said nothing while it ran, so an outside agent's wait for it ended
// at ten minutes with the import still going.
//
// The real import tool, the real editor and the real file list run on a fake clock over a disk where hashing a film
// takes a tenth of a second, as it does on the desktop. A check of one linked file by itself is counted; a check of
// many at once is what the desktop answers off the window's thread.
//
// The reported folder landed its films seconds apart, too far apart for the once-a-second hold to gather them, so each
// film was announced alone; the editor, its indexer and the file list must then cost a few rows and checks per film,
// not a read of everything linked so far (review-230 of backlog#740).
import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FileNode } from "../api/types";
import { listProjectFiles } from "../lib/files";
import { followProjectFiles } from "../lib/libraryFollow";
import { libraryTreeWork, type ShownTree, treeNodes } from "../lib/libraryNodes";
import { processImportedMedia } from "../preview/mediaProxy";
import { setProjectStoreFactory, setRunnerFactory, useEditor } from "../store/editor";
import type { CallProgress } from "../store/liveWait";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { _resetTimelineBus } from "../timeline/bus";
import { emptyTimeline } from "../timeline/model";
import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { importMediaTool } from "./import";
import { libraryAppendWork } from "./libraryCatalog";
import {
  INTERNAL_DIR,
  ProjectStoreAccess,
  joinPath,
  type DirEntry,
  type FsLike,
  type MediaProbe,
} from "./store";

vi.mock("./dataRoot", async (orig) => ({
  ...(await orig<typeof import("./dataRoot")>()),
  projectsRoot: vi.fn(async () => "/root/projects"),
  projectDirFor: vi.fn(async (id: string) => `/root/projects/${id}`),
}));
// The indexer runs for real where it says so below; only what it would make with ffmpeg (a poster, a preview copy) and
// its pick-up of a crashed window's transcriptions are left out.
vi.mock("../preview/mediaProxy", async (orig) => ({
  ...(await orig<typeof import("../preview/mediaProxy")>()),
  processImportedMedia: vi.fn(async () => false),
}));
vi.mock("./transcribe", async (orig) => ({
  ...(await orig<typeof import("./transcribe")>()),
  adoptTranscriptions: vi.fn(async () => 0),
}));

type Rec = Record<string, unknown>;

const P1 = "/root/projects/p1";
const FOOTAGE = "D:/footage";
const FILMS = 255;
/** How long the desktop takes to hash one film natively, before its row can be written. */
const HASH_MS = 100;

const PROBE = JSON.stringify({
  format: { format_name: "mov,mp4,m4a", duration: "600", size: "1000" },
  streams: [
    {
      codec_type: "video",
      width: 1280,
      height: 720,
      r_frame_rate: "30/1",
      avg_frame_rate: "30/1",
      codec_name: "h264",
      pix_fmt: "yuv420p",
    },
  ],
});

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

class Disk implements FsLike {
  readonly files = new Map<string, Uint8Array>();
  readonly texts = new Map<string, string>();
  private readonly dirs = new Set<string>();
  /** Checks of one linked film by itself: on the desktop, each is a command the window's own thread waits for. */
  filmsAskedOneByOne = 0;
  /** Calls that ask about many files at once: on the desktop, answered off the window's thread. */
  askedManyAtOnce = 0;
  /** How long hashing a film takes, on the clock. */
  hashMs = 0;
  /** The files hashed, in the order their hashing began. */
  readonly probed: string[] = [];

  private touch(n: string): void {
    for (let i = n.lastIndexOf("/"); i > 0; i = n.lastIndexOf("/", i - 1))
      this.dirs.add(n.slice(0, i));
  }
  private has(n: string): boolean {
    return this.files.has(n) || this.texts.has(n) || this.dirs.has(n);
  }
  put(path: string, contents: string): void {
    const n = joinPath(path);
    this.files.set(n, text(contents));
    this.touch(n);
  }
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    if (n.startsWith(`${FOOTAGE}/`)) this.filmsAskedOneByOne += 1;
    return this.has(n);
  }
  async existsMany(paths: string[]): Promise<boolean[]> {
    this.askedManyAtOnce += 1;
    return paths.map((p) => this.has(joinPath(p)));
  }
  async readTextFile(p: string): Promise<string> {
    const t = this.texts.get(joinPath(p));
    if (t === undefined) throw new Error("ENOENT");
    return t;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    const n = joinPath(p);
    this.texts.set(n, c);
    this.touch(n);
  }
  async mkdir(p: string): Promise<void> {
    const n = joinPath(p);
    this.dirs.add(n);
    this.touch(n);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (b) return b;
    const t = this.texts.get(n);
    if (t !== undefined) return text(t);
    throw new Error("ENOENT");
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    const n = joinPath(p);
    this.files.set(n, b);
    this.touch(n);
  }
  async appendBytes(p: string, b: Uint8Array): Promise<void> {
    const n = joinPath(p);
    const old = this.files.get(n) ?? new Uint8Array();
    const out = new Uint8Array(old.length + b.length);
    out.set(old);
    out.set(b, old.length);
    this.files.set(n, out);
    this.touch(n);
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (b) return { isDirectory: false, size: b.length };
    const t = this.texts.get(n);
    if (t !== undefined) return { isDirectory: false, size: t.length };
    if (this.dirs.has(n)) return { isDirectory: true, size: 0 };
    throw new Error("ENOENT");
  }
  /** Hashes as the desktop does: it says how many bytes it has read, half the file and then all of it. */
  async probeMedia(
    p: string,
    headBytes: number,
    onRead?: (read: number, total: number) => void,
  ): Promise<MediaProbe> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (!b) throw new Error("ENOENT");
    this.probed.push(n);
    onRead?.(Math.floor(b.length / 2), b.length);
    if (this.hashMs && n.startsWith(`${FOOTAGE}/`))
      await new Promise((resolve) => setTimeout(resolve, this.hashMs));
    onRead?.(b.length, b.length);
    const sha = sha256(b);
    return { id12: sha.slice(0, 12), sha256: sha, size: b.length, head: b.slice(0, headBytes) };
  }
  async rename(from: string, to: string): Promise<void> {
    const [f, t] = [joinPath(from), joinPath(to)];
    const b = this.files.get(f);
    if (b) {
      this.files.set(t, b);
      this.files.delete(f);
    } else {
      const s = this.texts.get(f);
      if (s === undefined) throw new Error("ENOENT");
      this.texts.set(t, s);
      this.texts.delete(f);
    }
    this.touch(t);
  }
  async remove(p: string): Promise<void> {
    const n = joinPath(p);
    for (const map of [this.files, this.texts])
      for (const k of [...map.keys()]) if (k === n || k.startsWith(`${n}/`)) map.delete(k);
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const prefix = `${joinPath(p)}/`;
    const entries = new Map<string, boolean>();
    for (const k of [...this.files.keys(), ...this.texts.keys(), ...this.dirs]) {
      if (!k.startsWith(prefix)) continue;
      const [name, ...rest] = k.slice(prefix.length).split("/");
      entries.set(name, entries.get(name) === true || rest.length > 0 || this.dirs.has(k));
    }
    return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
}

/** ffprobe describes a 10-minute 720p film; nothing else runs here. */
const runner: CommandRunner = {
  async run(program) {
    if (program === "ffprobe") return { code: 0, stdout: PROBE, stderr: "" };
    return { code: 1, stdout: "", stderr: `${program} does not run in this test` };
  },
};

/** ffprobe as the indexer asks it too: the films have no sound, so a film's transcript and loudness jobs end at that
 *  question, after asking about the film as on the desktop. */
const runnerAV: CommandRunner = {
  async run(program, args) {
    if (program !== "ffprobe")
      return { code: 1, stdout: "", stderr: `${program} does not run in this test` };
    const streams = args.indexOf("-select_streams");
    if (streams >= 0 && args[streams + 1] === "a") return { code: 0, stdout: "", stderr: "" };
    if (args.includes("format=duration")) return { code: 0, stdout: "600", stderr: "" };
    return { code: 0, stdout: PROBE, stderr: "" };
  },
};

/** Films linked into the project before, from elsewhere. */
const ARCHIVE = "E:/archive";

/** What following the library costs its readers: the library rows they read, and the checks of whether a file is
 *  there, one by one or many at once, of the folder's films and of the films linked before. */
interface FollowCost {
  rows: number;
  films: number;
  archive: number;
}

/** `disk` as the editor, its indexer and the file list see it, counting what following the library costs them. */
function countingView(disk: Disk, count: FollowCost): FsLike {
  const catalog = joinPath(P1, INTERNAL_DIR, "library.json");
  const asked = (paths: string[]): void => {
    for (const p of paths.map((x) => joinPath(x))) {
      if (p.startsWith(`${FOOTAGE}/`)) count.films += 1;
      else if (p.startsWith(`${ARCHIVE}/`)) count.archive += 1;
    }
  };
  return new Proxy(disk, {
    get(target, key) {
      if (key === "readTextFile")
        return async (p: string): Promise<string> => {
          const t = await target.readTextFile(p);
          if (joinPath(p) === catalog)
            count.rows += ((JSON.parse(t) as { clips?: unknown[] }).clips ?? []).length;
          return t;
        };
      if (key === "exists")
        return async (p: string): Promise<boolean> => {
          asked([p]);
          return target.exists(p);
        };
      if (key === "existsMany")
        return async (paths: string[]): Promise<boolean[]> => {
          asked(paths);
          return target.existsMany(paths);
        };
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

function catalogRows(disk: Disk): Rec[] {
  const raw = disk.texts.get(joinPath(P1, INTERNAL_DIR, "library.json"));
  return raw ? ((JSON.parse(raw) as { clips?: Rec[] }).clips ?? []) : [];
}

const film = (i: number): string => `${FOOTAGE}/clip-${String(i).padStart(3, "0")}.mp4`;

beforeEach(() => {
  _resetTimelineBus();
});
afterEach(async () => {
  vi.useRealTimers();
  useEditor.getState().dispose();
  await resetTestDocuments();
});

describe("linking a folder of 255 films into the open project", () => {
  it("re-reads the project at most once a second, asks about every linked film in one call each time, and shows every film when it ends", async () => {
    const disk = new Disk();
    for (let i = 1; i <= FILMS; i++) disk.put(film(i), `film ${i}`);
    disk.writeTextFile(
      joinPath(P1, INTERNAL_DIR, "timeline.json"),
      JSON.stringify(emptyTimeline()),
    );
    registerTestDocument(P1);
    const store = new ProjectStoreAccess(P1, disk);
    setProjectStoreFactory(() => store);
    // The editor's background index (posters, transcripts, loudness) is kept idle here. It asks about one film at a
    // time, once per job and beside that job's own probe or decode, so its checks grow with the folder and not with
    // each announcement; store/indexCoordinator*.test.ts cover it. Left on, whether it ran at all depended on how fast
    // its modules loaded.
    setRunnerFactory(() => Promise.reject(new Error("no background index in this test")));
    await useEditor.getState().load("p1");

    // The file list beside the editor re-reads the project on each announcement, as the library panel and the chat do.
    let announced = 0;
    let listed = 0;
    let listing: FileNode[] = [];
    const onChange = (): void => {
      announced += 1;
      const mine = ++listed;
      void listProjectFiles("p1", store).then((tree) => {
        if (mine === listed) listing = tree;
      });
    };
    window.addEventListener("artdaddy:files-changed", onChange);
    try {
      vi.useFakeTimers();
      disk.hashMs = HASH_MS;
      disk.filmsAskedOneByOne = 0;
      const start = Date.now();
      const out: { reply?: Rec } = {};
      void importMediaTool({ source: { path: FOOTAGE } }, { store, runner }).then(
        (r) => (out.reply = r),
      );
      for (let turns = 0; !out.reply; turns++) {
        if (turns > FILMS * 3) throw new Error("the folder import never ended");
        await vi.advanceTimersByTimeAsync(HASH_MS);
      }
      const took = Date.now() - start;
      // What is left is said a beat after the folder ends.
      await vi.advanceTimersByTimeAsync(2_000);

      const r = out.reply;
      expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
      expect(r.count).toBe(FILMS);
      const rows = catalogRows(disk);
      expect(rows.filter((c) => c.external === true)).toHaveLength(FILMS);
      const ids = rows.map((c) => String(c.id)).sort();
      // The last re-read came after the last film: the editor and the file list show every one, none offline.
      expect(Object.keys(useEditor.getState().mediaNames).sort()).toEqual(ids);
      expect(useEditor.getState().mediaOffline).toEqual([]);
      expect(listing.map((n) => n.path).sort()).toEqual(ids);
      expect(listing.filter((n) => n.offline)).toEqual([]);
      // The films took 25.5 s to hash: at most one re-read a second, the first film's and what was left at the end.
      expect(took).toBeGreaterThanOrEqual(FILMS * HASH_MS);
      expect(announced).toBeLessThanOrEqual(Math.ceil(took / 1000) + 2);
      // Every re-read asked about every film in one call.
      expect(disk.filmsAskedOneByOne).toBe(0);

      // A film moved away is still found, on the next change, by that one call.
      disk.files.delete(joinPath(film(7)));
      window.dispatchEvent(new CustomEvent("artdaddy:files-changed"));
      await vi.advanceTimersByTimeAsync(0);
      const gone = String(rows.find((c) => c.path === film(7))?.id);
      expect(useEditor.getState().mediaOffline).toEqual([gone]);
      expect(listing.filter((n) => n.offline).map((n) => n.path)).toEqual([gone]);
      expect(disk.filmsAskedOneByOne).toBe(0);
    } finally {
      window.removeEventListener("artdaddy:files-changed", onChange);
    }
  });
});

// The reported folder landed its films 2 to 99 seconds apart, so each film was announced alone. On each announcement the
// editor, its indexer and the file list read the whole library again and asked about every film linked so far, the
// project's earlier films included, and each of the indexer's jobs read it again to ask about its one film: 1 + 2 + ...
// + 255 rows a reader over the folder, on top of the library the project already had (review-230 of backlog#740).
describe("a folder whose films land seconds apart, with the indexer at work", () => {
  /** How long a film takes to hash here: longer than the hold gathers announcements over. */
  const SLOW_HASH_MS = 2_000;
  /** Films the project linked before this folder. */
  const LINKED_BEFORE = 300;
  /** The readers that follow the library: the editor, its indexer and the file list. */
  const READERS = 3;
  /** The most checks of whether a file is there that following the library may cost one film in all, among the
   *  editor, its indexer and the file list. */
  const CHECKS_A_FILM = 8;

  it("reads the library whole once at most, asks about each film a few times, and shows every film", async () => {
    const disk = new Disk();
    for (let i = 1; i <= FILMS; i++) disk.put(film(i), `film ${i}`);
    const before = Array.from({ length: LINKED_BEFORE }, (_, i) => {
      const filename = `old-${String(i + 1).padStart(3, "0")}.mp4`;
      const contents = `archive ${i + 1}`;
      disk.put(`${ARCHIVE}/${filename}`, contents);
      return {
        id: `media_${sha256(text(contents)).slice(0, 12)}`,
        filename,
        path: `${ARCHIVE}/${filename}`,
        kind: "video",
        external: true,
        size_bytes: contents.length,
        added_by: "import_reference",
        added_at: 1,
      };
    });
    await disk.writeTextFile(
      joinPath(P1, INTERNAL_DIR, "library.json"),
      JSON.stringify({ version: 1, clips: before, folders: [] }),
    );
    await disk.writeTextFile(
      joinPath(P1, INTERNAL_DIR, "timeline.json"),
      JSON.stringify(emptyTimeline()),
    );
    registerTestDocument(P1);
    const count: FollowCost = { rows: 0, films: 0, archive: 0 };
    const shown = new ProjectStoreAccess(P1, countingView(disk, count));
    setProjectStoreFactory(() => shown);
    setRunnerFactory(async () => runnerAV);
    // What the indexer loads as it starts, loaded now: on the fake clock, a module still loading would hold it back.
    await Promise.all([
      import("../preview/mediaProxy"),
      import("./transcribe"),
      import("./loudness"),
      import("../timeline/placement"),
      import("../preview/resolve"),
    ]);
    vi.mocked(processImportedMedia).mockClear();
    await useEditor.getState().load("p1");
    let listing: readonly FileNode[] = [];
    // The node slots the file list was told that it had not been told before: a block it already holds is the same
    // object and costs nothing, a new block costs its nodes, and the list of blocks its length. A view told one list
    // (as before review-230 r3) is told every node again each time.
    let published = 0;
    let held = new Set<unknown>();
    const told = (t: ShownTree): void => {
      if (Array.isArray(t)) {
        published += t.length;
        listing = t as readonly FileNode[];
        return;
      }
      published += t.blocks.length;
      for (const b of t.blocks) if (!held.has(b)) published += b.nodes.length;
      held = new Set(t.blocks);
      listing = treeNodes(t);
    };
    const stopListing = followProjectFiles("p1", { tree: told }, () => shown);
    /** What the counting below undoes, also when the test fails. */
    const undo: Array<() => void> = [];
    try {
      // The project as it opened: each reader reads it whole once, before the folder.
      await vi.waitFor(() => {
        expect(listing).toHaveLength(LINKED_BEFORE);
        expect(Object.keys(useEditor.getState().mediaNames)).toHaveLength(LINKED_BEFORE);
      });
      // The import writes through a store of its own: its read of the library before each row it adds is the
      // import's own, not what following the library costs.
      const importing = new ProjectStoreAccess(P1, disk);
      // What the import's own writes cost, counted apart from the readers': the library rows it parsed and wrote
      // out. Each film's row was written by parsing the whole library and writing it out again, 1 + 2 + ... + 255 rows
      // over the folder on top of the 300 linked before, twice (review-230 r2 of backlog#740, R2-1).
      const writer = { serialized: 0 };
      libraryAppendWork.parsed = 0;
      const rowsIn = (v: unknown): number => {
        const clips = v && typeof v === "object" && !Array.isArray(v) ? (v as Rec).clips : null;
        return Array.isArray(clips) ? clips.length : 0;
      };
      const stringify = JSON.stringify;
      const serializing = vi.spyOn(JSON, "stringify").mockImplementation(((
        value: unknown,
        replacer?: never,
        space?: string | number,
      ) => {
        writer.serialized += rowsIn(value);
        return stringify(value, replacer, space);
      }) as typeof JSON.stringify);
      undo.push(() => serializing.mockRestore());
      // And what the readers' own lists cost: the nodes the file list looked at to place each film, and the names
      // the editor published, each publication counted whole.
      libraryTreeWork.visited = 0;
      libraryTreeWork.copied = 0;
      published = 0;
      let namesPublished = 0;
      undo.push(
        useEditor.subscribe((s, prev) => {
          if (s.mediaNames !== prev.mediaNames) namesPublished += Object.keys(s.mediaNames).length;
        }),
      );
      vi.useFakeTimers();
      disk.hashMs = SLOW_HASH_MS;
      Object.assign(count, { rows: 0, films: 0, archive: 0 });
      const out: { reply?: Rec } = {};
      void importMediaTool(
        { source: { path: FOOTAGE } },
        { store: importing, runner: runnerAV },
      ).then((r) => (out.reply = r));
      for (let turns = 0; !out.reply; turns++) {
        if (turns > FILMS * 3) throw new Error("the folder import never ended");
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await vi.advanceTimersByTimeAsync(5_000);
      undo.forEach((f) => f());

      const r = out.reply;
      expect(r.ok, JSON.stringify(r).slice(0, 400)).toBe(true);
      expect(r.count).toBe(FILMS);
      // The library read whole once at most by each reader, for the folder's first film: that film's row was appended
      // to a library this window had not written, so it was announced as a change to read whole (libraryCatalog.ts,
      // review-230 r4, blocker 2). Every later film's row came with its announcement; read whole for each film, it was
      // 1 + 2 + ... + 255 rows over the 300 linked before, for each reader.
      expect(count.rows).toBeLessThanOrEqual(READERS * (LINKED_BEFORE + FILMS));
      // Each film asked about a few times in all, and the films linked before not again for each film of the folder.
      expect(count.films).toBeLessThanOrEqual(CHECKS_A_FILM * FILMS);
      expect(count.archive).toBeLessThanOrEqual(CHECKS_A_FILM * LINKED_BEFORE);
      // The import parsed and wrote out the library whole once, for its first film; every later film's row was
      // appended to the text it had written.
      expect.soft(libraryAppendWork.parsed).toBeLessThanOrEqual(LINKED_BEFORE + FILMS);
      expect.soft(writer.serialized).toBeLessThanOrEqual(LINKED_BEFORE + FILMS);
      // A film is placed in the file list by a few looks, and its name added to the editor's without publishing
      // them all again.
      expect.soft(libraryTreeWork.visited).toBeLessThanOrEqual(40 * FILMS);
      expect.soft(namesPublished).toBeLessThanOrEqual(LINKED_BEFORE + FILMS);
      // And the file list told of each film by the block it went into, not by every node again: told whole, it was
      // 1 + 2 + ... + 255 nodes over the 300 linked before, 109,140 in all (review-230 r3, finding 1).
      expect.soft(published).toBeLessThanOrEqual(120 * FILMS);
      expect.soft(libraryTreeWork.copied).toBeLessThanOrEqual(120 * FILMS);
      const rows = catalogRows(disk);
      expect(rows).toHaveLength(LINKED_BEFORE + FILMS);
      const ids = rows.map((c) => String(c.id)).sort();
      expect(Object.keys(useEditor.getState().mediaNames).sort()).toEqual(ids);
      expect(useEditor.getState().mediaOffline).toEqual([]);
      expect(listing.map((n) => n.path).sort()).toEqual(ids);
      expect(listing.filter((n) => n.offline)).toEqual([]);
      // The indexer was at work all along: every film went through it.
      const indexed = new Set(vi.mocked(processImportedMedia).mock.calls.map((c) => c[2]));
      expect([...indexed].sort()).toEqual(rows.map((c) => String(c.path)).sort());
    } finally {
      undo.forEach((f) => f());
      stopListing();
    }
  }, 120_000);
});

// An outside agent's wait for its call runs from the call's last word of progress (src-tauri/src/mcp.rs), so a folder
// import that keeps moving is waited on and one that stops is ended saying how far it got. One film can take longer to
// hash than the agent waits, so the bytes hashed are told as they are read (#747).
describe("a folder import says how far it is", () => {
  it("tells its caller each film as it settles, from none to all, a film that fails included, and the bytes hashed as they are read", async () => {
    const disk = new Disk();
    for (let i = 1; i <= 5; i++) disk.put(film(i), `film ${i}`);
    disk.put(`${FOOTAGE}/empty.mp4`, "");
    disk.put(`${FOOTAGE}/notes.txt`, "not a film");
    const told: CallProgress[] = [];
    const store = new ProjectStoreAccess(P1, disk);

    const r = await importMediaTool(
      { source: { path: FOOTAGE } },
      { store, runner, progress: (p) => told.push(p) },
    );

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((r.failed as Rec[]).map((f) => f.filename)).toEqual(["empty.mp4"]);
    const settles = told
      .map(({ done, total, unit }) => ({ done, total, unit }))
      .filter((p, i, all) => i === 0 || p.done !== all[i - 1].done);
    expect(settles).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((done) => ({ done, total: 6, unit: "files" })),
    );
    // The first film's half and whole are told before it settles: a long film moves while it is hashed.
    expect(told.filter((p) => p.done === 0).map((p) => p.work)).toEqual([0, 3, 6]);
    const work = told.map((p) => p.work ?? -1);
    expect(work).toEqual([...work].sort((a, b) => a - b));
    expect(told[told.length - 1]).toEqual({ done: 6, total: 6, unit: "files", work: 30 });
  });

  it("tells its caller the bytes of one film as they are hashed", async () => {
    const disk = new Disk();
    disk.put(film(1), "film 1");
    const told: CallProgress[] = [];

    const r = await importMediaTool(
      { source: { path: film(1) } },
      { store: new ProjectStoreAccess(P1, disk), runner, progress: (p) => told.push(p) },
    );

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(told).toEqual([
      { done: 0, total: 1, unit: "files", work: 3 },
      { done: 0, total: 1, unit: "files", work: 6 },
    ]);
  });

  it("goes on with the folder when whoever asked can no longer be told", async () => {
    const disk = new Disk();
    for (let i = 1; i <= 3; i++) disk.put(film(i), `film ${i}`);
    const store = new ProjectStoreAccess(P1, disk);
    const ctx: ClientToolContext = {
      store,
      runner,
      progress: () => {
        throw new Error("the agent hung up");
      },
    };

    const r = await importMediaTool({ source: { path: FOOTAGE } }, ctx);

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.count).toBe(3);
    expect(catalogRows(disk).map((c) => c.path)).toEqual([film(1), film(2), film(3)]);
  });
});

// Stop ended the caller's wait but not the folder: every film left in it was still hashed, each then written or refused
// one by one, and the answer said the folder linked (review-230 of backlog#740).
describe("Stop while a folder links", () => {
  /** `disk`, where Stop is pressed as the hashing of `when` begins. */
  function stopAt(disk: Disk, when: (path: string) => boolean): AbortSignal {
    const stop = new AbortController();
    const probe = disk.probeMedia.bind(disk);
    disk.probeMedia = async (p, headBytes, onRead) => {
      if (when(joinPath(p))) stop.abort();
      return probe(p, headBytes, onRead);
    };
    return stop.signal;
  }

  it.each<[string, boolean]>([
    ["into the open project", true],
    ["with no project open", false],
  ])(
    "hashes and writes nothing after the film it came during, %s, and says it stopped",
    async (_where, open) => {
      const disk = new Disk();
      for (let i = 1; i <= 4; i++) disk.put(film(i), `film ${i}`);
      if (open) registerTestDocument(P1);
      const signal = stopAt(disk, (p) => p === film(2));

      const r = await importMediaTool(
        { source: { path: FOOTAGE } },
        { store: new ProjectStoreAccess(P1, disk), runner, signal },
      );

      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(r.error).toBe("cancelled");
      expect(r.count).toBe(1);
      expect(disk.probed).toEqual([film(1), film(2)]);
      expect(catalogRows(disk).map((c) => c.path)).toEqual([film(1)]);
    },
  );

  it("links nothing when it comes while the one file is hashed", async () => {
    const disk = new Disk();
    disk.put(film(1), "film 1");
    const signal = stopAt(disk, () => true);

    const r = await importMediaTool(
      { source: { path: film(1) } },
      { store: new ProjectStoreAccess(P1, disk), runner, signal },
    );

    expect(r).toEqual({ ok: false, error: "cancelled" });
    expect(catalogRows(disk)).toEqual([]);
  });
});

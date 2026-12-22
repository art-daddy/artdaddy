// A library write as 0.32.2 makes it, where two changes meet (art-daddy/artdaddy#232 and #230). A copied file's row is
// written only once its bytes are under library/, inside the project's one mutation gate, the gate a delete and a
// rescan run in (#232, backlog#824). The library is read for that row once the bytes are in, so a row another writer
// lists while they go in is kept, and a library that cannot be read refuses the copy before they go in, with nothing
// written (#230, review-230 r4, blocker 1). And the editor's one pass over the library, which asks about every linked
// file in one call (#230, backlog#740), also says why a generation failed (#246).
//
// The real import, delete, folder link and editor run over a disk that logs, in order, each file that lands under
// library/ or leaves it and each commit of library.json, and that notes every moment the library lists a copied file
// whose bytes are not there.
import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setProjectStoreFactory, setRunnerFactory, useEditor } from "../store/editor";
import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import { _resetTimelineBus } from "../timeline/bus";
import { emptyTimeline } from "../timeline/model";
import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { failPendingClip, importMediaTool, registerLibraryClip, stageByPath } from "./import";
import { registerLibraryTools } from "./library";
import { ClientToolRegistry } from "./registry";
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
// What the indexer would make with ffmpeg (a poster, a preview copy) and its pick-up of a crashed window's
// transcriptions are left out, as in import.folderLink.test.ts.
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
const LIB = joinPath(P1, INTERNAL_DIR, "library.json");
/** Where a copied file's bytes go, under their hash. */
const OWN = `${P1}/library/`;
const FOOTAGE = "D:/footage";
const ARCHIVE = "E:/archive";
const FILMS = 6;

/** What a read of library.json says while another program holds it. */
const LOCKED = "EBUSY: resource busy or locked, open 'library.json'";
const FULL = "ENOSPC: no space left on device, write";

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

/** ffprobe describes a 10-minute 720p film; nothing else runs here. */
const runner: CommandRunner = {
  async run(program) {
    if (program === "ffprobe") return { code: 0, stdout: PROBE, stderr: "" };
    return { code: 1, stdout: "", stderr: `${program} does not run in this test` };
  },
};

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const idOf = (bytes: Uint8Array): string => `media_${sha256(bytes).slice(0, 12)}`;

const film = (i: number): string => `${FOOTAGE}/clip-${String(i).padStart(3, "0")}.mp4`;
const FILM_IDS = Array.from({ length: FILMS }, (_, i) => idOf(text(`film ${i + 1}`)));

/** Films the project linked before, from elsewhere. */
const ARCHIVED: Rec[] = [1, 2, 3].map((i) => ({
  id: idOf(text(`archive ${i}`)),
  filename: `old-${i}.mp4`,
  path: `${ARCHIVE}/old-${i}.mp4`,
  kind: "video",
  external: true,
  size_bytes: `archive ${i}`.length,
  added_by: "import_reference",
  added_at: 1,
}));
const ARCHIVED_IDS = ARCHIVED.map((c) => String(c.id));

/** A take copied into the project: its bytes go under library/, named by their hash. */
const TAKE = new Uint8Array([1, 3, 5, 7]);
const TAKE_ID = idOf(TAKE);
const TAKE_FILE = joinPath(P1, "library", `${TAKE_ID}.mp4`);

const isCopy = (row: Rec): boolean => !row.external && !row.status && typeof row.path === "string";
const ownFile = (n: string): boolean => n.startsWith(OWN) && !n.includes(".tmp-");
const libraryText = (n: string): boolean =>
  n === LIB || (n.startsWith(`${P1}/${INTERNAL_DIR}/library.tmp-`) && n.endsWith(".json"));

function rowsIn(raw: string | undefined): Rec[] {
  if (raw === undefined) return [];
  try {
    return (JSON.parse(raw) as { clips?: Rec[] }).clips ?? [];
  } catch {
    return [];
  }
}

class Disk implements FsLike {
  readonly files = new Map<string, Uint8Array>();
  readonly texts = new Map<string, string>();
  private readonly dirs = new Set<string>();
  /** Checks of one linked film by itself: on the desktop, each is a command the window's own thread waits for. */
  filmsAskedOneByOne = 0;
  /** Calls that ask about many files at once: on the desktop, answered off the window's thread. */
  askedManyAtOnce = 0;
  /** How long hashing a film takes. */
  hashMs = 0;
  /** In order: `placed <file>` when a file lands under library/, `removed <file>` when one leaves it, and
   *  `listed <ids>` when library.json is committed. */
  readonly log: string[] = [];
  /** Every moment the library listed a copied file whose bytes were not under library/. */
  readonly violations: string[] = [];
  /** Another program holds library.json: a read of it fails, while the disk still says it is there. */
  libraryLocked = false;
  /** A library.json that lists this id cannot be written, as on a full disk. */
  failListing = "";
  /** Whether a write into library/ waited on {@link holdLibrary}. */
  holding = false;
  private held: Promise<void> | null = null;
  private slow: { file: string; gate: Promise<void>; started: boolean } | null = null;

  private touch(n: string): void {
    for (let i = n.lastIndexOf("/"); i > 0; i = n.lastIndexOf("/", i - 1))
      this.dirs.add(n.slice(0, i));
  }
  private has(n: string): boolean {
    return this.files.has(n) || this.texts.has(n) || this.dirs.has(n);
  }
  private rows(): Rec[] {
    return rowsIn(this.texts.get(LIB));
  }
  private landed(n: string): void {
    if (ownFile(n)) this.log.push(`placed ${n}`);
  }
  private left(n: string): void {
    if (!ownFile(n)) return;
    this.log.push(`removed ${n}`);
    for (const row of this.rows())
      if (isCopy(row) && joinPath(P1, String(row.path)) === n)
        this.violations.push(`${n} removed while the library lists ${String(row.id)}`);
  }
  private committed(raw: string): void {
    const rows = rowsIn(raw);
    this.log.push(`listed ${rows.map((c) => String(c.id)).join(" ")}`);
    for (const row of rows)
      if (isCopy(row) && !this.files.has(joinPath(P1, String(row.path))))
        this.violations.push(`the library lists ${String(row.id)} without its bytes`);
  }

  put(path: string, contents: string | Uint8Array): void {
    const n = joinPath(path);
    this.files.set(n, typeof contents === "string" ? text(contents) : contents);
    this.touch(n);
  }
  seed(path: string, contents: string): void {
    const n = joinPath(path);
    this.texts.set(n, contents);
    this.touch(n);
  }
  /** Every file under library/, a temporary one included. */
  libraryFiles(): string[] {
    return [...this.files.keys()].filter((k) => k.startsWith(OWN)).sort();
  }
  /** Writes into library/ wait until the returned function is called. */
  holdLibrary(): () => void {
    let release: () => void = () => undefined;
    this.held = new Promise<void>((r) => (release = r));
    return () => {
      this.held = null;
      release();
    };
  }
  /** The removal of `file` waits until `finish`, as on a busy disk. */
  slowRemoval(file: string): { started: () => boolean; finish: () => void } {
    let finish: () => void = () => undefined;
    const slow = {
      file: joinPath(file),
      gate: new Promise<void>((r) => (finish = r)),
      started: false,
    };
    this.slow = slow;
    return { started: () => slow.started, finish: () => finish() };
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
    const n = joinPath(p);
    if (this.libraryLocked && n === LIB) throw new Error(LOCKED);
    const t = this.texts.get(n);
    if (t === undefined) throw new Error("ENOENT");
    return t;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    const n = joinPath(p);
    if (this.failListing && libraryText(n) && c.includes(this.failListing)) throw new Error(FULL);
    this.texts.set(n, c);
    this.touch(n);
    if (n === LIB) this.committed(c);
  }
  async mkdir(p: string): Promise<void> {
    const n = joinPath(p);
    this.dirs.add(n);
    this.touch(n);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const n = joinPath(p);
    if (this.libraryLocked && n === LIB) throw new Error(LOCKED);
    const b = this.files.get(n);
    if (b) return b;
    const t = this.texts.get(n);
    if (t !== undefined) return text(t);
    throw new Error("ENOENT");
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    const n = joinPath(p);
    if (this.held && n.startsWith(OWN)) {
      this.holding = true;
      await this.held;
    }
    this.files.set(n, b);
    this.touch(n);
    this.landed(n);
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
  async probeMedia(p: string, headBytes: number): Promise<MediaProbe> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (!b) throw new Error("ENOENT");
    if (this.hashMs && n.startsWith(`${FOOTAGE}/`))
      await new Promise((resolve) => setTimeout(resolve, this.hashMs));
    const sha = sha256(b);
    return { id12: sha.slice(0, 12), sha256: sha, size: b.length, head: b.slice(0, headBytes) };
  }
  async rename(from: string, to: string): Promise<void> {
    const [f, t] = [joinPath(from), joinPath(to)];
    const b = this.files.get(f);
    if (b) {
      this.files.set(t, b);
      this.files.delete(f);
      this.touch(t);
      this.landed(t);
      return;
    }
    const s = this.texts.get(f);
    if (s === undefined) throw new Error("ENOENT");
    this.texts.set(t, s);
    this.texts.delete(f);
    this.touch(t);
    if (t === LIB) this.committed(s);
  }
  async remove(p: string): Promise<void> {
    const n = joinPath(p);
    const slow = this.slow;
    if (slow && slow.file === n) {
      this.slow = null;
      slow.started = true;
      await slow.gate;
    }
    for (const k of [...this.files.keys()])
      if (k === n || k.startsWith(`${n}/`)) {
        this.files.delete(k);
        this.left(k);
      }
    for (const k of [...this.texts.keys()])
      if (k === n || k.startsWith(`${n}/`)) this.texts.delete(k);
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

/** A project that links ARCHIVED (their files in place) and `extra`, with a folder of films beside it to link. */
function openProject(extra: Rec[] = []): { disk: Disk; store: ProjectStoreAccess } {
  const disk = new Disk();
  for (let i = 1; i <= FILMS; i++) disk.put(film(i), `film ${i}`);
  for (let i = 1; i <= ARCHIVED.length; i++) disk.put(`${ARCHIVE}/old-${i}.mp4`, `archive ${i}`);
  disk.seed(LIB, JSON.stringify({ version: 1, clips: [...ARCHIVED, ...extra], folders: [] }));
  disk.seed(joinPath(P1, INTERNAL_DIR, "timeline.json"), JSON.stringify(emptyTimeline()));
  registerTestDocument(P1);
  return { disk, store: new ProjectStoreAccess(P1, disk) };
}

const rowsOf = (disk: Disk): Rec[] => rowsIn(disk.texts.get(LIB));
const listed = (disk: Disk, id: string): boolean => rowsOf(disk).some((c) => c.id === id);
/** Where in the disk's log the library first listed `id`. */
const firstListing = (disk: Disk, id: string): number =>
  disk.log.findIndex((e) => e.startsWith("listed ") && e.split(" ").includes(id));

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}

/** The editor open on the project, showing its `rows` items. */
async function openEditor(store: ProjectStoreAccess, rows: number): Promise<void> {
  setProjectStoreFactory(() => store);
  // The editor's background index is kept idle; store/indexCoordinator*.test.ts cover it.
  setRunnerFactory(() => Promise.reject(new Error("no background index in this test")));
  await useEditor.getState().load("p1");
  await until(
    () => Object.keys(useEditor.getState().mediaNames).length === rows,
    "the editor to show the project",
  );
}

/** library_op through the real dispatch path, on `store`. */
function runLib(store: ProjectStoreAccess, args: Rec): Promise<Rec> {
  const reg = new ClientToolRegistry();
  const ctx: ClientToolContext = { store, runner };
  registerLibraryTools(reg, () => ctx);
  return reg.run("library_op", args) as Promise<Rec>;
}

beforeEach(() => {
  _resetTimelineBus();
});
afterEach(async () => {
  useEditor.getState().dispose();
  await resetTestDocuments();
});

describe("a file copied into a project while a folder is linked into it", () => {
  it("is listed only once its bytes are under library/, and the editor shows every item, asking about the linked ones at once", async () => {
    const { disk, store } = openProject();
    await openEditor(store, ARCHIVED.length);
    disk.filmsAskedOneByOne = 0;
    disk.askedManyAtOnce = 0;
    disk.hashMs = 20;
    const release = disk.holdLibrary();
    const taking = registerLibraryClip(store, TAKE, "take.mp4", "video");
    const linking = importMediaTool({ source: { path: FOOTAGE } }, { store, runner });
    await until(() => disk.holding || listed(disk, TAKE_ID), "the take's bytes to be on their way");
    await pause(200);
    // Its bytes are on their way into library/: the library does not list the take yet.
    expect(listed(disk, TAKE_ID)).toBe(false);
    expect(disk.files.has(TAKE_FILE)).toBe(false);
    release();

    const [entry, linked] = await Promise.all([taking, linking]);
    expect(entry).toMatchObject({ id: TAKE_ID, path: `library/${TAKE_ID}.mp4`, existed: false });
    expect(linked.ok, JSON.stringify(linked).slice(0, 400)).toBe(true);
    expect(linked.count).toBe(FILMS);
    const ids = rowsOf(disk)
      .map((c) => String(c.id))
      .sort();
    expect(ids).toEqual([...ARCHIVED_IDS, ...FILM_IDS, TAKE_ID].sort());
    expect(disk.files.get(TAKE_FILE)).toEqual(TAKE);
    const placed = disk.log.indexOf(`placed ${TAKE_FILE}`);
    expect(placed).toBeGreaterThanOrEqual(0);
    expect(firstListing(disk, TAKE_ID)).toBeGreaterThan(placed);
    expect(disk.violations).toEqual([]);

    await until(
      () => Object.keys(useEditor.getState().mediaNames).length === ids.length,
      "the editor to show every item",
    );
    expect(Object.keys(useEditor.getState().mediaNames).sort()).toEqual(ids);
    expect(useEditor.getState().mediaOffline).toEqual([]);
    expect(disk.filmsAskedOneByOne).toBe(0);
    expect(disk.askedManyAtOnce).toBeGreaterThan(0);
  });

  it("leaves no bytes behind when its row cannot be written, and every film is listed", async () => {
    const { disk, store } = openProject();
    disk.failListing = TAKE_ID;
    disk.hashMs = 20;
    const taking = registerLibraryClip(store, TAKE, "take.mp4", "video");
    const linking = importMediaTool({ source: { path: FOOTAGE } }, { store, runner });
    await expect(taking).rejects.toThrow(/ENOSPC/);
    const linked = await linking;
    expect(linked.ok, JSON.stringify(linked).slice(0, 400)).toBe(true);
    expect(linked.count).toBe(FILMS);
    expect(
      rowsOf(disk)
        .map((c) => String(c.id))
        .sort(),
    ).toEqual([...ARCHIVED_IDS, ...FILM_IDS].sort());
    // Its bytes went in, and out again once its row could not be written.
    const placed = disk.log.indexOf(`placed ${TAKE_FILE}`);
    expect(placed).toBeGreaterThanOrEqual(0);
    expect(disk.log.indexOf(`removed ${TAKE_FILE}`)).toBeGreaterThan(placed);
    expect(disk.libraryFiles()).toEqual([]);
    expect(disk.violations).toEqual([]);
  });

  it("is refused with nothing written while the library cannot be read, and taken once it can", async () => {
    const { disk, store } = openProject();
    const before = disk.texts.get(LIB);
    disk.libraryLocked = true;
    await expect(registerLibraryClip(store, TAKE, "take.mp4", "video")).rejects.toMatchObject({
      code: "library_unreadable",
    });
    expect(disk.texts.get(LIB)).toBe(before);
    expect(disk.libraryFiles()).toEqual([]);
    // Refused before its bytes went in: none were placed, so none had to be taken out again.
    expect(disk.log).toEqual([]);

    disk.libraryLocked = false;
    const entry = await registerLibraryClip(store, TAKE, "take.mp4", "video");
    expect(entry).toMatchObject({ id: TAKE_ID, existed: false });
    expect(rowsOf(disk).map((c) => c.id)).toEqual([...ARCHIVED_IDS, TAKE_ID]);
    expect(disk.files.get(TAKE_FILE)).toEqual(TAKE);
    expect(disk.violations).toEqual([]);
  });

  // Text that is the same at every read and never parses is no reason to start the library again: a writer's file cut
  // short reads like that while the writer waits, as a damaged file does. An append set it aside and started the library
  // again with only its own row (review r3 of the 0.32.2 resolution, F1). A copy and a folder link are refused alike.
  it("is refused, a copy and a folder link alike, while the library never parses, with nothing set aside or written", async () => {
    const { disk, store } = openProject();
    const whole = disk.texts.get(LIB) ?? "";
    // Not the start of a library either: no read of it ever parses.
    const damaged = `${whole.slice(0, 40)}${"\u0000".repeat(16)}${whole.slice(56)}`;
    disk.seed(LIB, damaged);
    const copied = await registerLibraryClip(store, TAKE, "take.mp4", "video").then(
      () => "written",
      (e: unknown) => (e as { code?: unknown }).code,
    );
    const linked = await importMediaTool({ source: { path: FOOTAGE } }, { store, runner });
    const failed = (linked.failed ?? []) as { error: string }[];
    expect({
      copied,
      linked: linked.ok,
      refusedFilms: failed.filter((f) => /could not read the project's library/i.test(f.error))
        .length,
      library: disk.texts.get(LIB),
      setAside: [...disk.texts.keys(), ...disk.files.keys()].filter((k) =>
        k.startsWith(`${LIB}.corrupt-`),
      ),
      log: disk.log,
      violations: disk.violations,
    }).toEqual({
      copied: "library_unreadable",
      linked: false,
      refusedFilms: FILMS,
      library: damaged,
      setAside: [],
      log: [],
      violations: [],
    });

    // Once it reads whole, every row it held is still there.
    disk.seed(LIB, whole);
    expect(await registerLibraryClip(store, TAKE, "take.mp4", "video")).toMatchObject({
      id: TAKE_ID,
      existed: false,
    });
    expect(rowsOf(disk).map((c) => c.id)).toEqual([...ARCHIVED_IDS, TAKE_ID]);
    expect(disk.violations).toEqual([]);
  });

  it("keeps a row another window lists while its bytes go in", async () => {
    const { disk, store } = openProject();
    const release = disk.holdLibrary();
    const taking = registerLibraryClip(store, TAKE, "take.mp4", "video");
    await until(() => disk.holding, "the take's bytes to be on their way");
    // Another window has the project open, with a gate of its own, and links a film meanwhile.
    const other: Rec = {
      id: FILM_IDS[0],
      filename: "clip-001.mp4",
      path: film(1),
      kind: "video",
      external: true,
      size_bytes: "film 1".length,
      added_by: "import_reference",
      added_at: 2,
    };
    await disk.writeTextFile(
      LIB,
      JSON.stringify({ version: 1, clips: [...ARCHIVED, other], folders: [] }),
    );
    release();

    expect(await taking).toMatchObject({ id: TAKE_ID, existed: false });
    expect(rowsOf(disk).map((c) => c.id)).toEqual([...ARCHIVED_IDS, FILM_IDS[0], TAKE_ID]);
    expect(disk.files.get(TAKE_FILE)).toEqual(TAKE);
    expect(disk.violations).toEqual([]);
  });
});

// A file staged where it lies is moved into library/ for its row. A file that is not the import's own (a recording's
// take, its only copy) was deleted with the import's own bytes when the row was then not written (review-r2 of the
// 0.32.2 resolution, F1). The rule: the import's own spool goes, as before; a file that is not its own goes back.
describe("a file moved into library/ for a row that is not written", () => {
  it.each([
    ["the import's own spool goes", true, `${OWN}.incoming-take`],
    [
      "a file that is not the import's own goes back where it was",
      false,
      `${P1}/${INTERNAL_DIR}/cache/rec/take.mp4`,
    ],
  ] as const)("%s, and the library is as it was", async (_case, owned, source) => {
    const { disk, store } = openProject();
    const before = disk.texts.get(LIB);
    disk.put(source, TAKE);
    disk.failListing = TAKE_ID;
    const staged = await stageByPath(store, source, owned);
    await expect(registerLibraryClip(store, staged, "take.mp4", "video")).rejects.toThrow(/ENOSPC/);
    expect({
      library: disk.texts.get(LIB),
      log: disk.log,
      source: disk.files.get(source),
      libraryFiles: disk.libraryFiles(),
    }).toEqual({
      library: before,
      log: owned ? [`placed ${TAKE_FILE}`, `removed ${TAKE_FILE}`] : [`placed ${TAKE_FILE}`],
      source: owned ? undefined : TAKE,
      libraryFiles: [],
    });
    expect(disk.violations).toEqual([]);
  });
});

describe("a delete and a copy of the same file", () => {
  it("a copy during the delete waits for it, then puts the file back with its row", async () => {
    const { disk, store } = openProject([
      {
        id: TAKE_ID,
        filename: "take.mp4",
        path: `library/${TAKE_ID}.mp4`,
        kind: "video",
        size_bytes: TAKE.length,
        added_by: "import_media",
        added_at: 1,
      },
    ]);
    disk.put(TAKE_FILE, TAKE);
    const removal = disk.slowRemoval(TAKE_FILE);
    const deleting = runLib(store, { action: "delete", id: TAKE_ID });
    await until(removal.started, "the delete to start removing the file");
    const importing = registerLibraryClip(store, TAKE, "take again.mp4", "video");
    await pause(100);
    // The delete took the row out and is removing the file; the copy waits for it.
    expect(listed(disk, TAKE_ID)).toBe(false);
    removal.finish();

    const [del, entry] = await Promise.all([deleting, importing]);
    expect(del.removed_file).toBe(TAKE_FILE);
    expect(entry).toMatchObject({ id: TAKE_ID, existed: false });
    const removed = disk.log.indexOf(`removed ${TAKE_FILE}`);
    const placed = disk.log.indexOf(`placed ${TAKE_FILE}`);
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(placed).toBeGreaterThan(removed);
    expect(firstListing(disk, TAKE_ID)).toBeGreaterThan(placed);
    expect(disk.files.get(TAKE_FILE)).toEqual(TAKE);
    expect(rowsOf(disk).map((c) => c.id)).toEqual([...ARCHIVED_IDS, TAKE_ID]);
    expect(rowsOf(disk).find((c) => c.id === TAKE_ID)?.filename).toBe("take again.mp4");
    expect(disk.violations).toEqual([]);
  });

  it("a delete during the copy waits for its row, then removes the row and the file", async () => {
    const { disk, store } = openProject();
    const release = disk.holdLibrary();
    const importing = registerLibraryClip(store, TAKE, "take.mp4", "video");
    await until(() => disk.holding || listed(disk, TAKE_ID), "the take's bytes to be on their way");
    const deleting = runLib(store, { action: "delete", id: TAKE_ID });
    await pause(100);
    release();

    const [entry, del] = await Promise.all([importing, deleting]);
    expect(entry).toMatchObject({ id: TAKE_ID, existed: false });
    expect(del.ok, JSON.stringify(del).slice(0, 400)).toBe(true);
    expect(del.removed_file).toBe(TAKE_FILE);
    expect(rowsOf(disk).map((c) => c.id)).toEqual(ARCHIVED_IDS);
    expect(disk.libraryFiles()).toEqual([]);
    expect(disk.violations).toEqual([]);
  });
});

describe("a generation that fails while a folder is linked", () => {
  it("shows why it failed, from the pass that asks about every linked file at once", async () => {
    const gen = "media_gen_voiceover001";
    const { disk, store } = openProject([
      {
        id: gen,
        filename: "voiceover.mp3",
        path: `library/${gen}.mp3`,
        kind: "audio",
        status: "generating",
        added_by: "generation",
        added_at: 2,
      },
    ]);
    disk.files.delete(joinPath(ARCHIVE, "old-2.mp4"));
    const gone = ARCHIVED_IDS[1];
    await openEditor(store, ARCHIVED.length + 1);
    expect(useEditor.getState().mediaStatus).toEqual({ [gen]: "generating" });
    expect(useEditor.getState().mediaOffline).toEqual([gone]);

    disk.filmsAskedOneByOne = 0;
    disk.askedManyAtOnce = 0;
    disk.hashMs = 30;
    const linking = importMediaTool({ source: { path: FOOTAGE } }, { store, runner });
    await until(() => rowsOf(disk).some((c) => c.path === film(1)), "a film to be linked");
    const why =
      "Not enough credits to make this voice-over: 40 left, 200 needed. Nothing was charged.";
    await failPendingClip(store, gen, why);
    const linked = await linking;
    expect(linked.count).toBe(FILMS);

    const ids = rowsOf(disk)
      .map((c) => String(c.id))
      .sort();
    await until(
      () =>
        Object.keys(useEditor.getState().mediaNames).length === ids.length &&
        useEditor.getState().mediaStatus[gen] === "failed",
      "the editor to show the failure and every film",
    );
    const shown = useEditor.getState();
    expect(Object.keys(shown.mediaNames).sort()).toEqual(ids);
    expect(shown.mediaStatus).toEqual({ [gen]: "failed" });
    expect(shown.mediaErrors).toEqual({ [gen]: why });
    expect(shown.mediaOffline).toEqual([gone]);
    expect(disk.filmsAskedOneByOne).toBe(0);
    expect(disk.askedManyAtOnce).toBeGreaterThan(0);
  });
});

// A folder link appends one row to the library per film (openLibraryForAppend). The rule that must hold: the library on
// disk is exactly what writing it out whole would have made, whatever it held, whatever wrote it in between, and the
// row found under an id is the one a search of its rows would find.
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { endProjectSession } from "./coordinator";
import { openLibraryForAppend, writeLibraryCatalog } from "./libraryCatalog";
import { INTERNAL_DIR, joinPath, type LibraryClip, ProjectStoreAccess } from "./store";
import { MemFs, registerTestDocument, resetTestDocuments } from "../test/timelineKit";

const DIR = "C:/proj";
const CATALOG = joinPath(DIR, INTERNAL_DIR, "library.json");

type Rec = Record<string, unknown>;

afterEach(resetTestDocuments);

const KEY = fc.stringMatching(/^[a-z][a-z0-9_]{0,6}$/).filter((k) => k !== "clips");
const VALUE = fc.jsonValue({ maxDepth: 2 });
/** Rows as the library holds them: ids repeat, names and notes hold anything, a row may carry anything more. */
const ROW: fc.Arbitrary<LibraryClip> = fc
  .record(
    {
      id: fc.oneof(fc.constantFrom("media_a", "media_b", "media_c"), fc.string({ maxLength: 8 })),
      filename: fc.string({ maxLength: 12 }),
      path: fc.string({ maxLength: 16 }),
      kind: fc.constantFrom("video", "audio", "image"),
      external: fc.boolean(),
      notes: fc.string({ maxLength: 12 }),
      added_at: fc.double({ noNaN: true, noDefaultInfinity: true }),
      source: VALUE,
    },
    { requiredKeys: ["id", "path"] },
  )
  .map((r) => r as LibraryClip);

type Step =
  | { op: "append"; row: LibraryClip }
  /** Another program writes the same library its own way. */
  | { op: "rewritten" }
  /** Another writer of this window changes it: its rows in the other order. */
  | { op: "reordered" };
const STEP: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: ROW.map((row) => ({ op: "append" as const, row })) },
  { weight: 1, arbitrary: fc.constant({ op: "rewritten" as const }) },
  { weight: 1, arbitrary: fc.constant({ op: "reordered" as const }) },
);

const CATALOG_PLAN = fc.record({
  keys: fc.uniqueArray(fc.tuple(KEY, VALUE), { selector: ([k]) => k, maxLength: 4 }),
  /** Where the clips sit among the other keys; none when the library has no clips yet. */
  clipsAt: fc.option(fc.nat({ max: 4 }), { nil: undefined }),
  clips: fc.array(fc.option(ROW, { nil: null, freq: 8 }), { maxLength: 5 }),
  indented: fc.boolean(),
});
type Plan = typeof CATALOG_PLAN extends fc.Arbitrary<infer T> ? T : never;

function catalogOf(plan: Plan): Rec {
  const cat: Rec = {};
  plan.keys.forEach(([k, v], i) => {
    if (i === plan.clipsAt) cat.clips = plan.clips;
    cat[k] = v;
  });
  if (plan.clipsAt !== undefined && !("clips" in cat)) cat.clips = plan.clips;
  return cat;
}

describe("a row appended to the library", () => {
  it("leaves on disk what writing the library out whole would, and finds rows as a search of them would", async () => {
    await fc.assert(
      fc.asyncProperty(CATALOG_PLAN, fc.array(STEP, { maxLength: 12 }), async (plan, steps) => {
        resetTestDocuments();
        const fs = new MemFs();
        // The model: the library as writing it whole would leave it.
        const model = JSON.parse(JSON.stringify(catalogOf(plan))) as Rec;
        fs.files.set(CATALOG, JSON.stringify(model, null, plan.indented ? 2 : undefined));
        registerTestDocument(DIR);
        const store = new ProjectStoreAccess(DIR, fs);
        for (const step of steps) {
          if (step.op === "rewritten") {
            fs.files.set(CATALOG, JSON.stringify(model));
            continue;
          }
          if (step.op === "reordered") {
            if (Array.isArray(model.clips)) model.clips = [...(model.clips as unknown[])].reverse();
            expect(await writeLibraryCatalog(store, model)).toBe(true);
            continue;
          }
          const library = await openLibraryForAppend(store);
          const rows = (model.clips as Array<Rec | null> | undefined) ?? [];
          for (const id of [step.row.id, "media_a", "media_none"])
            expect(library.find(id) ?? null).toEqual(rows.find((c) => c && c.id === id) ?? null);
          expect(await library.append(step.row)).toBe(true);
          model.clips = [...rows, JSON.parse(JSON.stringify(step.row)) as Rec];
          expect(fs.files.get(CATALOG)).toBe(JSON.stringify(model, null, 2));
        }
      }),
      { numRuns: 300 },
    );
  });

  it("writes nothing for a project whose session ended, and the next append still lands on what is on disk", async () => {
    const fs = new MemFs();
    fs.files.set(CATALOG, JSON.stringify({ version: 1, clips: [], folders: [] }));
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    const row = (i: number): LibraryClip => ({
      id: `media_${i}`,
      path: `D:/f/${i}.mp4`,
      external: true,
    });
    expect(await (await openLibraryForAppend(store)).append(row(0))).toBe(true);
    const landed = fs.files.get(CATALOG);
    const late = await openLibraryForAppend(store);
    endProjectSession(DIR);
    expect(await late.append(row(1))).toBe(false);
    expect(fs.files.get(CATALOG)).toBe(landed);
    registerTestDocument(DIR);
    const reopened = new ProjectStoreAccess(DIR, fs);
    expect(await (await openLibraryForAppend(reopened)).append(row(2))).toBe(true);
    const clips = (JSON.parse(fs.files.get(CATALOG)!) as { clips: LibraryClip[] }).clips;
    expect(clips.map((c) => c.id)).toEqual(["media_0", "media_2"]);
  });
});

// An append read the library twice, and a read that failed was taken for an empty library: the film was written as the
// library's only row, and every film linked before it was gone from the project (review-230 r4 of backlog#740, blocker
// 1). Another program holding the file for a moment (a virus scan, a sync client, another window's write) is enough.
// The rule: an append that cannot read the library writes nothing and says so; one that can keeps every film it read.
describe("an append to a library that cannot be read", () => {
  /** A disk whose reads of the library fail from the `failFrom`-th on (the first is 1), as a file another program
   *  holds open does; with `known` false it cannot say whether the library is there either. */
  class FlakyDisk extends MemFs {
    reads = 0;
    failFrom = Number.POSITIVE_INFINITY;
    known = true;
    async readTextFile(p: string): Promise<string> {
      if (p.endsWith("/library.json") && ++this.reads >= this.failFrom)
        throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${p}'`), {
          code: "EBUSY",
        });
      return super.readTextFile(p);
    }
    async existsSure(p: string): Promise<boolean> {
      if (!this.known) throw new Error(`could not tell whether '${p}' is there`);
      return super.exists(p);
    }
  }
  const film = (name: string): LibraryClip => ({
    id: `media_${name}`,
    filename: `${name}.mp4`,
    path: `D:/films/${name}.mp4`,
    kind: "video",
    external: true,
  });
  const idsOn = (disk: MemFs, path: string): unknown[] =>
    (JSON.parse(disk.files.get(path)!) as { clips: LibraryClip[] }).clips.map((c) => c.id);
  /** What the append came to: whether it landed, or what it threw. */
  const appended = (store: ProjectStoreAccess, row: LibraryClip): Promise<unknown> =>
    openLibraryForAppend(store).then(
      (library) => library.append(row),
      (e: unknown) => e,
    );
  let dirs = 0;
  /** A project of its own, so no test starts with a library another test appended to. */
  const project = (disk: FlakyDisk, clips: LibraryClip[] | null) => {
    const dir = `C:/unreadable-${++dirs}`;
    const path = joinPath(dir, INTERNAL_DIR, "library.json");
    if (clips) disk.files.set(path, JSON.stringify({ version: 1, clips, folders: [] }, null, 2));
    return { store: new ProjectStoreAccess(dir, disk), path };
  };

  it("keeps every film another window added when the library cannot be read a second time", async () => {
    const disk = new FlakyDisk();
    const { store, path } = project(disk, []);
    expect(await appended(store, film("a"))).toBe(true);
    // Another window links b, writing the library its own way.
    disk.files.set(
      path,
      JSON.stringify({ version: 1, clips: [film("a"), film("b")], folders: [] }, null, 2),
    );
    disk.reads = 0;
    disk.failFrom = 2;

    expect(await appended(store, film("c"))).toBe(true);
    expect(idsOn(disk, path)).toEqual(["media_a", "media_b", "media_c"]);
  });

  it.each([
    ["it never appended to here", "never"],
    ["as this window last wrote it", "same"],
    ["changed by another window since this window wrote it", "foreign"],
    ["whose presence the disk cannot tell either", "unknown"],
  ] as const)(
    "refuses, writes nothing and says so, for a library %s; the next append once it reads keeps every film",
    async (_case, how) => {
      const disk = new FlakyDisk();
      const { store, path } = project(disk, [film("seed")]);
      if (how !== "never" && how !== "unknown") expect(await appended(store, film("a"))).toBe(true);
      if (how === "foreign")
        disk.files.set(
          path,
          JSON.stringify({ version: 1, clips: [film("seed"), film("a"), film("b")] }),
        );
      const had = idsOn(disk, path);
      const before = new Map(disk.files);
      disk.reads = 0;
      disk.failFrom = 1;
      disk.known = how !== "unknown";

      const r = await appended(store, film("c"));
      expect.soft(new Map(disk.files), "nothing on disk changed").toEqual(before);
      expect(r, "the append was refused").toBeInstanceOf(Error);
      expect((r as Error).message).toMatch(/could not read the project's library/i);
      expect((r as Error).message).toMatch(/nothing was changed/i);

      disk.failFrom = Number.POSITIVE_INFINITY;
      disk.known = true;
      expect(await appended(store, film("c"))).toBe(true);
      expect(idsOn(disk, path)).toEqual([...had, "media_c"]);
    },
  );

  it("starts the library of a project that has none, when the disk is sure it is not there", async () => {
    const disk = new FlakyDisk();
    const { store, path } = project(disk, null);
    disk.failFrom = 1;
    expect(await appended(store, film("a"))).toBe(true);
    expect(idsOn(disk, path)).toEqual(["media_a"]);
  });
});

// A write of the library that could not replace the file (Windows refuses while another program has it open) goes to
// the file in place, which empties it before it fills it. An append that read it meanwhile took it for a damaged
// library, set it aside and started the library again, and every row the writer was writing went from the project
// (review-r2 of the 0.32.2 resolution, F2). So did one that read it cut short in the same place at every read, as it
// reads while the writer waits (review r3 of the 0.32.2 resolution, F1). The rule: an append keeps every row of the
// first read that finds the whole library, and refuses, writing nothing and setting nothing aside, when no read does.
describe("an append to a library another writer is filling in place", () => {
  /** A disk whose reads of the library find the texts in `found`, one per read, and then the file itself. */
  class FillingDisk extends MemFs {
    found: string[] = [];
    async readTextFile(p: string): Promise<string> {
      if (p.endsWith("/library.json") && this.found.length) return this.found.shift()!;
      return super.readTextFile(p);
    }
  }
  const film = (name: string): LibraryClip => ({
    id: `media_${name}`,
    filename: `${name}.mp4`,
    path: `D:/films/${name}.mp4`,
    kind: "video",
    external: true,
  });
  let dirs = 0;
  /** A project of its own whose library lists `clips`, as the writer is writing it. */
  const project = (disk: FillingDisk, clips: LibraryClip[]) => {
    const dir = `C:/filling-${++dirs}`;
    const path = joinPath(dir, INTERNAL_DIR, "library.json");
    const whole = JSON.stringify({ version: 1, clips, folders: [] }, null, 2);
    disk.files.set(path, whole);
    return { store: new ProjectStoreAccess(dir, disk), path, whole };
  };
  const appended = (store: ProjectStoreAccess, row: LibraryClip): Promise<unknown> =>
    openLibraryForAppend(store).then(
      (library) => library.append(row),
      (e: unknown) => e,
    );

  it("keeps every row, from the first read that finds the whole library", async () => {
    const disk = new FillingDisk();
    const { store, path, whole } = project(disk, [film("a"), film("b")]);
    disk.found = ["", whole.slice(0, whole.length / 2)];
    expect(await appended(store, film("c"))).toBe(true);
    expect({
      ids: (JSON.parse(disk.files.get(path)!) as { clips: LibraryClip[] }).clips.map((c) => c.id),
      files: [...disk.files.keys()],
    }).toEqual({ ids: ["media_a", "media_b", "media_c"], files: [path] });
  });

  it.each([
    ["reads empty at every read", (_whole: string, _read: number): string => ""],
    [
      "is cut short in a different place at every read",
      (whole: string, read: number): string => whole.slice(0, 20 + read),
    ],
  ] as const)(
    "refuses, writes nothing and sets nothing aside, for a library that %s; the next append keeps every row",
    async (_case, cut) => {
      const disk = new FillingDisk();
      const { store, path } = project(disk, [film("a"), film("b")]);
      const before = new Map(disk.files);
      disk.found = [0, 1, 2, 3].map((read) => cut(disk.files.get(path)!, read));

      const r = await appended(store, film("c"));
      expect(new Map(disk.files), "nothing on disk changed").toEqual(before);
      expect(r).toMatchObject({ code: "library_unreadable" });

      expect(await appended(store, film("c"))).toBe(true);
      expect(
        (JSON.parse(disk.files.get(path)!) as { clips: LibraryClip[] }).clips.map((c) => c.id),
      ).toEqual(["media_a", "media_b", "media_c"]);
    },
  );

  it("refuses, writes nothing and sets nothing aside, for text that is the same at every read; the next append once it reads whole keeps every row", async () => {
    const disk = new FillingDisk();
    const { store, path, whole } = project(disk, [film("a")]);
    // A damaged library reads like this, and so does a writer's file cut short while the writer waits: no read tells them
    // apart.
    const damaged = '{"version": 1, "clips": [{"id": "media_a"';
    disk.files.set(path, damaged);
    const before = new Map(disk.files);

    const r = await appended(store, film("c"));
    expect(new Map(disk.files), "nothing on disk changed").toEqual(before);
    expect(r).toMatchObject({ code: "library_unreadable" });

    disk.files.set(path, whole);
    expect(await appended(store, film("c"))).toBe(true);
    expect(
      (JSON.parse(disk.files.get(path)!) as { clips: LibraryClip[] }).clips.map((c) => c.id),
    ).toEqual(["media_a", "media_c"]);
  });
});

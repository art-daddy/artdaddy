// A folder link appends one row to the library per film. Each row was written by parsing the whole library and writing
// it out again, 1 + 2 + ... + N rows over a folder (review-230 r2 of backlog#740, R2-1), so the row is now spliced into
// the text last written when nothing else changed it. The rule that must hold: the library on disk is exactly what
// writing it out whole would have made, whatever it held, whatever wrote it in between, and the row found under an id
// is the one a search of its rows would find.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  it("parses the library once over a run of appends nothing else wrote in between, and again after a write that did", async () => {
    const fs = new MemFs();
    fs.files.set(CATALOG, JSON.stringify({ version: 1, clips: [], folders: [] }));
    registerTestDocument(DIR);
    const store = new ProjectStoreAccess(DIR, fs);
    const parsed = vi.spyOn(store, "readJson");
    const row = (i: number): LibraryClip => ({
      id: `media_${i}`,
      path: `D:/f/${i}.mp4`,
      external: true,
    });
    for (let i = 0; i < 50; i++) await (await openLibraryForAppend(store)).append(row(i));
    expect(parsed).toHaveBeenCalledTimes(1);
    fs.files.set(CATALOG, JSON.stringify(JSON.parse(fs.files.get(CATALOG)!)));
    await (await openLibraryForAppend(store)).append(row(50));
    expect(parsed).toHaveBeenCalledTimes(2);
    const clips = (JSON.parse(fs.files.get(CATALOG)!) as { clips: LibraryClip[] }).clips;
    expect(clips.map((c) => c.id)).toEqual(Array.from({ length: 51 }, (_, i) => `media_${i}`));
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

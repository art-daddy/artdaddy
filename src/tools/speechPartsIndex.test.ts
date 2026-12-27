// The list of the stretches heard of a file (art-daddy/backlog#222): what is written is what is read back, two runs that end
// at once both stay on it, and a list that is damaged, too long or cannot be written costs no run and no answer.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { partName, type HeardRange } from "./speechParts";
import { keepRanges, keptRanges, windowOfKey } from "./speechPartsIndex";
import { voiceFilterCacheKey } from "./speechVoiceFilter";

const FULL = "whisper:v2:file:C:/p/talk.mp4:123:456:turbo:auto";
const listKey = `transcripts|${voiceFilterCacheKey(FULL)}|parts`;

/** A cache whose reads and writes take a turn of the event loop, as the one on disk does. */
function fakeCache() {
  const kept = new Map<string, unknown>();
  const turn = (): Promise<void> => new Promise((r) => setTimeout(r, 1));
  const at = (ns: string, key: string): string => `${ns}|${key}`;
  return {
    kept,
    get: async <T>(ns: string, key: string): Promise<T | null> => {
      await turn();
      return (structuredClone(kept.get(at(ns, key))) ?? null) as T | null;
    },
    put: async (ns: string, key: string, value: unknown): Promise<boolean> => {
      await turn();
      kept.set(at(ns, key), structuredClone(value));
      return true;
    },
  };
}
const range = (from: number, to: number | null, more: Partial<HeardRange> = {}): HeardRange => ({
  from,
  to,
  language: "en",
  joins: true,
  pauses: [[from, from + 300]],
  voice: [[from + 300, from + 1000]],
  ...more,
});
/** What a run over [from, to) heard: one stretch, by default all of it. */
const run = (
  cache: ReturnType<typeof fakeCache>,
  from: number,
  to: number | null,
  heard: HeardRange[] = [range(from, to)],
): Promise<void> => keepRanges(cache as never, FULL, { from, to }, heard);
const stretches = async (
  cache: ReturnType<typeof fakeCache>,
): Promise<Array<[number, number | null]>> =>
  (await keptRanges(cache as never, FULL)).map((r) => [r.from, r.to]);

describe("the list of heard stretches", () => {
  it("gives back what was heard, each with the key its transcript is kept under", async () => {
    const cache = fakeCache();
    const late = [
      range(0, 20_000, { language: null, pauses: [[0, 20_000]] }),
      range(20_000, 300_000),
    ];
    await run(cache, 0, 300_000, late);
    await run(cache, 299_750, null);
    const key = (window: string): string => voiceFilterCacheKey(`${FULL}|w${window}|file`);
    expect(await keptRanges(cache as never, FULL)).toEqual([
      { ...late[0], key: key("0-300000") },
      { ...late[1], key: key("0-300000") },
      { ...range(299_750, null), key: key("299750-") },
    ]);
    expect(await keptRanges(cache as never, `${FULL}x`), "another file, model or language").toEqual(
      [],
    );
  });

  it("keeps both when two runs end at once", async () => {
    const cache = fakeCache();
    await Promise.all([
      run(cache, 0, 300_000),
      run(cache, 900_000, 960_000),
      run(cache, 1_800_000, null),
    ]);
    expect(await stretches(cache)).toEqual([
      [0, 300_000],
      [900_000, 960_000],
      [1_800_000, null],
    ]);
  });

  it("drops a stretch that a later one holds in the same language, and no other", async () => {
    const cache = fakeCache();
    await run(cache, 10_000, 20_000);
    await run(cache, 30_000, 40_000, [range(30_000, 40_000, { language: null })]);
    await run(cache, 50_000, 60_000, [range(50_000, 60_000, { language: "hi" })]);
    await run(cache, 290_000, 310_000);
    await run(cache, 0, 300_000);
    expect(await stretches(cache)).toEqual([
      [50_000, 60_000],
      [290_000, 310_000],
      [0, 300_000],
    ]);
    await run(cache, 0, null, [range(0, null, { joins: false })]);
    expect(await stretches(cache), "one that joins nothing makes nothing needless").toHaveLength(4);
  });

  it("has one entry for a window however often it is heard", async () => {
    const cache = fakeCache();
    await run(cache, 0, 60_000, [range(0, 60_000, { joins: false })]);
    await run(cache, 0, 60_000, [range(0, 60_000, { joins: false, language: "hi" })]);
    expect((await keptRanges(cache as never, FULL)).map((r) => r.language)).toEqual(["hi"]);
  });

  it("does not grow without end, and the newest stay", async () => {
    const cache = fakeCache();
    const ranges = Array.from({ length: 450 }, (_, i) => ({
      ...range(20_000 * i, 20_000 * i + 5000),
      window: `look-${i}`,
    }));
    cache.kept.set(listKey, { v: 1, ranges });
    await run(cache, 9_000_000, 9_005_000);
    const kept = await stretches(cache);
    expect(kept.length).toBeLessThanOrEqual(400);
    expect(kept.at(-1)).toEqual([9_000_000, 9_005_000]);
    expect(kept).not.toContainEqual([0, 5000]);
  });
});

describe("a list that is not as it should be", () => {
  it("is read as far as it can be, and is good again after the next run", async () => {
    const cache = fakeCache();
    await run(cache, 0, 300_000);
    const good = (cache.kept.get(listKey) as { ranges: unknown[] }).ranges[0] as object;
    for (const bad of [
      null,
      7,
      { ...good, from: "0" },
      { ...good, from: -1 },
      { ...good, to: 0 },
      { ...good, to: Number.NaN },
      { ...good, language: 5 },
      { ...good, joins: "yes" },
      { ...good, pauses: [[1]] },
      { ...good, pauses: [[5, 1]] },
      { ...good, voice: undefined },
      { ...good, voice: [[5, 1]] },
      { ...good, window: undefined },
    ]) {
      cache.kept.set(listKey, { v: 1, ranges: [bad, good] });
      expect(await stretches(cache), JSON.stringify(bad)).toEqual([[0, 300_000]]);
    }
    for (const list of ["", [], { v: 2, ranges: [good] }, { v: 1 }, { v: 1, ranges: "x" }]) {
      cache.kept.set(listKey, list);
      expect(await stretches(cache), JSON.stringify(list)).toEqual([]);
      await run(cache, 600_000, 700_000);
      expect(await stretches(cache)).toEqual([[600_000, 700_000]]);
    }
  });

  it("costs nothing but itself when it cannot be written, and the next write is not held up", async () => {
    const cache = fakeCache();
    const put = cache.put;
    cache.put = async () => {
      throw new Error("the disk is full");
    };
    await expect(run(cache, 0, 300_000)).resolves.toBeUndefined();
    cache.put = put;
    await run(cache, 300_000, 600_000);
    expect(await stretches(cache)).toEqual([[300_000, 600_000]]);
  });
});

describe("the window a transcript's key names", () => {
  it("is the one it was made of, whatever the file is called", () => {
    const time = fc.integer({ min: 0, max: 10 ** 9 });
    const name = fc.constantFrom(FULL, "whisper:v2:file:/media/x|w1-2.mov:turbo:auto", "a\nb");
    fc.assert(
      fc.property(name, time, fc.option(time), (full, from, to) => {
        const key = `${full}|w${partName({ from, to })}`;
        expect(windowOfKey(key)).toEqual({ full, from, to });
      }),
    );
  });

  it("is none for a whole file", () => {
    expect(windowOfKey(FULL)).toBeNull();
    expect(windowOfKey("whisper:v2:file:/media/x|w1-2.mov:turbo:auto")).toBeNull();
  });
});

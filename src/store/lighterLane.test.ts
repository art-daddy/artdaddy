// When the lighter copies are made (lighterLane.ts, art-daddy/backlog#335): which one first, what they give way to, and
// that no video is tried over and over. With the real switch and the real gate of the background work.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LighterOutcome, LighterResult } from "../preview/lighterMaker";
import {
  _resetLighterSwitch,
  lighterRevision,
  onLighterCopiesChanged,
  setLighterCopies,
} from "../preview/lighterSwitch";
import { LIGHTER_BUDGET_BYTES } from "../tools/appCache";
import { __resetWorkGate, backgroundTurn, setExportsBusy } from "../tools/workGate";
import { LighterLane } from "./lighterLane";

interface Going {
  source: string;
  signal: AbortSignal;
  end: (outcome: LighterOutcome, bytes?: number) => Promise<void>;
}

const MB = 1024 * 1024;
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const lanes: LighterLane[] = [];

/** A lane whose copies are made by the test. */
function rig(needed: () => boolean = () => false) {
  const started: string[] = [];
  const going: Going[] = [];
  const lane = new LighterLane({
    needed,
    make: (source, signal) =>
      new Promise<LighterResult>((resolve) => {
        started.push(source);
        const one: Going = {
          source,
          signal,
          end: async (outcome, bytes = outcome === "made" || outcome === "there" ? 20 * MB : 0) => {
            going.splice(going.indexOf(one), 1);
            resolve({ outcome, bytes });
            await flush();
          },
        };
        going.push(one);
        // As the maker does: told to stop, it stops.
        signal.addEventListener("abort", () => void one.end("stopped"), { once: true });
      }),
  });
  lanes.push(lane);
  return { lane, started, going };
}

beforeEach(() => {
  localStorage.clear();
  _resetLighterSwitch();
  __resetWorkGate();
  setLighterCopies(true);
});
afterEach(() => {
  for (const lane of lanes.splice(0)) lane.dispose();
  __resetWorkGate();
  _resetLighterSwitch();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the lane of the lighter copies", () => {
  it("makes them one after another, the one under the playhead first, and says so each time", async () => {
    const { lane, started, going } = rig();
    const told = vi.fn();
    onLighterCopiesChanged(told);
    lane.feed(["a", "b", "c"]);
    await flush();
    expect(started).toEqual(["a"]);
    lane.feed(["c", "a", "b"]); // the playhead moved while the first is being made
    await flush();
    expect(started).toEqual(["a"]);
    await going[0].end("made");
    expect(told).toHaveBeenCalledTimes(1);
    expect(started).toEqual(["a", "c"]);
    await going[0].end("made");
    await going[0].end("made");
    expect(started).toEqual(["a", "c", "b"]);
    expect(told).toHaveBeenCalledTimes(3);
    lane.feed(["a", "b", "c"]);
    lane.stir();
    await flush();
    expect(started, "nothing is made twice").toHaveLength(3);
  });

  it("makes none while they are switched off, stops when they are, and goes on when they are on again", async () => {
    setLighterCopies(false);
    const { lane, started, going } = rig();
    lane.feed(["a"]);
    lane.stir();
    await flush();
    expect(started).toEqual([]);
    setLighterCopies(true);
    await flush();
    expect(started).toEqual(["a"]);
    const { signal } = going[0];
    setLighterCopies(false);
    await flush();
    expect(signal.aborted).toBe(true);
    expect(going).toEqual([]);
    setLighterCopies(true);
    await flush();
    expect(started).toEqual(["a", "a"]);
  });

  it("stops for an export and starts that copy again when it is over", async () => {
    const { lane, started, going } = rig();
    lane.feed(["a", "b"]);
    await flush();
    const { signal } = going[0];
    setExportsBusy(true);
    await flush();
    expect(signal.aborted).toBe(true);
    lane.feed(["a", "b"]);
    lane.stir();
    await flush();
    expect(going, "nothing runs beside an export").toEqual([]);
    setExportsBusy(false);
    await flush();
    expect(started).toEqual(["a", "a"]);
  });

  it.each(["whisper", "loudness"] as const)("waits for a %s run that is going on", async (kind) => {
    const release = (await backgroundTurn(kind, new AbortController().signal))!;
    const { lane, started } = rig();
    lane.feed(["a"]);
    await flush();
    expect(started).toEqual([]);
    release();
    await flush();
    expect(started).toEqual(["a"]);
  });

  it("goes after every copy the preview cannot do without", async () => {
    let needed = true;
    const { lane, started, going } = rig(() => needed);
    lane.feed(["a", "b"]);
    await flush();
    expect(started).toEqual([]);
    needed = false;
    lane.stir();
    await flush();
    expect(started).toEqual(["a"]);
    needed = true; // one was added while this one is made
    lane.stop();
    await flush();
    expect(going).toEqual([]);
    needed = false;
    lane.stir();
    await flush();
    expect(started).toEqual(["a", "a"]);
  });

  it("asks once about a video that needs none or fails, and again about one that could not be done yet", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { lane, started, going } = rig();
    lane.feed(["small", "broken", "away"]);
    await flush();
    await going[0].end("not-needed");
    await going[0].end("failed");
    await going[0].end("later");
    expect(started).toEqual(["small", "broken", "away"]);
    lane.feed(["small", "broken", "away"]);
    await flush();
    expect(started, "a later one waits for news").toHaveLength(3);
    lane.stir();
    await flush();
    expect(started).toEqual(["small", "broken", "away", "away"]);
  });

  it("goes on after a video whose copy throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const make = vi
      .fn<(source: string) => Promise<LighterResult>>()
      .mockRejectedValueOnce(new Error("no such thing"))
      .mockResolvedValue({ outcome: "made", bytes: 1 });
    const lane = new LighterLane({ make, needed: () => false });
    lanes.push(lane);
    lane.feed(["a", "b"]);
    await flush();
    expect(make.mock.calls.map(([source]) => source)).toEqual(["a", "b"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await backgroundTurn("whisper", new AbortController().signal)).not.toBeNull();
  });

  it("ends when the project's copies fill their space, so the last never push out the first", async () => {
    const { lane, started, going } = rig();
    const each = LIGHTER_BUDGET_BYTES * 0.4;
    lane.feed(["a", "b", "c", "d"]);
    await flush();
    await going[0].end("there", each); // one that was made in another session counts too
    await going[0].end("made", each);
    await going[0].end("made", each);
    expect(started).toEqual(["a", "b", "c"]);
    lane.stir();
    await flush();
    expect(started).toHaveLength(3);
  });

  it("stops with its project, and keeps nothing busy", async () => {
    const { lane, started, going } = rig();
    lane.feed(["a", "b"]);
    await flush();
    const { signal } = going[0];
    lane.dispose();
    await flush();
    expect(signal.aborted).toBe(true);
    lane.feed(["c"]);
    lane.stir();
    setLighterCopies(false);
    setLighterCopies(true);
    await flush();
    expect(started).toEqual(["a"]);
    expect(await backgroundTurn("loudness", new AbortController().signal)).not.toBeNull();
  });
});

it("whatever happens in whatever order, one is made at a time, none beside an export or with the switch off, and in the end each once", async () => {
  type Step =
    | { do: "feed"; order: string[] }
    | { do: "export" | "switch" | "needed"; on: boolean }
    | { do: "end"; outcome: LighterOutcome }
    | { do: "stir" };
  const videos = ["a", "b", "c", "d"];
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.shuffledSubarray(videos, { minLength: 1 }).map((order): Step => ({ do: "feed", order })),
    fc
      .record({ what: fc.constantFrom("export", "switch", "needed"), on: fc.boolean() })
      .map(({ what, on }) => ({ do: what, on }) as Step),
    fc
      .constantFrom<LighterOutcome>("made", "there", "not-needed", "later", "failed")
      .map((outcome): Step => ({ do: "end", outcome })),
    fc.constant<Step>({ do: "stir" }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 25 }), async (steps) => {
      _resetLighterSwitch();
      __resetWorkGate();
      setLighterCopies(true);
      let exporting = false;
      let on = true;
      let needed = false;
      const { lane, started, going } = rig(() => needed);
      const done = new Set<string>();
      const news = lighterRevision();
      const check = (): void => {
        expect(going.length).toBeLessThanOrEqual(1);
        if (exporting || !on) expect(going).toEqual([]);
        for (const { source } of going) expect(done, "made again").not.toContain(source);
      };
      for (const s of steps) {
        if (s.do === "feed") lane.feed(s.order);
        else if (s.do === "stir") lane.stir();
        else if (s.do === "export") setExportsBusy((exporting = s.on));
        else if (s.do === "switch") setLighterCopies((on = s.on));
        else if (s.do === "needed") {
          needed = s.on;
          if (needed) lane.stop();
          else lane.stir();
        } else if (s.do === "end" && going.length > 0) {
          if (s.outcome !== "later") done.add(going[0].source);
          await going[0].end(s.outcome);
        }
        await flush();
        check();
      }
      // Everything over: what is left gets done, each once.
      setExportsBusy(false);
      setLighterCopies(true);
      needed = false;
      lane.feed(videos);
      lane.stir();
      await flush();
      while (going.length > 0) {
        check();
        done.add(going[0].source);
        await going[0].end("made");
      }
      expect([...done].sort()).toEqual(videos);
      expect(new Set(started)).toEqual(new Set(videos));
      expect(lighterRevision()).toBeGreaterThanOrEqual(news);
      lane.dispose();
    }),
    { numRuns: 60 },
  );
});

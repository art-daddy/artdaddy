// When the lighter copies are made (lighterLane.ts, art-daddy/backlog#335): which one first, what they give way to, and
// that no video is tried over and over. With the real switch and the real gate of the background work.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LighterOutcome, LighterResult } from "../preview/lighterMaker";
import {
  _resetLighterSwitch,
  onLighterCopiesChanged,
  setLighterCopies,
} from "../preview/lighterSwitch";
import { LIGHTER_BUDGET_BYTES } from "../tools/appCache";
import {
  __resetWorkGate,
  backgroundTurn,
  backgroundWorkActive,
  holdCopiesBack,
  setExportsBusy,
  subscribeBackgroundWork,
} from "../tools/workGate";
import { LighterLane } from "./lighterLane";

interface Going {
  source: string;
  /** What the file looked like when its copy was begun. */
  file: string;
  signal: AbortSignal;
  end: (outcome: LighterOutcome, bytes?: number) => Promise<void>;
}

const MB = 1024 * 1024;
// Not a timer: the lane only waits on promises, and Windows stretches a 0 ms timer to 16 ms, which the property's
// thousands of steps add up to minutes.
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const lanes: LighterLane[] = [];

/** A lane whose copies are made by the test, of files that look like `files` says. One that is told to stop has ended
 *  `atOnce`, or when the test ends it. */
function rig(
  needed: () => boolean = () => false,
  { files = new Map<string, string>(), atOnce = true } = {},
) {
  const started: string[] = [];
  const going: Going[] = [];
  const looks = (source: string): string => files.get(source) ?? "as it was";
  const look = vi.fn(async (source: string) => looks(source));
  const lane = new LighterLane({
    needed,
    look,
    make: (source, signal) =>
      new Promise<LighterResult>((resolve) => {
        started.push(source);
        const one: Going = {
          source,
          file: looks(source),
          signal,
          end: async (outcome, bytes = outcome === "made" || outcome === "there" ? 20 * MB : 0) => {
            going.splice(going.indexOf(one), 1);
            resolve({ outcome, bytes });
            await flush();
          },
        };
        going.push(one);
        // As the maker does: told to stop, it stops.
        if (atOnce) signal.addEventListener("abort", () => void one.end("stopped"), { once: true });
      }),
  });
  lanes.push(lane);
  return { lane, started, going, look };
}

/** This PC's battery, as the web view tells it. */
class Battery extends EventTarget {
  charging = true;
  readonly asked = vi.fn(async () => this);
  constructor() {
    super();
    Object.defineProperty(navigator, "getBattery", { configurable: true, value: this.asked });
  }
  plug(charging: boolean): void {
    this.charging = charging;
    this.dispatchEvent(new Event("chargingchange"));
  }
}

beforeEach(() => {
  localStorage.clear();
  _resetLighterSwitch();
  __resetWorkGate();
  setLighterCopies(true);
});
afterEach(() => {
  for (const lane of lanes.splice(0)) lane.dispose();
  Reflect.deleteProperty(navigator, "getBattery");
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
    const battery = new Battery();
    const { lane, started, going, look } = rig();
    lane.feed(["a"]);
    lane.stir();
    await flush();
    expect(started).toEqual([]);
    expect(look, "no file is looked at for them either").not.toHaveBeenCalled();
    expect(battery.asked).not.toHaveBeenCalled();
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

  it.each(["whisper", "loudness"] as const)(
    "stops for a %s run that starts, which begins once the copy is gone",
    async (kind) => {
      const { lane, started, going } = rig(undefined, { atOnce: false });
      lane.feed(["a", "b"]);
      await flush();
      let release: (() => void) | null = null;
      void backgroundTurn(kind, new AbortController().signal).then((given) => (release = given));
      await flush();
      expect(going[0].signal.aborted).toBe(true);
      expect(release, "beside the copy").toBeNull();
      await going[0].end("stopped");
      expect(release).not.toBeNull();
      expect(started, "beside the run").toEqual(["a"]);
      release!();
      await flush();
      expect(started).toEqual(["a", "a"]);
    },
  );

  it("does not begin one whose turn has just come when something that goes first starts", async () => {
    const held: Array<() => void> = [];
    // The gate tells of a turn before whoever asked for it goes on: the app starts a command right then.
    const stop = subscribeBackgroundWork(() => {
      if (backgroundWorkActive() && held.length === 0) held.push(holdCopiesBack());
    });
    const { lane, started } = rig();
    lane.feed(["a"]);
    await flush();
    stop();
    expect([held.length, started]).toEqual([1, []]);
    held[0]();
    await flush();
    expect(started).toEqual(["a"]);
  });

  it("starts none on the battery, finishes the one it has begun, and goes on when the PC is plugged in", async () => {
    const battery = new Battery();
    battery.charging = false;
    const { lane, started, going } = rig();
    lane.feed(["a", "b", "c"]);
    await flush();
    expect(started).toEqual([]);
    battery.plug(true);
    await flush();
    expect(started).toEqual(["a"]);
    battery.plug(false);
    await flush();
    expect(going.map(({ signal }) => signal.aborted)).toEqual([false]);
    await going[0].end("made");
    lane.feed(["b", "c"]);
    lane.stir();
    await flush();
    expect(started).toEqual(["a"]);
    battery.plug(true);
    await flush();
    expect(started).toEqual(["a", "b"]);
  });

  it("makes the copy of a file again that was replaced where it lies: at the next news, or a few seconds later", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const files = new Map([["a", "the first"]]);
    const { lane, started, going, look } = rig(undefined, { files });
    lane.feed(["a", "small"]);
    await flush();
    await going[0].end("made");
    await going[0].end("not-needed");
    look.mockClear();

    files.set("a", "the second");
    now.mockReturnValue(1_800_000_003_000);
    lane.feed(["a", "small"]);
    await flush();
    expect(started).toEqual(["a", "small", "a"]);
    await going[0].end("made");
    files.set("a", "the third");
    lane.stir();
    await flush();
    expect(started).toEqual(["a", "small", "a", "a"]);
    await going[0].end("made");
    lane.stir();
    await flush();
    expect(started, "made again though nobody touched it").toHaveLength(4);
    expect(look, "a file that needs none").not.toHaveBeenCalledWith("small");
  });

  it("makes the copy again of a file that was replaced while it was made", async () => {
    const files = new Map([["a", "the first"]]);
    const { lane, started, going } = rig(undefined, { files });
    lane.feed(["a"]);
    await flush();
    files.set("a", "the second");
    await going[0].end("made");
    expect(started).toEqual(["a", "a"]);
    await going[0].end("made");
    expect(started).toHaveLength(2);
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
    const lane = new LighterLane({ make, needed: () => false, look: async () => "as it was" });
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

it("whatever happens in whatever order, one is made at a time, none beside what goes first, none begun on the battery or with the switch off, and in the end each file as it is then once", async () => {
  type Step =
    | { do: "feed"; order: string[] }
    | { do: "export" | "transcribe" | "switch" | "needed" | "plug"; on: boolean }
    | { do: "end"; outcome: LighterOutcome }
    | { do: "replace"; source: string }
    | { do: "stir" };
  const videos = ["a", "b", "c", "d"];
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.shuffledSubarray(videos, { minLength: 1 }).map((order): Step => ({ do: "feed", order })),
    fc
      .record({
        what: fc.constantFrom("export", "transcribe", "switch", "needed", "plug"),
        on: fc.boolean(),
      })
      .map(({ what, on }) => ({ do: what, on }) as Step),
    fc
      .constantFrom<LighterOutcome>("made", "there", "not-needed", "later", "failed")
      .map((outcome): Step => ({ do: "end", outcome })),
    fc.constantFrom(...videos).map((source): Step => ({ do: "replace", source })),
    fc.constant<Step>({ do: "stir" }),
  );
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 25 }), async (steps) => {
      _resetLighterSwitch();
      __resetWorkGate();
      setLighterCopies(true);
      const battery = new Battery();
      const files = new Map(videos.map((source) => [source, "0"]));
      let exporting = false;
      let on = true;
      let needed = false;
      let replaced = 0;
      let asked: AbortController | null = null;
      let transcribing: (() => void) | null = null;
      const { lane, started, going } = rig(() => needed, { files });
      /** What each video was when it was settled; one that needs none is settled whatever comes to lie there. */
      const done = new Map<string, string>();
      const settled = (source: string): boolean =>
        done.get(source) === "none" || done.get(source) === files.get(source);
      const check = (): void => {
        expect(going.length).toBeLessThanOrEqual(1);
        if (exporting || transcribing || !on) expect(going).toEqual([]);
      };
      const end = async (outcome: LighterOutcome): Promise<void> => {
        const [{ source, file }] = going;
        expect([file, "none"], "made again").not.toContain(done.get(source));
        if (outcome !== "later") done.set(source, outcome === "not-needed" ? "none" : file);
        await going[0].end(outcome);
      };
      const transcribe = (start: boolean): void => {
        if (start === (asked !== null)) return;
        if (!start) {
          asked!.abort();
          transcribing?.();
          asked = transcribing = null;
          return;
        }
        const one = (asked = new AbortController());
        void backgroundTurn("whisper", one.signal).then((given) => {
          if (one.signal.aborted) given?.();
          else transcribing = given;
        });
      };
      for (const s of steps) {
        const [before, plugged] = [started.length, battery.charging];
        if (s.do === "feed") lane.feed(s.order);
        else if (s.do === "stir") lane.stir();
        else if (s.do === "export") setExportsBusy((exporting = s.on));
        else if (s.do === "transcribe") transcribe(s.on);
        else if (s.do === "switch") setLighterCopies((on = s.on));
        else if (s.do === "plug") battery.plug(s.on);
        else if (s.do === "replace") files.set(s.source, String(++replaced));
        else if (s.do === "needed") {
          needed = s.on;
          if (needed) lane.stop();
          else lane.stir();
        } else if (s.do === "end" && going.length > 0) await end(s.outcome);
        await flush();
        check();
        if (!plugged && !battery.charging) expect(started, "on the battery").toHaveLength(before);
      }
      // Everything over: what is left gets done, each once.
      setExportsBusy((exporting = false));
      transcribe(false);
      setLighterCopies((on = true));
      needed = false;
      battery.plug(true);
      lane.feed(videos);
      lane.stir();
      await flush();
      while (going.length > 0) {
        check();
        await end("made");
      }
      expect(videos.filter((source) => !settled(source))).toEqual([]);
      lane.dispose();
    }),
    { numRuns: 100 },
  );
});

// Whether a seek in a file is cheap (seekIndex.ts), from what ffmpeg says it read. The probe's numbers below are the
// shipped ffprobe's on the test set's 80-minute OBS recording (1,227,671,055 bytes, 4,843.634 s), read on 15 Dec 2026
// with its index (2,191,283 bytes) and with the index ignored (487,994,623 bytes).
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import {
  __resetSeekIndex,
  bytesRead,
  gopMs,
  indexVerdict,
  keyframeTimes,
  PROBE_AT,
  PROBE_WINDOW_S,
  seekIndexOf,
  SMALL_FILE_BYTES,
} from "./seekIndex";

const OBS = { size: 1_227_671_055, duration: 4843.634 };
const AT = OBS.duration * PROBE_AT;
const WITH_INDEX = "[AVIOContext @ 000001744334f100] Statistics: 2191283 bytes read, 3 seeks";
const WITHOUT = "[AVIOContext @ 000001c7deea8500] Statistics: 487994623 bytes read, 2 seeks";
const PACKETS = [
  "1208.333000,K__",
  "1208.350000,___",
  "1212.500000,K__",
  "1216.667000,K__",
  "",
].join("\r\n");

afterEach(() => __resetSeekIndex());

describe("bytesRead: what the input read, as ffmpeg says it", () => {
  it("is the input's count, never an output's, whichever line comes first", () => {
    expect(bytesRead(WITH_INDEX)).toBe(2_191_283);
    expect(
      bytesRead(
        [
          "[AVIOContext @ 1] [verbose] Statistics: 7089 bytes written, 0 seeks, 1 writeouts",
          "[AVIOContext @ 2] [verbose] Statistics: 2191765574 bytes read, 4 seeks",
          "[AVIOContext @ 3] [verbose] Statistics: 147456 bytes written, 0 seeks, 1 writeouts",
        ].join("\n"),
      ),
    ).toBe(2_191_765_574);
    expect(bytesRead("nothing said")).toBeNull();
  });
});

describe("keyframeTimes and gopMs: the gap between keyframes the probe met", () => {
  it("reads the keyframes from ffprobe's packet lines and gives their median gap", () => {
    expect(keyframeTimes(PACKETS)).toEqual([1208.333, 1212.5, 1216.667]);
    expect(gopMs(keyframeTimes(PACKETS))).toBe(4167);
    expect(gopMs([5])).toBeUndefined();
    expect(gopMs([])).toBeUndefined();
  });

  it("is the median, so one long gap among regular ones does not move it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 20_000 }),
        fc.integer({ min: 3, max: 40 }),
        (gap, n) => {
          const keys = Array.from({ length: n }, (_, i) => (i * gap) / 1000);
          keys.push(keys[keys.length - 1] + 60);
          expect(Math.abs(gopMs(keys)! - gap)).toBeLessThanOrEqual(1);
        },
      ),
    );
  });
});

describe("indexVerdict: a seek that read the file up to where it landed found no index", () => {
  it("says present for the OBS file with its index, and missing with the index ignored", () => {
    const o = { ...OBS, at: AT, window: PROBE_WINDOW_S };
    expect(indexVerdict({ ...o, readBytes: 2_191_283 })).toBe("present");
    expect(indexVerdict({ ...o, readBytes: 487_994_623 })).toBe("missing");
  });

  it("never says missing for a probe that read little more than the stretch it asked for", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: SMALL_FILE_BYTES, max: 50e9 }),
        fc.double({ min: 30, max: 50_000, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (size, duration, extraShare) => {
          const at = duration * PROBE_AT;
          const asked = (size * Math.min(PROBE_WINDOW_S, duration - at)) / duration;
          const readBytes = asked + extraShare * 30 * 1024 * 1024;
          expect(indexVerdict({ readBytes, size, duration, at, window: PROBE_WINDOW_S })).toBe(
            "present",
          );
        },
      ),
    );
  });

  it("always says missing for a probe that read the file from its start up to its seek", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: SMALL_FILE_BYTES + 4, max: 50e9 }),
        fc.double({ min: 30, max: 50_000, noNaN: true }),
        (size, duration) => {
          const at = duration * PROBE_AT;
          const readBytes = (size * Math.min(at + PROBE_WINDOW_S, duration)) / duration;
          expect(indexVerdict({ readBytes, size, duration, at, window: PROBE_WINDOW_S })).toBe(
            "missing",
          );
        },
      ),
    );
  });

  it("reading more never turns a missing index into a present one", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: SMALL_FILE_BYTES, max: 50e9 }),
        fc.double({ min: 30, max: 50_000, noNaN: true }),
        fc.double({ min: 0, max: 50e9, noNaN: true }),
        fc.double({ min: 0, max: 50e9, noNaN: true }),
        (size, duration, a, b) => {
          const o = { size, duration, at: duration * PROBE_AT, window: PROBE_WINDOW_S };
          const [lo, hi] = a < b ? [a, b] : [b, a];
          if (indexVerdict({ ...o, readBytes: lo }) === "missing")
            expect(indexVerdict({ ...o, readBytes: hi })).toBe("missing");
        },
      ),
    );
  });
});

/** A context whose ffprobe answers the index probe with `stderr`, counting its runs. */
function probing(stderr: string, code = 0) {
  const store = new Map<string, string>();
  const runs: string[][] = [];
  const runner: CommandRunner = {
    run: vi.fn(async (_program: string, args: string[]) => {
      runs.push(args);
      return { code, stdout: PACKETS, stderr };
    }),
  };
  const ctx = {
    runner,
    store: {
      prepareArtifact: async (rel: string) => `C:/proj/internals/cache/${rel}`,
      exists: async (p: string) => store.has(p),
      readText: async (p: string) => store.get(p) ?? "",
      writeText: async (p: string, t: string) => void store.set(p, t),
    },
  } as unknown as ClientToolContext;
  return { ctx, runs, store };
}

describe("seekIndexOf: asked of the file once", () => {
  it("asks nothing of a small file: it is read from its start quickly enough", async () => {
    const { ctx, runs } = probing(WITHOUT);
    expect(await seekIndexOf(ctx, "C:/m/small.mkv", SMALL_FILE_BYTES - 1, 600)).toBeNull();
    expect(runs).toHaveLength(0);
  });

  it("asks a quarter of the way in, for ten seconds of packets, and keeps the answer with the keyframe gap", async () => {
    const { ctx, runs } = probing(WITHOUT);
    const a = await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration);
    expect(a).toEqual({ index: "missing", seek_mb: 488, gop_ms: 4167 });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toContain(`${AT.toFixed(3)}%+${PROBE_WINDOW_S}`);
    expect(runs[0].slice(-1)).toEqual(["C:/m/obs.mkv"]);
    // A second look, and two at once, ask nothing more.
    await Promise.all([
      seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration),
      seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration),
    ]);
    expect(runs).toHaveLength(1);
  });

  it("shares one probe between looks that ask at the same moment", async () => {
    const { ctx, runs } = probing(WITH_INDEX);
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration)),
    );
    expect(runs).toHaveLength(1);
    for (const a of all) expect(a?.index).toBe("present");
  });

  it("reads the answer it saved in the project, after the app started again", async () => {
    const { ctx, runs, store } = probing(WITHOUT);
    await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration);
    __resetSeekIndex();
    const again = probing(WITH_INDEX);
    for (const [k, v] of store) again.store.set(k, v);
    expect((await seekIndexOf(again.ctx, "C:/m/obs.mkv", OBS.size, OBS.duration))?.index).toBe(
      "missing",
    );
    expect(again.runs).toHaveLength(0);
    expect(runs).toHaveLength(1);
  });

  it("says nothing, and keeps nothing, when the probe fails or ffmpeg does not say what it read", async () => {
    for (const [stderr, code] of [
      [WITHOUT, 1],
      ["no statistics", 0],
    ] as const) {
      __resetSeekIndex();
      const { ctx, runs } = probing(stderr, code);
      expect(await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration)).toBeNull();
      expect(await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration)).toBeNull();
      expect(runs).toHaveLength(2);
    }
  });

  it("says nothing once Stop was pressed, and runs nothing", async () => {
    const { ctx, runs } = probing(WITHOUT);
    const stop = new AbortController();
    stop.abort();
    expect(
      await seekIndexOf({ ...ctx, signal: stop.signal }, "C:/m/obs.mkv", OBS.size, OBS.duration),
    ).toBeNull();
    expect(runs).toHaveLength(0);
  });

  it("is asked again of a file whose size changed (replaced in place)", async () => {
    const { ctx, runs } = probing(WITH_INDEX);
    await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size, OBS.duration);
    await seekIndexOf(ctx, "C:/m/obs.mkv", OBS.size + 1, OBS.duration);
    expect(runs).toHaveLength(2);
  });
});

/** A context whose index probe runs until `finish()`, or until the signal it was started with stops it, as the app's
 *  runner then ends the process: where a look's Stop reaches. */
function slowProbe(stderr: string) {
  const store = new Map<string, string>();
  const runs: Array<{ args: string[]; signal?: AbortSignal }> = [];
  let finish!: () => void;
  const finished = new Promise<"done">((r) => (finish = () => r("done")));
  const runner: CommandRunner = {
    run: vi.fn(async (_program: string, args: string[], signal?: AbortSignal) => {
      runs.push({ args, signal });
      const stopped = new Promise<"stopped">((r) => {
        if (signal?.aborted) r("stopped");
        signal?.addEventListener("abort", () => r("stopped"), { once: true });
      });
      return (await Promise.race([finished, stopped])) === "done"
        ? { code: 0, stdout: PACKETS, stderr }
        : { code: -1, stdout: "", stderr: "cancelled" };
    }),
  };
  const ctx = {
    runner,
    store: {
      prepareArtifact: async (rel: string) => `C:/proj/internals/cache/${rel}`,
      exists: async (p: string) => store.has(p),
      readText: async (p: string) => store.get(p) ?? "",
      writeText: async (p: string, t: string) => void store.set(p, t),
    },
  } as unknown as ClientToolContext;
  return { ctx, runs, finish };
}

/** Whether `p` has settled within a few ticks of the event loop: a wait that ends at once, or one still waiting. */
const settlesNow = (p: Promise<unknown>): Promise<boolean> =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 30))]);

describe("seekIndexOf: one probe for the looks that ask at once, each stopped on its own", () => {
  const FILE = "C:/m/obs.mkv";
  const ANSWER = { index: "missing", seek_mb: 488, gop_ms: 4167 };

  it("a look's Stop ends its own wait at once, and the probe goes on for the look still waiting", async () => {
    const { ctx, runs, finish } = slowProbe(WITHOUT);
    const stop = new AbortController();
    const waiting = seekIndexOf(ctx, FILE, OBS.size, OBS.duration);
    const stopped = seekIndexOf({ ...ctx, signal: stop.signal }, FILE, OBS.size, OBS.duration);
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    stop.abort();
    expect(await settlesNow(stopped)).toBe(true);
    expect(await stopped).toBeNull();
    expect(runs[0].signal?.aborted).toBe(false);
    finish();
    expect(await waiting).toEqual(ANSWER);
    expect(runs).toHaveLength(1);
  });

  it("the Stop of the look that started the probe never costs the look beside it its answer", async () => {
    const { ctx, runs, finish } = slowProbe(WITHOUT);
    const stop = new AbortController();
    const first = seekIndexOf({ ...ctx, signal: stop.signal }, FILE, OBS.size, OBS.duration);
    const beside = seekIndexOf(ctx, FILE, OBS.size, OBS.duration);
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    stop.abort();
    expect(await first).toBeNull();
    finish();
    expect(await beside).toEqual(ANSWER);
    expect(runs).toHaveLength(1);
  });

  it("stops the probe once every look waiting for it has stopped, and a look after that asks again", async () => {
    const { ctx, runs, finish } = slowProbe(WITHOUT);
    const a = new AbortController();
    const b = new AbortController();
    const one = seekIndexOf({ ...ctx, signal: a.signal }, FILE, OBS.size, OBS.duration);
    const two = seekIndexOf({ ...ctx, signal: b.signal }, FILE, OBS.size, OBS.duration);
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    a.abort();
    expect(runs[0].signal?.aborted).toBe(false); // the other look still waits for it
    b.abort();
    expect(await one).toBeNull();
    expect(await two).toBeNull();
    expect(runs[0].signal?.aborted).toBe(true); // no process left running for nobody
    finish();
    expect(await seekIndexOf(ctx, FILE, OBS.size, OBS.duration)).toEqual(ANSWER);
    expect(runs).toHaveLength(2);
  });
});

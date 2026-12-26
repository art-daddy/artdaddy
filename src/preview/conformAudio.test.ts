// art-daddy/backlog#146: a clip just placed could play silent in the preview for the rest of the session.
// The sound engine and the timeline's waveform conform the same window at the same moment, and each ran
// `ffmpeg -y` straight into the cached WAV: one read it while another was still writing it (0 bytes on
// CI's Ubuntu runner), or after a second run had emptied it and the first had finished on top (CI's
// Windows runner, run 46235291514: the whole length, its first 512 KiB zeros but for the two sizes), and
// the engine kept the window as "no audio". The rule: one ffmpeg run per file at a time, shared by every
// caller; a caller is handed the file only once it is whole; a file found unfinished or torn is made again.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./resolve", () => ({
  resolveSourceUrl: vi.fn(async (_store: unknown, path: string) => `mem:${path}`),
}));

import { ConformError, type WindowSound, conformWindow, openWindowSound } from "./conformAudio";
import { HANG_TIMEOUT_MS } from "../test/busyPc";
import {
  DATA_OFFSET,
  MemDisk,
  type Uneven,
  ffmpegLike,
  rf64Head,
  serveDisk,
  wavFile,
  wavSample,
} from "../test/conformDisk";
import { clearHasAudioCache, sourceHasAudio } from "../timeline/placement";
import type { ClientToolContext } from "../tools/context";
import { beginProjectClose } from "../tools/coordinator";
import { ProjectStoreAccess } from "../tools/store";
import type { WavReader } from "./wavChunks";

const SOURCE = "C:/footage/talk.mp4";
/** The window asked for below, 1 s to 1.5 s of the source, at 48 kHz. */
const FRAMES = 24_000;
const WHOLE = wavFile(FRAMES);

let projects = 0;
/** A project of its own, so no run of one test is shared with another. */
function project(opts?: Parameters<typeof ffmpegLike>[1]) {
  const disk = new MemDisk();
  disk.put(SOURCE, new Uint8Array(64));
  const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, disk);
  const ffmpeg = ffmpegLike(disk, opts);
  return {
    disk,
    store,
    ffmpeg,
    /** The cache folder the extract lives in. */
    folder: store.artifactPath("preview"),
    /** Ask for the window, and note what the file holds the moment the path is handed over: what a
     *  reader that opens it at once reads. */
    async conform() {
      const wav = (await conformWindow({ store, runner: ffmpeg }, SOURCE, 1, 1.5))?.wav ?? null;
      return { wav, bytes: wav ? disk.bytes(wav) : null };
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  clearHasAudioCache();
});

describe("the preview's sound file: one run per file, handed out whole (art-daddy/backlog#146)", () => {
  type Got = { wav: string | null; bytes: Uint8Array | null };
  type Setup = () => { p: ReturnType<typeof project>; asks: () => Promise<Got[]> };
  const twoAtOnce: Setup = () => {
    const p = project();
    return { p, asks: () => Promise.all([p.conform(), p.conform()]) };
  };
  const oneMidRun: Setup = () => {
    const p = project();
    return {
      p,
      asks: async () => {
        const first = p.conform();
        await p.ffmpeg.reached(1, "half");
        const second = await p.conform();
        return [await first, second];
      },
    };
  };
  const secondRunEmptiesIt: Setup = () => {
    // On the old code both ask before either run has opened the file, so both run; the second opens
    // (and empties) it once the first has written half of it.
    const p = project({
      before: async (n) => {
        if (n === 2) await p.ffmpeg.reached(1, "half");
      },
    });
    return { p, asks: () => Promise.all([p.conform(), p.conform()]) };
  };

  it.each<[string, Setup]>([
    ["the sound engine and the waveform ask at the same moment", twoAtOnce],
    ["one asks while the run the other started is still writing", oneMidRun],
    [
      "a second run would empty the file the first is writing (CI run 46235291514)",
      secondRunEmptiesIt,
    ],
  ])("%s: one ffmpeg run, and each gets the whole file", async (_case, setup) => {
    const { p, asks } = setup();
    const got = await asks();
    expect(p.ffmpeg.outputs).toHaveLength(1);
    for (const g of got) {
      expect(g.wav).toMatch(
        /\/internals\/cache\/preview\/audio_r4_[0-9a-f]{12}_1000_500_500\.wav$/,
      );
      expect(g.bytes).toEqual(WHOLE);
    }
    // Nothing else is left beside it: no temporary file.
    expect(p.disk.list(p.folder)).toEqual([got[0].wav!.split("/").pop()]);
  });

  /** What can be left on disk (an older version wrote in place), and how long the file is where that is
   *  not all it holds here. */
  const leftBehind: Array<[string, () => Uint8Array, number?]> = [
    ["empty: a run had only just opened it", () => new Uint8Array(0)],
    [
      "a header and half the sound, its sizes never written: a run that died",
      () => wavFile(FRAMES, false).slice(0, DATA_OFFSET + FRAMES * 2),
    ],
    [
      "its whole length with the start zeroed but for the sizes: torn by a second run",
      () => {
        const torn = WHOLE.slice();
        torn.fill(0, 0, DATA_OFFSET + FRAMES * 2);
        torn.set(WHOLE.slice(4, 8), 4);
        torn.set(WHOLE.slice(DATA_OFFSET - 4, DATA_OFFSET), DATA_OFFSET - 4);
        return torn;
      },
    ],
    [
      "past 4 GiB with its sizes never written: a run that died",
      () => wavFile(FRAMES, false),
      4.5 * 2 ** 30,
    ],
    ["past 4 GiB and shorter than its header says", () => rf64Head(5 * 2 ** 30), 4.5 * 2 ** 30],
  ];

  it.each(leftBehind)(
    "a file found %s is made again, never handed out",
    async (_case, bad, size) => {
      const p = project();
      const { wav } = await p.conform();
      p.disk.put(wav!, bad(), size);
      const again = await p.conform();
      expect(again.wav).toBe(wav);
      expect(again.bytes).toEqual(WHOLE);
      expect(p.ffmpeg.outputs).toHaveLength(2);
    },
  );

  it.each(["stat", "readHead"] as const)(
    "a file the platform will not say is whole (it refuses %s) is made again, never handed out",
    async (look) => {
      const p = project();
      const { wav } = await p.conform();
      p.disk.put(wav!, WHOLE.slice(0, DATA_OFFSET + FRAMES * 2));
      p.disk.refuses = (asked, path) => asked === look && path.endsWith(".wav");
      const again = await p.conform();
      expect(again.wav).toBe(wav);
      expect(again.bytes).toEqual(WHOLE);
    },
  );

  it("a whole file is reused with no second run, and so is one past 4 GiB, whose sizes ffmpeg writes in 64 bits", async () => {
    const p = project();
    const { wav } = await p.conform();
    expect((await p.conform()).bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(1);
    p.disk.put(wav!, rf64Head(4.5 * 2 ** 30), 4.5 * 2 ** 30);
    expect((await p.conform()).wav).toBe(wav);
    expect(p.ffmpeg.outputs).toHaveLength(1);
  });

  it("a run that fails is an error for every caller, not a window with no sound; it leaves nothing, and the next ask runs again", async () => {
    const p = project({ fails: (n) => n === 1 });
    const got = await Promise.allSettled([p.conform(), p.conform()]);
    expect(got.map((g) => g.status)).toEqual(["rejected", "rejected"]); // from the one run
    expect(p.ffmpeg.outputs).toHaveLength(1);
    expect(p.disk.list(p.folder)).toEqual([]);
    const next = await p.conform();
    expect(next.bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(2);
  });

  it("a rename the platform refuses is an error, not a window with no sound: it leaves nothing, and the next ask makes it again", async () => {
    const p = project();
    p.disk.failNextRename = true;
    await expect(p.conform()).rejects.toThrow(ConformError);
    expect(p.disk.list(p.folder)).toEqual([]);
    expect((await p.conform()).bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(2);
  });

  it("only a source with no sound track is a window with no sound", async () => {
    const p = project({ silent: true });
    expect((await p.conform()).wav).toBeNull();
    expect(p.ffmpeg.outputs).toHaveLength(1);
  });

  // Placing a clip asks whether its file has sound, and keeps the answer while the file's size stays the same.
  it.each<[string, boolean]>([
    ["had no sound and now has some: a failed run is an error", true],
    ["had sound and now has none: that is a window with no sound", false],
  ])("a file replaced by one of the same size, which %s", async (_case, has) => {
    const opts: Parameters<typeof ffmpegLike>[1] = { silent: has };
    const p = project(opts);
    const ctx = { store: p.store, runner: p.ffmpeg } as unknown as ClientToolContext;
    expect(await sourceHasAudio(ctx, SOURCE)).toBe(!has);
    p.disk.put(SOURCE, new Uint8Array(64).fill(1));
    Object.assign(opts, { silent: !has, fails: () => true });
    if (has) await expect(p.conform()).rejects.toThrow(ConformError);
    else expect((await p.conform()).wav).toBeNull();
  });

  it("a failed run is an error too when ffprobe cannot say whether the file has sound", async () => {
    const p = project({ fails: () => true });
    const { run } = p.ffmpeg;
    p.ffmpeg.run = async (program, args, signal) =>
      program === "ffprobe" ? { code: 1, stdout: "", stderr: "" } : run(program, args, signal);
    await expect(p.conform()).rejects.toThrow(ConformError);
  });
});

// The review of the fix above (art-daddy/backlog#146): a run that never ends must not hold its file for good.
describe("the preview's sound file: a run that hangs or outlives its project (art-daddy/backlog#146)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** What a promise has come to within `ms`: its value, its error, or "pending". */
  const within = <T>(p: Promise<T>, ms: number) =>
    Promise.race([
      p.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      ),
      new Promise<"pending">((r) => setTimeout(() => r("pending"), ms)),
    ]);

  it("a run left hanging when the project is closed: the reopened project makes the file afresh, the old caller is told, and the old run, finishing late, puts nothing in place", async () => {
    const disk = new MemDisk();
    disk.put(SOURCE, new Uint8Array(64));
    const dir = `C:/projects/p${++projects}`;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const hung = ffmpegLike(disk, { before: () => held });
    const first = conformWindow(
      { store: new ProjectStoreAccess(dir, disk), runner: hung },
      SOURCE,
      1,
      1.5,
    );
    // Checked below. The close can reject it before then, and vitest reports a rejection nobody heard.
    first.catch(() => undefined);
    await vi.waitFor(() => expect(hung.outputs).toHaveLength(1));

    // The person closes the project and opens it again; this time ffmpeg is healthy.
    await beginProjectClose(dir);
    const healthy = ffmpegLike(disk);
    const store = new ProjectStoreAccess(dir, disk);
    const again = await within(conformWindow({ store, runner: healthy }, SOURCE, 1, 1.5), 3_000);
    expect(again).toEqual({
      value: expect.objectContaining({
        wav: expect.stringMatching(/\/preview\/audio_r4_[0-9a-f]{12}_1000_500_500\.wav$/),
        exact: true,
      }),
    });
    const wav = (again as { value: WindowSound }).value.wav;
    expect(disk.bytes(wav)).toEqual(WHOLE);
    expect(healthy.outputs).toHaveLength(1);
    expect(await within(first, 3_000)).toEqual({ error: expect.any(ConformError) });

    // The old run ends after all, as a run that ignores being stopped does: its file is not renamed in.
    release();
    await hung.reached(1, "done");
    await vi.waitFor(() => expect(disk.list(store.artifactPath("preview"))).toHaveLength(1));
    expect(disk.renames.map(([from]) => from)).not.toContain(hung.outputs[0]);
    expect(disk.bytes(wav)).toEqual(WHOLE);
  });

  it("a run that writes nothing is given up after a minute: every caller is told, and the next ask runs afresh", async () => {
    vi.useFakeTimers();
    const disk = new MemDisk();
    disk.put(SOURCE, new Uint8Array(64));
    const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, disk);
    const hung = ffmpegLike(disk, { before: () => new Promise<void>(() => undefined) });
    const told: string[] = [];
    for (let i = 0; i < 2; i++)
      conformWindow({ store, runner: hung }, SOURCE, 1, 1.5).then(
        () => told.push("resolved"),
        (e: unknown) => told.push(e instanceof ConformError ? "failed" : String(e)),
      );
    await vi.advanceTimersByTimeAsync(0);
    expect(hung.outputs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(told).toEqual([]); // a minute is the least a run is given
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(told).toEqual(["failed", "failed"]);
    vi.useRealTimers();
    const healthy = ffmpegLike(disk);
    const wav = await conformWindow({ store, runner: healthy }, SOURCE, 1, 1.5);
    expect(disk.bytes(wav!.wav)).toEqual(WHOLE);
    expect(healthy.outputs).toHaveLength(1);
  });

  // The second review: a fixed cap of a minute plus half the window cut off healthy long runs (a
  // 10-minute window extracted at about real time needs 600 s; its cap was 360 s). A run is now taken
  // for stuck only when its file stops growing.
  it("a slow run that keeps writing is never cut off: a 10-minute window at about real time, past the old 360 s cap, puts its file in place", async () => {
    vi.useFakeTimers();
    const disk = new MemDisk();
    disk.put(SOURCE, new Uint8Array(64));
    const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, disk);
    const slow = ffmpegLike(disk, { pace: { pieces: 60, everyMs: 10_000, frames: 4_800 } });
    const told: string[] = [];
    conformWindow({ store, runner: slow }, SOURCE, 1, 601).then(
      (got) => told.push(`made ${got?.wav}`),
      (e: unknown) => told.push(`failed: ${String(e)}`),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(told).toEqual([]); // still writing, past the old cap: not given up
    await vi.advanceTimersByTimeAsync(300_000);
    expect(told).toEqual([
      expect.stringMatching(/^made .*\/preview\/audio_r4_[0-9a-f]{12}_1000_600000_600000\.wav$/),
    ]);
    expect(disk.bytes(told[0].slice("made ".length))).toEqual(wavFile(4_800));
    expect(slow.signals[0]?.aborted).toBe(false);
  });

  it("a run that stops writing is stopped a minute later, long before any cap: every caller is told, and the next ask runs afresh", async () => {
    vi.useFakeTimers();
    const disk = new MemDisk();
    disk.put(SOURCE, new Uint8Array(64));
    const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, disk);
    // A 10-minute window whose run writes for 30 s, then writes no more.
    const stuck = ffmpegLike(disk, {
      pace: { pieces: 60, everyMs: 10_000, frames: 4_800, stopsAfter: 3 },
    });
    const told: string[] = [];
    for (let i = 0; i < 2; i++)
      conformWindow({ store, runner: stuck }, SOURCE, 1, 601).then(
        () => told.push("resolved"),
        (e: unknown) => told.push(e instanceof ConformError ? "failed" : String(e)),
      );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(80_000);
    expect(told).toEqual([]); // quiet for under a minute so far
    await vi.advanceTimersByTimeAsync(20_000);
    expect(told).toEqual(["failed", "failed"]);
    expect(stuck.signals[0]?.aborted).toBe(true);
    vi.useRealTimers();
    const healthy = ffmpegLike(disk);
    const wav = await conformWindow({ store, runner: healthy }, SOURCE, 1, 1.5);
    expect(disk.bytes(wav!.wav)).toEqual(WHOLE);
    expect(healthy.outputs).toHaveLength(1);
  });
});

describe("openWindowSound: the readers' one way to a clip's sound (art-daddy/backlog#146)", () => {
  it("a file gone by the time it is read is made again, and the whole sound is read", async () => {
    const p = project();
    let gone = false;
    vi.stubGlobal(
      "fetch",
      serveDisk(p.disk, (path) => {
        if (!gone && path.endsWith(".wav")) {
          gone = true;
          p.disk.files.delete(path);
        }
      }),
    );
    const got = await openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5);
    expect(p.ffmpeg.outputs).toHaveLength(2);
    const reader = got?.kind === "chunks" ? got.reader : null;
    expect(reader?.frames).toBe(FRAMES);
    const samples = await reader!.read(0);
    expect([samples[2 * 20_000], samples[2 * 20_000 + 1]]).toEqual([
      wavSample(20_000, 0),
      wavSample(20_000, 1),
    ]);
  });

  it("a read that keeps failing is thrown, not answered as a window with no sound", async () => {
    const p = project();
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 500, headers: { get: () => null } }));
    await expect(
      openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5),
    ).rejects.toThrow();
  });

  it("a span with no sound in it is null, from one run", async () => {
    const p = project({ silent: true });
    expect(await openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5)).toBeNull();
    expect(p.ffmpeg.outputs).toHaveLength(1);
  });
});

// art-daddy/backlog#289: a trim, a split or an undo gives a clip a new window of its source, and each new
// window was extracted afresh although the extract of the window it came from already held its sound: on a
// 3-hour video, 2 GB written for every trim. The rule: a window inside one already
// extracted from the same source file, whole on disk or being made, gives no new ffmpeg run, and what is
// read for it is, sample for sample, what an extract of its own would hold. Where the two may differ (after a
// gap or an overlap in the sound, across a change of its format, or on a clock too coarse), it gets its own.
describe("a window inside one already extracted is read from it, with no new run (art-daddy/backlog#289)", () => {
  const RATE = 48_000;
  /** The source's sound: 8 s of the ramp. */
  const LENGTH = 8 * RATE;

  /** A project over an 8-second source, whose extracts are read by range as on desktop. */
  function source(opts: Parameters<typeof ffmpegLike>[1] = {}) {
    const p = project({ sourceFrames: LENGTH, ...opts });
    vi.stubGlobal("fetch", serveDisk(p.disk));
    return {
      ...p,
      /** What a reader of the window [inSec, outSec) of the source is given: the sound engine and the
       *  waveform both read through this. */
      open: async (inSec: number, outSec: number): Promise<WavReader> => {
        const got = await openWindowSound(
          { store: p.store, runner: p.ffmpeg },
          SOURCE,
          inSec,
          outSec,
        );
        if (got?.kind !== "chunks") throw new Error(`not read by range: ${got?.kind}`);
        return got.reader;
      },
      /** What a project that extracted nothing before is given for it. */
      alone: async (inSec: number, outSec: number): Promise<WavReader> => {
        const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, p.disk);
        const { gap, change, coarse } = opts;
        const runner = ffmpegLike(p.disk, { sourceFrames: LENGTH, gap, change, coarse });
        const got = await openWindowSound({ store, runner }, SOURCE, inSec, outSec);
        if (got?.kind !== "chunks") throw new Error(`not read by range: ${got?.kind}`);
        return got.reader;
      },
      /** The extracts in the cache folder, by name: a run's temporary file is not one. */
      extracts: () => p.disk.list(p.folder).filter((name) => !name.includes(".tmp-")),
      /** The bytes of each extract, shortest first. */
      sizes: () =>
        p.disk
          .list(p.folder)
          .filter((name) => !name.includes(".tmp-"))
          .map((name) => p.disk.bytes(`${p.folder}/${name}`)!.length)
          .sort((a, b) => a - b),
    };
  }

  /** The first frame of the reader's sound that is not the source's from frame `first` on (either
   *  channel), or null when every frame is. */
  async function firstWrong(reader: WavReader, first: number): Promise<number | null> {
    for (let k = 0; k < reader.chunks; k++) {
      const samples = await reader.read(k);
      for (let i = 0; i < samples.length; i++) {
        const f = k * reader.chunkFrames + (i >> 1);
        if (samples[i] !== wavSample(first + f, i & 1)) return f;
      }
    }
    return null;
  }

  /** The first frame at which two readers' sound differs (either channel, or one ends), or null when they
   *  read the same sound. */
  async function firstDifference(a: WavReader, b: WavReader): Promise<number | null> {
    for (let k = 0; k < Math.max(a.chunks, b.chunks); k++) {
      const [x, y] = [await a.read(k), await b.read(k)];
      for (let i = 0; i < Math.max(x.length, y.length); i++)
        if (x[i] !== y[i]) return k * a.chunkFrames + (i >> 1);
    }
    return null;
  }

  /** The bytes of an extract of `seconds` of sound. */
  const extractOf = (seconds: number) => DATA_OFFSET + seconds * RATE * 4;

  it.each<[string, Uneven]>([
    ["with a gap of 80 ms in its sound", { gap: { at: RATE, frames: 3_840 } }],
    ["with an overlap of 80 ms in its sound", { gap: { at: RATE, frames: -3_840 } }],
    ["whose sound changes its sample rate", { change: RATE }],
    ["whose clock counts whole milliseconds", { coarse: true }],
  ])(
    "a source %s: whatever was extracted before, and whatever is asked for at the same moment, a window reads what an extract of its own holds",
    async (_case, uneven) => {
      // The clip is placed on the source's first 2 s, then trimmed, one or two windows asked for at a time.
      // The sound breaks at 1 s: cuts lie on it, close by on both sides, and well away.
      const cuts = [0, 0.35, 0.7, 0.95, 1, 1.05, 1.1, 1.6, 2];
      const trim = fc.subarray(cuts, { minLength: 2, maxLength: 2 });
      const atOnce = fc.array(trim, { minLength: 1, maxLength: 2 });
      const steps = fc.array(atOnce, { minLength: 3, maxLength: 5 });
      await fc.assert(
        fc.asyncProperty(trim, steps, async (first, then) => {
          const s = source(uneven);
          const asked = [[[0, 2], first], ...then];
          for (const trims of asked) {
            const read = await Promise.all(trims.map(([from, to]) => s.open(from, to)));
            for (const [i, [from, to]] of trims.entries()) {
              const wrong = await firstDifference(read[i], await s.alone(from, to));
              expect(wrong, `${from} to ${to} s of ${JSON.stringify(asked)}`).toBeNull();
            }
          }
        }),
        { seed: 289, numRuns: 5, endOnFailure: true },
      );
    },
    HANG_TIMEOUT_MS,
  );

  it("a source with a gap of 80 ms at 2 s: a trim that starts before the gap, and its undo, run nothing new; one that starts after it is extracted on its own, once, and plays at its own time", async () => {
    const s = source({ gap: { at: 2 * RATE, frames: 3_840 } });
    await s.open(0, 8);
    const across = await s.open(1, 5);
    await s.open(0, 8);
    expect(s.ffmpeg.outputs).toHaveLength(1);
    expect(await firstDifference(across, await s.alone(1, 5))).toBeNull();
    const after = await s.open(4, 6);
    await s.open(4, 6);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(await firstWrong(after, 4 * RATE)).toBeNull();
  });

  it("a source whose sound changes its sample rate is extracted in two runs: the second failing is an error that leaves nothing behind, and the next ask gets every sample at its own time, on both sides of the change", async () => {
    const s = source({ change: 2 * RATE, fails: (n) => n === 2 });
    await expect(s.open(0, 8)).rejects.toThrow(ConformError);
    expect(s.disk.list(s.folder)).toEqual([]);
    const placed = await s.open(0, 8);
    expect(placed.frames).toBe(LENGTH);
    expect(await firstWrong(placed, 0)).toBeNull();
    expect(s.disk.list(s.folder)).toEqual(s.extracts());
  });

  it("a source whose clock counts whole milliseconds: a trim that starts later does not wait for the long run being made, which cannot serve it", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = source({ coarse: true, before: (n) => (n === 1 ? held : Promise.resolve()) });
    const placed = s.open(0, 8);
    await vi.waitFor(() => expect(s.ffmpeg.outputs).toHaveLength(1));
    const trimmed = await Promise.race([
      s.open(2, 5),
      new Promise<null>((r) => setTimeout(() => r(null), 3_000)),
    ]);
    release();
    await placed;
    expect(trimmed?.frames).toBe(3 * RATE);
  });

  it("a trim inside the window, then its undo: one run in all, and each reads its own part of the source's sound", async () => {
    const s = source();
    const placed = await s.open(0, 8);
    const trimmed = await s.open(2, 5); // trimmed in to 2 s and out to 5 s
    const undone = await s.open(0, 8);
    expect(s.ffmpeg.outputs).toHaveLength(1);
    expect(s.sizes()).toEqual([extractOf(8)]);
    expect(placed.frames).toBe(LENGTH);
    expect(trimmed.frames).toBe(3 * RATE);
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
    expect(undone.frames).toBe(LENGTH);
    expect(await firstWrong(undone, 0)).toBeNull();
  });

  it("a split at a frame of a 30 fps timeline: both halves read at once from the one extract, meeting at the cut with no frame lost or played twice", async () => {
    const s = source();
    await s.open(0, 8);
    const cut = 104 / 30; // 3.4666... s
    const [left, right] = await Promise.all([s.open(0, cut), s.open(cut, 8)]);
    expect(s.ffmpeg.outputs).toHaveLength(1);
    expect(s.extracts()).toHaveLength(1);
    expect(left.frames + right.frames).toBe(LENGTH);
    expect(await firstWrong(left, 0)).toBeNull();
    expect(await firstWrong(right, left.frames)).toBeNull();
  });

  it("a trim while the extract it lies in is still being made waits for that run, and starts none", async () => {
    const s = source();
    const placed = s.open(0, 8);
    await s.ffmpeg.reached(1, "half");
    const trimmed = await s.open(2, 5);
    await placed;
    expect(s.ffmpeg.outputs).toHaveLength(1);
    expect(s.sizes()).toEqual([extractOf(8)]);
    expect(trimmed.frames).toBe(3 * RATE);
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
  });

  // The longer run may fail on a stretch of the source the trim never reaches, or for being as long as it is.
  // Its failure is its own window's: the trim waiting on it extracts its own at once.
  it("that run failing half way is an error for its own window only: the trim waiting on it extracts its own window at once, never a window with no sound", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const s = source({
      before: (n) => (n === 1 ? held : Promise.resolve()),
      fails: (n) => n === 1,
    });
    const placed = s.open(0, 8);
    await vi.waitFor(() => expect(s.ffmpeg.outputs).toHaveLength(1));
    const trimmed = s.open(2, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.ffmpeg.outputs).toHaveLength(1); // the trim waits on the run being made, starting none
    release();
    const got = await Promise.allSettled([placed, trimmed]);
    expect(got.map((g) => g.status)).toEqual(["rejected", "fulfilled"]);
    expect((got[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConformError);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(s.sizes()).toEqual([extractOf(3)]);
    const reader = (got[1] as PromiseFulfilledResult<WavReader>).value;
    expect(reader.frames).toBe(3 * RATE);
    expect(await firstWrong(reader, 2 * RATE)).toBeNull();
  });

  it("a trim out past every extract makes the new window's only; windows inside either then run nothing", async () => {
    const s = source();
    await s.open(1, 3);
    await s.open(2, 6); // trimmed out to 6 s, past the 3 s the first holds
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(s.sizes()).toEqual([extractOf(2), extractOf(4)]);
    const early = await s.open(1.5, 2.5);
    const late = await s.open(4, 5.5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(s.sizes()).toEqual([extractOf(2), extractOf(4)]);
    expect(await firstWrong(early, 1.5 * RATE)).toBeNull();
    expect(await firstWrong(late, 4 * RATE)).toBeNull();
  });

  it("a video whose sound ends before its picture: a trim inside a window that runs past the sound's end reads only the sound there is, and a trim past it none, with no new run", async () => {
    const s = source(); // its sound ends at 8 s
    await s.open(6, 10);
    expect(s.sizes()).toEqual([extractOf(2)]);
    const tail = await s.open(7, 9);
    expect(tail.frames).toBe(RATE);
    expect(await firstWrong(tail, 7 * RATE)).toBeNull();
    expect(
      await openWindowSound({ store: s.store, runner: s.ffmpeg }, SOURCE, 8.5, 9.5),
    ).toBeNull();
    expect(s.ffmpeg.outputs).toHaveLength(1);
  });

  it("a file replaced at the same path, of the same size, is extracted afresh: the sound of the file it replaced is never read for it", async () => {
    const s = source();
    await s.open(0, 8);
    const [old] = s.extracts();
    s.disk.put(SOURCE, new Uint8Array(64)); // the person saved a new take over it
    // What the old file's extract holds is not the new file's sound.
    s.disk.put(`${s.folder}/${old}`, wavFile(LENGTH, true, 12_345));
    const placed = await s.open(0, 8);
    const trimmed = await s.open(2, 5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(await firstWrong(placed, 0)).toBeNull();
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
  });

  // Restored from a backup, or copied by a tool that keeps the write time, a file can come back with the
  // size and the write time of the one it replaces; its bytes at one end or the other differ.
  it("a file replaced at the same path with the same size and the same write time: a trim is not read from the old file's extract", async () => {
    const s = source();
    await s.open(0, 8);
    const [old] = s.extracts();
    const was = s.disk.files.get(SOURCE)!;
    s.disk.files.set(SOURCE, {
      bytes: new Uint8Array(was.bytes.length).fill(7),
      mtimeMs: was.mtimeMs,
    });
    expect(await s.store.fileStamp(SOURCE)).toEqual({
      size: was.bytes.length,
      mtimeMs: was.mtimeMs,
    });
    // What the old file's extract holds is not the new file's sound.
    s.disk.put(`${s.folder}/${old}`, wavFile(LENGTH, true, 12_345));
    const trimmed = await s.open(2, 5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
  });

  // The middle of a file is not read to name its extracts: the file system's record of it is.
  it("a file changed only in its middle, at the same size and write time: a trim is not read from the old file's extract", async () => {
    const s = source();
    s.disk.put(SOURCE, new Uint8Array(3 * 64 * 1024));
    await s.open(0, 8);
    const [old] = s.extracts();
    const was = s.disk.files.get(SOURCE)!;
    const bytes = was.bytes.slice();
    bytes[bytes.length >> 1] = 7;
    s.disk.files.set(SOURCE, { bytes, mtimeMs: was.mtimeMs });
    // What the old file's extract holds is not the new file's sound.
    s.disk.put(`${s.folder}/${old}`, wavFile(LENGTH, true, 12_345));
    const trimmed = await s.open(2, 5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
  });

  it("where the platform has no record of the source, a change in its middle could go unseen, so only a window's own extract is read", async () => {
    const s = source();
    s.disk.refuses = (look) => look === "fileRecord";
    const [placed, inside] = await Promise.all([s.open(0, 8), s.open(2, 5)]);
    await s.open(0, 8);
    await s.open(2, 5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(await firstWrong(placed, 0)).toBeNull();
    expect(await firstWrong(inside, 2 * RATE)).toBeNull();
  });

  it("an extract a run died in is never read for a window inside it: that window is extracted on its own", async () => {
    const s = source();
    await s.open(0, 8);
    const [name] = s.extracts();
    // As a run that died leaves its file: the header and half the sound, its sizes never written.
    s.disk.put(`${s.folder}/${name}`, wavFile(LENGTH, false).slice(0, DATA_OFFSET + LENGTH * 2));
    const trimmed = await s.open(2, 5);
    expect(s.ffmpeg.outputs).toHaveLength(2);
    expect(trimmed.frames).toBe(3 * RATE);
    expect(await firstWrong(trimmed, 2 * RATE)).toBeNull();
  });

  it("where the file server will not serve ranges, a window inside a longer extract gets an extract of its own, read whole as before", async () => {
    const s = source();
    vi.stubGlobal("fetch", async (url: string) => {
      const file = s.disk.bytes(url.replace(/^mem:/, ""));
      return {
        ok: file !== null,
        status: file ? 200 : 404,
        headers: { get: () => null },
        body: { cancel: async () => undefined },
        arrayBuffer: async () => file!.slice().buffer,
      } as unknown as Response;
    });
    const deps = { store: s.store, runner: s.ffmpeg };
    expect((await openWindowSound(deps, SOURCE, 0, 8))?.kind).toBe("whole");
    const got = await openWindowSound(deps, SOURCE, 2, 5);
    expect(got?.kind).toBe("whole");
    const bytes = new Uint8Array((got as { bytes: ArrayBuffer }).bytes);
    const want = wavFile(3 * RATE, true, 2 * RATE);
    expect(bytes.length).toBe(want.length);
    expect(bytes.findIndex((b, i) => b !== want[i])).toBe(-1);
    expect(s.ffmpeg.outputs).toHaveLength(2);
  });
});

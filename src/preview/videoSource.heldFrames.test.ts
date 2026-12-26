// Every paused position of a clip shows its own picture, and playback keeps up, whatever number of
// pictures the web view's decoder keeps back (art-daddy/backlog#119). The decoder is a stand-in that
// puts pictures in order as real ones do and keeps as many as it is told: a file's own depth, a
// level's 16, a few more for its threads. The files are made up, so that every shape of group can be
// walked picture by picture.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WORKER_WAITS } from "./firstPicture";
import { MOST_KEPT } from "./heldFrames";
import { VideoSource } from "./videoSource";

const FPS = 30;
const LASTS = 1000; // timescale units a picture is shown for (the timescale is 30,000)

/** One stored picture: the place it is shown at, and whether it is a keyframe. */
interface Stored {
  at: number;
  key: boolean;
}

/** I P P P: stored as shown, a keyframe every 30. */
const inOrder: Stored[] = Array.from({ length: 90 }, (_, at) => ({ at, key: at % 30 === 0 }));
/** Every picture a keyframe. */
const allKeys: Stored[] = Array.from({ length: 60 }, (_, at) => ({ at, key: true }));
/** Groups of `size` that start with a keyframe: every `step` pictures a P-frame, then the B-frames
 *  shown before it, `bs` places back. */
const groups = (count: number, size: number, step: number, bs: number[]): Stored[] =>
  Array.from({ length: count }, (_, g) => {
    const out: Stored[] = [{ at: g * size, key: true }];
    for (let p = step; p < size; p += step)
      for (const back of [0, ...bs]) out.push({ at: g * size + p - back, key: false });
    return out;
  }).flat();
/** I P b b P b b. */
const twoB = groups(3, 31, 3, [2, 1]);
/** x264's usual: three B-frames, the middle one first (the others refer to it). */
const pyramid = groups(3, 29, 4, [2, 3, 1]);
/** Open groups: the pictures stored right after a keyframe are shown before it. */
const openGroups: Stored[] = groups(1, 81, 4, [2, 3, 1]).map(({ at }) => ({
  at,
  key: at % 20 === 0,
}));
/** One keyframe for 20 seconds, as a screen recording has. */
const oneGroup: Stored[] = Array.from({ length: 600 }, (_, at) => ({ at, key: at === 0 }));
const SHAPES = { inOrder, allKeys, twoB, pyramid, openGroups, oneGroup };
type Shape = keyof typeof SHAPES;
const allShapes = Object.keys(SHAPES) as Shape[];
/** Those short enough to be walked picture by picture. */
const shapes = allShapes.filter((shape) => shape !== "oneGroup");

/** How the stand-in behaves: how many it keeps back, the pumps it takes over one picture (0: all at
 *  once), whether it says what it has not started on (Chrome does, WebKit does not), whether a
 *  keyframe pushes out everything before it (H.264's usual keyframe; not the one of an open group),
 *  and whether it has begun at all. */
const USUAL = { keeps: 0, pumpsEach: 0, countsQueue: true, keyPushes: true, begun: true };
const decoder = { ...USUAL };

/** What the source asked to read, while a test answers by hand: one 1 MB read after another. And how often it `asked`,
 *  whether the file is `refused`, and where it ends when it was cut short. */
const READABLE = { byHand: false, refused: false, upTo: Infinity };
const reads = { ...READABLE, waiting: [] as Array<() => void>, asked: 0 };
const ZEROS = new Uint8Array(1 << 20);

let open = 0;
let mostOpen = 0;
const live = new Set<FakeDecoder>();

/** A picture has one owner, which closes it once: a second close is as wrong as none. */
function frame(timestamp: number) {
  let closed = false;
  mostOpen = Math.max(mostOpen, ++open);
  return {
    timestamp,
    close: () => {
      if (closed) throw new Error(`the picture at ${timestamp} was closed twice`);
      open--;
      closed = true;
    },
  };
}

class FakeDecoder {
  state = "unconfigured";
  private queue: Array<{ type: string; timestamp: number }> = [];
  private inside: number[] = [];
  private work = 0;
  constructor(private readonly on: { output: (picture: unknown) => void; error: () => void }) {}
  get decodeQueueSize(): number {
    const inHand = decoder.begun ? 1 : 0;
    return decoder.countsQueue ? Math.max(0, this.queue.length - inHand) : 0;
  }
  configure(): void {
    this.state = "configured";
    live.add(this);
  }
  decode(chunk: { type: string; timestamp: number }): void {
    this.queue.push(chunk);
  }
  tick(): void {
    if (!decoder.begun) return;
    this.work += decoder.pumpsEach ? 1 / decoder.pumpsEach : this.queue.length;
    for (; this.work >= 1 && this.queue.length; this.work--) this.take();
    if (!this.queue.length) this.work = 0;
  }
  /** Decode `count` pictures of what waits, and no more. */
  decodeSome(count: number): void {
    for (; count > 0 && this.queue.length; count--) this.take();
  }
  /** Give a picture out that is on nobody's list. */
  output(timestamp: number): void {
    this.on.output(frame(timestamp));
  }
  fail(): void {
    this.on.error();
  }
  private take(): void {
    const { type, timestamp } = this.queue.shift()!;
    if (type === "key" && decoder.keyPushes) this.give(0);
    this.inside.push(timestamp);
    this.give(decoder.keeps);
  }
  private give(keep: number): void {
    this.inside.sort((a, b) => a - b);
    while (this.inside.length > keep) this.on.output(frame(this.inside.shift()!));
  }
  async flush(): Promise<void> {
    while (this.queue.length) this.take();
    this.give(0);
  }
  close(): void {
    this.state = "closed";
    live.delete(this);
  }
}

beforeEach(() => {
  Object.assign(decoder, USUAL);
  Object.assign(reads, READABLE, { waiting: [], asked: 0 });
  open = 0;
  mostOpen = 0;
  live.clear();
  vi.stubGlobal("VideoDecoder", FakeDecoder);
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(init: object) {
        Object.assign(this, init);
      }
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A source over a made-up file: `size` bytes a picture, back to back, everything shown two pictures
 *  late, as a muxer writes a file with B-frames. */
function clip(shape: Shape, size = 100, onFailure?: (reason: string) => void): VideoSource {
  const stored = SHAPES[shape];
  decoder.keyPushes = shape !== "openGroups";
  const samples = stored.map(({ at, key }, i) => ({
    cts: (at + 2) * LASTS,
    duration: LASTS,
    isSync: key,
    offset: i * size,
    size,
  }));
  const proto = VideoSource.prototype as unknown as {
    load: () => Promise<void>;
    readRange: (from: number, to: number) => Promise<unknown>;
  };
  vi.spyOn(proto, "load").mockResolvedValue();
  vi.spyOn(proto, "readRange").mockImplementation(async (from, to) => {
    reads.asked++;
    if (reads.byHand) await new Promise<void>((answer) => reads.waiting.push(answer));
    if (reads.refused) throw new Error("the drive is gone");
    const bytes = ZEROS.subarray(0, Math.max(0, Math.min(to + 1, reads.upTo) - from));
    return { bytes, start: from, total: samples.length * size };
  });
  return Object.assign(new VideoSource("asset://clip.mp4", onFailure), {
    samples,
    config: { codec: "avc1.640028" },
    timescale: FPS * LASTS,
    startCts: 2 * LASTS,
    end: stored.length / FPS,
  });
}

/** The middle of picture `at`, in seconds of the file. */
const during = (at: number): number => (at + 0.5) / FPS;
/** What the decoder calls picture `at`. */
const stamp = (at: number): number => Math.round(((at + 2) * 1e6) / FPS);

/** Let the reads that were answered reach the decoder. */
async function settled(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

/** One turn of the draw loop with the playhead on picture `at`: pump, let the read and the decoder
 *  work. Answers the picture there is to draw, by the place it belongs to (null: none yet). */
async function turn(source: VideoSource, at: number): Promise<number | null> {
  source.pump(during(at));
  await settled();
  for (const running of [...live]) running.tick();
  const shown = source.nearestFrame(during(at));
  return shown ? Math.round((shown.timestamp * FPS) / 1e6) - 2 : null;
}

/** Rest on `at` until its own picture is there, for at most `turns` (16 ms each): two seconds, of
 *  which a decoder that keeps 5 or fewer needs none and one that keeps 16 needs one, once a file. */
async function rest(source: VideoSource, at: number, turns = 125): Promise<boolean> {
  for (let i = 0; i < turns; i++) if ((await turn(source, at)) === at) return true;
  return false;
}

describe("a paused playhead shows the picture it is on", () => {
  // 0, 2: what these files need. 4, 5, 9, 13, 16: what a level allows a decoder that is not told.
  // 18, 24: the same with a few pictures more in the decoder's threads.
  it.each(
    shapes.flatMap((shape) => [0, 2, 4, 5, 9, 13, 16, 18, 24].map((n) => [shape, n] as const)),
  )(
    "at every picture of %s, one after another, from a decoder that keeps %i back",
    async (shape, n) => {
      decoder.keeps = n;
      const source = clip(shape);
      const missed: number[] = [];
      for (let at = 0; at < SHAPES[shape].length; at++)
        if (!(await rest(source, at))) missed.push(at);
      expect(missed).toEqual([]);
      // A step forward goes on with the run there is: it does not decode the group again.
      expect(source.decoderStarts).toBe(1);
      // An open picture is memory (12 MB at 4K). A keyframe or the end can push out all it kept.
      expect(mostOpen).toBeLessThanOrEqual(n + 6);
    },
  );

  it("wherever it jumps to, in any order, however long it stays there", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...shapes),
        fc.nat(24),
        fc.boolean(),
        fc.array(fc.tuple(fc.nat(1000), fc.nat(80)), { minLength: 1, maxLength: 8 }),
        async (shape, n, countsQueue, jumps) => {
          Object.assign(decoder, { keeps: n, countsQueue });
          open = 0;
          const source = clip(shape);
          for (const [jump, stay] of jumps) {
            const at = jump % SHAPES[shape].length;
            expect(await rest(source, at), `${shape}, ${n} kept back, at ${at}`).toBe(true);
            for (let i = 0; i < stay; i++) await turn(source, at);
          }
          source.close();
          expect(open, "pictures left open after the clip closed").toBe(0);
        },
      ),
      {
        numRuns: 100,
        // Over a keyframe that pushed out the picture before it, at once and after a rest: little is inside then.
        examples: [
          [
            "pyramid",
            21,
            false,
            [
              [24, 0],
              [29, 0],
            ],
          ],
          [
            "pyramid",
            16,
            true,
            [
              [25, 60],
              [29, 0],
            ],
          ],
        ],
      },
    );
  });

  // A slow PC: 100 ms and more for one picture. Nothing coming out for a while is then no sign that
  // the decoder wants more, and what it is fed must not make it start over.
  it.each(
    shapes.flatMap((shape) =>
      [7, 12].flatMap((pumps) => [true, false].map((counts) => [shape, pumps, counts] as const)),
    ),
  )(
    "at every picture of %s, when one takes %i pumps to decode (it says what waits: %s)",
    async (shape, pumpsEach, countsQueue) => {
      Object.assign(decoder, { keeps: 3, pumpsEach, countsQueue });
      const source = clip(shape);
      const missed: number[] = [];
      for (let at = 0; at < 40; at++)
        if (!(await rest(source, at, 30 * pumpsEach))) missed.push(at);
      expect(missed).toEqual([]);
      expect(source.decoderStarts).toBe(1);
      // One that does not say what waits looks like one that keeps pictures back: it is fed more, up to the bound.
      expect(mostOpen).toBeLessThanOrEqual(countsQueue ? 12 : MOST_KEPT);
    },
  );
});

// An open picture is memory (12 MB at 4K), and the playhead does not wait for a read or a decoder: it can
// be back at the start of a long group before the pictures it asked for at the far end have been read.
describe("the pictures held open stay few, wherever the playhead goes meanwhile", () => {
  it("back to the start before the read has come", async () => {
    const source = clip("oneGroup");
    reads.byHand = true;
    await turn(source, 300);
    await turn(source, 0);
    reads.byHand = false;
    for (const answer of reads.waiting.splice(0)) answer();
    expect(await rest(source, 0)).toBe(true);
    for (let i = 0; i < 400; i++) await turn(source, 0);
    expect(mostOpen).toBeLessThanOrEqual(MOST_KEPT);
    // What was not handed over then is asked for again when the playhead comes to it.
    for (let at = 1; at < 60; at++) expect(await rest(source, at), `at ${at}`).toBe(true);
    expect(await rest(source, 300)).toBe(true);
    expect(source.decoderStarts).toBe(1);
  });

  it("back to the start before the decoder has begun on what it was handed", async () => {
    const source = clip("oneGroup");
    decoder.begun = false;
    await turn(source, 300);
    await turn(source, 0);
    decoder.begun = true;
    expect(await rest(source, 0)).toBe(true);
    for (let i = 0; i < 400; i++) await turn(source, 0);
    expect(mostOpen).toBeLessThanOrEqual(MOST_KEPT);
  });

  it("back from the end before its read has come: the run is not ended for a picture nobody waits for", async () => {
    const source = clip("oneGroup");
    reads.byHand = true;
    await turn(source, 599);
    await turn(source, 0);
    reads.byHand = false;
    for (const answer of reads.waiting.splice(0)) answer();
    for (let at = 0; at < 40; at++) expect(await rest(source, at), `at ${at}`).toBe(true);
    expect(source.decoderStarts).toBe(1);
    expect(await rest(source, 599)).toBe(true);
    expect(mostOpen).toBeLessThanOrEqual(MOST_KEPT);
  });

  it("whatever a decoder gives out, and the one on screen is among them", async () => {
    const source = clip("oneGroup");
    expect(await rest(source, 10)).toBe(true);
    const [running] = live;
    for (let at = 40; at < 200; at++) running.output(stamp(at));
    expect(open).toBeLessThanOrEqual(MOST_KEPT);
    expect(await turn(source, 10)).toBe(10);
    for (const at of [11, 60, 199, 12]) expect(await rest(source, at), `at ${at}`).toBe(true);
  });

  it("in any order of seeks, reads and decoding", async () => {
    const step = fc.oneof(
      { weight: 3, arbitrary: fc.record({ go: fc.nat(1000) }) },
      { weight: 1, arbitrary: fc.constant("turn" as const) },
      { weight: 2, arbitrary: fc.constant("read" as const) },
      { weight: 2, arbitrary: fc.record({ decode: fc.integer({ min: 1, max: 80 }) }) },
    );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...allShapes),
        fc.nat(24),
        fc.boolean(),
        fc.constantFrom(100, 1 << 17), // all in one read, or eight pictures in each
        fc.array(step, { minLength: 2, maxLength: 40 }),
        async (shape, keeps, countsQueue, size, steps) => {
          Object.assign(decoder, { keeps, countsQueue });
          Object.assign(reads, { byHand: true, waiting: [] });
          open = mostOpen = 0;
          live.clear();
          const source = clip(shape, size);
          let at = 0;
          let before = { run: 0, wait: 0 };
          for (const now of steps) {
            if (now === "read") reads.waiting.shift()?.();
            else if (now !== "turn" && "decode" in now)
              for (const running of [...live]) running.decodeSome(now.decode);
            else {
              if (now !== "turn") at = now.go % SHAPES[shape].length;
              source.pump(during(at));
            }
            await settled();
            // What a picture waits for goes back only with another run of the decoder: the app's log goes by that.
            const [run, wait] = [source.decoderStarts, WORKER_WAITS.indexOf(source.waitsFor)];
            if (run === before.run) expect(wait).toBeGreaterThanOrEqual(before.wait);
            before = { run, wait };
          }
          reads.byHand = false;
          for (const answer of reads.waiting.splice(0)) answer();
          expect(await rest(source, at, 300), `${shape}, ${keeps} kept back, at ${at}`).toBe(true);
          // One more than are kept: a picture comes out before the reader can say no to it.
          expect(mostOpen).toBeLessThanOrEqual(MOST_KEPT + 1);
          source.close();
          expect(open, "pictures left open after the clip closed").toBe(0);
        },
      ),
      { numRuns: 300 },
    );
  });
});

// What it was handed may still come out of it, or make it fail, when the reader has long gone on to another.
describe("a decoder that was let go", () => {
  it.each(["idle", "close"] as const)(
    "gives out one more picture after %s: it is closed",
    async (leave) => {
      const source = clip("inOrder");
      expect(await rest(source, 10)).toBe(true);
      const [running] = live;
      source[leave]();
      running.output(stamp(10));
      expect(open).toBe(0);
      expect(source.nearestFrame(during(10))).toBeNull();
    },
  );

  it("fails: the one after it goes on, and no failure is said", async () => {
    const said: string[] = [];
    const source = clip("inOrder", 100, (reason) => said.push(reason));
    expect(await rest(source, 10)).toBe(true);
    const [first] = live;
    expect(await rest(source, 70)).toBe(true); // in another group: with a decoder of its own
    first.fail();
    expect(await turn(source, 70)).toBe(70);
    expect(source.decoderStarts).toBe(2);
    expect(said).toEqual([]);
  });
});

// A drive that was pulled out, a file cut short. The draw loop asks 60 times a second, and the picture before stays on
// the stage only for a moment: the file has to be asked again, not that often, and the failure said.
describe("a part of the file that cannot be read", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** The draw loop for so many seconds with the playhead on picture `at`. Answers what there is to draw after that. */
  async function seconds(source: VideoSource, at: number, count: number): Promise<number | null> {
    let shown: number | null = null;
    for (let i = 0; i < count * 60; i++) {
      shown = await turn(source, at);
      vi.advanceTimersByTime(16);
    }
    return shown;
  }

  it.each([
    ["is refused", { refused: true }],
    ["ends too early", { upTo: 550 }],
  ])(
    "%s: it is asked for again, but seldom, said once, and shown once it is there",
    async (_what, broken) => {
      const said: string[] = [];
      const source = clip("inOrder", 100, (reason) => said.push(reason));
      Object.assign(reads, broken);
      expect(await seconds(source, 10, 10)).toBe(null);
      expect(reads.asked).toBeGreaterThanOrEqual(4);
      expect(reads.asked).toBeLessThanOrEqual(12);
      await seconds(source, 10, 60);
      expect(said).toEqual(["read_failed"]);
      Object.assign(reads, READABLE);
      expect(await seconds(source, 10, 9)).toBe(10);
    },
  );

  it("does not keep the rest of the file waiting", async () => {
    const source = clip("inOrder");
    reads.refused = true;
    await seconds(source, 10, 5);
    reads.refused = false;
    expect(await rest(source, 70, 5)).toBe(true); // no time goes by here
    expect(await rest(source, 10, 5)).toBe(true);
  });

  it("only once is no failure, and its picture comes soon", async () => {
    const said: string[] = [];
    const source = clip("inOrder", 100, (reason) => said.push(reason));
    reads.refused = true;
    await turn(source, 10);
    reads.refused = false;
    expect(await seconds(source, 10, 0.5)).toBe(10);
    expect(said).toEqual([]);
  });
});

describe("playback", () => {
  it.each(shapes.flatMap((shape) => [0, 2, 5, 9, 16].map((n) => [shape, n] as const)))(
    "%s keeps moving when the decoder keeps %i back",
    async (shape, n) => {
      decoder.keeps = n;
      const source = clip(shape);
      const late: string[] = [];
      for (let at = 0; at < SHAPES[shape].length; at++) {
        await turn(source, at);
        const shown = await turn(source, at); // two pumps a picture at 30 fps
        // The first second is for finding out; from then on the picture is there when it is due.
        if (at >= FPS && shown !== at) late.push(`${at}: ${shown}`);
      }
      expect(late).toEqual([]);
      expect(source.decoderStarts).toBe(1);
    },
  );
});

// For the app's own log, which tells people's long waits apart (firstPicture.ts, art-daddy/backlog#277).
describe("a picture that is not there yet", () => {
  it.each([
    [true, ["index", "read", "decoder", "first_frame", "this_frame"]],
    [false, ["index", "read", "first_frame", "this_frame"]], // WebKit: what it was handed counts as begun
  ])("says what it waits for (the decoder says what waits: %s)", async (countsQueue, waits) => {
    Object.assign(decoder, { keeps: 2, pumpsEach: 3, countsQueue, begun: false });
    const source = clip("twoB");
    const { config } = source as unknown as { config: unknown };
    const said = new Set<string>();
    Object.assign(source, { config: null });
    said.add(source.waitsFor);
    Object.assign(source, { config });
    source.pump(during(10));
    said.add(source.waitsFor);
    expect(source.wants).toBe(stamp(10)); // the timestamp its picture will have
    for (let i = 0; i < 20; i++) {
      await turn(source, 10);
      said.add(source.waitsFor);
    }
    decoder.begun = true;
    let shown: number | null = null;
    for (let i = 0; i < 300 && shown !== 10; i++) {
      said.add(source.waitsFor);
      shown = await turn(source, 10);
    }
    expect(shown).toBe(10);
    expect([...said]).toEqual(waits);
  });

  // A refused lighter copy is closed while its last picture is still on screen (previewRuntime.ts `refuse`).
  it("says, once closed, that its picture is right only at the moment it was closed at", () => {
    const source = clip("twoB");
    source.pump(during(10));
    source.close();
    source.pump(during(10));
    expect(source.wants).toBe(stamp(10));
    source.pump(during(20));
    expect(source.wants).toBeNaN();
  });
});

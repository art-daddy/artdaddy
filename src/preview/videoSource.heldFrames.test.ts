// Every paused position of a clip shows its own picture, and playback keeps up, whatever number of
// pictures the web view's decoder keeps back (art-daddy/backlog#119). The decoder is a stand-in that
// puts pictures in order as real ones do and keeps as many as it is told: a file's own depth, a
// level's 16, a few more for its threads. The files are made up, so that every shape of group can be
// walked picture by picture.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const SHAPES = { inOrder, allKeys, twoB, pyramid, openGroups };
type Shape = keyof typeof SHAPES;
const shapes = Object.keys(SHAPES) as Shape[];

/** How the stand-in behaves: how many it keeps back, the pumps it takes over one picture (0: all at
 *  once), whether it says what it has not started on (Chrome does, WebKit does not), whether a
 *  keyframe pushes out everything before it (H.264's usual keyframe; not the one of an open group),
 *  and whether it has begun at all. */
const USUAL = { keeps: 0, pumpsEach: 0, countsQueue: true, keyPushes: true, begun: true };
const decoder = { ...USUAL };

let open = 0;
let mostOpen = 0;
const live = new Set<FakeDecoder>();

function frame(timestamp: number) {
  let closed = false;
  mostOpen = Math.max(mostOpen, ++open);
  return {
    timestamp,
    close: () => {
      if (!closed) open--;
      closed = true;
    },
  };
}

class FakeDecoder {
  state = "unconfigured";
  private queue: Array<{ type: string; timestamp: number }> = [];
  private inside: number[] = [];
  private work = 0;
  constructor(private readonly on: { output: (picture: unknown) => void }) {}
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

/** A source over a made-up file: 100 bytes a picture, back to back, everything shown two pictures
 *  late, as a muxer writes a file with B-frames. */
function clip(shape: Shape): VideoSource {
  const stored = SHAPES[shape];
  decoder.keyPushes = shape !== "openGroups";
  const samples = stored.map(({ at, key }, i) => ({
    cts: (at + 2) * LASTS,
    duration: LASTS,
    isSync: key,
    offset: i * 100,
    size: 100,
  }));
  const proto = VideoSource.prototype as unknown as {
    load: () => Promise<void>;
    readRange: (from: number, to: number) => Promise<unknown>;
  };
  vi.spyOn(proto, "load").mockResolvedValue();
  vi.spyOn(proto, "readRange").mockImplementation(async (from, to) => ({
    bytes: new Uint8Array(to - from + 1),
    start: from,
    total: samples.length * 100,
  }));
  return Object.assign(new VideoSource("asset://clip.mp4"), {
    samples,
    config: { codec: "avc1.640028" },
    timescale: FPS * LASTS,
    startCts: 2 * LASTS,
    end: stored.length / FPS,
  });
}

/** One turn of the draw loop with the playhead on picture `at`: pump, let the read and the decoder
 *  work. Answers the picture there is to draw, by the place it belongs to (null: none yet). */
async function turn(source: VideoSource, at: number): Promise<number | null> {
  const seconds = (at + 0.5) / FPS;
  source.pump(seconds);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  for (const running of [...live]) running.tick();
  const shown = source.nearestFrame(seconds);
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
  it.each(shapes.flatMap((shape) => [0, 2, 4, 5, 9, 13, 16, 18, 24].map((n) => [shape, n] as const)))(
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

  it("wherever it jumps to, in any order", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...shapes),
        fc.nat(24),
        fc.boolean(),
        fc.array(fc.nat(1000), { minLength: 1, maxLength: 8 }),
        async (shape, n, countsQueue, jumps) => {
          Object.assign(decoder, { keeps: n, countsQueue });
          open = 0;
          const source = clip(shape);
          for (const jump of jumps) {
            const at = jump % SHAPES[shape].length;
            expect(await rest(source, at), `${shape}, ${n} kept back, at ${at}`).toBe(true);
          }
          source.close();
          expect(open, "pictures left open after the clip closed").toBe(0);
        },
      ),
      { numRuns: 100 },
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
      for (let at = 0; at < 40; at++) if (!(await rest(source, at, 30 * pumpsEach))) missed.push(at);
      expect(missed).toEqual([]);
      expect(source.decoderStarts).toBe(1);
      expect(mostOpen).toBeLessThanOrEqual(12);
    },
  );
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
    source.pump(10.5 / FPS);
    said.add(source.waitsFor);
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
});

// A clip's sound is played in pieces built here at the context's rate (resample.ts,
// art-daddy/backlog#268). What keeps a seam silent: each frame's value depends only on its place in
// the clip, never on where a piece was cut, so pieces cut anywhere join sample for sample, at any
// pair of rates, any speed, looped or not.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type Pcm, type VoicePath, chunksFor, renderSpan, sourceFrame } from "./resample";

const CH = 2;
type Sample = (frame: number, channel: number) => number;

/** A sound of `frames` frames read in chunks of `chunk`, each with the frame after it, as the
 *  engine reads them. `missing` chunks are not read yet; `asked` notes each chunk asked for. */
function chunked(frames: number, chunk: number, sample: Sample, missing = new Set<number>()) {
  const asked = new Set<number>();
  const lookups = { count: 0 };
  const pcmAt = (f: number): Pcm | null => {
    const k = Math.floor(f / chunk);
    lookups.count += 1;
    asked.add(k);
    if (missing.has(k)) return null;
    const start = k * chunk;
    const end = Math.min(frames, start + chunk + 1);
    const samples = new Int16Array((end - start) * CH);
    for (let i = start; i < end; i++)
      for (let c = 0; c < CH; c++) samples[(i - start) * CH + c] = sample(i, c);
    return { start, samples };
  };
  return { pcmAt, asked, lookups };
}

/** Samples with no structure a wrong index could match by accident. */
const noise =
  (seed: number): Sample =>
  (f, c) =>
    (((Math.imul(f * 2 + c + 1, 2654435761) ^ seed) >>> 0) % 65536) - 32768;

const render = (
  pcmAt: (f: number) => Pcm | null,
  path: VoicePath,
  step: number,
  k0: number,
  n: number,
) => {
  const out = [new Float32Array(n), new Float32Array(n)];
  const got = renderSpan(pcmAt, path, CH, step, k0, n, out);
  return { out, got };
};

/** A sound's rate times a clip's speed over a context's rate: every pair the app can meet. */
const steps = fc
  .tuple(
    fc.constantFrom(48_000, 44_100),
    fc.constantFrom(8000, 16_000, 22_050, 32_000, 44_100, 48_000, 88_200, 96_000, 192_000),
    fc.constantFrom(1, 0.5, 0.75, 1.1, 1.5, 2, 1 / 3, 1.37),
  )
  .map(([file, ctx, speed]) => (file * speed) / ctx);

/** A sound, and a voice's way through it: played once from `first`, or looping a window. */
const voices = fc
  .record({
    chunk: fc.integer({ min: 4, max: 48 }),
    frames: fc.integer({ min: 2, max: 400 }),
    a: fc.nat(),
    b: fc.nat(),
    c: fc.nat(),
    loop: fc.boolean(),
  })
  .map(({ chunk, frames, a, b, c, loop }): { chunk: number; path: VoicePath } => {
    if (!loop) {
      // Played once from `first` for a span ending at `until`: its last frames are worked out
      // from the frame after the span, where the sound has one.
      const first = a % frames;
      return {
        chunk,
        path: { first, frames, until: first + 1 + (b % (frames - first)), loopFrom: null },
      };
    }
    const loopFrom = a % (frames - 1);
    const until = loopFrom + 1 + (b % (frames - loopFrom));
    return { chunk, path: { first: loopFrom + (c % (until - loopFrom)), frames, until, loopFrom } };
  });

describe("renderSpan", () => {
  it("joins pieces cut anywhere sample for sample: they are the voice rendered in one piece", () => {
    fc.assert(
      fc.property(
        voices,
        steps,
        fc.integer({ min: 0, max: 300 }),
        fc.array(fc.integer({ min: 1, max: 120 }), { minLength: 1, maxLength: 8 }),
        fc.nat(),
        ({ chunk, path }, step, k0, cuts, seed) => {
          const { pcmAt } = chunked(path.frames, chunk, noise(seed));
          const n = cuts.reduce((s, x) => s + x, 0);
          const whole = render(pcmAt, path, step, k0, n);
          expect(whole.got).toBe(n);
          let k = k0;
          for (const len of cuts) {
            const piece = render(pcmAt, path, step, k, len);
            expect(piece.got).toBe(len);
            for (let c = 0; c < CH; c++)
              expect(piece.out[c]).toEqual(whole.out[c].subarray(k - k0, k - k0 + len));
            k += len;
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("plays the sound's own samples, from where the voice is, at the sound's own rate", () => {
    fc.assert(
      fc.property(
        voices,
        fc.nat(),
        fc.integer({ min: 0, max: 500 }),
        ({ chunk, path }, seed, k0) => {
          const sample = noise(seed);
          const { out, got } = render(chunked(path.frames, chunk, sample).pcmAt, path, 1, k0, 200);
          expect(got).toBe(200);
          for (let m = 0; m < 200; m++)
            for (let c = 0; c < CH; c++)
              expect(out[c][m]).toBe(sample(sourceFrame(path, k0 + m), c) / 32768);
        },
      ),
    );
  });

  it("sounds each frame at its own moment: a ramp comes out as the ramp, at any rate and speed", () => {
    fc.assert(
      fc.property(steps, fc.integer({ min: 0, max: 2000 }), (step, first) => {
        const frames = first + Math.ceil(400 * step) + 2;
        const ramp: Sample = (f, c) => (c ? -4 : 3) * f;
        const path = { first, frames, until: frames, loopFrom: null };
        const { out } = render(chunked(frames, 64, ramp).pcmAt, path, step, 0, 400);
        for (let k = 0; k < 400; k++) {
          const at = first + k * step;
          expect(out[0][k]).toBeCloseTo((3 * at) / 32768, 6);
          expect(out[1][k]).toBeCloseTo((-4 * at) / 32768, 6);
        }
      }),
    );
  });

  it("looks each chunk up once as a voice plays through it, not once a frame", () => {
    fc.assert(
      fc.property(voices, steps, fc.integer({ min: 1, max: 400 }), ({ chunk, path }, step, n) => {
        fc.pre(path.loopFrom === null);
        const read = chunked(path.frames, chunk, noise(2));
        render(read.pcmAt, path, step, 0, n);
        expect(read.lookups.count).toBe(read.asked.size);
      }),
    );
  });

  it("stops at the first frame whose samples are not read yet, and asks for them", () => {
    fc.assert(
      fc.property(voices, steps, fc.nat(), fc.nat(), ({ chunk, path }, step, seed, pick) => {
        const all = chunked(path.frames, chunk, noise(seed));
        const n = 200;
        const whole = render(all.pcmAt, path, step, 0, n);
        const chunks = [...all.asked];
        const gone = chunks[pick % chunks.length];
        const some = chunked(path.frames, chunk, noise(seed), new Set([gone]));
        const part = render(some.pcmAt, path, step, 0, n);
        expect(some.asked.has(gone)).toBe(true);
        expect(part.got).toBeLessThan(n);
        // Every frame before it is the voice's own; the one it stopped at needs the missing chunk.
        for (let c = 0; c < CH; c++)
          expect(part.out[c].subarray(0, part.got)).toEqual(whole.out[c].subarray(0, part.got));
        const w = Math.floor(part.got * step);
        const needs = [sourceFrame(path, w), sourceFrame(path, w + 1)].map((f) =>
          Math.floor(f / chunk),
        );
        expect(needs).toContain(gone);
      }),
    );
  });
});

describe("sourceFrame", () => {
  it("runs on a frame at a time, back to the loop's start at its end, and holds the last frame", () => {
    fc.assert(
      fc.property(voices, fc.integer({ min: 0, max: 2000 }), ({ path }, w) => {
        const f = sourceFrame(path, w);
        const next = sourceFrame(path, w + 1);
        if (path.loopFrom === null) {
          expect(f).toBe(Math.min(path.first + w, path.frames - 1));
          expect(next - f).toBe(f === path.frames - 1 ? 0 : 1);
        } else {
          expect(f).toBeGreaterThanOrEqual(path.loopFrom);
          expect(f).toBeLessThan(path.until);
          expect(next).toBe(f === path.until - 1 ? path.loopFrom : f + 1);
          expect(sourceFrame(path, 0)).toBe(path.first);
        }
      }),
    );
  });
});

describe("chunksFor", () => {
  it("names every chunk a span of the voice reads, and only those where no frame is stepped over", () => {
    fc.assert(
      fc.property(
        voices,
        steps,
        fc.integer({ min: 0, max: 300 }),
        fc.integer({ min: 0, max: 400 }),
        ({ chunk, path }, step, k0, n) => {
          const read = chunked(path.frames, chunk, noise(1));
          render(read.pcmAt, path, step, k0, n);
          // Each frame of the span is worked out from the sound's frame at or before its moment
          // and the one after.
          const needed = new Set<number>();
          for (let k = k0; k < k0 + n; k++) {
            const w = Math.floor(k * step);
            for (const f of [sourceFrame(path, w), sourceFrame(path, w + 1)])
              needed.add(Math.floor(f / chunk));
          }
          const named = chunksFor(path, step, k0, k0 + n, chunk);
          expect(new Set(named).size).toBe(named.length);
          for (const k of needed) expect(named).toContain(k);
          for (const k of read.asked) expect(needed.has(k)).toBe(true);
          // A step past a whole chunk can pass one by: it is named all the same.
          if (step <= 1) expect(new Set(named)).toEqual(needed);
        },
      ),
      { numRuns: 300 },
    );
  });
});

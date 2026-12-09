// Fix 4 of the faster exports (art-daddy/backlog#474): how an export's frames are cut into spans that are one layer's own picture and spans
// drawn as before. The rules a span must keep whatever the project: every frame is in exactly one span, a frame is in a layer's own span
// only where that layer is the one thing on canvas and may stand alone, no such frame is left drawn, and a drawn span names every layer on
// canvas in it. The graph that is made of the spans is checked on real pictures in joinSpans.smoke.e2e.ts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { colourSourceFrames, joinedSpans, type SpanCover, type SpanLayer } from "./joinSpans";

const layer = (first: number, end: number, alone = true): SpanLayer => ({ first, end, alone });

describe("joinedSpans", () => {
  it("cuts a project of plain cuts into one span per clip, end to end", () => {
    expect(
      joinedSpans({ from: 0, to: 900 }, [layer(0, 300), layer(300, 600), layer(600, 900)], []),
    ).toEqual([
      { kind: "clip", layer: 0, from: 0, to: 300 },
      { kind: "clip", layer: 1, from: 300, to: 600 },
      { kind: "clip", layer: 2, from: 600, to: 900 },
    ]);
  });

  it("draws a crossfade, where both clips are on canvas, and keeps each clip by itself around it", () => {
    // B comes in with a centred half-second crossfade at frame 60: it is on canvas from 52, A holds until 68.
    expect(joinedSpans({ from: 0, to: 120 }, [layer(0, 68), layer(52, 120, false)], [])).toEqual([
      { kind: "clip", layer: 0, from: 0, to: 52 },
      { kind: "drawn", from: 52, to: 120, layers: [0, 1] },
    ]);
    // A clip that may stand alone after the crossfade is its own picture again from where A has left.
    expect(joinedSpans({ from: 0, to: 120 }, [layer(0, 68), layer(52, 120)], [])).toEqual([
      { kind: "clip", layer: 0, from: 0, to: 52 },
      { kind: "drawn", from: 52, to: 68, layers: [0, 1] },
      { kind: "clip", layer: 1, from: 68, to: 120 },
    ]);
  });

  it("draws a gap as the black picture it is, and a caption over a clip as before", () => {
    expect(
      joinedSpans({ from: 0, to: 100 }, [layer(0, 30), layer(40, 100)], [{ first: 60, end: 70 }]),
    ).toEqual([
      { kind: "clip", layer: 0, from: 0, to: 30 },
      { kind: "drawn", from: 30, to: 40, layers: [] },
      { kind: "clip", layer: 1, from: 40, to: 60 },
      { kind: "drawn", from: 60, to: 70, layers: [1] },
      { kind: "clip", layer: 1, from: 70, to: 100 },
    ]);
  });

  it("works in the frames of a section, whatever the layers do outside it", () => {
    expect(joinedSpans({ from: 50, to: 80 }, [layer(0, 60), layer(60, 200)], [])).toEqual([
      { kind: "clip", layer: 0, from: 50, to: 60 },
      { kind: "clip", layer: 1, from: 60, to: 80 },
    ]);
  });

  it("gives nothing to join when no frame is one layer that may stand alone, so the export is drawn as it was", () => {
    expect(joinedSpans({ from: 0, to: 60 }, [layer(0, 60, false)], [])).toBeNull();
    expect(joinedSpans({ from: 0, to: 60 }, [layer(0, 60), layer(0, 60)], [])).toBeNull();
    expect(joinedSpans({ from: 0, to: 60 }, [layer(0, 60)], [{ first: -5, end: 100 }])).toBeNull();
    expect(joinedSpans({ from: 0, to: 60 }, [], [])).toBeNull();
    expect(joinedSpans({ from: 10, to: 10 }, [layer(0, 60)], [])).toBeNull();
  });

  it("keeps a layer of no frames out of every span", () => {
    expect(joinedSpans({ from: 0, to: 60 }, [layer(0, 60), layer(30, 30)], [])).toEqual([
      { kind: "clip", layer: 0, from: 0, to: 60 },
    ]);
  });

  const LAYERS = fc.array(
    fc
      .record({
        first: fc.integer({ min: -20, max: 220 }),
        length: fc.integer({ min: -5, max: 120 }),
      })
      .chain(({ first, length }) =>
        fc.boolean().map((alone): SpanLayer => ({ first, end: first + length, alone })),
      ),
    { maxLength: 9 },
  );
  const COVERS = fc.array(
    fc
      .record({
        first: fc.integer({ min: -20, max: 220 }),
        length: fc.integer({ min: 0, max: 40 }),
      })
      .map(({ first, length }): SpanCover => ({ first, end: first + length })),
    { maxLength: 4 },
  );
  const WINDOW = fc
    .record({ from: fc.integer({ min: 0, max: 150 }), length: fc.integer({ min: 1, max: 120 }) })
    .map(({ from, length }) => ({ from, to: from + length }));

  /** What the spans must say about one frame, worked out on its own from the layers and covers. */
  const truth = (frame: number, layers: readonly SpanLayer[], covers: readonly SpanCover[]) => {
    const on = layers.flatMap((l, index) => (l.first <= frame && frame < l.end ? [index] : []));
    const covered = covers.some((c) => c.first <= frame && frame < c.end);
    return { on, alone: !covered && on.length === 1 && layers[on[0]].alone ? on[0] : null };
  };

  it("puts every frame of the window in exactly one span, in order, and a frame in a layer's own span exactly where it may be that layer alone", () => {
    fc.assert(
      fc.property(WINDOW, LAYERS, COVERS, (window, layers, covers) => {
        const spans = joinedSpans(window, layers, covers);
        const any = Array.from({ length: window.to - window.from }, (_, k) => window.from + k).some(
          (frame) => truth(frame, layers, covers).alone !== null,
        );
        if (!spans) {
          expect(any).toBe(false);
          return;
        }
        expect(spans[0].from).toBe(window.from);
        expect(spans[spans.length - 1].to).toBe(window.to);
        spans.forEach((span, k) => {
          expect(span.to).toBeGreaterThan(span.from);
          if (k > 0) expect(span.from).toBe(spans[k - 1].to);
          // Neighbours of the same kind would have been one span.
          if (k > 0)
            expect(
              span.kind === spans[k - 1].kind &&
                (span.kind === "drawn" || span.layer === (spans[k - 1] as { layer: number }).layer),
            ).toBe(false);
          for (let frame = span.from; frame < span.to; frame++) {
            const t = truth(frame, layers, covers);
            if (span.kind === "clip") expect(t.alone).toBe(span.layer);
            else {
              expect(t.alone).toBeNull();
              for (const index of t.on) expect(span.layers).toContain(index);
            }
          }
          if (span.kind === "drawn")
            for (const index of span.layers) {
              const l = layers[index];
              expect(Math.max(l.first, span.from)).toBeLessThan(Math.min(l.end, span.to));
            }
        });
      }),
      { numRuns: 400 },
    );
  });
});

describe("colourSourceFrames", () => {
  /** The colour source's own rule, step by step: frame k is made while its time in whole microseconds is below the duration's. */
  const made = (duration: number, fps: number): number => {
    const us = BigInt(Math.round(Number(duration.toFixed(6)) * 1e6));
    const f = BigInt(fps);
    let k = 0n;
    // av_rescale_q(k, 1/fps, 1/1000000): k * 1000000 / fps, rounded to the nearest, halves away from zero.
    while ((2n * k * 1000000n + f) / (2n * f) < us) k++;
    return Number(k);
  };

  it("counts the frames ffmpeg's colour source makes, for whole and ragged lengths at every rate", () => {
    for (const fps of [1, 23, 24, 25, 29, 30, 48, 50, 59, 60, 100, 120])
      for (const frames of [0, 1, 2, 3, 29, 30, 31, 299, 900, 18000])
        for (const extra of [0, 0.25, 0.5, 0.75, 1e-7, -1e-7]) {
          const duration = Math.max(0, (frames + extra) / fps);
          expect(colourSourceFrames(duration, fps), `${duration} s at ${fps}`).toBe(
            made(duration, fps),
          );
        }
  });

  it("counts a whole number of frames as exactly that many", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 200_000 }),
        fc.constantFrom(24, 25, 30, 50, 60),
        (frames, fps) => {
          expect(colourSourceFrames(frames / fps, fps)).toBe(frames);
        },
      ),
      { numRuns: 300 },
    );
  });
});

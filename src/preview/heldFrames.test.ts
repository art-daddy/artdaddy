// The rules behind "every paused position shows its own picture" (art-daddy/backlog#119), against a
// decoder that knows one thing: it gives the earliest picture out once it holds more than it keeps.
// The same rules on the real reader, with whole files: videoSource.heldFrames.test.ts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { HeldBack, MAX_HELD, feedUntil, shownLater } from "./heldFrames";

/** What a decoder that keeps `held` pictures back has given out after these samples. */
function given(cts: readonly number[], held: number): number[] {
  const inside: number[] = [];
  const out: number[] = [];
  for (const shown of cts) {
    inside.push(shown);
    inside.sort((a, b) => a - b);
    while (inside.length > held) out.push(inside.shift()!);
  }
  return out;
}

/** The most pictures that are decoded before some picture and shown after it: the least any decoder
 *  must keep to give this file out in order. */
const depth = (cts: readonly number[]): number =>
  Math.max(...cts.map((at, i) => cts.slice(0, i).filter((earlier) => earlier > at).length));

/** A decode order: pictures 0..n-1, each moved forward by up to 6 places from where it is shown. */
const decodeOrder = fc
  .array(fc.integer({ min: 0, max: 6 }), { minLength: 2, maxLength: 60 })
  .map((moves) =>
    moves
      .map((move, shown) => ({ shown, place: shown - move }))
      .sort((a, b) => a.place - b.place || b.shown - a.shown)
      .map(({ shown }) => shown),
  );

describe("feedUntil: how far to feed for one picture", () => {
  it("is far enough for any picture of any file, and not a sample further than the decoder needs", () => {
    let reordered = 0;
    fc.assert(
      fc.property(decodeOrder, fc.nat(), fc.integer({ min: 0, max: 18 }), (cts, pick, more) => {
        const held = depth(cts) + more;
        if (held > more) reordered++;
        const target = pick % cts.length;
        const samples = cts.map((at) => ({ cts: at }));
        const end = feedUntil(samples, target, held);
        const last = cts.length - 1;
        expect(end).toBeGreaterThanOrEqual(target);
        expect(end).toBeLessThanOrEqual(last);
        const later = cts.slice(0, end + 1).filter((at) => at > cts[target]).length;
        expect(shownLater(samples, target, end)).toBe(later);
        // At the end of the file nothing follows to push the picture out: there the reader drains.
        if (later < held) expect(end).toBe(last);
        else expect(given(cts.slice(0, end + 1), held)).toContain(cts[target]);
        if (end > target) expect(given(cts.slice(0, end), held)).not.toContain(cts[target]);
      }),
    );
    expect(reordered, "no file had a picture out of its place").toBeGreaterThan(20);
  });
});

describe("HeldBack: learning what the decoder keeps", () => {
  const AHEAD = 4; // what the reader wants ready past the picture on screen

  /** The playhead rests on picture 0 for `looks`: the decoder is fed what is asked for, and gives one
   *  picture out every `pace` looks while it holds more than it `keeps`. Answers how many it was fed. */
  function rest(held: HeldBack, run: number, keeps: number, pace: number, looks: number): number {
    let fed = 0;
    let out = 0;
    for (let look = 1; look <= looks; look++) {
      fed = Math.max(fed, 1 + held.count + AHEAD);
      if (look % pace === 0 && fed - out > keeps) out++;
      held.look(run, fed - out, out === 0);
    }
    return fed;
  }

  it("ends at what the decoder keeps, however slow it is and whatever was believed before", () => {
    fc.assert(
      fc.property(
        fc.nat(MAX_HELD),
        fc.nat(MAX_HELD),
        fc.integer({ min: 1, max: 40 }), // up to 0.6 s for one picture
        (before, keeps, pace) => {
          const held = new HeldBack();
          rest(held, 0, before, 1, 400);
          expect(held.count).toBe(before);
          const fed = rest(held, 1, keeps, pace, 3000);
          expect(held.count).toBe(keeps);
          expect(fed, "fed without end").toBeLessThanOrEqual(1 + MAX_HELD + AHEAD);
        },
      ),
    );
  });

  it("takes a slow decoder's work for pictures kept back once at most", () => {
    // Up to a quarter of a second for one picture, and nothing to tell the two apart.
    const once = 1 + (1 + 1 + AHEAD) + AHEAD; // all it was fed at first, believed kept back
    fc.assert(
      fc.property(fc.nat(4), fc.integer({ min: 1, max: 15 }), (keeps, pace) => {
        expect(rest(new HeldBack(), 0, keeps, pace, 3000)).toBeLessThanOrEqual(once);
      }),
    );
  });

  it("never takes what is inside after a keyframe for all the decoder keeps", () => {
    fc.assert(
      fc.property(
        fc.nat(MAX_HELD),
        fc.array(fc.nat(MAX_HELD), { maxLength: 200 }),
        (keeps, seen) => {
          const held = new HeldBack();
          rest(held, 0, keeps, 1, 400);
          for (const inside of seen) held.look(0, inside, true);
          expect(held.count).toBeGreaterThanOrEqual(keeps);
          expect(held.count).toBeLessThanOrEqual(Math.max(keeps, ...seen) + AHEAD);
          expect(held.count).toBeLessThanOrEqual(MAX_HELD);
        },
      ),
    );
  });

  it("does not feed without end what never gives a picture", () => {
    const held = new HeldBack();
    for (let inside = 1; inside < 2000; inside++) held.look(0, inside, false);
    expect(held.count).toBeLessThanOrEqual(MAX_HELD);
  });
});

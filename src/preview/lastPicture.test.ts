// How long an old picture may stay, whatever happens (art-daddy/backlog#119). What that looks like on the stage is in
// previewRuntime.oldPicture.test.ts.
import fc from "fast-check";
import { expect, it } from "vitest";

import { LastPicture, LONGEST_MS, NEAR_US, REST_MS } from "./lastPicture";

it("is bounded by when it was last right, by the playhead, and by which clip it was right for", () => {
  const draw = fc.record({
    after: fc.nat(1500),
    clip: fc.constantFrom("a", "b", "c"),
    before: fc.subarray(["a", "b", "c"]),
    right: fc.boolean(),
    moves: fc.boolean(),
    away: fc.constantFrom(0, NEAR_US, -NEAR_US, NEAR_US + 1, -2 * NEAR_US),
  });
  fc.assert(
    fc.property(fc.array(draw, { maxLength: 40 }), (draws) => {
      const picture = new LastPicture(NEAR_US);
      const may = new Set<string>(); // the clips it was right for, or that came after one of these, until the first no
      const asked = new Set<string>();
      let [now, movedAt, rightAt] = [0, 0, -Infinity];
      for (const { after, clip, before, right, moves, away } of draws) {
        now += after;
        if (moves) movedAt = now;
        if (right) {
          rightAt = now;
          picture.isRight(clip, now);
        }
        if (right || (!asked.has(clip) && before.some((other) => may.has(other)))) may.add(clip);
        asked.add(clip);
        const stays = picture.mayStay(clip, before, NEAR_US + away, now, movedAt);
        if (right) expect(stays).toBe(true);
        if (!stays) {
          may.delete(clip);
          continue;
        }
        expect(may.has(clip)).toBe(true);
        expect(now - rightAt).toBeLessThanOrEqual(LONGEST_MS);
        if (now - movedAt > REST_MS && Math.abs(away) > NEAR_US)
          expect(now - rightAt).toBeLessThanOrEqual(REST_MS);
      }
    }),
    { numRuns: 500 },
  );
});

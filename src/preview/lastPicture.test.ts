// How long an old picture may stay, whatever happens (art-daddy/backlog#119). What that looks like on the stage is in
// previewRuntime.oldPicture.test.ts.
import fc from "fast-check";
import { expect, it } from "vitest";

import { LastPicture, MOVING_MS, REST_MS } from "./lastPicture";

it("is bounded by when it was last right, by the playhead, and by which clip it was right for", () => {
  const draw = fc.record({
    after: fc.nat(1500),
    clip: fc.constantFrom("a", "b", "c"),
    right: fc.boolean(),
    follows: fc.boolean(),
    moves: fc.boolean(),
  });
  fc.assert(
    fc.property(fc.array(draw, { maxLength: 40 }), (draws) => {
      const picture = new LastPicture(0);
      const may = new Set<string>(); // the clips it was right for, or that came after one it was right for
      const refused = new Set<string>();
      let [now, movedAt, rightAt] = [0, 0, -Infinity];
      for (const { after, clip, right, follows, moves } of draws) {
        now += after;
        if (moves) movedAt = now;
        if (right) {
          rightAt = now;
          picture.isRight(clip, now);
        }
        if (right || (follows && !refused.has(clip))) may.add(clip);
        else if (!may.has(clip)) refused.add(clip);
        const stays = picture.mayStay(clip, now, movedAt, follows);
        if (right) expect(stays).toBe(true);
        if (!stays) continue;
        expect(may.has(clip)).toBe(true);
        expect(now - rightAt).toBeLessThanOrEqual(MOVING_MS);
        if (now - movedAt > REST_MS) expect(now - rightAt).toBeLessThanOrEqual(REST_MS);
      }
    }),
    { numRuns: 500 },
  );
});

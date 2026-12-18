// What the chat keeps of a waiting approval card is for display only (art-daddy/backlog#738): whatever a chat file holds,
// the reader gives back a note of the one shape this build writes, or nothing, and never a field a call could run from.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { PendingApproval } from "../api/types";
import { approvalNote, readApprovalNote, withPrice } from "./approvalNote";

const label = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "");
/** A call as a chat file might hold it: a label, maybe a price, and what a runnable call would carry besides. */
const keptCall = fc.record(
  {
    id: fc.oneof(fc.string({ minLength: 1 }), fc.anything()),
    label: fc.oneof(label, fc.anything()),
    credits: fc.oneof(fc.nat(), fc.double(), fc.anything()),
    name: fc.string(),
    arguments: fc.object(),
    call_id: fc.string(),
  },
  { requiredKeys: [] },
);
const kept = fc.oneof(
  fc.anything(),
  fc.record(
    {
      v: fc.oneof(fc.constant(1), fc.anything()),
      turn: fc.oneof(fc.string({ minLength: 1 }), fc.anything()),
      calls: fc.array(keptCall, { maxLength: 4 }),
      pending: fc.anything(),
    },
    { requiredKeys: [] },
  ),
);

describe("what is kept of a waiting card", () => {
  it("is read back as a turn and each call's label and price, or not at all", () => {
    fc.assert(
      fc.property(kept, (v) => {
        const note = readApprovalNote(JSON.parse(JSON.stringify(v ?? null)));
        if (note === null) return;
        expect(Object.keys(note).sort()).toEqual(["calls", "turn", "v"]);
        expect(note.calls.length).toBeGreaterThan(0);
        for (const c of note.calls) {
          expect(Object.keys(c).every((k) => ["id", "label", "credits"].includes(k))).toBe(true);
          expect(c.label.trim()).not.toBe("");
          if (c.credits !== undefined) expect(c.credits).toBeGreaterThanOrEqual(0);
        }
      }),
    );
  });

  it("is read back as it was saved", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.uniqueArray(
          fc.record({
            id: fc.string({ minLength: 1 }),
            name: fc.constantFrom("generate_image", "video_ask", "download_video", "get_timeline"),
            credits: fc.option(fc.nat()),
          }),
          { minLength: 1, maxLength: 4, selector: (c) => c.id },
        ),
        (turn, calls) => {
          let note = approvalNote(
            turn,
            calls.map((c) => ({ call_id: c.id, name: c.name, arguments: {} }) as PendingApproval),
          );
          for (const c of calls) if (c.credits !== null) note = withPrice(note, c.id, c.credits);
          expect(readApprovalNote(JSON.parse(JSON.stringify(note)))).toEqual(note);
        },
      ),
    );
  });
});

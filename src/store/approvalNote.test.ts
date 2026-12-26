// What the chat keeps of a waiting approval card is for display only (art-daddy/backlog#738): whatever a chat file holds,
// the reader gives back a note of the one shape this build writes, or nothing, and never a field a call could run from.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { PendingApproval } from "../api/types";
import {
  approvalNote,
  readApprovalNote,
  sealedNote,
  shownNote,
  waitedLine,
  withCallBack,
  withoutCalls,
  withPrice,
  type ApprovalNote,
} from "./approvalNote";

const label = fc.string({ minLength: 1 }).filter((s) => s.trim() !== "");
/** A call as a chat file might hold it: a label, maybe a price, and what a runnable call would carry besides. */
const keptCall = fc.record(
  {
    id: fc.oneof(fc.string({ minLength: 1 }), fc.anything()),
    label: fc.oneof(label, fc.anything()),
    credits: fc.oneof(fc.nat(), fc.double(), fc.anything()),
    estimate: fc.oneof(fc.boolean(), fc.anything()),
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
      closedIn: fc.oneof(fc.constantFrom("p1", "p2", ""), fc.string(), fc.anything()),
      pending: fc.anything(),
    },
    { requiredKeys: [] },
  ),
);
/** Where a note is read: the project opened, and whether another open copy of it is known. */
const where = fc.record({
  project: fc.option(fc.oneof(fc.constantFrom("p1", "p2", ""), fc.string())),
  heldElsewhere: fc.boolean(),
});

describe("what is kept of a waiting card", () => {
  it("is read back as a turn, each call's label and price and the project whose close sealed it, or not at all", () => {
    fc.assert(
      fc.property(kept, (v) => {
        const note = readApprovalNote(JSON.parse(JSON.stringify(v ?? null)));
        if (note === null) return;
        if (note.closedIn === undefined)
          expect(Object.keys(note).sort()).toEqual(["calls", "turn", "v"]);
        else {
          expect(Object.keys(note).sort()).toEqual(["calls", "closedIn", "turn", "v"]);
          expect(typeof note.closedIn).toBe("string");
          expect(note.closedIn).not.toBe("");
        }
        expect(note.calls.length).toBeGreaterThan(0);
        for (const c of note.calls) {
          expect(
            Object.keys(c).every((k) => ["id", "label", "credits", "estimate"].includes(k)),
          ).toBe(true);
          expect(c.label.trim()).not.toBe("");
          if (c.credits !== undefined) expect(c.credits).toBeGreaterThanOrEqual(0);
          // Whether a price is an estimate is said of a price only.
          if (c.estimate !== undefined)
            expect([c.estimate, typeof c.credits]).toEqual([true, "number"]);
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
            estimate: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4, selector: (c) => c.id },
        ),
        fc.option(fc.string({ minLength: 1 })),
        (turn, calls, sealedIn) => {
          let note = approvalNote(
            turn,
            calls.map((c) => ({ call_id: c.id, name: c.name, arguments: {} }) as PendingApproval),
          );
          for (const c of calls)
            if (c.credits !== null) note = withPrice(note, c.id, c.credits, c.estimate);
          if (sealedIn !== null) note = sealedNote(note, sealedIn);
          expect(readApprovalNote(JSON.parse(JSON.stringify(note)))).toEqual(note);
        },
      ),
    );
  });
});

/** A card's note: a turn and up to four calls, each with its own id, some with a price. */
const aNote = fc
  .record({
    turn: fc.string({ minLength: 1 }),
    calls: fc.uniqueArray(
      fc.record(
        { id: fc.string({ minLength: 1 }), label, credits: fc.nat() },
        { requiredKeys: ["id", "label"] },
      ),
      { minLength: 1, maxLength: 4, selector: (c) => c.id },
    ),
  })
  .map((n): ApprovalNote => ({ v: 1, ...n }));

describe("the price a waiting call is said to have", () => {
  const asked = approvalNote("t1", [
    { call_id: "c1", name: "generate_video", arguments: {} } as PendingApproval,
  ]);

  it("is 'up to' one it cannot pass and 'about' one it can, as the card said it", () => {
    expect(waitedLine(withPrice(asked, "c1", 200))).toContain(
      "Generate a video (up to 200 credits)",
    );
    expect(waitedLine(withPrice(asked, "c1", 200, true))).toContain(
      "Generate a video (about 200 credits)",
    );
  });

  it("follows the last price the card showed, the word with it", () => {
    const estimate = withPrice(asked, "c1", 200, true);
    expect(withPrice(estimate, "c1", 200, true)).toBe(estimate);
    expect(waitedLine(withPrice(estimate, "c1", 200))).toContain("(up to 200 credits)");
  });
});

describe("a card's note as its calls are answered", () => {
  it("leaves out exactly the answered calls, in the card's order, and is gone with the last", () => {
    fc.assert(
      fc.property(
        aNote,
        fc.array(fc.string({ minLength: 1 }), { maxLength: 3 }),
        fc.nat(),
        (note, others, pick) => {
          const ids = [...note.calls.filter((_, i) => (pick >> i) & 1).map((c) => c.id), ...others];
          const left = withoutCalls(note, ids);
          const waiting = note.calls.filter((c) => !ids.includes(c.id));
          if (waiting.length === 0) expect(left).toBeNull();
          else expect(left).toEqual({ ...note, calls: waiting });
        },
      ),
    );
  });

  it("puts a call it could not take off back as it was, where the card listed it", () => {
    fc.assert(
      fc.property(aNote, fc.nat(), (note, i) => {
        const id = note.calls[i % note.calls.length].id;
        expect(withCallBack(withoutCalls(note, [id]), note, id)).toEqual(note);
      }),
    );
  });

  it("puts back only that call, once, and keeps what the note now says of every other", () => {
    fc.assert(
      fc.property(aNote, fc.nat(), fc.nat(), fc.nat(), fc.nat(), (earlier, i, drop, j, credits) => {
        const id = earlier.calls[i % earlier.calls.length].id;
        // Since the answer, other calls of the card were answered too, and the card showed a new price for one still
        // waiting.
        const answered = earlier.calls
          .filter((c, k) => c.id === id || (drop >> k) & 1)
          .map((c) => c.id);
        let now = withoutCalls(earlier, answered);
        if (now) now = withPrice(now, now.calls[j % now.calls.length].id, credits);
        const back = withCallBack(now, earlier, id);
        const calls = back?.calls ?? [];
        expect(calls.filter((c) => c.id === id)).toEqual(earlier.calls.filter((c) => c.id === id));
        expect(calls.filter((c) => c.id !== id)).toEqual(now?.calls ?? []);
        const order = calls.map((c) => earlier.calls.findIndex((e) => e.id === c.id));
        expect(order).toEqual([...order].sort((a, b) => a - b));
        expect(withCallBack(back, earlier, id)).toEqual(back);
      }),
    );
  });
});

describe("where a reopened turn says what its card was waiting for", () => {
  it("only for a note the close of that same project sealed, while no other open copy of it is known", () => {
    fc.assert(
      fc.property(
        aNote,
        fc.oneof(fc.constantFrom("p1", "p2", ""), fc.string()),
        where,
        (note, sealedIn, at) => {
          const sealed = sealedNote(note, sealedIn);
          const proven = sealedIn !== "" && at.project === sealedIn && !at.heldElsewhere;
          expect(shownNote(sealed, at)).toEqual(proven ? sealed : null);
        },
      ),
    );
  });

  it("never for a note as the chat keeps it while its card waits, however its calls were priced or answered since", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 1, maxLength: 4 }),
        fc.nat(),
        fc.nat(),
        where,
        (turn, ids, i, credits, at) => {
          const asked = approvalNote(
            turn,
            ids.map(
              (id) => ({ call_id: id, name: "generate_image", arguments: {} }) as PendingApproval,
            ),
          );
          const id = ids[i % ids.length];
          const priced = withPrice(asked, id, credits);
          const answered = withoutCalls(priced, [id]);
          const back = withCallBack(answered, priced, id);
          for (const note of [asked, priced, answered, back])
            expect(shownNote(note, at)).toBeNull();
        },
      ),
    );
  });

  it("for a note read back from a chat file, only where the file says the close of the project opened sealed it", () => {
    fc.assert(
      fc.property(kept, where, (v, at) => {
        const saved = JSON.parse(JSON.stringify(v ?? null));
        if (shownNote(readApprovalNote(saved), at) === null) return;
        expect(at.heldElsewhere).toBe(false);
        expect(at.project).toBeTruthy();
        expect(saved.closedIn).toBe(at.project);
      }),
    );
  });
});

// backlog#840: the rules for ending a reply that a new message replaced (store/replacedTurn.ts), whatever the reply held
// and whatever its runner had not run yet. chatNothingRuns.test.ts drives it through the real store; this file holds it
// to its rules on every shape of reply.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TranscriptPart } from "../api/types";
import { CONTEXT_TOO_LONG } from "../agent/compaction";
import { isNotRunAnswer, isStoppedAnswer } from "../lib/stopped";
import { unansweredCalls, type Turn } from "./chatTranscript";
import { closeReplaced } from "./replacedTurn";

type Part = Record<string, unknown>;

const ONE = "You sent a new message, so I did not run this.";
const MANY = "You sent a new message, so I did not run these.";

const ID = fc.constantFrom("c1", "c2", "c3", "c4");
const NAME = fc.constantFrom("video_ask", "get_timeline", "generate_image");

/** A part of a reply, and whether it is what an answer showed before it stopped part-way after its model call was
 *  charged: the text it wrote (`cut`), or the card of a "too long" answer whose call ran. */
const replyPart: fc.Arbitrary<{ part: TranscriptPart; paid: boolean }> = fc.oneof(
  fc.record({ id: ID, name: NAME }).map(({ id, name }) => ({
    part: { kind: "tool_call", call_id: id, name, args: { at: 1 } },
    paid: false,
  })),
  fc.record({ id: ID, name: NAME }).map(({ id, name }) => ({
    part: { kind: "tool_result", call_id: id, name, ok: true },
    paid: false,
  })),
  fc.boolean().map((cut) => ({
    part: cut ? { kind: "text", text: "Half a sent", cut: true } : { kind: "text", text: "Done." },
    paid: cut,
  })),
  fc
    .record({ ran: fc.boolean(), field: fc.constantFrom("error_code", "code") })
    .map(({ ran, field }) => ({
      part: { kind: "error", [field]: CONTEXT_TOO_LONG, ran },
      paid: ran,
    })),
  fc.constant({ part: { kind: "notice", code: "compacted", text: "Compacted." }, paid: false }),
);

/** A call the runner had not run: mostly one of the reply's ids, now and then one without an id. */
const unrunCall: fc.Arbitrary<Part> = fc.record({
  call_id: fc.oneof(
    { arbitrary: ID, weight: 8 },
    { arbitrary: fc.constant(""), weight: 1 },
    { arbitrary: fc.constant(undefined), weight: 1 },
  ),
  name: NAME,
  args: fc.record({ n: fc.integer({ min: 0, max: 9 }) }),
});

const cases = fc
  .record({
    parts: fc.array(replyPart, { maxLength: 8 }),
    status: fc.constantFrom("streaming", "awaiting", "done", "error", "interrupted"),
    unrun: fc.array(unrunCall, { maxLength: 5 }),
  })
  .map(({ parts, status, unrun }) => ({
    turn: {
      id: "t1",
      userText: "what is in the beach clip?",
      attachments: [],
      parts: parts.map((p) => p.part),
      status,
    } as Turn,
    paid: parts.map((p) => p.paid),
    unrun,
  }));

const RUNS = { numRuns: 500 };
const idOf = (p: Part) => String(p.call_id ?? "");
const answersOf = (parts: readonly Part[], id: string) =>
  parts.filter((p) => p.kind === "tool_result" && idOf(p) === id);
const callsOf = (parts: readonly Part[], id: string) =>
  parts.filter((p) => p.kind === "tool_call" && idOf(p) === id);

describe("closeReplaced: a reply a new message replaced", () => {
  it("is no longer live, and answers each call it never answered once, in the order the calls were asked", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun);
        expect(out.status).toBe("done");
        const answered = new Set(turn.parts.filter((p) => p.kind === "tool_result").map(idOf));
        const asked = unrun.map(idOf).filter(Boolean);
        // Only calls the runner had not run, never one the reply had answered, never one twice...
        expect(new Set(notRun).size).toBe(notRun.length);
        for (const id of notRun) {
          expect(asked).toContain(id);
          expect(answered.has(id)).toBe(false);
        }
        // ...and every one of those, in the order the runner had them.
        for (const id of asked) expect(answered.has(id) || notRun.includes(id)).toBe(true);
        const firstAsked = notRun.map((id) => asked.indexOf(id));
        expect(firstAsked).toEqual([...firstAsked].sort((a, b) => a - b));
      }),
      RUNS,
    );
  });

  it("shows each call it did not run as the model asked it, answered as not run, and owes the model nothing for it", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun);
        for (const id of notRun) {
          const asked = unrun.find((c) => idOf(c) === id)!;
          const answers = answersOf(out.parts, id);
          expect(answers).toHaveLength(1);
          const [answer] = answers;
          // The person's own action (it reads as a stopped call, never as a failure), and it says it never ran, to the
          // chat and to the model alike.
          expect(answer.ok).toBe(false);
          expect(isStoppedAnswer(answer)).toBe(true);
          expect(isNotRunAnswer(answer)).toBe(true);
          expect(isNotRunAnswer(answer.model_result)).toBe(true);
          expect(answer.name).toBe(asked.name);
          // The call itself is there before its answer: as the reply showed it, or as the model asked it.
          const shown = callsOf(out.parts, id);
          const before = callsOf(turn.parts, id);
          expect(shown).toHaveLength(Math.max(before.length, 1));
          if (!before.length)
            expect(shown[0]).toMatchObject({ name: asked.name, args: asked.args });
          expect(out.parts.indexOf(shown[0])).toBeLessThan(out.parts.indexOf(answer));
        }
        const owed = unansweredCalls([out]).map((o) => o.call_id);
        for (const c of unrun) expect(owed).not.toContain(idOf(c));
      }),
      RUNS,
    );
  });

  it("keeps what the reply showed, drops only an answer that stopped part-way and was paid for, and ends on one note", () => {
    fc.assert(
      fc.property(cases, ({ turn, paid, unrun }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun);
        if (!notRun.length) {
          // Nothing to answer: the reply is as it was, a paid answer that stopped part-way included, with no note.
          expect(out.parts).toEqual(turn.parts);
          return;
        }
        const kept = turn.parts.filter((_, i) => !paid[i]);
        expect(out.parts.slice(0, kept.length)).toEqual(kept);
        const added = out.parts.slice(kept.length);
        // After it: only the calls it did not run and their answers, then the note, once.
        for (const p of added.slice(0, -1)) {
          expect(["tool_call", "tool_result"]).toContain(p.kind);
          expect(notRun).toContain(idOf(p));
        }
        expect(added.at(-1)).toEqual({
          kind: "notice",
          code: "not_run",
          text: notRun.length === 1 ? ONE : MANY,
        });
        expect(out.parts.filter((p) => p.code === "not_run")).toHaveLength(1);
      }),
      RUNS,
    );
  });

  it("never changes the reply it was given, and ending the ended reply again adds nothing", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun }) => {
        const turnBefore = JSON.parse(JSON.stringify(turn));
        const unrunBefore = JSON.parse(JSON.stringify(unrun));
        const first = closeReplaced(turn, unrun);
        expect(turn).toEqual(turnBefore);
        expect(unrun).toEqual(unrunBefore);
        const again = closeReplaced(first.turn, unrun);
        expect(again.notRun).toEqual([]);
        expect(again.turn).toEqual(first.turn);
      }),
      RUNS,
    );
  });
});

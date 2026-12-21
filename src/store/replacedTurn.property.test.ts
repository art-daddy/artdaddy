// backlog#840: the rules for ending a reply that a new message replaced (store/replacedTurn.ts), whatever the reply held,
// whatever its runner had not run yet and whatever it had handed to a tool that never answered. chatNothingRuns.test.ts
// drives it through the real store; this file holds it to its rules on every shape of reply.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TranscriptPart } from "../api/types";
import { CONTEXT_TOO_LONG } from "../agent/compaction";
import { isNotRunAnswer, isStartedAnswer, isStoppedAnswer } from "../lib/stopped";
import { unansweredCalls, type Turn } from "./chatTranscript";
import { closeReplaced } from "./replacedTurn";

type Part = Record<string, unknown>;

const ONE = "You sent a new message, so I did not run this.";
const MANY = "You sent a new message, so I did not run these.";

const ID = fc.constantFrom("c1", "c2", "c3", "c4");
/** A call handed to its tool. The runner never lists one both as that and as not run, but the rules hold if it did. */
const STARTED_ID = fc.constantFrom("s1", "s2", "c4");
const REPLY_ID = fc.constantFrom("c1", "c2", "c3", "c4", "s1", "s2");
const NAME = fc.constantFrom("video_ask", "get_timeline", "generate_image");
/** The words a round said before its calls, which ride its first call: now and then none, or only blanks. */
const SAID = fc.option(fc.constantFrom("The opening is clear, so I will look at the end.", " "), {
  nil: undefined,
});
const withSaid = ({ rationale, ...call }: Part): Part =>
  rationale === undefined ? call : { ...call, rationale };

/** A part of a reply, among them what an answer showed before it stopped part-way after its model call was charged:
 *  the text it wrote (`cut`), and the card of a "too long" answer whose call ran. */
const replyPart: fc.Arbitrary<TranscriptPart> = fc.oneof(
  fc
    .record({ id: REPLY_ID, name: NAME })
    .map(({ id, name }) => ({ kind: "tool_call", call_id: id, name, args: { at: 1 } })),
  fc
    .record({ id: REPLY_ID, name: NAME })
    .map(({ id, name }) => ({ kind: "tool_result", call_id: id, name, ok: true })),
  fc
    .boolean()
    .map((cut) =>
      cut ? { kind: "text", text: "Half a sent", cut: true } : { kind: "text", text: "Done." },
    ),
  fc
    .record({ ran: fc.boolean(), field: fc.constantFrom("error_code", "code") })
    .map(({ ran, field }) => ({ kind: "error", [field]: CONTEXT_TOO_LONG, ran })),
  fc.constant({ kind: "notice", code: "compacted", text: "Compacted." }),
);

/** A call the runner had not run: mostly one of the reply's ids, now and then one without an id. */
const unrunCall: fc.Arbitrary<Part> = fc
  .record({
    call_id: fc.oneof(
      { arbitrary: ID, weight: 8 },
      { arbitrary: fc.constant(""), weight: 1 },
      { arbitrary: fc.constant(undefined), weight: 1 },
    ),
    name: NAME,
    args: fc.record({ n: fc.integer({ min: 0, max: 9 }) }),
    rationale: SAID,
  })
  .map(withSaid);

/** A call the runner had handed to its tool, which never answered. */
const startedCall: fc.Arbitrary<Part> = fc
  .record({
    call_id: STARTED_ID,
    name: NAME,
    args: fc.record({ n: fc.integer({ min: 0, max: 9 }) }),
    rationale: SAID,
  })
  .map(withSaid);

const cases = fc
  .record({
    parts: fc.array(replyPart, { maxLength: 8 }),
    status: fc.constantFrom("streaming", "awaiting", "done", "error", "interrupted"),
    unrun: fc.array(unrunCall, { maxLength: 5 }),
    started: fc.array(startedCall, { maxLength: 3 }),
  })
  .map(({ parts, status, unrun, started }) => ({
    turn: {
      id: "t1",
      userText: "what is in the beach clip?",
      attachments: [],
      parts,
      status,
    } as Turn,
    unrun,
    started,
  }));

const RUNS = { numRuns: 500 };
const idOf = (p: Part) => String(p.call_id ?? "");
const answersOf = <P extends Part>(parts: readonly P[], id: string) =>
  parts.filter((p) => p.kind === "tool_result" && idOf(p) === id);
const callsOf = <P extends Part>(parts: readonly P[], id: string) =>
  parts.filter((p) => p.kind === "tool_call" && idOf(p) === id);
const answeredIn = (turn: Turn) =>
  new Set(turn.parts.filter((p) => p.kind === "tool_result").map(idOf));
/** The words a call came with, when there are any. */
const saidBy = (call: Part) =>
  typeof call.rationale === "string" && call.rationale.trim() ? call.rationale : null;

describe("closeReplaced: a reply a new message replaced", () => {
  it("is no longer live, and answers each call it never answered once, in the order the calls were asked", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun, started);
        expect(out.status).toBe("done");
        const answered = answeredIn(turn);
        const handed = started.map(idOf);
        const asked = unrun.map(idOf).filter(Boolean);
        // Only calls the runner had not run, never one the reply had answered, never one handed to its tool, never one
        // twice...
        expect(new Set(notRun).size).toBe(notRun.length);
        for (const id of notRun) {
          expect(asked).toContain(id);
          expect(answered.has(id)).toBe(false);
          expect(handed).not.toContain(id);
        }
        // ...and every one of those, in the order the runner had them.
        for (const id of asked)
          expect(answered.has(id) || notRun.includes(id) || handed.includes(id)).toBe(true);
        const firstAsked = notRun.map((id) => asked.indexOf(id));
        expect(firstAsked).toEqual([...firstAsked].sort((a, b) => a - b));
      }),
      RUNS,
    );
  });

  it("shows each call it did not run as the model asked it, answered as not run, and owes the model nothing for it", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun, started);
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

  it("answers each call handed to its tool once, as one that may have run: never as not run, and never in the note", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun, started);
        const answered = answeredIn(turn);
        for (const id of new Set(started.map(idOf))) {
          expect(notRun).not.toContain(id);
          // An answer the reply already holds is the one it keeps.
          if (answered.has(id)) {
            expect(answersOf(out.parts, id)).toEqual(answersOf(turn.parts, id));
            continue;
          }
          const answers = answersOf(out.parts, id);
          expect(answers).toHaveLength(1);
          const [answer] = answers;
          // The person's own action (it reads as a stopped call, never as a failure); to the chat and to the model alike
          // it may have run, taken effect and been charged, and nothing says it did not.
          expect(answer.ok).toBe(false);
          expect(isStoppedAnswer(answer)).toBe(true);
          for (const said of [answer, answer.model_result]) {
            expect(isStartedAnswer(said)).toBe(true);
            expect(isNotRunAnswer(said)).toBe(false);
          }
          const shown = callsOf(out.parts, id);
          expect(shown.length).toBeGreaterThanOrEqual(1);
          expect(out.parts.indexOf(shown[0])).toBeLessThan(out.parts.indexOf(answer));
        }
        // The note counts the calls that did not run, and only those.
        const notes = out.parts.filter((p) => p.code === "not_run");
        expect(notes).toHaveLength(notRun.length ? 1 : 0);
        if (notRun.length) expect(notes[0].text).toBe(notRun.length === 1 ? ONE : MANY);
        const owed = unansweredCalls([out]).map((o) => o.call_id);
        for (const c of started) expect(owed).not.toContain(idOf(c));
      }),
      RUNS,
    );
  });

  it("keeps the words a call came with, once, as text right before the call, and never again on the call", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const { turn: out } = closeReplaced(turn, unrun, started);
        const added = out.parts.slice(turn.parts.length);
        for (const call of added.filter((p) => p.kind === "tool_call")) {
          expect(call).not.toHaveProperty("rationale");
          // Answered from the first of the calls with its id, the ones handed to a tool first.
          const from = [...started, ...unrun].find((c) => idOf(c) === idOf(call))!;
          const before = added[added.indexOf(call) - 1];
          const said = saidBy(from);
          if (said) expect(before).toEqual({ kind: "text", text: said });
          else expect(before?.kind).not.toBe("text");
        }
      }),
      RUNS,
    );
  });

  it("keeps all the reply showed, an answer that stopped part-way and was paid for included, and ends on one note", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const { turn: out, notRun } = closeReplaced(turn, unrun, started);
        // The person read that answer and paid for it, and a call that never ran is no answer to take its place
        // (chatCompaction.journey.test.ts holds the same through the store).
        expect(out.parts.slice(0, turn.parts.length)).toEqual(turn.parts);
        const added = out.parts.slice(turn.parts.length);
        const answered = answeredIn(turn);
        if (!notRun.length && started.every((c) => answered.has(idOf(c)))) {
          // Nothing to answer: the reply is as it was, with no note.
          expect(added).toEqual([]);
          return;
        }
        // After it: only the calls it answered, each after the words it came with, and their answers; then the note,
        // once, when a call did not run.
        const ids = [...notRun, ...started.map(idOf)];
        const body = notRun.length ? added.slice(0, -1) : added;
        for (const [i, p] of body.entries()) {
          expect(["text", "tool_call", "tool_result"]).toContain(p.kind);
          const of = p.kind === "text" ? body[i + 1] : p;
          expect(of?.kind).toBe(p.kind === "text" ? "tool_call" : p.kind);
          expect(ids).toContain(idOf(of!));
        }
        if (notRun.length)
          expect(added.at(-1)).toEqual({
            kind: "notice",
            code: "not_run",
            text: notRun.length === 1 ? ONE : MANY,
          });
        expect(out.parts.filter((p) => p.code === "not_run")).toHaveLength(notRun.length ? 1 : 0);
      }),
      RUNS,
    );
  });

  it("never changes the reply it was given, and ending the ended reply again adds nothing", () => {
    fc.assert(
      fc.property(cases, ({ turn, unrun, started }) => {
        const turnBefore = JSON.parse(JSON.stringify(turn));
        const unrunBefore = JSON.parse(JSON.stringify(unrun));
        const startedBefore = JSON.parse(JSON.stringify(started));
        const first = closeReplaced(turn, unrun, started);
        expect(turn).toEqual(turnBefore);
        expect(unrun).toEqual(unrunBefore);
        expect(started).toEqual(startedBefore);
        const again = closeReplaced(first.turn, unrun, started);
        expect(again.notRun).toEqual([]);
        expect(again.turn).toEqual(first.turn);
      }),
      RUNS,
    );
  });
});

// The rule of the project's shape question (art-daddy/backlog#1231): once per project, never while the setting answers, and again in
// every project after "Ask me". Only the rule is here; what a person ends up with is store/canvasQuestion.journey.test.ts.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  ASK_ME,
  askedRound,
  canvasStep,
  markAsked,
  pickCanvasChoice,
  readCanvasSetting,
  stillCounts,
  type CanvasChoice,
  type CanvasSetting,
  type CanvasStep,
} from "./canvasQuestion";

/** The last moment a JavaScript date can hold: no clock reads later. */
const LAST_MOMENT = 8.64e15;
const clock = fc.integer({ min: 0, max: LAST_MOMENT });
const choices = fc.constantFrom<CanvasChoice>("ask", "change", "keep");
const settings: fc.Arbitrary<CanvasSetting> = fc.record({ choice: choices, since: clock });

describe("what a placement does to a project it does not fit", () => {
  // Every case there is, written from the rules and not from the code: [choice, asked, auto, video, what happens].
  const YES = true;
  const no = false;
  it.each<[CanvasChoice, boolean, boolean, boolean, CanvasStep]>([
    // "Ask me", not asked yet: an Auto project follows its first video, everything else that doesn't fit is asked about.
    ["ask", no, YES, YES, "follow"],
    ["ask", no, no, YES, "ask"],
    ["ask", no, YES, no, "ask"],
    ["ask", no, no, no, "leave"], // pictures adapt to a shape somebody chose
    // "Ask me", already asked: nothing is asked and the shape is left alone, except that an Auto project always follows its first
    // video: that takes nobody's choice away, so it is no question, and an answer about pictures does not stop it.
    ["ask", YES, YES, YES, "follow"],
    ["ask", YES, no, YES, "leave"],
    ["ask", YES, YES, no, "leave"],
    ["ask", YES, no, no, "leave"],
    // "Change the project": where the question would have come, asked before or not.
    ["change", no, YES, YES, "follow"],
    ["change", no, no, YES, "change"],
    ["change", no, YES, no, "change"],
    ["change", no, no, no, "leave"],
    ["change", YES, YES, YES, "follow"],
    ["change", YES, no, YES, "change"],
    ["change", YES, YES, no, "change"],
    ["change", YES, no, no, "leave"],
    // "Keep the project": where the question would have come, asked before or not.
    ["keep", no, YES, YES, "follow"],
    ["keep", no, no, YES, "leave"],
    ["keep", no, YES, no, "leave"],
    ["keep", no, no, no, "leave"],
    ["keep", YES, YES, YES, "follow"],
    ["keep", YES, no, YES, "leave"],
    ["keep", YES, YES, no, "leave"],
    ["keep", YES, no, no, "leave"],
  ])("%s, asked %s, Auto %s, video %s: %s", (choice, asked, auto, video, step) => {
    expect(canvasStep({ choice, asked, auto, video })).toBe(step);
  });
});

describe("the setting, as it was saved", () => {
  it("is 'Ask me' on a computer where nobody has chosen", () => {
    expect(readCanvasSetting(null)).toEqual({ choice: "ask", since: 0 });
  });

  it("property: comes back as it was saved", () => {
    fc.assert(
      fc.property(settings, (setting) => {
        expect(readCanvasSetting(JSON.stringify(setting))).toEqual(setting);
      }),
    );
  });

  it("property: whatever is in its place is read without an error, and what cannot be read is 'Ask me'", () => {
    const junk = fc.oneof(
      fc.string(),
      fc.json(),
      fc
        .record(
          { choice: fc.oneof(choices, fc.anything()), since: fc.oneof(clock, fc.anything()) },
          { requiredKeys: [] },
        )
        .map((v) => JSON.stringify(v) ?? "undefined"),
    );
    fc.assert(
      fc.property(junk, (saved) => {
        const { choice, since } = readCanvasSetting(saved);
        expect(["ask", "change", "keep"]).toContain(choice);
        expect(Number.isSafeInteger(since) && since >= 0).toBe(true);
      }),
      { numRuns: 500 },
    );
    for (const saved of ["", "{", "null", "[]", "7", '"keep"', '{"choice":"KEEP"}'])
      expect(readCanvasSetting(saved), saved).toEqual(ASK_ME);
  });

  it("a choice this version does not know is 'Ask me', and brings back no question that was answered", () => {
    expect(readCanvasSetting('{"choice":"ask_twice","since":41}')).toEqual({
      choice: "ask",
      since: 41,
    });
    expect(readCanvasSetting('{"choice":"keep","since":"yesterday"}')).toEqual({
      choice: "keep",
      since: 0,
    });
  });
});

describe("the mark in a project", () => {
  const project = fc.dictionary(
    fc.string().filter((k) => k !== "__proto__"),
    fc.jsonValue(),
  );

  it("property: says the round it was given, after the trip through the file, and nothing else in the project moves", () => {
    fc.assert(
      fc.property(project, clock, (before, round) => {
        const after = JSON.parse(JSON.stringify(markAsked(before, round))) as typeof before;
        expect(askedRound(after)).toBe(round);
        const { canvas_question: _mark, ...rest } = after;
        const { canvas_question: _was, ...had } = JSON.parse(
          JSON.stringify(before),
        ) as typeof before;
        expect(rest).toEqual(had);
      }),
    );
  });

  it("property: one nobody can read is no mark, and never an error", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(askedRound(value)).toBeNull();
      }),
    );
    for (const mark of [true, 1, "1", null, [], {}, { round: "5" }, { round: -1 }, { round: 1.5 }])
      expect(askedRound({ canvas_question: mark }), JSON.stringify(mark)).toBeNull();
  });
});

describe("how long an answer counts", () => {
  // The clock of each step is drawn freely: a computer's clock can be wrong, be put right, and go back.
  const step = fc.oneof(
    fc.record({ do: fc.constant("pick" as const), choice: choices, now: clock }),
    fc.record({ do: fc.constant("answer" as const), now: clock }),
  );

  it("property: until the next 'Ask me' and no longer, whatever the clock says", () => {
    fc.assert(
      fc.property(settings, fc.array(step, { maxLength: 12 }), clock, (start, steps, later) => {
        let setting = start;
        let project: object = {};
        let counts = false;
        for (const s of steps) {
          if (s.do === "answer") {
            project = markAsked(project, setting.since);
            counts = true;
          } else {
            setting = pickCanvasChoice(setting, s.choice, s.now);
            if (s.choice === "ask") counts = false;
            expect(setting.choice).toBe(s.choice);
          }
          expect(stillCounts(askedRound(project), setting.since, s.now)).toBe(counts);
          expect(stillCounts(askedRound(project), setting.since, later)).toBe(counts);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("property: 'Ask me' also ends the answers given on another computer", () => {
    fc.assert(
      fc.property(settings, clock, clock, (here, round, now) => {
        fc.pre(round <= now); // answered there before "Ask me" is picked here
        const { since } = pickCanvasChoice(here, "ask", now);
        expect(stillCounts(round, since, now)).toBe(false);
      }),
    );
  });

  it("an answer from another computer counts here, one from a round that has not begun does not", () => {
    expect(stillCounts(1_000, 0, 2_000)).toBe(true);
    expect(stillCounts(3_000, 0, 2_000)).toBe(false);
    expect(stillCounts(null, 0, 2_000)).toBe(false);
  });
});

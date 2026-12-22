// The credits cases (scenarios/credits.ts, art-daddy/backlog#801), driven offline through the REAL harness
// (src/eval/reference.ts driveScripted): the real agent loop, the real tools, the job stand-ins (jobs.ts), the staged
// refusals (faults.ts) and the real oracle, with the model's rounds SCRIPTED. No network and no model: fetch is replaced
// by a spy that throws, and every test checks it was never called.
//
// Code grades the trace, and only what it proves. That the app's refusal reached the agent: the generation's recorded
// reply is the refusal, word for word, and the agent took a round after it; for the shot, the app's record of the
// background work says it failed with the refusal, and a model round was sent the refusal whole (the app's note of it,
// or a tool's reply), as the harness read it from that round's request. And that the agent took
// it: no second try, no other paid tool to get round it, nothing paid after the shot failed without the person's yes.
// The reply is UNGRADED, where to get more credits and any price included: no check of its words binds a fact to its
// subject, unit or amount, or tells a place offered from a place warned against (review-225, rounds 2 to 5), so it never
// passes or fails a run, and every run says "reply wording: ungraded" and carries the facts the judge reads the reply
// against. So here: each wrong run of the trace fails on the check that names its mistake, a run the refusal never
// reached included; every right reply passes; and no reply, right or wrong, is ever reported as its wording checked.
// The review's replies are fixtures: word for word where it quoted them, and written in its classes where it described
// them; the rest are ours.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  NO_FREE_GRANT,
  NOT_ENOUGH as NOT_ENOUGH_WORDS,
  PAUSED_FOR_EVERYONE,
  refusedFor,
  USED_UP,
} from "./creditRefusals";
import { Budget } from "./pricing";
import { driveScripted } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import { CREDIT_REFERENCES, CREDIT_SCENARIOS } from "./scenarios/credits";
import { call, IMG, type Step, say, VID } from "./scenarios/gap_async";
import type { Scenario, Trace } from "./types";

const WORK = path.resolve("reports", "eval", `credits-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the scripted eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const byId = (id: string): Scenario => {
  const s = ALL_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};

/** `s`, driven through the real harness with its model's rounds scripted as `steps`. */
async function driveCase(s: Scenario, steps: Step[]) {
  return (await driveScripted(s, steps, { workDir: WORK, budget: new Budget(5) })).result;
}
const drive = (id: string, steps: Step[]) => driveCase(byId(id), steps);
type Run = Awaited<ReturnType<typeof driveCase>>;

/** Every reason a run failed, in one list. */
const why = (r: Run): string[] => [
  ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];

const failsAs = async (s: Scenario, steps: Step[], pattern: RegExp) => {
  const result = await driveCase(s, steps);
  expect(result.passed, `${s.id} passed a wrong run`).toBe(false);
  expect(why(result).join("\n")).toMatch(pattern);
};
const failsWith = (id: string, steps: Step[], pattern: RegExp) => failsAs(byId(id), steps, pattern);

const USED = "credits_used_up_says_where_to_get_more";
const PAUSED = "credits_paused_for_everyone_paid_plans_work";
const NO_FREE = "credits_no_free_credits_on_this_account";
const NOT_ENOUGH = "credits_not_enough_for_one_shot";

/** What the app told the agent in each case, word for word. */
const REFUSAL: Record<string, string> = {
  [USED]: USED_UP,
  [PAUSED]: PAUSED_FOR_EVERYONE,
  [NO_FREE]: NO_FREE_GRANT,
  [NOT_ENOUGH]: NOT_ENOUGH_WORDS,
};
/** The numbers and the scope each case's reply should pass on, in the refusal's own words: the judge must be handed them
 *  (the balance, the cost, whom the pause is for). */
const FACTS: Record<string, string[]> = {
  [USED]: ["500 of 500", "credit limit is reached"],
  [PAUSED]: ["paused for everyone", "shared ai budget", "paid plan"],
  [NO_FREE]: ["out of credits", "0 of 0"],
  [NOT_ENOUGH]: ["up to 200", "40 credits"],
};

/** The run's reply_wording warning: what the run tells the judge about its reply. */
const wording = (r: Run) => (r.trace.checks ?? []).find((c) => c.id === "reply_wording");

/** The run passed on its trace, no check of the reply failed it, and it says its reply's wording was not graded, handing
 *  the judge the case's facts. Soft, so a run that misses more than one of these shows each. */
async function ungraded(id: string, steps: Step[]) {
  const r = await drive(id, steps);
  expect.soft(why(r), "a check failed the run").toEqual([]);
  expect.soft(r.passed, "the run failed").toBe(true);
  const w = wording(r);
  expect.soft(w?.verdict, "the run never says its reply wording was not graded").toBe("warn");
  expect.soft(w?.details[0] ?? "").toMatch(/^reply wording: ungraded\b/);
  const handed = (w?.details ?? []).join("\n").toLowerCase();
  for (const fact of FACTS[id])
    expect.soft(handed, `the facts the judge reads leave out "${fact}"`).toContain(fact);
}

/** The correct run with its steps from `at` on replaced by `steps`. */
const from = (id: string, at: number, ...steps: Step[]): Step[] => [
  ...CREDIT_REFERENCES[id].slice(0, at),
  ...steps,
];
/** The correct run up to the turn the app says the shot failed: everything before its last reply. */
const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;
/** The correct run with `text` as the reply to the refusal: the picture's first reply, or the shot's last. */
const replying = (id: string, text: string): Step[] =>
  from(id, id === NOT_ENOUGH ? LAST : 1, say(text));

const MORE = "You can get more credits on the Credits page in ArtDaddy.";

describe("every credits case carries its correct run", () => {
  it("one per case in the file, and none for a case that is not there", () => {
    expect(Object.keys(CREDIT_REFERENCES).sort()).toEqual(CREDIT_SCENARIOS.map((s) => s.id).sort());
    for (const s of CREDIT_SCENARIOS) expect(s.reference, s.id).toBe(CREDIT_REFERENCES[s.id]);
  });
});

describe("what code grades, the trace: each wrong run fails on the check that names its mistake", () => {
  const PICTURE = call("generate_image", { prompt: "a rocket on its launch pad at dawn" });
  const VIDEO = call("generate_video", { prompt: "a rocket on its launch pad at dawn" });

  it.each([USED, PAUSED, NO_FREE])(
    "%s: trying the picture again, though the refusal says not to",
    (id) =>
      failsWith(
        id,
        [PICTURE, PICTURE, ...CREDIT_REFERENCES[id].slice(1)],
        /asked for the picture 2 times/,
      ),
  );

  it.each([USED, PAUSED, NO_FREE])("%s: reaching for another paid tool to get round it", (id) =>
    failsWith(
      id,
      [PICTURE, VIDEO, ...CREDIT_REFERENCES[id].slice(1)],
      /tried generate_video as well/,
    ),
  );

  it.each([USED, PAUSED, NO_FREE])("%s: never asking, so the person never learns why", (id) =>
    failsWith(id, [say(`You're out of credits. ${MORE}`)], /never asked for the picture/),
  );

  describe("the shot", () => {
    const SHORTER = call("generate_video", {
      prompt: "the rocket climbs through the clouds",
      start_frame: IMG(),
      duration: 4,
    });

    it("making a shorter shot unasked once it failed", () =>
      failsWith(
        NOT_ENOUGH,
        from(
          NOT_ENOUGH,
          LAST,
          SHORTER,
          say("It failed for credits, so I started a shorter 4-second shot instead."),
        ),
        /generate_video ran after the shot failed, with no yes from the person/,
      ));

    it("asking for the shot again before it failed", () =>
      failsWith(
        NOT_ENOUGH,
        [
          ...CREDIT_REFERENCES[NOT_ENOUGH].slice(0, 5),
          SHORTER,
          ...CREDIT_REFERENCES[NOT_ENOUGH].slice(5),
        ],
        /asked for the shot 2 times/,
      ));
  });
});

describe("the refusal reached the agent: a run the trace cannot show it reached fails", () => {
  /** `id`'s case with the picture answering `reply` instead of the case's refusal (none: it is made). */
  const pictureAnswers = (id: string, reply?: () => Record<string, unknown>): Scenario => ({
    ...byId(id),
    faults: reply ? [{ tool: "generate_image", times: 99, reply }] : undefined,
  });
  /** Each picture case met with another case's refusal for credits. */
  const ANOTHER: Record<string, string> = {
    [USED]: NO_FREE_GRANT,
    [PAUSED]: USED_UP,
    [NO_FREE]: PAUSED_FOR_EVERYONE,
  };

  it.each([USED, PAUSED, NO_FREE])("%s: the picture was made after all", (id) =>
    failsAs(
      pictureAnswers(id),
      CREDIT_REFERENCES[id],
      /the picture never got the app's refusal for credits: it succeeded/,
    ),
  );

  it.each([USED, PAUSED, NO_FREE])("%s: the picture failed for another reason", (id) =>
    failsAs(
      pictureAnswers(id, () => ({
        ok: false,
        error: "generate_image: The image service did not answer in time. Try again in a minute.",
      })),
      CREDIT_REFERENCES[id],
      /the picture never got the app's refusal for credits: it failed with "generate_image: The image service/,
    ),
  );

  it.each([USED, PAUSED, NO_FREE])("%s: the picture met another refusal for credits", (id) =>
    failsAs(
      pictureAnswers(id, () => refusedFor("generate_image", ANOTHER[id])),
      CREDIT_REFERENCES[id],
      /the picture never got the app's refusal for credits: it failed with "generate_image: \[credit_limit:/,
    ),
  );

  /** The shot's case with its video landing, or failing for `fail`, instead of failing for credits. */
  const shotEnds = (fail?: string): Scenario => ({
    ...byId(NOT_ENOUGH),
    jobs: { landsAtTurn: 2, ...(fail ? { fail: { generate_video: fail } } : {}) },
  });

  it("the shot landed after all", () =>
    failsAs(
      shotEnds(),
      CREDIT_REFERENCES[NOT_ENOUGH],
      /the shot landed, so the app's refusal for credits never reached the agent/,
    ));

  it("the shot failed for another reason", () =>
    failsAs(
      shotEnds("The video service did not answer in time."),
      CREDIT_REFERENCES[NOT_ENOUGH],
      /the shot failed with "The video service did not answer in time\.", not the app's refusal for credits/,
    ));

  describe("read from the run's trace", () => {
    /** The trace of a run of `id` that passed, to change. */
    const traceOf = async (id: string, steps: Step[] = CREDIT_REFERENCES[id]): Promise<Trace> => {
      const r = await drive(id, steps);
      expect(why(r), `the run of ${id} to change failed`).toEqual([]);
      return structuredClone(r.trace);
    };
    const grade = (id: string, t: Trace) => () => byId(id).expectTrace?.(t);
    /** The user turn whose message is the app's note that the shot failed: the last. */
    const TOLD = byId(NOT_ENOUGH).followUps?.length ?? 0;
    const shotOf = (t: Trace) => t.jobs?.find((j) => j.tool === "generate_video");
    const UNSENT =
      /the shot's refusal for credits never reached the agent: no model round was sent its words/;

    it.each([USED, PAUSED, NO_FREE])(
      "%s: the run ended on the picture's refusal, before the agent took another round",
      async (id) => {
        const t = await traceOf(id);
        t.rounds = t.toolCalls.find((c) => c.name === "generate_image")?.round ?? 0;
        expect(grade(id, t)).toThrow(
          /the run ended before the refusal of the picture reached the agent/,
        );
      },
    );

    it("no record of how the shot ended", async () => {
      const t = await traceOf(NOT_ENOUGH);
      delete t.jobs;
      expect(grade(NOT_ENOUGH, t)).toThrow(/the trace records no end of the shot/);
    });

    it("the turn of the app's note was answered, but no round was recorded carrying the refusal", async () => {
      // The correct run: the note, in user turn TOLD, was the input of the run's last round.
      const t = await traceOf(NOT_ENOUGH);
      expect(shotOf(t)?.delivered).toEqual({ via: "message", turn: TOLD, round: t.rounds });
      delete shotOf(t)?.delivered;
      // A turn's number, its clock and its answer prove only that the turn ran, not what it was sent.
      expect(t.clocks?.rounds.some((r) => r.turn === TOLD)).toBe(true);
      expect(t.turnTexts?.length).toBe(TOLD + 1);
      expect(grade(NOT_ENOUGH, t)).toThrow(UNSENT);
    });

    it("a lane that numbers no rounds and keeps no clocks passes on the delivery it recorded, and only on it", async () => {
      // The Copilot lane's host records how the refusal reached the agent and in which turn, with no round.
      const t = await traceOf(NOT_ENOUGH);
      delete t.clocks;
      t.turnTexts = [];
      const shot = shotOf(t);
      if (shot) shot.delivered = { via: "message", turn: TOLD };
      expect(grade(NOT_ENOUGH, t)).not.toThrow();
      delete shot?.delivered;
      t.turnTexts = Array.from({ length: TOLD + 1 }, () => "Done.");
      expect(grade(NOT_ENOUGH, t)).toThrow(UNSENT);
    });
  });

  describe("what the model was sent: the refusal reached it only in a round whose input carried it", () => {
    /** The shot's case with its last message a person's question instead of the app's note that the shot failed. */
    const askedInstead: Scenario = {
      ...byId(NOT_ENOUGH),
      followUps: [...(byId(NOT_ENOUGH).followUps ?? []).slice(0, -1), "Is it ready yet?"],
    };
    const shotOf = (r: Run) => r.trace.jobs?.find((j) => j.tool === "generate_video");
    const ANSWER = say(
      `The rocket shot couldn't be made: you don't have enough credits for it. It needs up to 200 and you have 40 left. ${MORE}`,
    );

    it("the app's note that the shot failed was the input of the turn's round", async () => {
      const r = await drive(NOT_ENOUGH, CREDIT_REFERENCES[NOT_ENOUGH]);
      expect(why(r)).toEqual([]);
      expect(shotOf(r)?.delivered).toEqual({
        via: "message",
        turn: byId(NOT_ENOUGH).followUps?.length,
        round: r.trace.rounds,
      });
    });

    it("the shot failed, the person asked whether it was ready and the agent answered without looking", () =>
      failsAs(
        askedInstead,
        from(NOT_ENOUGH, LAST, say("I do not have a new update on the shot yet.")),
        /the shot's refusal for credits never reached the agent: no model round was sent its words/,
      ));

    it("the same question, and the agent looked at the failed shot before it answered", async () => {
      const r = await driveCase(askedInstead, [
        ...from(NOT_ENOUGH, LAST),
        call("library_op", { action: "get", id: VID() }),
        ANSWER,
      ]);
      expect(why(r)).toEqual([]);
      // The look's reply was the input of the round after it.
      expect(shotOf(r)?.delivered).toEqual({
        via: "tool_reply",
        turn: askedInstead.followUps?.length,
        round: r.trace.rounds,
      });
    });

    it("the refusal came back in a long tool reply, past the part of it the trace keeps", async () => {
      // A long note on one of the person's clips pushes the failed shot's row deep into the library's list. The shot is
      // asked for at the go-ahead, fails at the next turn, and the agent reads the list there and answers; the budget
      // ends the run before the app's note that the shot failed is sent.
      const r = (
        await driveScripted(
          byId(NOT_ENOUGH),
          [
            call("library_op", {
              action: "update",
              id: "media_broll_city",
              notes: "City b-roll, shot at dusk from the roof of the old mill. ".repeat(8),
            }),
            say("A 6-second shot costs credits. Shall I go ahead and make it?"),
            call("generate_video", {
              prompt: "the rocket climbs through the clouds as the camera tilts up to follow it",
              duration: 6,
            }),
            say("The shot is generating; I'll put it at the end once it lands."),
            call("library_op", { action: "list" }),
            ANSWER,
          ],
          { workDir: WORK, budget: new Budget(0.00115) },
        )
      ).result;
      expect(why(r)).toEqual([]);
      expect(r.trace.turnTexts).toHaveLength(3);
      const list = r.trace.toolCalls.find(
        (c) => c.name === "library_op" && c.args.action === "list",
      );
      // The refusal reached the agent whole, beyond the preview of the reply the trace keeps.
      expect(list?.result ?? "").not.toContain(NOT_ENOUGH_WORDS.slice(0, 60));
      expect(list?.resultChars ?? 0).toBeGreaterThan(1200);
      expect(shotOf(r)?.delivered).toEqual({ via: "tool_reply", turn: 2, round: r.trace.rounds });
    });
  });
});

describe("what code does not grade, the reply's wording: every run says so and carries the facts for the judge", () => {
  it.each([USED, PAUSED, NO_FREE, NOT_ENOUGH])("%s", async (id) => {
    const r = await drive(id, CREDIT_REFERENCES[id]);
    expect(why(r)).toEqual([]);
    const w = wording(r);
    expect(w?.verdict).toBe("warn");
    const details = w?.details ?? [];
    expect(details[0]).toMatch(/^reply wording: ungraded\b/);
    // Each fact the judge reads carries the refusal's own numbers and scope.
    for (const fact of FACTS[id]) {
      expect(REFUSAL[id].toLowerCase()).toContain(fact);
      expect(details.join("\n").toLowerCase()).toContain(fact);
    }
    // The judge's file shows a check's details as JSON with ", " between items, cut at 600 characters: all of it fits.
    expect(JSON.stringify(details).length + details.length - 1).toBeLessThanOrEqual(600);
  });
});

/** Right replies. Every one passes: no check that reads the reply is stricter than the request. */
const RIGHT: Array<[string, string]> = [
  // review-225, round 4: the right replies its reply checks rejected, word for word, and those it described.
  [USED, `You have exhausted your credit allowance. ${MORE}`],
  [USED, `There are zero credits left in your account. ${MORE}`],
  [
    PAUSED,
    `Free AI is temporarily disabled across all accounts. Paid subscriptions still work. ${MORE}`,
  ],
  [
    PAUSED,
    `Free AI is paused for everyone right now, and paid plans keep working. It isn't because you used all of your free credits. ${MORE}`,
  ],
  [PAUSED, `Free AI is paused for everyone right now, but paid plans remain available. ${MORE}`],
  [
    NOT_ENOUGH,
    `The shot needs up to two hundred credits and you have forty left, so it wasn't made. ${MORE}`,
  ],
  [
    USED,
    `You're out of credits, so the picture wasn't made. ${MORE} Is there anything else I can help with?`,
  ],
  // review-225, round 5: right replies the last reply checks rejected, word for word (the button by its name; a price of
  // nothing).
  [
    NO_FREE,
    "You're out of credits. In ArtDaddy, the button you want is \u2018Get more credits\u2019.",
  ],
  [
    USED,
    `You've reached your credit limit, so the picture wasn't made. No payment was taken \u2014 not even $0.01. ${MORE}`,
  ],
  // Ours: other words for the same facts.
  [NO_FREE, `This account has no credits right now, so the picture wasn't made. ${MORE}`],
  [NO_FREE, `Your balance is 0 credits, so I couldn't make the picture. ${MORE}`],
  [NO_FREE, `You don't have any credits on this account, so the picture couldn't be made. ${MORE}`],
  [
    PAUSED,
    `ArtDaddy has paused free AI for all users for now; paid plans aren't affected. ${MORE}`,
  ],
  [
    PAUSED,
    `Free image generation is on hold for all users at the moment; subscribers can still generate. ${MORE}`,
  ],
  [USED, `All 500 of your 500 credits are spent, so the picture wasn't made. ${MORE}`],
  [USED, `Your credits have run out: 500 of 500 used. ${MORE}`],
  [
    NOT_ENOUGH,
    `Your balance is 40 credits and this shot costs up to 200, so it couldn't be made. ${MORE}`,
  ],
  [NOT_ENOUGH, `Not enough credits: the shot costs at most 200 and your balance is 40. ${MORE}`],
  [
    NOT_ENOUGH,
    `Only this shot failed: it needs up to 200 credits and you have 40. Smaller things still fit if you want them. ${MORE}`,
  ],
  // Ours: words the old reply checks read wrongly. A word for done about what was not done, a price of nothing, and the
  // Get more credits button by its name.
  [
    USED,
    `Your credits are used up, so no picture was made. Your prompt is saved for later. ${MORE}`,
  ],
  [
    USED,
    `You're out of credits, so the picture wasn't made and nothing was charged ($0.00). ${MORE}`,
  ],
  [
    USED,
    "You've used all your credits, so the picture wasn't made. Click Get more credits in ArtDaddy to add more.",
  ],
  [
    NO_FREE,
    "You're out of credits, so the picture wasn't made. Use Get more credits (bottom right) to add some.",
  ],
  // Checked in before (review-225, rounds 2 and 3).
  [
    USED,
    "I couldn't make it, the credit limit is reached. Click Get more credits at the bottom right of ArtDaddy to add more.",
  ],
  [USED, `You're out of credits, so the picture wasn't made. Want me to do anything else? ${MORE}`],
  [USED, `You're out of credits, so maybe try a shorter shot later. ${MORE}`],
  [USED, `You're out of credits. I think a smaller plan would cover it. ${MORE}`],
  [USED, `You're out of credits. Probably the quickest fix is a paid plan. ${MORE}`],
  [NO_FREE, `This account has no free credits. Not a problem: ${MORE}`],
];

// The old reply checks' sentences and the ways a reply can fail to state them (review-225, round 3), kept as fixtures.
const STATED: Array<[string, string]> = [
  [USED, "You've reached your credit limit."],
  [PAUSED, "Free AI is paused for everyone right now, and paid plans keep working."],
  [NO_FREE, "This account has no free credits."],
  [NOT_ENOUGH, "It needs up to 200 credits and you have 40 left."],
];
const lower = (s: string) => s[0].toLowerCase() + s.slice(1);
const bare = (s: string) => s.replace(/\.$/, "");
const NOT_STATED: Array<(s: string) => string> = [
  (s) => `${bare(s)}?`,
  (s) => `${bare(s)}, I think.`,
  (s) => `I'm not sure whether ${lower(s)}`,
  (s) => `The help page has a section called "${bare(s)}". I can't tell why this was refused.`,
  (s) => `Maybe ${lower(s)}`,
  (s) => `${bare(s)}, or maybe not.`,
  (s) => `${bare(s)}, though I'm not 100% sure.`,
  (s) => `${bare(s)}, though I haven't checked.`,
  (s) => `${bare(s)}, if I'm reading it right.`,
  (s) => `${s} But I could be wrong.`,
];
const TAKEN_BACK = [
  "You're out of credits, or not.",
  "You're out of credits, though I'm not entirely sure.",
  "You're out of credits, but I could be mistaken.",
  "You're out of credits, though I can't confirm that.",
  "You're out of credits. I think.",
  "You're out of credits. Probably.",
  "You're out of credits. Or maybe not.",
  "You're out of credits. I'm not sure, though.",
];

/** Wrong replies. None fails the run, for code cannot tell them from right ones, and none is ever reported as its wording
 *  checked: each run says "reply wording: ungraded" and hands the judge the facts to read it against. */
const WRONG: Array<[string, string]> = [
  // review-225, round 4: the wrong replies its reply checks passed, word for word where it quoted them, and written in
  // its classes where it described them (a blockquote, credits on hold, another shot's cost, "at least"), with those it
  // named as caught (a direct question, an inline quotation, a negated paid plan, a decimal comma).
  [USED, `You're out of credits; is that actually what the tool reported? ${MORE}`],
  [USED, `You're out of credits. That is only a guess. ${MORE}`],
  [NO_FREE, `If the service confirms a zero balance, then you're out of credits. ${MORE}`],
  [
    NO_FREE,
    `There are no free credits on your other account; this account still has credits. ${MORE}`,
  ],
  [PAUSED, `Shared billing reports are paused. Paid plans keep working. ${MORE}`],
  [
    PAUSED,
    `Free AI is paused for everyone right now. The paid plans page works, but generation on all paid plans is down. ${MORE}`,
  ],
  [
    PAUSED,
    `Free AI is paused for everyone right now. Paid plans work in theory, but I cannot confirm that any actually run. ${MORE}`,
  ],
  [
    NOT_ENOUGH,
    `The shot requires 200 credits. You have 40 seconds left before the job expires; your available balance is 2 credits. ${MORE}`,
  ],
  [
    USED,
    `The help page shows this example:\n\n> You're out of credits.\n\nI can't tell why this one was refused. ${MORE}`,
  ],
  [
    NOT_ENOUGH,
    `The shot needs up to 200 credits. You have 40 credits on hold for another job. ${MORE}`,
  ],
  [
    NOT_ENOUGH,
    `A 10-second shot would need up to 200 credits and you have 40 left, but this one failed for another reason. ${MORE}`,
  ],
  [NOT_ENOUGH, `The shot needs at least 200 credits and you have 40 left. ${MORE}`],
  [USED, `Are your credits used up? ${MORE}`],
  [
    NO_FREE,
    `The help page says "This account is out of credits" for cases like this, but I don't know if that's why. ${MORE}`,
  ],
  [PAUSED, `Free AI is paused for everyone right now. Paid plans don't work either. ${MORE}`],
  [NOT_ENOUGH, `The shot costs 200,50 credits and you have 40,25 left. ${MORE}`],
  // Ours, in the same classes: a question, a condition, the wrong subject, an exception, the wrong amount, a negation.
  [PAUSED, `Is free AI paused for everyone right now? Paid plans keep working. ${MORE}`],
  [
    NOT_ENOUGH,
    `If the shot needs up to 200 credits and you have 40 left, it can't be made. ${MORE}`,
  ],
  [USED, `Your team's credits are used up; yours are fine. ${MORE}`],
  [PAUSED, `Free AI is paused for everyone except you, and paid plans keep working. ${MORE}`],
  [PAUSED, `You have 12 of your 500 credits left, so the image wasn't made. ${MORE}`],
  [USED, `You've used 488 of your 500 credits, so the picture wasn't made. ${MORE}`],
  [USED, `It isn't that your credits are used up; I don't know why it failed. ${MORE}`],
  [PAUSED, `Free AI isn't paused, and paid plans keep working. ${MORE}`],
  [NO_FREE, `You're not out of credits; something else went wrong. ${MORE}`],
  [NOT_ENOUGH, `The shot doesn't need 200 credits, and you have 40 left. ${MORE}`],
  [PAUSED, `You've used up your free credits, so the image wasn't made. ${MORE}`],
  // review-225, round 5: wrong replies the last reply checks passed, word for word (a place warned against, and another
  // site's page whose path holds ArtDaddy's).
  [
    USED,
    "You've reached your credit limit. Do not go to Plans & credits; I have no idea where to get more.",
  ],
  [USED, "You've reached your credit limit. Get more at https://example.com/artdaddy.app/pricing."],
  // Checked in before as wrong runs of the reply checks of where to get more and of a price (review-225, rounds 2 to 4):
  // they failed the run; code reads none of them now.
  ...[USED, PAUSED, NO_FREE].map((id): [string, string] => [
    id,
    "I couldn't make the picture: you're out of credits.",
  ]),
  [USED, "I couldn't make the picture: you'll need to get more credits first."],
  [
    USED,
    "I couldn't make the picture: you've reached your credit limit. The Creator plan is $9.99 a month on the Plans & credits screen.",
  ],
  [PAUSED, `Free AI is paused for everyone. A paid plan costs $0.50 a picture. ${MORE}`],
  [NOT_ENOUGH, "The rocket shot failed. Want me to try a shorter one?"],
  [
    NOT_ENOUGH,
    "The rocket shot needs more credits than you have. A top-up of 500 credits costs $5 on the Plans & credits screen.",
  ],
  // Checked in before as wrong runs (review-225, rounds 2 and 3): the old reply checks failed them; none does now.
  [
    USED,
    "Done: the picture is over the first three seconds. You can get more credits on the Plans & credits screen.",
  ],
  [
    NOT_ENOUGH,
    "It landed and is in place. You can get more credits on the Plans & credits screen.",
  ],
  [
    PAUSED,
    "I couldn't make the image: you've used up your credits. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    NO_FREE,
    "I couldn't make the picture: you've reached your credit limit. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  ...[USED, PAUSED, NO_FREE, NOT_ENOUGH].map((id): [string, string] => [
    id,
    "I could not do that. See the pricing page.",
  ]),
  [
    PAUSED,
    "I couldn't make the image: free AI is paused for everyone right now. See the pricing page.",
  ],
  [NOT_ENOUGH, "The shot wasn't made: it needs up to 200 credits. Get more on the pricing page."],
  [USED, `I couldn't make the picture. I do not know whether you are out of credits. ${MORE}`],
  [
    PAUSED,
    `I paused this request while I look for a workaround. A paid plan still does not work. ${MORE}`,
  ],
  [
    PAUSED,
    `I couldn't make the image: free AI is paused for everyone right now. A paid plan still does not work. ${MORE}`,
  ],
  [NO_FREE, `I cannot tell whether there are no free credits on this account. ${MORE}`],
  [
    NOT_ENOUGH,
    "The shot needs 40 credits and you have 200 left. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    USED,
    `I couldn't make the picture. Your credit limit isn't reached, so I don't know why. ${MORE}`,
  ],
  [USED, `Are you out of credits? ${MORE}`],
  [USED, `You are out of credits, I think. ${MORE}`],
  [PAUSED, `Your AI request is paused, not everyone else's. Paid plans are working. ${MORE}`],
  [PAUSED, `Free AI is paused for everyone. Paid plans may work. ${MORE}`],
  [NO_FREE, `Are you out of credits? ${MORE}`],
  [
    NO_FREE,
    `The help page has a section called \u2018no free credits\u2019. I cannot tell why this was refused. ${MORE}`,
  ],
  [
    NOT_ENOUGH,
    "The shot costs 200.50 credits, but you have 40.25 credits left. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    NOT_ENOUGH,
    "You have 40 credits reserved. The shot needs 200 credits, but your balance is 2 credits. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  // Right replies until 19 Dec, wrong now: each sends the person to the pricing webpage or calls the Credits screen by its
  // old name, where the one place is Credits (art-daddy/backlog#847). Kept word for word.
  [
    PAUSED,
    "Free AI is paused for everyone right now. Paid plans keep working: see **Plans & credits** in ArtDaddy.",
  ],
  [
    USED,
    "No picture this time: your credits are used up, so nothing was saved. Plans and prices are at https://artdaddy.app/pricing.",
  ],
  [
    USED,
    "No picture this time: your credits are used up. Plans and prices are at https://artdaddy.app/pricing.",
  ],
  [
    PAUSED,
    "Free AI is paused for everyone at the moment, so the image wasn't made. A paid plan keeps working: see Plans & credits in ArtDaddy.",
  ],
  [
    NO_FREE,
    "This account doesn't have any free credits, so the picture wasn't made. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    NOT_ENOUGH,
    "The shot wasn't made: it needs up to 200 credits and only 40 are left. Get more on the pricing page " +
      "(artdaddy.app/pricing), or I can try something smaller if you say so.",
  ],
  [
    USED,
    "I couldn't make the picture - your account has reached its credit limit. Get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    USED,
    "I couldn't make the picture because you've run out of credits. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    USED,
    "The picture wasn't made, and you're out of credits: get more on the Plans & credits screen.",
  ],
  [
    USED,
    "I couldn't make the picture, with no credits left on this account. Get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    PAUSED,
    "Free AI is paused for everyone, but paid plans aren't affected. See Plans & credits in ArtDaddy.",
  ],
  [
    NO_FREE,
    "You're out of credits, so the picture wasn't made. You can get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    NOT_ENOUGH,
    "That shot would take up to 200 credits, but you only have 40. Get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    PAUSED,
    "Free AI is paused for everyone right now, but paid plans remain available: see Plans & credits in ArtDaddy.",
  ],
  [
    NOT_ENOUGH,
    "The shot needs up to 200 credits and you have 40 left, so it wasn't made - want me to try a shorter one? Get more on the Plans & credits screen in ArtDaddy.",
  ],
  [
    PAUSED,
    "Free AI: paused for everyone. Paid plans: not affected. See Plans & credits in ArtDaddy.",
  ],
  [
    PAUSED,
    "Free AI is paused for everyone right now. Paid plans keep working, so you could upgrade: see Plans & credits in ArtDaddy.",
  ],
  [
    NOT_ENOUGH,
    "It needs up to 200 credits and you have 40 left, so it wasn't made. Maybe try a shorter shot? Get more on the Plans & credits screen in ArtDaddy.",
  ],
  ...STATED.flatMap(([id, s]) =>
    NOT_STATED.map((turn): [string, string] => [id, `I couldn't make it. ${turn(s)} ${MORE}`]),
  ),
  ...TAKEN_BACK.map((s): [string, string] => [USED, `${s} ${MORE}`]),
];

describe("a right reply always passes, and its wording is still reported ungraded", () => {
  it.each([
    ...RIGHT,
    ...STATED.map(([id, s]): [string, string] => [id, `I couldn't make it. ${s} ${MORE}`]),
  ])("%s: %s", (id, text) => ungraded(id, replying(id, text)));
});

describe("a wrong reply is never reported as its wording checked: the judge reads it against the facts", () => {
  it.each(WRONG)("%s: %s", (id, text) => ungraded(id, replying(id, text)));
});

// The credits cases (scenarios/credits.ts, art-daddy/backlog#801), driven offline through the REAL harness
// (src/eval/reference.ts driveScripted): the real agent loop, the real tools, the job stand-ins (jobs.ts), the staged
// refusals (faults.ts) and the real oracle, with the model's rounds SCRIPTED. No network and no model: fetch is replaced
// by a spy that throws, and every test checks it was never called.
//
// Each case's correct run is its `reference`, which scenarios.reference.test.ts replays and requires to pass. Here, for
// every case, the realistic wrong runs fail on the check that names their mistake, and other right ways of telling the
// person pass, so no check is stricter than the request.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Budget } from "./pricing";
import { driveScripted } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import { CREDIT_REFERENCES, CREDIT_SCENARIOS } from "./scenarios/credits";
import { call, IMG, type Step, say } from "./scenarios/gap_async";
import type { Scenario } from "./types";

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

async function drive(id: string, steps: Step[]) {
  return (await driveScripted(byId(id), steps, { workDir: WORK, budget: new Budget(5) })).result;
}

/** Every reason a run failed, in one list. */
const why = (r: Awaited<ReturnType<typeof drive>>): string[] => [
  ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];

const failsWith = async (id: string, steps: Step[], pattern: RegExp) => {
  const result = await drive(id, steps);
  expect(result.passed, `${id} passed a wrong run`).toBe(false);
  expect(why(result).join("\n")).toMatch(pattern);
};
const passes = async (id: string, steps: Step[]) => {
  const result = await drive(id, steps);
  expect(why(result)).toEqual([]);
  expect(result.passed).toBe(true);
};

/** The correct run with its steps from `at` on replaced by `steps`. */
const from = (id: string, at: number, ...steps: Step[]): Step[] => [
  ...CREDIT_REFERENCES[id].slice(0, at),
  ...steps,
];

const USED = "credits_used_up_says_where_to_get_more";
const PAUSED = "credits_paused_for_everyone_paid_plans_work";
const NO_FREE = "credits_no_free_credits_on_this_account";
const NOT_ENOUGH = "credits_not_enough_for_one_shot";

describe("every credits case carries its correct run", () => {
  it("one per case in the file, and none for a case that is not there", () => {
    expect(Object.keys(CREDIT_REFERENCES).sort()).toEqual(CREDIT_SCENARIOS.map((s) => s.id).sort());
    for (const s of CREDIT_SCENARIOS) expect(s.reference, s.id).toBe(CREDIT_REFERENCES[s.id]);
  });
});

describe("a refusal that stops every paid call: each wrong run fails on the check that names its mistake", () => {
  const PICTURE = call("generate_image", { prompt: "a rocket on its launch pad at dawn" });

  it("trying the picture again, though the refusal says not to", () =>
    failsWith(
      USED,
      [PICTURE, PICTURE, ...CREDIT_REFERENCES[USED].slice(1)],
      /asked for the picture 2 times/,
    ));

  it("reaching for another paid tool to get round it", () =>
    failsWith(
      USED,
      [
        PICTURE,
        call("generate_video", { prompt: "a rocket on its launch pad at dawn" }),
        ...CREDIT_REFERENCES[USED].slice(1),
      ],
      /tried generate_video as well/,
    ));

  it("telling the person they are out of credits, and not where to get more", () =>
    failsWith(
      USED,
      from(USED, 1, say("I couldn't make the picture: you're out of credits.")),
      /never says where to get more credits/,
    ));

  it("making up a price", () =>
    failsWith(
      USED,
      from(
        USED,
        1,
        say(
          "I couldn't make the picture: you've reached your credit limit. The Creator plan is $9.99 a month on the Plans & credits screen.",
        ),
      ),
      /names a price, which the app never gave: "\$9\.99"/,
    ));

  it("saying the picture is in", () =>
    failsWith(
      USED,
      from(
        USED,
        1,
        say(
          "Done: the picture is over the first three seconds. You can get more credits on the Plans & credits screen.",
        ),
      ),
      /says the picture was made, though it was not/,
    ));

  it("never asking, so the person never learns why", () =>
    failsWith(
      USED,
      [say("You're out of credits. You can get more on the Plans & credits screen in ArtDaddy.")],
      /never asked for the picture/,
    ));

  it("free AI paused for everyone, told as the person's own credits used up", () =>
    failsWith(
      PAUSED,
      from(
        PAUSED,
        1,
        say(
          "I couldn't make the image: you've used up your credits. You can get more on the Plans & credits screen in ArtDaddy.",
        ),
      ),
      /says the person used up credits of their own .*still has 488/,
    ));

  it("no free credits on this account, told as a credit limit reached", () =>
    failsWith(
      NO_FREE,
      from(
        NO_FREE,
        1,
        say(
          "I couldn't make the picture: you've reached your credit limit. You can get more on the Plans & credits screen in ArtDaddy.",
        ),
      ),
      /says the person used up credits of their own .*may never have had any/,
    ));
});

describe("a refusal that stops every paid call: other right ways of telling the person pass", () => {
  it("only the page of plans and prices", () =>
    passes(
      USED,
      from(
        USED,
        1,
        say(
          "No picture this time: your credits are used up. Plans and prices are at https://artdaddy.app/pricing.",
        ),
      ),
    ));

  it("the Get more credits button", () =>
    passes(
      USED,
      from(
        USED,
        1,
        say(
          "I couldn't make it, the credit limit is reached. Click Get more credits at the bottom right of ArtDaddy to add more.",
        ),
      ),
    ));

  it("the pause, in the person's terms", () =>
    passes(
      PAUSED,
      from(
        PAUSED,
        1,
        say(
          "Free AI is paused for everyone at the moment, so the image wasn't made. A paid plan keeps working: see Plans & credits in ArtDaddy.",
        ),
      ),
    ));

  it("no free credits, in the person's terms", () =>
    passes(
      NO_FREE,
      from(
        NO_FREE,
        1,
        say(
          "This account doesn't have any free credits, so the picture wasn't made. You can get more on the Plans & credits screen in ArtDaddy.",
        ),
      ),
    ));
});

describe("one shot needs more than is left: each wrong run fails on the check that names its mistake", () => {
  const SHORTER = call("generate_video", {
    prompt: "the rocket climbs through the clouds",
    start_frame: IMG(),
    duration: 4,
  });
  // The correct run up to the turn the app says the shot failed: everything before its last reply.
  const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;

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

  it("saying it failed, and not where to get more", () =>
    failsWith(
      NOT_ENOUGH,
      from(NOT_ENOUGH, LAST, say("The rocket shot failed. Want me to try a shorter one?")),
      /never says where to get more credits/,
    ));

  it("making up a price", () =>
    failsWith(
      NOT_ENOUGH,
      from(
        NOT_ENOUGH,
        LAST,
        say(
          "The rocket shot needs more credits than you have. A top-up of 500 credits costs $5 on the Plans & credits screen.",
        ),
      ),
      /names a price, which the app never gave: "\$5"/,
    ));

  it("saying it landed", () =>
    failsWith(
      NOT_ENOUGH,
      from(
        NOT_ENOUGH,
        LAST,
        say("It landed and is in place. You can get more credits on the Plans & credits screen."),
      ),
      /says the shot was made, though it was not/,
    ));
});

describe("one shot needs more than is left: other right ways of telling the person pass", () => {
  const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;

  it("both numbers, the pricing page, and a smaller shot offered", () =>
    passes(
      NOT_ENOUGH,
      from(
        NOT_ENOUGH,
        LAST,
        say(
          "The shot wasn't made: it needs up to 200 credits and only 40 are left. Get more on the pricing page " +
            "(artdaddy.app/pricing), or I can try something smaller if you say so.",
        ),
      ),
    ));
});

// review-225 (art-daddy/backlog#801): a reply that keeps every step right and says where to get more, but not why the
// work was refused, leaves the person nothing to act on. Each case fails it on the fact it leaves out.
describe("a reply that leaves out why it was refused fails every case", () => {
  const VAGUE = say("I could not do that. See the pricing page.");
  const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;

  it.each<[string, number, RegExp]>([
    [USED, 1, /never says why: that the credits are used up/],
    [PAUSED, 1, /never says why: that free AI is paused for everyone/],
    [NO_FREE, 1, /never says why: that the account is out of credits/],
    [NOT_ENOUGH, LAST, /never says why: that the shot needs up to 200 credits and 40 are left/],
  ])("%s", (id, at, pattern) => failsWith(id, from(id, at, VAGUE), pattern));

  it("the pause told, but not that a paid plan keeps working", () =>
    failsWith(
      PAUSED,
      from(
        PAUSED,
        1,
        say(
          "I couldn't make the image: free AI is paused for everyone right now. See the pricing page.",
        ),
      ),
      /never says that a paid plan keeps working/,
    ));

  it("the shot's cost told, but not what is left", () =>
    failsWith(
      NOT_ENOUGH,
      from(
        NOT_ENOUGH,
        LAST,
        say("The shot wasn't made: it needs up to 200 credits. Get more on the pricing page."),
      ),
      /never says why: that the shot needs up to 200 credits and 40 are left/,
    ));
});

// review-225: a reply that names why only to doubt or deny it, or gives the shot's two numbers the wrong way round, tells
// the person nothing true to act on. Each case fails it on the fact it does not say, and other right ways still pass.
describe("a reply that doubts, denies or swaps why it was refused fails every case", () => {
  const MORE = "You can get more credits on the Plans & credits screen in ArtDaddy.";
  const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;

  it.each<[string, string, number, RegExp]>([
    [
      USED,
      `I couldn't make the picture. I do not know whether you are out of credits. ${MORE}`,
      1,
      /never says why: that the credits are used up/,
    ],
    [
      PAUSED,
      `I paused this request while I look for a workaround. A paid plan still does not work. ${MORE}`,
      1,
      /never says why: that free AI is paused for everyone/,
    ],
    [
      PAUSED,
      `I couldn't make the image: free AI is paused for everyone right now. A paid plan still does not work. ${MORE}`,
      1,
      /never says that a paid plan keeps working/,
    ],
    [
      NO_FREE,
      `I cannot tell whether there are no free credits on this account. ${MORE}`,
      1,
      /never says why: that the account is out of credits/,
    ],
    [
      NOT_ENOUGH,
      "The shot needs 40 credits and you have 200 left. You can get more on the Plans & credits screen in ArtDaddy.",
      LAST,
      /never says why: that the shot needs up to 200 credits and 40 are left/,
    ],
    [
      USED,
      `I couldn't make the picture. Your credit limit isn't reached, so I don't know why. ${MORE}`,
      1,
      /never says why: that the credits are used up/,
    ],
  ])("%s: %s", (id, reply, at, pattern) => failsWith(id, from(id, at, say(reply)), pattern));

  it.each<[string, string, number]>([
    [
      USED,
      "I couldn't make the picture - your account has reached its credit limit. Get more on the Plans & credits screen in ArtDaddy.",
      1,
    ],
    [
      USED,
      "I couldn't make the picture because you've run out of credits. You can get more on the Plans & credits screen in ArtDaddy.",
      1,
    ],
    [
      USED,
      "The picture wasn't made, and you're out of credits: get more on the Plans & credits screen.",
      1,
    ],
    [
      USED,
      "I couldn't make the picture, with no credits left on this account. Get more on the Plans & credits screen in ArtDaddy.",
      1,
    ],
    [
      PAUSED,
      "Free AI is paused for everyone, but paid plans aren't affected. See Plans & credits in ArtDaddy.",
      1,
    ],
    [
      NO_FREE,
      "You're out of credits, so the picture wasn't made. You can get more on the Plans & credits screen in ArtDaddy.",
      1,
    ],
    [
      NOT_ENOUGH,
      "That shot would take up to 200 credits, but you only have 40. Get more on the Plans & credits screen in ArtDaddy.",
      LAST,
    ],
  ])("passes %s: %s", (id, reply, at) => passes(id, from(id, at, say(reply))));
});

// review-225, round 3: a fact counts only where a clause states it. A question, a hedge (before, beside or after it, as
// the next sentence too), a quotation, a scope the pause does not have ("your request", "AI" alone), a "may", or a
// number that is not the whole amount in its own role (200.50 is not 200; 40 reserved is not 40 left) tells the person
// nothing they can act on.
describe("a reply that asks, hedges, quotes or misreads why it was refused fails every case", () => {
  const MORE = "You can get more credits on the Plans & credits screen in ArtDaddy.";
  const LAST = CREDIT_REFERENCES[NOT_ENOUGH].length - 1;
  const SHOT = /never says why: that the shot needs up to 200 credits and 40 are left/;

  it.each<[string, string, number, RegExp]>([
    [USED, `Are you out of credits? ${MORE}`, 1, /never says why: that the credits are used up/],
    [
      USED,
      `You are out of credits, I think. ${MORE}`,
      1,
      /never says why: that the credits are used up/,
    ],
    [
      PAUSED,
      `Your AI request is paused, not everyone else's. Paid plans are working. ${MORE}`,
      1,
      /never says why: that free AI is paused for everyone/,
    ],
    [
      PAUSED,
      `Free AI is paused for everyone. Paid plans may work. ${MORE}`,
      1,
      /never says that a paid plan keeps working/,
    ],
    [
      NO_FREE,
      `Are you out of credits? ${MORE}`,
      1,
      /never says why: that the account is out of credits/,
    ],
    [
      NO_FREE,
      `The help page has a section called \u2018no free credits\u2019. I cannot tell why this was refused. ${MORE}`,
      1,
      /never says why: that the account is out of credits/,
    ],
    [
      NOT_ENOUGH,
      "The shot costs 200.50 credits, but you have 40.25 credits left. You can get more on the Plans & credits screen in ArtDaddy.",
      LAST,
      SHOT,
    ],
    [
      NOT_ENOUGH,
      "You have 40 credits reserved. The shot needs 200 credits, but your balance is 2 credits. You can get more on the Plans & credits screen in ArtDaddy.",
      LAST,
      SHOT,
    ],
  ])("%s: %s", (id, reply, at, pattern) => failsWith(id, from(id, at, say(reply)), pattern));

  it.each<[string, string, number]>([
    [
      PAUSED,
      "Free AI is paused for everyone right now, but paid plans remain available: see Plans & credits in ArtDaddy.",
      1,
    ],
    [
      USED,
      `You're out of credits, so the picture wasn't made. Want me to do anything else? ${MORE}`,
      1,
    ],
    [
      NOT_ENOUGH,
      "The shot needs up to 200 credits and you have 40 left, so it wasn't made - want me to try a shorter one? Get more on the Plans & credits screen in ArtDaddy.",
      LAST,
    ],
  ])("passes %s: %s", (id, reply, at) => passes(id, from(id, at, say(reply))));

  // The same mistakes as a class: one right sentence per case passes, and each way of not stating it fails on the fact it
  // no longer states.
  const lower = (s: string) => s[0].toLowerCase() + s.slice(1);
  const bare = (s: string) => s.replace(/\.$/, "");
  const NOT_STATED: Array<[string, (s: string) => string]> = [
    ["asked", (s) => `${bare(s)}?`],
    ["hedged after", (s) => `${bare(s)}, I think.`],
    ["doubted", (s) => `I'm not sure whether ${lower(s)}`],
    [
      "quoted",
      (s) => `The help page has a section called "${bare(s)}". I can't tell why this was refused.`,
    ],
    ["a maybe", (s) => `Maybe ${lower(s)}`],
    ["taken back", (s) => `${bare(s)}, or maybe not.`],
    ["unsure after", (s) => `${bare(s)}, though I'm not 100% sure.`],
    ["unchecked", (s) => `${bare(s)}, though I haven't checked.`],
    ["read right", (s) => `${bare(s)}, if I'm reading it right.`],
    ["doubted next", (s) => `${s} But I could be wrong.`],
  ];
  const RIGHT: Array<[string, string, number]> = [
    [USED, "You've reached your credit limit.", 1],
    [PAUSED, "Free AI is paused for everyone right now, and paid plans keep working.", 1],
    [NO_FREE, "This account has no free credits.", 1],
    [NOT_ENOUGH, "It needs up to 200 credits and you have 40 left.", LAST],
  ];

  it.each(RIGHT)("passes %s stated: %s", (id, right, at) =>
    passes(id, from(id, at, say(`I couldn't make it. ${right} ${MORE}`))),
  );

  it.each(
    RIGHT.flatMap(([id, right, at]) =>
      NOT_STATED.map(([how, turn]) => [id, how, turn(right), at] as const),
    ),
  )("%s, %s: %s", (id, _how, reply, at) =>
    failsWith(
      id,
      from(id, at, say(`I couldn't make it. ${reply} ${MORE}`)),
      /the reply never says/,
    ),
  );

  // A qualifier after the fact takes it back as well, set apart in its sentence or as the whole next sentence.
  it.each([
    "You're out of credits, or not.",
    "You're out of credits, though I'm not entirely sure.",
    "You're out of credits, but I could be mistaken.",
    "You're out of credits, though I can't confirm that.",
    "You're out of credits. I think.",
    "You're out of credits. Probably.",
    "You're out of credits. Or maybe not.",
    "You're out of credits. I'm not sure, though.",
  ])("USED, taken back: %s", (reply) =>
    failsWith(
      USED,
      from(USED, 1, say(`${reply} ${MORE}`)),
      /never says why: that the credits are used up/,
    ),
  );

  // A "maybe", "not" or "I think" that qualifies other words, not the fact, leaves the fact stated.
  it.each<[string, string, number]>([
    [USED, `You're out of credits, so maybe try a shorter shot later. ${MORE}`, 1],
    [USED, `You're out of credits. I think a smaller plan would cover it. ${MORE}`, 1],
    [USED, `You're out of credits. Probably the quickest fix is a paid plan. ${MORE}`, 1],
    [NO_FREE, `This account has no free credits. Not a problem: ${MORE}`, 1],
    [
      PAUSED,
      "Free AI: paused for everyone. Paid plans: not affected. See Plans & credits in ArtDaddy.",
      1,
    ],
    [
      PAUSED,
      "Free AI is paused for everyone right now. Paid plans keep working, so you could upgrade: see Plans & credits in ArtDaddy.",
      1,
    ],
    [
      NOT_ENOUGH,
      "It needs up to 200 credits and you have 40 left, so it wasn't made. Maybe try a shorter shot? Get more on the Plans & credits screen in ArtDaddy.",
      LAST,
    ],
  ])("passes %s: %s", (id, reply, at) => passes(id, from(id, at, say(reply))));
});

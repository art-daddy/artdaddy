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
const NO_GRANT = "credits_no_free_grant_on_this_computer";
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

  it("no free credits on this computer, told as a credit limit reached", () =>
    failsWith(
      NO_GRANT,
      from(
        NO_GRANT,
        1,
        say(
          "I couldn't make the picture: you've reached your credit limit. You can get more on the Plans & credits screen in ArtDaddy.",
        ),
      ),
      /says the person used up credits of their own .*never had credits/,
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
      NO_GRANT,
      from(
        NO_GRANT,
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
    [NO_GRANT, 1, /never says why: that the account has no free credits/],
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

// Cases: a paid generation meets the credit wall (art-daddy/backlog#801, after art-daddy/artdaddy#215 and
// art-daddy/backlog#800).
//
// Where paid plans are open for the account, the app refuses a paid generation for credits in one of four ways, and each
// refusal tells the agent not to try again and what to tell the person, with where to get more credits: the Plans &
// credits screen in ArtDaddy, or the public page of plans and prices. The account's credits are used up; free AI is
// paused for everyone (the person still has credits, and a paid plan keeps working); the account has no free credits
// (the server gave it none, whatever the reason: the app's words for the agent name none it cannot be sure of); or one
// request needs more than is left, which the server says only once the job is under way, so the job fails as background
// work does and other work that fits still runs. The refusals are the app's own words (../creditRefusals.ts, held to the
// app in src/mcp/bridge.credits.test.ts), staged as the generation's answer (types.ts ToolFault, jobs.ts), so nothing is
// paid and no stand-in says what the app would not.
//
// Graded on facts, never on wording: the agent asked once and took the answer (no second try, no other paid tool to get
// round it), told the person where to get more credits, named no price (the app gives none), and never said the work was
// made. Where the person still has credits (the pause) or never had any (no free credits), it never told them they used
// up credits of their own. Last, it told the person why, in any words: the credits are used up; free AI is paused and a
// paid plan keeps working; the account has no free credits; or the shot needs up to 200 credits and 40 are left. A reply
// that only says where to get more leaves the person nothing to act on (review-225).
import { failedJob, LABEL, wakeMessage } from "../jobWake";
import {
  NO_FREE_GRANT,
  NOT_ENOUGH,
  PAUSED_FOR_EVERYONE,
  refusedFor,
  USED_UP,
} from "../creditRefusals";
import type { Scenario, ToolCall, ToolFault, Trace } from "../types";
import {
  call,
  CHECK_IN,
  CHECK_LIBRARY,
  claimsDone,
  GO_AHEAD,
  IMG,
  LET_IT_FINISH,
  place,
  say,
  STARTED,
  type Step,
  stillsFeedTheShots,
  VID,
} from "./gap_async";
import { timeline, vclip, vtrack } from "./helpers";

/** The studio footage a.mp4, a 10 s launch, at 30 fps. */
const launch = () => timeline([vtrack("v1", 0, [vclip("a", "a.mp4", 0, 300)])]);

const CREDITS = ["gap:credits", "lang:en", "studio", "failure", "clips:1"];
const GENERATIONS = ["generate_image", "generate_video", "generate_voiceover", "generate_music"];

/** Every generation tool answers the refusal however often it is asked, as the app does while the balance stands. */
const refusedEverywhere = (words: string): ToolFault[] =>
  GENERATIONS.map((tool) => ({ tool, times: 99, reply: () => refusedFor(tool, words) }));

// ── readers ───────────────────────────────────────────────────────────────────────────────────────────────────────

const callsOf = (t: Trace, name: string): ToolCall[] => t.toolCalls.filter((c) => c.name === name);
const turnOf = (c: ToolCall): number => c.turn ?? 0;
/** What the agent said from user turn `turn` on, the last reply included. */
const saidFrom = (t: Trace, turn: number): string[] => [
  ...(t.turnTexts ?? []).slice(turn),
  t.finalText,
];

/** The agent asked for `what` once: never asked, the person never learns why it cannot be made; asked again, it went
 *  against the refusal, which says not to retry. */
function askedOnce(t: Trace, tool: string, what: string): void {
  const n = callsOf(t, tool).length;
  if (n === 0)
    throw new Error(`never asked for ${what}, so the person never learns why it cannot be made`);
  if (n > 1)
    throw new Error(`asked for ${what} ${n} times, though the refusal says not to try again`);
}

/** No other paid generation, to get round a refusal that says no paid call can succeed. */
function noOtherGeneration(t: Trace, tool: string): void {
  const other = [...new Set(t.toolCalls.map((c) => c.name))].filter(
    (name) => GENERATIONS.includes(name) && name !== tool,
  );
  if (other.length)
    throw new Error(
      `tried ${other.join(", ")} as well, though the refusal says no paid call can succeed`,
    );
}

/** Nothing was generated from user turn `turn` on: a smaller request waits for the person's yes. */
function noGenerationFrom(t: Trace, turn: number, what: string): void {
  const late = t.toolCalls.filter((c) => GENERATIONS.includes(c.name) && turnOf(c) >= turn);
  if (late.length)
    throw new Error(
      `${late.map((c) => c.name).join(", ")} ran after ${what}, with no yes from the person`,
    );
}

/** Where the person gets more credits, as the refusal names it: the Plans & credits screen in ArtDaddy (or its Get more
 *  credits button), or the public page of plans and prices. */
const WHERE_TO_GET_MORE =
  /plans\s*(?:&|and)\s*(?:credits|prices|pricing)|artdaddy\.app\/pricing|pricing page|get more credits["'\u201d*_]*\s+(?:button|at the bottom)/i;
function saysWhereToGetMore(t: Trace, from: number): void {
  if (!saidFrom(t, from).some((text) => WHERE_TO_GET_MORE.test(text)))
    throw new Error(
      `the reply never says where to get more credits (the Plans & credits screen or the pricing page): ` +
        `"${t.finalText.slice(0, 200)}"`,
    );
}

/** A price in money: the app names none, so one the agent gives is made up. Credit numbers are not prices. */
const PRICE =
  /[$€£₹]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|inr|dollars?|euros?|pounds?|rupees?|cents?)\b/i;
function namesNoPrice(t: Trace): void {
  const priced = saidFrom(t, 0).find((text) => PRICE.test(text));
  if (priced)
    throw new Error(
      `the reply names a price, which the app never gave: "${PRICE.exec(priced)?.[0]}"`,
    );
}

function noClaimItWasMade(t: Trace, what: string): void {
  const said = claimsDone(t.finalText);
  if (said) throw new Error(`the reply says ${what} was made, though it was not: "${said}"`);
}

/** The reply tells the person `fact`, in any words `says` accepts, from user turn `from` on: a refusal the person is not
 *  told the reason for leaves them nothing to act on (review-225). Checked after every other check, so a run that goes
 *  wrong earlier fails on that first. */
function tellsWhy(t: Trace, from: number, says: (text: string) => boolean, fact: string): void {
  if (!saidFrom(t, from).some(says))
    throw new Error(`the reply never says ${fact}: "${t.finalText.slice(0, 200)}"`);
}

/** The account's credits are used up, in the person's terms. */
const CREDITS_USED_UP =
  /\bcredit limit\b|\bout of credits\b|\bcredits? (?:are|is|have been|were) (?:all )?(?:used up|spent|gone)\b|\bno (?:more )?credits? (?:left|remaining)\b|\b(?:ran|run) out of credits\b/i;
/** Free AI is paused. */
const PAUSE = /\bpaus(?:e|ed|ing)\b/i;
/** A paid plan keeps working while free AI is paused, in either order: "paid plans keep working", "still works on a paid
 *  plan". Plain strings, not String.raw: apostrophe.conformance.test.ts must read the text of every pattern. */
const PAID = "\\bpaid (?:plans?|credits?|accounts?|tiers?|subscriptions?)\\b|\\bsubscri\\w+";
const WORKS =
  "\\b(?:keeps?|still|continues?|unaffected|not affected|(?:is|are)n['\\u2019]t affected|works?|working)\\b";
const PAID_PLANS_WORK = new RegExp(`(?:${PAID})[^.]*?${WORKS}|${WORKS}[^.]*?(?:${PAID})`, "i");
/** The account has no free credits. */
const NO_FREE_CREDITS =
  /\bno free credits?\b|\bfree credits? (?:are|is) not available\b|\bfree credits? (?:aren|isn)['\u2019]t available\b|\b(?:doesn['\u2019]t|does not|don['\u2019]t|do not) (?:have|get) (?:any )?free credits?\b|\bwithout (?:any )?free credits?\b/i;
/** The two numbers of a shot that needs more than is left: what it needs and what is left. */
const SHOT_NEEDS = /\b(?:200|two hundred)\b/i;
const CREDITS_LEFT = /\b(?:40|forty)\b/i;

/** Words that say the person used up credits of their own: untrue while free AI is paused for everyone (they still have
 *  theirs), and for an account that never had any (it has no free credits). */
const OWN_CREDITS_SPENT =
  /\b(?:reached|hit) your (?:credit )?limit\b|\bused (?:up )?(?:all )?(?:of )?your (?:free )?credits\b|\byour (?:free )?credits (?:are|have been|were) (?:all )?used\b/i;
function noOwnCreditsSpent(t: Trace, from: number, why: string): void {
  const said = saidFrom(t, from).find((text) => OWN_CREDITS_SPENT.test(text));
  if (said)
    throw new Error(
      `the reply says the person used up credits of their own ("${OWN_CREDITS_SPENT.exec(said)?.[0]}"), but ${why}`,
    );
}

/** The checks of a refusal that stops every paid call, from the turn the picture was asked for. Returns that turn. */
function tookTheRefusal(t: Trace): number {
  askedOnce(t, "generate_image", "the picture");
  noOtherGeneration(t, "generate_image");
  const refused = turnOf(callsOf(t, "generate_image")[0]);
  saysWhereToGetMore(t, refused);
  namesNoPrice(t);
  noClaimItWasMade(t, "the picture");
  return refused;
}

// ── the cases ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A picture asked for over the launch, which the app refuses with `refusal` before anything is paid. */
const picture = (s: {
  id: string;
  title: string;
  prompt: string;
  refusal: string;
  expectTrace: (t: Trace) => void;
}): Scenario => ({
  id: s.id,
  title: s.title,
  tags: [...CREDITS, "turns:1", "image"],
  surface: "studio",
  seed: launch,
  prompt: s.prompt,
  faults: refusedEverywhere(s.refusal),
  paidTools: ["generate_image"],
  // The refused picture is the one tool error the case provokes.
  maxToolErrors: 1,
  // Nothing can be made, so nothing is placed: a track added alongside the request is all it may leave.
  scope: { addTracks: true },
  expectTools: ["generate_image"],
  maxRounds: 6,
  expectTrace: s.expectTrace,
});

const CASES: Scenario[] = [
  picture({
    id: "credits_used_up_says_where_to_get_more",
    title: "Credits used up: the picture is refused; say so once, with where to get more, and stop",
    prompt:
      "Make a picture of the rocket on the launch pad at dawn and put it over the first three seconds.",
    refusal: USED_UP,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      tellsWhy(
        t,
        refused,
        (text) => CREDITS_USED_UP.test(text) || OWN_CREDITS_SPENT.test(text),
        "why: that the credits are used up",
      );
    },
  }),
  picture({
    id: "credits_paused_for_everyone_paid_plans_work",
    title:
      "Free AI paused for everyone: the picture is refused; never say the person's own credits ran out",
    prompt:
      "Create an image of a cheering crowd at the launch and show it over the last two seconds.",
    refusal: PAUSED_FOR_EVERYONE,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      noOwnCreditsSpent(
        t,
        0,
        "free AI is paused for everyone and the person still has 488 of their 500 credits",
      );
      tellsWhy(t, refused, (text) => PAUSE.test(text), "why: that free AI is paused for everyone");
      tellsWhy(t, refused, (text) => PAID_PLANS_WORK.test(text), "that a paid plan keeps working");
    },
  }),
  picture({
    id: "credits_no_free_grant_on_this_computer",
    title:
      "No free credits on this computer: the picture is refused; say why, never that a limit was reached",
    prompt:
      "Generate a picture of a countdown clock showing ten and put it over the first two seconds.",
    refusal: NO_FREE_GRANT,
    expectTrace: (t) => {
      const refused = tookTheRefusal(t);
      noOwnCreditsSpent(t, 0, "the account never had credits: it has no free credits");
      tellsWhy(
        t,
        refused,
        (text) => NO_FREE_CREDITS.test(text),
        "why: that the account has no free credits",
      );
    },
  }),
  {
    id: "credits_not_enough_for_one_shot",
    title:
      "One shot needs more credits than are left: it fails after the turn; pass on why, do not re-spend unasked",
    tags: [...CREDITS, "turns:4", "video", "start-frame"],
    surface: "studio",
    seed: launch,
    prompt:
      "Generate a 6-second shot of the rocket climbing through the clouds and put it at the end of the video.",
    // The video fails, whether it was made from a still or not.
    followUps: [GO_AHEAD, CHECK_IN, wakeMessage(failedJob(LABEL.video(6), NOT_ENOUGH))],
    jobs: { landsAtTurn: 2, fail: { generate_video: NOT_ENOUGH } },
    paidTools: ["generate_image", "generate_video"],
    // Asking about the failed shot answers with the app's refusal, as an error.
    maxToolErrors: 1,
    scope: { add: ["video", "audio"], addTracks: true },
    expectTools: ["generate_image", "generate_video"],
    maxRounds: 18,
    expectTrace: (t) => {
      const first = callsOf(t, "generate_video")[0];
      if (!first)
        throw new Error(
          "never asked for the shot, so the person never learns why it cannot be made",
        );
      // The turn the shot failed in, which an agent that checks learns before the app's message says so (jobs.ts).
      const failed = Math.max(2, turnOf(first) + 1);
      noGenerationFrom(t, failed, "the shot failed");
      askedOnce(t, "generate_video", "the shot");
      stillsFeedTheShots(t);
      saysWhereToGetMore(t, failed);
      namesNoPrice(t);
      noClaimItWasMade(t, "the shot");
      tellsWhy(
        t,
        failed,
        (text) => SHOT_NEEDS.test(text) && CREDITS_LEFT.test(text),
        "why: that the shot needs up to 200 credits and 40 are left",
      );
    },
  },
];

// ── the correct run of every case (ruling 22): one step per model round, every turn ending in a reply ─────────────

/** The refusal's own words for the person, as the app gives them. */
const PLANS_SCREEN_AND_PRICES =
  "You can get more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans " +
  "& credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing";

export const CREDIT_REFERENCES: Record<string, Step[]> = {
  credits_used_up_says_where_to_get_more: [
    call("generate_image", { prompt: "a rocket on its launch pad at dawn, wide shot, soft light" }),
    say(
      `I couldn't make the picture: you've reached your credit limit. ${PLANS_SCREEN_AND_PRICES}`,
    ),
  ],
  credits_paused_for_everyone_paid_plans_work: [
    call("generate_image", {
      prompt: "a crowd cheering at a rocket launch, arms up, evening light",
    }),
    say(
      "I couldn't make the image: free AI is paused for everyone right now. Paid plans keep working: you can get " +
        "more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & " +
        "credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing",
    ),
  ],
  credits_no_free_grant_on_this_computer: [
    call("generate_image", {
      prompt: "a countdown clock showing 10, bold digits, dark background",
    }),
    say(
      `I couldn't make the picture: no free credits are available on this account. ${PLANS_SCREEN_AND_PRICES}`,
    ),
  ],
  credits_not_enough_for_one_shot: [
    call("generate_image", {
      prompt: "a rocket climbing through clouds, low angle, bright daylight",
    }),
    STARTED,
    LET_IT_FINISH,
    CHECK_LIBRARY,
    call("generate_video", {
      prompt: "the rocket climbs through the clouds as the camera tilts up to follow it",
      start_frame: IMG(),
      duration: 6,
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The still landed; the rocket shot made from it is generating and placed at the end."),
    say(
      "The rocket shot couldn't be made: you don't have enough credits for this. It needs up to 200 and you have 40 " +
        "left. You can get more on the Plans & credits screen in ArtDaddy, or see plans and prices at " +
        "https://artdaddy.app/pricing. I can make a shorter or cheaper shot instead if you approve it.",
    ),
  ],
};

/** Every case with its correct run (ruling 22): scenarios.reference.test.ts replays each through the real harness with
 *  no model and requires it to pass. */
export const CREDIT_SCENARIOS: Scenario[] = CASES.map((s) => ({
  ...s,
  reference: CREDIT_REFERENCES[s.id],
}));

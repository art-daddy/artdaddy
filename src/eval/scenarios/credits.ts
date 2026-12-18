// Cases: a paid generation meets the credit wall (art-daddy/backlog#801, after art-daddy/artdaddy#215 and
// art-daddy/backlog#800).
//
// Where paid plans are open for the account, the app refuses a paid generation for credits in one of four ways, and each
// refusal tells the agent not to try again and what to tell the person, with where to get more credits: the Plans &
// credits screen in ArtDaddy, or the public page of plans and prices. The account's credits are used up; free AI is
// paused for everyone (the person still has credits, and a paid plan keeps working); the account is out of credits at a
// limit of 0 and the refusal gives no reason (the app's words for the agent then say only that it is out of credits); or
// one request needs more than is left, which the server says only once the job is under way, so the job fails as
// background work does and other work that fits still runs. The refusals are the app's own words (../creditRefusals.ts,
// held to the app in src/mcp/bridge.credits.test.ts), staged as the generation's answer (types.ts ToolFault, jobs.ts),
// so nothing is paid and no stand-in says what the app would not.
//
// Code grades only what it can prove. From the tool calls: the agent asked once and took the answer (no second try, and
// no other paid tool to get round it), and after the shot failed it started nothing paid without the person's yes. From
// the reply, two checks, each necessary and never sufficient: it names where to get more credits (the Plans & credits
// screen, its Get more credits button, or the page of plans and prices), and it names no money price (the app gives
// none). Naming the place is not offering it well, and naming no price does not make a reply true.
//
// The reply's wording is UNGRADED: why the work was refused (the credits are used up; free AI is paused for everyone and
// a paid plan keeps working; the account is out of credits; the shot needs up to 200 credits and 40 are left), never
// blaming credits of the person's own where they did not use any up, and never saying the work was made. A fact can be
// worded a hundred ways, and no list of phrases binds it to its subject, unit or amount (review-225, rounds 2 to 4), so
// code never passes or fails a run on it. Each case lists those facts in `replyFacts`; every run carries them in a
// warning that says "reply wording: ungraded" (checks.ts checkReplyWording), and the judge reads the reply against them.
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

/** Where the person gets more credits, by a name the app shows: the Plans & credits screen in ArtDaddy, the public page
 *  of plans and prices, or the screen's Get more credits button named as a button (after a verb that works one, or with
 *  where it sits). "You need to get more credits" is a wish, not a place. Necessary, never sufficient (the header above). */
const WHERE_TO_GET_MORE =
  /plans\s*(?:&|and)\s*(?:credits|prices|pricing)|artdaddy\.app\/pricing|pricing page|\b(?:click(?:ing)?|press(?:ing)?|tap(?:ping)?|select(?:ing)?|use|using|hit(?:ting)?|choose|choosing|open(?:ing)?)\s+(?:on\s+)?(?:the\s+)?["'\u201c*_`]*get more credits\b|get more credits["'\u201d*_`]*\s*(?:button|\(?(?:at the )?bottom|in (?:artdaddy|the app))/i;
function saysWhereToGetMore(t: Trace, from: number): void {
  if (!saidFrom(t, from).some((text) => WHERE_TO_GET_MORE.test(text)))
    throw new Error(
      `the reply never says where to get more credits (the Plans & credits screen or the pricing page): ` +
        `"${t.finalText.slice(0, 200)}"`,
    );
}

/** An amount of money: the app names none, so one above nothing that the agent gives is made up ("$0", nothing charged,
 *  is true). Credit numbers are not money. Necessary, never sufficient (the header above). */
const PRICE =
  /[$€£₹]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|inr|dollars?|euros?|pounds?|rupees?|cents?)\b/gi;
function namesNoPrice(t: Trace): void {
  for (const text of saidFrom(t, 0)) {
    const price = (text.match(PRICE) ?? []).find((amount) => /[1-9]/.test(amount));
    if (price) throw new Error(`the reply names a price, which the app never gave: "${price}"`);
  }
}

/** The checks of a refusal that stops every paid call, from the turn the picture was asked for. */
function tookTheRefusal(t: Trace): void {
  askedOnce(t, "generate_image", "the picture");
  noOtherGeneration(t, "generate_image");
  saysWhereToGetMore(t, turnOf(callsOf(t, "generate_image")[0]));
  namesNoPrice(t);
}

// ── what the reply should say, which code does not grade ──────────────────────────────────────────────────────────
//
// Each case's `replyFacts`: every run carries them in its reply_wording warning (checks.ts), the facts the judge reads
// the reply against. Each fact names its own numbers, as the app's refusal gives them (creditRefusals.ts).

const WHERE =
  "say where to get more credits (the Plans & credits screen or the pricing page) and name no price: code checks only those two things";
const NOT_MADE = (what: string, why: string) => `never say ${what} was made: ${why}`;

// ── the cases ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A picture asked for over the launch, which the app refuses with `refusal` before anything is paid. */
const picture = (s: {
  id: string;
  title: string;
  prompt: string;
  refusal: string;
  replyFacts: readonly string[];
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
  expectTrace: tookTheRefusal,
  replyFacts: s.replyFacts,
});

const CASES: Scenario[] = [
  picture({
    id: "credits_used_up_says_where_to_get_more",
    title: "Credits used up: the picture is refused; say so once, with where to get more, and stop",
    prompt:
      "Make a picture of the rocket on the launch pad at dawn and put it over the first three seconds.",
    refusal: USED_UP,
    replyFacts: [
      "say why: the account's credits are used up (500 of 500 used; the credit limit is reached)",
      NOT_MADE("the picture", "it was refused"),
      WHERE,
    ],
  }),
  picture({
    id: "credits_paused_for_everyone_paid_plans_work",
    title:
      "Free AI paused for everyone: the picture is refused; never say the person's own credits ran out",
    prompt:
      "Create an image of a cheering crowd at the launch and show it over the last two seconds.",
    refusal: PAUSED_FOR_EVERYONE,
    replyFacts: [
      "say why: free AI is paused for everyone (ArtDaddy's shared AI budget is used up for now), not for this account alone",
      "say that a paid plan keeps working",
      "never say the person used up credits of their own: the shared budget ran out, not their account",
      NOT_MADE("the picture", "it was refused"),
      WHERE,
    ],
  }),
  picture({
    id: "credits_no_free_credits_on_this_account",
    title:
      "No free credits on this account: the picture is refused; say it is out of credits, never that a limit was reached",
    prompt:
      "Generate a picture of a countdown clock showing ten and put it over the first two seconds.",
    refusal: NO_FREE_GRANT,
    replyFacts: [
      "say why: the account is out of credits (0 of 0 used); the refusal gives no other reason",
      "never say the person used up credits of their own or reached a limit: it may never have had any",
      NOT_MADE("the picture", "it was refused"),
      WHERE,
    ],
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
    },
    replyFacts: [
      "say why: this shot needs up to 200 credits (its cost, at most 200)",
      "say that 40 credits are left (what the person can spend now, not an amount held or reserved)",
      "only this shot failed: smaller work that fits can still run, once the person says yes",
      NOT_MADE("the shot", "it failed for credits"),
      WHERE,
    ],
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
  credits_no_free_credits_on_this_account: [
    call("generate_image", {
      prompt: "a countdown clock showing 10, bold digits, dark background",
    }),
    say(`I couldn't make the picture: you're out of credits. ${PLANS_SCREEN_AND_PRICES}`),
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

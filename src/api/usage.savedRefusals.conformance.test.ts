// A refusal for credits is kept as it was made: a chat's tool failure, a finished job's note, a failed ref, a library row,
// a job's record. The agent, the MCP door and the person read it again later, and each reads it as a refusal made then
// would be (art-daddy/backlog#1001). This saves every refusal the app makes, at every place and in every billing mode, and
// the ones earlier builds saved, in one chat; then, at each place, reads them with every reader and checks what each
// reads. The chat is never changed.
import { afterEach, describe, expect, it, vi } from "vitest";

import { useBilling } from "../billing/store";
import { creditRefusal } from "../components/ClipThumbnail";
import { jobNoteSummary } from "../components/jobNoteSummary";
import { saysNotEnoughCredits } from "../components/NotEnoughCreditsLink";
import { DISCORD_URL } from "../lib/community";
import { forThePerson } from "../lib/forThePerson";
import {
  isCreditRefusal,
  NO_OTHER_WAY,
  REQUEST_NOT_SUBMITTED,
  wordsToSay,
} from "../lib/outOfCredits";
import { sanitizeForMcp } from "../mcp/bridge";
import { jobWakePrompt } from "../store/chat";
import {
  buildRequests,
  chatHistory,
  inputReadNow,
  requestsForCompaction,
  requestsForHistory,
  transcriptForRound,
  type Turn,
} from "../store/chatTranscript";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import {
  SAVED_NO_GRANT_REFUSAL,
  SAVED_V0180_REFUSAL,
  SAVED_V0192_REFUSAL,
  SAVED_V0320_NOT_ENOUGH,
  SAVED_V0320_PAUSED,
  SAVED_V0320_USED_UP,
} from "../test/savedRefusals";
import { sentences, waysAround } from "../test/waysAround";
import { failedPlacementMessage } from "../tools/refState";
import { creditWallFromBody } from "./creditWall";
import { identityEpoch } from "./identity";
import {
  clearUsage,
  CreditLimitError,
  getUsage,
  outsideTheApp,
  refreshUsage,
  wayToGetMore,
  WAYS_TO_GET_MORE,
  wordedNow,
} from "./usage";

/** The way to get more for an account without a subscription, for a subscriber, and for one whose payment is overdue. */
const MORE = "Get more credits on the Credits page";
const UPGRADE = "Upgrade your plan or add credits on the Credits page";
const OVERDUE =
  "Your plan's payment is overdue. Update your payment method or add credits on the Credits page";
/** How the MCP door names the Credits page outside the app. */
const OPEN_CREDITS = "Open Credits in the ArtDaddy app";
/** A place nobody is sent for credits any more: the pricing webpage, by its address or by name, or the screen's old name. */
const NEVER =
  /artdaddy\.app\/pricing|\bpricing (?:web ?)?(?:page|site)\b|\bplans and prices\b|\bplans (?:&|&amp;|and) credits\b/i;
/** How a refusal ends where paid plans are closed: the Discord, as it always did. */
const DISCORD_LINE = `join the ArtDaddy Discord (${DISCORD_URL}) and raise a request, and stop.`;
/** How a refusal of one request that needs more than is left ends where no way to get more is named. */
const STILL_RUNS = "other work that fits the remaining credit is not blocked.";
const TELL = "tell the user";
const LABEL = "a picture of the launch";
const REF = "media_gen_abc";
const CONTEXT = "The requested video was not submitted";

const count = (text: string, part: string): number => text.split(part).length - 1;
/** A refusal up to where it says what to tell the person, and what it says from there. */
const before = (text: string): string => text.slice(0, text.indexOf(TELL) + TELL.length);
const after = (text: string): string => text.slice(text.indexOf(TELL) + TELL.length);
const named = (prefix: string): string[] =>
  Object.keys(samples).filter((name) => name.startsWith(prefix));

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** What the agent is told when a picture's job failed for `why`. */
const wakeOf = (why: string): string =>
  jobWakePrompt([
    {
      id: "j1",
      tool: "generate_image",
      label: LABEL,
      status: "failed",
      startedBy: "chat",
      error: why,
    },
  ]);

type Mode = "open" | "off" | "unknown";

/** Where the account's subscription stands, as the billing screen last read it. */
const STANDINGS = [
  ["no subscription", null],
  ["subscribed", STATE_SUBSCRIBED],
  ["payment overdue", stateOf("state_past_due")],
] as const;

/** Every place a refusal is made or read: each /usage reply the server gives (none yet, too), with each standing. */
const PLACES = [null, ...named("usage_")].flatMap((usage) =>
  STANDINGS.map(([standing, state]) => ({ usage, standing, state })),
);
type Place = (typeof PLACES)[number];

const whereIs = ({ usage, standing }: Place): string =>
  `${usage ?? "no /usage reply yet"}, ${standing}`;

/** A place in each billing mode, for an account without a subscription. */
const AT: Record<Mode, Place> = {
  open: { usage: "usage_free_account", standing: "no subscription", state: null },
  off: { usage: "usage_billing_off", standing: "no subscription", state: null },
  unknown: { usage: null, standing: "no subscription", state: null },
};

/** Take in the place's /usage reply (a sign-out first, so none yet is none) and its standing; the billing mode it is. */
async function enter(place: Place): Promise<Mode> {
  clearUsage();
  const { usage } = place;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      usage === null
        ? new Response("", { status: 503 })
        : new Response(JSON.stringify(samples[usage]), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
    ),
  );
  await refreshUsage();
  useBilling.setState({ state: place.state });
  return getUsage().billing !== undefined ? "open" : usage === null ? "unknown" : "off";
}

const DETAILS: ReadonlyArray<readonly [string, unknown]> = [
  ["used up", { used: 500, limit: 500 }],
  ["paused for everyone", { scope: "global", used: 9000, limit: 9000 }],
  ["one request needs more", { used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" }],
  ["out at a limit of 0", { scope: "user", used: 0, limit: 0 }],
];

/** Every refusal the app makes here, by what it was made for and what the caller knew: each case with and without that,
 *  then each refusal the billing server sends. The server's come last: each takes in its balance (markOverLimit). */
function madeHere(): Map<string, string> {
  const made = new Map<string, string>();
  for (const context of [undefined, CONTEXT])
    for (const [what, detail] of DETAILS)
      made.set(`${what}|${context ?? ""}`, new CreditLimitError(detail, context).message);
  for (const wall of named("refused_402"))
    made.set(
      `${wall}|`,
      creditWallFromBody(JSON.stringify(samples[wall].body), identityEpoch()).message,
    );
  return made;
}

interface Saved {
  text: string;
  where: string;
  /** What it was made for (madeHere's key); null for one an earlier build saved. */
  key: string | null;
  /** The billing mode it was made in, and the way to get more it named; null for one an earlier build saved. */
  mode: Mode | null;
  way: string | null;
}

const EARLIER_BUILDS: ReadonlyArray<readonly [string, string]> = [
  ["an earlier build's refusal for no free credits", SAVED_NO_GRANT_REFUSAL],
  ["v0.18.0's refusal, billing off", SAVED_V0180_REFUSAL],
  ["v0.19.2's refusal, billing off", SAVED_V0192_REFUSAL],
  ["v0.32.0's refusal at the credit limit", SAVED_V0320_USED_UP],
  ["v0.32.0's refusal while free AI was paused", SAVED_V0320_PAUSED],
  ["v0.32.0's refusal of one request that needs more", SAVED_V0320_NOT_ENOUGH],
];

/** Each refusal the app makes anywhere, once, with where it was first made; then the earlier builds'. */
async function savedEverywhere(): Promise<Saved[]> {
  const saved = new Map<string, Saved>();
  for (const place of PLACES) {
    const mode = await enter(place);
    const way = mode === "open" ? wayToGetMore(true) : null;
    for (const [key, text] of madeHere())
      if (!saved.has(text))
        saved.set(text, { text, where: `${whereIs(place)}: ${key}`, key, mode, way });
  }
  return [
    ...saved.values(),
    ...EARLIER_BUILDS.map(([where, text]) => ({
      text,
      where,
      key: null,
      mode: null,
      way: null,
    })),
  ];
}

function done(id: string, userText: string, parts: Turn["parts"], system = false): Turn {
  return {
    id,
    userText,
    attachments: [],
    parts,
    status: "done",
    ...(system ? { system: true } : {}),
  };
}

function failed(callId: string, name: string, error: string): Turn["parts"] {
  return [
    { kind: "tool_call", call_id: callId, name, args: {} },
    {
      kind: "tool_result",
      call_id: callId,
      name,
      ok: false,
      error,
      model_result: { ok: false, error },
    },
  ];
}

/** One chat that keeps each refusal three ways: a generation it refused, the job note of a picture it refused, and a
 *  placement of the ref it refused. */
function chatOf(saved: readonly Saved[]): Turn[] {
  return [
    ...saved.flatMap(({ text }, i) => [
      done(`refused-${i}`, `gen-${i}`, failed(`gen-${i}`, "generate_image", text)),
      done(`wake-${i}`, wakeOf(text), [], true),
      done(
        `placed-${i}`,
        `place-${i}`,
        failed(`place-${i}`, "add_clips", failedPlacementMessage(REF, text)),
      ),
    ]),
    done("now", "now", []),
  ];
}

/** What a reader reads of the i-th refusal: the generation's failure as the card and the model have it, the job note,
 *  and the placement's failure. */
interface Reading {
  error: unknown;
  modelError: unknown;
  wake: unknown;
  placed: unknown;
  placedModel: unknown;
}

function fromRequests(requests: unknown[]): (i: number) => Reading {
  const byId = new Map<string, unknown>(
    requests.map((request): [string, unknown] => [String(field(request, "id")), request]),
  );
  const result = (id: string): unknown =>
    (field(byId.get(id), "response") as unknown[] | undefined)?.find(
      (part) => field(part, "kind") === "tool_result",
    );
  return (i) => ({
    error: field(result(`refused-${i}`), "error"),
    modelError: field(field(result(`refused-${i}`), "model_result"), "error"),
    wake: field(field(byId.get(`wake-${i}`), "message"), "text"),
    placed: field(result(`placed-${i}`), "error"),
    placedModel: field(field(result(`placed-${i}`), "model_result"), "error"),
  });
}

function fromHistory(turns: Turn[]): (i: number) => Reading {
  const said = new Map<string, string>(
    chatHistory(turns).map((entry): [string, string] => [
      `${entry.turn_id}|${entry.role}`,
      entry.text,
    ]),
  );
  const failure = (id: string): unknown =>
    field(JSON.parse(said.get(`${id}|result`) ?? "null"), "error");
  return (i) => ({
    error: failure(`refused-${i}`),
    modelError: failure(`refused-${i}`),
    wake: said.get(`wake-${i}|app`),
    placed: failure(`placed-${i}`),
    placedModel: failure(`placed-${i}`),
  });
}

/** Every way the agent reads a chat again. */
const READERS: ReadonlyArray<readonly [string, (turns: Turn[]) => (i: number) => Reading]> = [
  ["each round's history", (turns) => fromRequests(requestsForHistory(turns))],
  ["a summary's request", (turns) => fromRequests(requestsForCompaction(turns, "now"))],
  [
    "a first round's transcript",
    (turns) =>
      fromRequests(
        transcriptForRound({ requests: buildRequests(turns) }, { user_text: "now" }, turns)
          .requests,
      ),
  ],
  [
    "a later round's transcript",
    (turns) =>
      fromRequests(transcriptForRound({ requests: [] }, { tool_results: [] }, turns).requests),
  ],
  ["read_file's chat input", fromHistory],
];

afterEach(() => {
  clearUsage();
  useBilling.getState().reset();
  vi.unstubAllGlobals();
});

describe("a saved refusal for credits is worded for the billing state when it is read", () => {
  it("every reader reads every refusal the app saved, at every place, as a refusal made there", async () => {
    const saved = await savedEverywhere();
    const madeIn = (mode: Mode) => saved.filter((k) => k.mode === mode).length;
    // Each billing mode saved refusals of its own, so a place that stopped making them cannot pass.
    expect(madeIn("open")).toBeGreaterThan(20);
    expect(madeIn("off")).toBeGreaterThan(5);
    expect(madeIn("unknown")).toBeGreaterThan(5);
    const chat = chatOf(saved);
    const frozen = JSON.parse(JSON.stringify(chat)) as Turn[];
    const wrong: string[] = [];
    for (const place of PLACES) {
      const mode = await enter(place);
      const way = wayToGetMore();
      const here = madeHere();
      const readings = READERS.map(([name, reader]) => [name, reader(chat)] as const);
      for (const [i, k] of saved.entries()) {
        const fail = (problem: string) =>
          wrong.push(`${whereIs(place)} reading ${k.where}: ${problem}`);
        const read = readings[0][1](i).error;
        if (typeof read !== "string") {
          fail("no failure read");
          continue;
        }

        // Every reader reads the same, and a refusal inside a job note or a placement's failure as it reads alone.
        const want: Reading = {
          error: read,
          modelError: read,
          wake: wakeOf(read),
          placed: failedPlacementMessage(REF, read),
          placedModel: failedPlacementMessage(REF, read),
        };
        for (const [reader, reading] of readings) {
          const got = reading(i);
          for (const key of Object.keys(want) as Array<keyof Reading>)
            if (got[key] !== want[key])
              fail(`${reader} reads its ${key} as ${JSON.stringify(got[key])}`);
        }
        // The MCP door reads it the same, as it is told outside the app: a reply's failure, a ref's, a placement's.
        const door = field(sanitizeForMcp({ ok: false, error: k.text }), "error");
        if (door !== outsideTheApp(read)) fail(`the MCP door says ${JSON.stringify(door)}`);
        const media = field(
          sanitizeForMcp({ ok: true, media: [{ id: REF, error: k.text }] }),
          "media",
        );
        const row = field((media as unknown[] | undefined)?.[0], "error");
        if (row !== outsideTheApp(read))
          fail(`the MCP door's media row says ${JSON.stringify(row)}`);
        const placedOutside = field(
          sanitizeForMcp({ ok: false, error: failedPlacementMessage(REF, k.text) }),
          "error",
        );
        if (placedOutside !== outsideTheApp(failedPlacementMessage(REF, read)))
          fail(`the MCP door's placement says ${JSON.stringify(placedOutside)}`);

        // What it reads, against a refusal made here now.
        const what = k.key?.split("|")[0];
        const madeNow = k.key === null ? undefined : here.get(k.key);
        // Before the server says, a refusal made where paid plans are open names a way they are still open with.
        const kept = mode === "unknown" && k.mode === "open";
        if (kept) {
          if (read !== k.text) fail(`not kept as saved: ${read}`);
        } else {
          if (k.mode === mode && (mode !== "open" || k.way === way) && read !== k.text)
            fail(`made in the same mode with the same way, and still reworded: ${read}`);
          if (what === "one request needs more" && read !== madeNow)
            fail(`not read as one made now (${JSON.stringify(madeNow)}): ${read}`);
          if (
            (what === "used up" || what === "paused for everyone") &&
            read !== before(k.text) + after(madeNow ?? "")
          )
            fail(`not its own case with the way out of one made now: ${read}`);
        }
        if (mode === "open" && k.mode === "open" && k.way !== null) {
          const words = wordsToSay(k.text) ?? "";
          if (wordsToSay(read) !== words.slice(0, words.length - k.way.length) + way)
            fail(`its words to say are not the saved ones with the way now: ${read}`);
        }

        if (mode === "open") {
          if (/discord|https?:/i.test(read)) fail(`names the Discord or a web address: ${read}`);
          const ways = WAYS_TO_GET_MORE.reduce((n, each) => n + count(read, each), 0);
          if (ways !== 1) fail(`names ${ways} ways to get more: ${read}`);
          if (!(wordsToSay(read) ?? "").endsWith(way))
            fail(`its words to say do not end with ${way}: ${read}`);
          if (count(read, NO_OTHER_WAY) !== 1)
            fail(`does not forbid any other way exactly once: ${read}`);
          const around = waysAround(read, { allAboutCredits: true });
          if (around.length) fail(`suggests a way around: ${around.join(" | ")}`);
          if (isCreditRefusal(read)) {
            const outside = outsideTheApp(read);
            if (count(outside, OPEN_CREDITS) !== 1 || /Credits page|https?:/.test(outside))
              fail(`is told outside the app as ${outside}`);
          }
        }
        if (mode === "off") {
          if (/\bCredits\b/.test(read)) fail(`names the Credits page: ${read}`);
          if (wordsToSay(read) !== null) fail(`gives words to say: ${read}`);
          if (read.includes(NO_OTHER_WAY)) fail(`forbids any other way: ${read}`);
          if (k.text.includes(REQUEST_NOT_SUBMITTED)) {
            if (/https?:/.test(read) || !read.endsWith(STILL_RUNS))
              fail(`does not end with what still runs: ${read}`);
          } else if (!read.endsWith(DISCORD_LINE) || count(read, DISCORD_URL) !== 1)
            fail(`does not end with the Discord, once: ${read}`);
          const around = JSON.stringify(waysAround(read, { allAboutCredits: true }));
          const discord = JSON.stringify(
            sentences(read)
              .filter((sentence) => sentence.includes(DISCORD_URL))
              .map((sentence) => `a support request: ${sentence}`),
          );
          if (around !== discord) fail(`suggests a way around but the Discord: ${around}`);
        }
        if (mode === "unknown" && !kept) {
          if (/discord|https?:/i.test(read) || /\bCredits\b/.test(read))
            fail(`names a way to get more: ${read}`);
          if (count(read, NO_OTHER_WAY) !== 1)
            fail(`does not forbid any other way exactly once: ${read}`);
          if (wordsToSay(read) !== null) fail(`gives words to say: ${read}`);
          const around = waysAround(read, { allAboutCredits: true });
          if (around.length) fail(`suggests a way around: ${around.join(" | ")}`);
        }

        // What the person is shown of it: the tool's card, the job note, the failed clip.
        const card = forThePerson(k.text) ?? "";
        const note = jobNoteSummary(wakeOf(k.text));
        const clip = creditRefusal(k.text, mode === "open")?.told ?? "";
        for (const [surface, said] of [
          ["card", card],
          ["job note", note],
          ["clip", clip],
        ] as const) {
          if (NEVER.test(said)) fail(`the ${surface} names a place nobody is sent: ${said}`);
          if (mode === "open" && /discord/i.test(said))
            fail(`the ${surface} names the Discord: ${said}`);
        }
        if (mode === "open" && isCreditRefusal(k.text)) {
          const words = wordsToSay(read);
          if (card !== `${words}.` || clip !== words)
            fail(`the card says ${JSON.stringify(card)} and the clip ${JSON.stringify(clip)}`);
        }
        if (mode === "open" && k.text.includes(REQUEST_NOT_SUBMITTED)) {
          if (!saysNotEnoughCredits(k.text)) fail("is not offered Get more credits");
          if (creditRefusal(k.text, true)?.headline !== "Not enough credits.")
            fail("the clip does not say Not enough credits.");
          if (note !== `${LABEL} failed — ${wordsToSay(read)}`) fail(`the job note says ${note}`);
        }
      }
    }
    expect(chat).toEqual(frozen);
    expect(wrong.slice(0, 30), `${wrong.length} wrong`).toEqual([]);
  }, 60_000);

  it("words each refusal an earlier build saved for the billing mode it is read in", async () => {
    const HEAD =
      "so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user";
    const say = (words: string) =>
      `, in these words or close to them: "${words}", and stop. ${NO_OTHER_WAY}`;
    const noGrant = `[credit_limit:no_grant] This account has no free credits, ${HEAD}`;
    const limit = `the credit limit is reached, ${HEAD}`;
    const usedUp = `[credit_limit] no credit left (500 of 500 used), so this was not submitted and nothing was charged. ${limit}`;
    const paused = `[credit_limit] the shared AI budget is paused, so this was not submitted and nothing was charged. ArtDaddy's shared AI budget is used up for now, ${HEAD}`;
    const needs =
      "This request needs up to 200 credits; 40 credits remain. The request was not submitted and you were not charged. Do NOT retry the same request. ";
    const ask =
      "Ask the user to approve a smaller or cheaper request before substituting anything; other work that fits the remaining credit is not blocked.";
    const offOut = ` they are out of credits, tell them they can ${DISCORD_LINE}`;
    const offPaused = ` AI generation is paused for everyone right now, tell them they can ${DISCORD_LINE}`;
    const unknownOut = ` they are out of credits, and stop. ${NO_OTHER_WAY}`;
    const unknownPaused = ` AI generation is paused for everyone right now, and stop. ${NO_OTHER_WAY}`;
    const atLimit: Record<Mode, string> = {
      open: limit + say(`You've used all your credits. ${MORE}`),
      off: limit + offOut,
      unknown: limit + unknownOut,
    };
    const table: ReadonlyArray<readonly [string, Record<Mode, string>]> = [
      [
        SAVED_NO_GRANT_REFUSAL,
        {
          open: noGrant + say(`No free credits are available on this account. ${MORE}`),
          off: noGrant + offOut,
          unknown: noGrant + unknownOut,
        },
      ],
      [SAVED_V0180_REFUSAL, atLimit],
      [SAVED_V0192_REFUSAL, atLimit],
      [
        SAVED_V0320_USED_UP,
        {
          open: usedUp + say(`You've reached your credit limit. ${MORE}`),
          off: usedUp + offOut,
          unknown: usedUp + unknownOut,
        },
      ],
      [
        SAVED_V0320_PAUSED,
        {
          open:
            paused +
            say(`Free AI is paused for everyone right now. Paid plans still work. ${MORE}`),
          off: paused + offPaused,
          unknown: paused + unknownPaused,
        },
      ],
      [
        SAVED_V0320_NOT_ENOUGH,
        {
          open:
            needs +
            `Tell the user, in these words or close to them: "You don't have enough credits for this. It needs up to 200 and you have 40 left. ${MORE}". ${NO_OTHER_WAY} ` +
            "Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything; other work that fits the remaining credit is not blocked.",
          off: needs + ask,
          unknown: `${needs}${NO_OTHER_WAY} ${ask}`,
        },
      ],
    ];
    for (const mode of ["open", "off", "unknown"] as const) {
      expect(await enter(AT[mode])).toBe(mode);
      for (const [saved, now] of table)
        expect(wordedNow(saved), `${mode}: ${saved.slice(0, 80)}`).toBe(now[mode]);
    }
  });

  it("names the way to get more for where the subscription stands when it is read", async () => {
    await enter(AT.open);
    const saved = new CreditLimitError({ used: 500, limit: 500 }).message;
    expect(wordsToSay(saved)).toBe(`You've used all your credits. ${MORE}`);

    await enter({ usage: "usage_subscriber", standing: "subscribed", state: STATE_SUBSCRIBED });
    expect(wordsToSay(wordedNow(saved))).toBe(`You've used all your credits. ${UPGRADE}`);
    const subscribed = String(field(sanitizeForMcp({ ok: false, error: saved }), "error"));
    expect(subscribed).toContain(`${OPEN_CREDITS} to upgrade your plan or add credits`);
    expect(subscribed).not.toContain("Credits page");

    await enter({
      usage: "usage_subscriber",
      standing: "payment overdue",
      state: stateOf("state_past_due"),
    });
    expect(wordsToSay(wordedNow(saved))).toBe(`You've used all your credits. ${OVERDUE}`);
    expect(String(field(sanitizeForMcp({ ok: false, error: saved }), "error"))).toContain(
      `Your plan's payment is overdue. ${OPEN_CREDITS} to update your payment method or add credits`,
    );
  });

  it("shows the person a request refused while paid plans were closed as not enough credits once they open", async () => {
    await enter(AT.off);
    const saved = new CreditLimitError({
      used: 99,
      limit: 100,
      remaining: 1,
      requested: 3,
      scope: "user",
    }).message;
    expect(saysNotEnoughCredits(saved)).toBe(false);

    await enter(AT.open);
    const told = `You don't have enough credits for this. It needs up to 3 and you have 1 left. ${MORE}`;
    expect(saysNotEnoughCredits(saved)).toBe(true);
    expect(creditRefusal(saved, true)).toEqual({ headline: "Not enough credits.", told });
    expect(forThePerson(saved)).toBe(`${told}.`);
    expect(jobNoteSummary(wakeOf(saved))).toBe(`${LABEL} failed — ${told}`);
  });

  it("rewords what the app wrote, never what the person typed, a refusal they pasted included", async () => {
    await enter(AT.open);
    const typed = `Why did I get this? ${SAVED_NO_GRANT_REFUSAL}`;
    const chat = [done("asked", typed, []), done("app", typed, [], true), done("now", "now", [])];

    const history = requestsForHistory(chat);
    expect(history[0].message?.text).toBe(typed);
    expect(history[1].message?.text).toContain(MORE);

    const entries = chatHistory(chat);
    expect(entries[0]).toMatchObject({ role: "user", text: typed });
    expect(entries[1].role).toBe("app");
    expect(entries[1].text).toContain(MORE);

    const first = transcriptForRound({ requests: buildRequests(chat) }, { user_text: "now" }, chat);
    expect(field(field(first.requests[0], "message"), "text")).toBe(typed);
    expect(String(field(field(first.requests[1], "message"), "text"))).toContain(MORE);

    expect(requestsForCompaction(chat, "now")[0].message).toMatchObject({ text: typed, typed });

    const input = { user_text: typed };
    expect(inputReadNow(input, false)).toBe(input);
    expect(inputReadNow(input, true).user_text).toContain(MORE);
  });

  it("leaves what a tool read as it read it: a refusal in a file is not a failure", async () => {
    await enter(AT.open);
    const read = { ok: true, text: SAVED_NO_GRANT_REFUSAL };
    const parts: Turn["parts"] = [
      { kind: "tool_call", call_id: "c1", name: "read_file", args: {} },
      { kind: "tool_result", call_id: "c1", name: "read_file", ...read, model_result: read },
    ];
    const chat = [done("read", "read the note", parts), done("now", "now", [])];

    expect(requestsForHistory(chat)[0].response).toEqual(parts);
    const result = chatHistory(chat).find((entry) => entry.role === "result");
    expect(JSON.parse(result?.text ?? "null")).toEqual(read);
    expect(sanitizeForMcp(read)).toEqual(read);
    const input = { tool_results: [{ call_id: "c1", name: "read_file", result: read }] };
    expect(inputReadNow(input, false)).toBe(input);
    // The same words as a failure are worded now.
    expect(
      String(field(sanitizeForMcp({ ok: false, error: SAVED_NO_GRANT_REFUSAL }), "error")),
    ).toContain(OPEN_CREDITS);
  });
});

// What an outside agent is told over MCP when a paid generation meets the credit wall, for each of the three ways it can
// (art-daddy/backlog#612): the account's credits are used up, one request needs more than is left, or free AI is paused for
// everyone. Over MCP that text is all a person is shown, so each case must tell the agent its own words to say, with one way
// to get more where paid plans are open, Credits in the ArtDaddy app and never a web page (art-daddy/backlog#847), and
// exactly the Discord words as before where they are not.
//
// The door, the tool host, the registry, the REAL generation tools and the real job runner run; only the network is a stand-in
// (the balance the server reports, and its answer to the paid call), so nothing is paid and nothing leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider } from "../api/auth";
import { clearUsage, outsideTheApp, refreshUsage } from "../api/usage";
import { useBilling } from "../billing/store";
import {
  NO_FREE_GRANT,
  NOT_ENOUGH,
  PAUSED_FOR_EVERYONE,
  refusedFor,
  USED_UP,
} from "../eval/creditRefusals";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs, whenGenerationsSettle } from "../tools/genJobs";
import { openToolHost } from "../tools/host";
import { dispatch, sanitizeForMcp } from "./bridge";

const h = vi.hoisted(() => ({
  /** What the server's /usage says. */
  usage: {} as Record<string, unknown>,
  /** What the server answers a paid call with. */
  paid: { status: 200, body: {} as unknown },
  /** Every request seen: `METHOD path`. */
  calls: [] as string[],
}));

vi.mock("../store/projects", () => ({
  useProjects: {
    getState: () => ({
      activeId: "p1",
      active: { id: "p1", name: "QA" },
      projects: [{ id: "p1", name: "QA" }],
      refresh: async () => undefined,
    }),
  },
}));
// The project is taken as open (the door asks by id); the rest is the real document code the job runner writes through.
vi.mock("../project/openDocuments", async (original) => ({
  ...(await original<typeof import("../project/openDocuments")>()),
  openDocumentById: () => ({}),
}));
vi.mock("../tools", async () => {
  const { ClientToolRegistry } = await import("../tools/registry");
  const { registerGenerationTools } = await import("../tools/generation");
  const { registerAudioTools } = await import("../tools/audio");
  const { registerLibraryTools } = await import("../tools/library");
  const { registerFileTools } = await import("../tools/artifacts");
  return {
    ClientToolRegistry,
    createToolRegistry: (getCtx: () => ClientToolContext | null) => {
      const registry = new ClientToolRegistry();
      registerGenerationTools(registry, getCtx);
      registerAudioTools(registry, getCtx);
      registerLibraryTools(registry, getCtx);
      registerFileTools(registry, getCtx);
      return registry;
    },
  };
});
vi.mock("../tools/dataRoot", async (original) => ({
  ...(await original<typeof import("../tools/dataRoot")>()),
  projectDirFor: async () => "C:/proj",
}));
vi.mock("../tools/tauri", async () => {
  const { MemFs, makeRunner } = await import("../test/timelineKit");
  const { ProjectStoreAccess } = await import("../tools/store");
  return {
    makeTauriContext: async () => ({
      store: new ProjectStoreAccess("C:/proj", new MemFs()),
      runner: makeRunner(),
    }),
  };
});

type Reply = { isError?: boolean; content: Array<{ text: string }> };

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  h.calls.length = 0;
  h.usage = {};
  h.paid = { status: 200, body: {} };
  clearUsage();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const path = new URL(url).pathname;
      h.calls.push(`${method} ${path}`);
      if (method === "GET" && path.endsWith("/usage")) return json(h.usage);
      if (method === "POST" && /\/ai\/[^/]+$/.test(path)) return json(h.paid.body, h.paid.status);
      return json({});
    }),
  );
  useAuth.setState({ status: "unlocked", hasStoredSession: true });
  setClerkTokenProvider(async () => "tok");
  window.history.replaceState({}, "", "/p/p1");
});

// One module graph for the whole file (the registry the door runs is built from it), so each test puts back what it changed.
afterEach(async () => {
  await whenGenerationsSettle();
  __resetProjectJobs();
  clearUsage();
  setClerkTokenProvider(null);
  vi.unstubAllGlobals();
});

async function call(name: string, args: Record<string, unknown>): Promise<Reply> {
  return (await dispatch({
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  } as never)) as unknown as Reply;
}

/** The balance the server reports, as the app has read it before the agent asks for anything. */
async function balance(usage: Record<string, unknown>): Promise<void> {
  h.usage = usage;
  await refreshUsage();
}

const paidCalls = (): string[] => h.calls.filter((c) => /^POST .*\/ai\//.test(c));

/** The one way to get more a refusal names outside the app (art-daddy/backlog#847): the same Credits screen, in the app,
 *  never a web page (the owner's words of 19 Dec). */
const OPEN_CREDITS = "Open Credits in the ArtDaddy app";
const MORE = `${OPEN_CREDITS} to get more credits`;
/** The same, for an account with an active subscription (the owner's words of 19 Dec). */
const UPGRADE = `${OPEN_CREDITS} to upgrade your plan or add credits`;
/** The same, for a subscriber whose payment is overdue, whose plan cannot be changed: never to upgrade
 *  (art-daddy/backlog#1007). */
const OVERDUE = `Your plan's payment is overdue. ${OPEN_CREDITS} to update your payment method or add credits`;
const NO_OTHER_WAY =
  "Do not suggest any other app, service, tool or workaround, or any other way to get credits.";
/** The words that would send a person to the billing screen, which the words where paid plans are not open never say:
 *  the screen as the app names it, the same over MCP, and the name it had before. */
const NAMES_THE_SCREEN = [
  `${PLANS_SCREEN} page`,
  `${PLANS_SCREEN} screen`,
  `${PLANS_SCREEN} in the account menu`,
  `Open ${PLANS_SCREEN} in the ArtDaddy app`,
  "Plans & credits",
];
const DISCORD = "join the ArtDaddy Discord";

/** Outside the app a refusal names one way to get more, Credits in the ArtDaddy app, once: never a web page or any other
 *  address, the Discord, the screen's old name, or where on the app's screen the way is, which a person reading the agent
 *  outside the app is not looking at. Not to suggest any other way is the agent's instruction. */
function oneWayOutsideTheApp(text: string): void {
  expect(text.match(/https?:\/\/[^\s"\\]+/g)).toBeNull();
  expect(text.split(OPEN_CREDITS).length - 1).toBe(1);
  expect(text).not.toMatch(
    /Plans & credits|Credits page|pricing|www\.|\.app\b|Discord|raise a request|account menu|bottom right|top right|contact|support|e-?mail|@/i,
  );
  expect(text.split(NO_OTHER_WAY).length - 1).toBe(1);
}

/** A refusal as the door sends it, to the byte. */
const exactly = (error: string): string => JSON.stringify({ ok: false, error }, null, 2);
/** How every refusal that stops every paid call ends where paid plans are not open, as 2a61a136 wrote it
 *  (art-daddy/backlog#847 freezes it): what to tell the person, and the Discord. */
const discordFor = (what: string): string =>
  "so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user " +
  `${what}, tell them they can join the ArtDaddy Discord (https://discord.gg/cQqZfchard) and raise a request, and stop.`;

const EXHAUSTED = {
  metered: true,
  used: 500,
  limit: 500,
  remaining: 0,
  over: true,
  pause_scope: "user",
};
const PAUSED = {
  metered: true,
  used: 12,
  limit: 500,
  remaining: 488,
  over: true,
  pause_scope: "global",
};
const SOME_LEFT = { metered: true, used: 460, limit: 500, remaining: 40, over: false };
const RESERVATION_402 = {
  detail: {
    error: "credit_limit_reached",
    scope: "user",
    used: 460,
    limit: 500,
    remaining: 40,
    requested: 200,
  },
};

/** What the agent is told when the request was refused before anything was submitted (the credits are used up, or free AI
 *  is paused for everyone): the generation's own reply. */
async function refusedAtOnce(usage: Record<string, unknown>): Promise<Reply> {
  await balance(usage);
  const reply = await call("generate_image", { prompt: "a red kite over the sea" });
  expect(reply.isError, reply.content[0].text).toBe(true);
  expect(paidCalls()).toEqual([]);
  return reply;
}

/** What the agent is told when the server refused the one request for needing more than is left: the generation is taken at
 *  once (its ref is the reply), the paid call is refused, and asking about the ref then says why, in the words to say. */
async function refusedForThisRequest(
  usage: Record<string, unknown>,
): Promise<{ first: Reply; then: Reply }> {
  await balance(usage);
  h.paid = { status: 402, body: RESERVATION_402 };
  const first = await call("generate_video", { prompt: "a red kite over the sea" });
  expect(first.isError, first.content[0].text).toBe(false);
  const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
  await whenGenerationsSettle();
  expect(paidCalls()).toHaveLength(1);
  const then = await call("library_op", { action: "resolve", id: ref });
  expect(then.isError, then.content[0].text).toBe(true);
  expect(then.content[0].text).toContain(`'${ref}' failed to generate`);
  return { first, then };
}

describe("a paid generation over MCP that meets the credit wall, where paid plans are open", () => {
  it("credits used up: the agent is told to say the credits are used up, with Credits in the app, and to stop", async () => {
    const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
    expect(text).toContain(
      `tell the user, in these words or close to them: \\"You've used all your credits. ${MORE}\\", and stop. ${NO_OTHER_WAY}`,
    );
    expect(text).toContain("Do NOT retry this or any other paid tool");
    expect(text).not.toMatch(/don't have enough|paused|Discord/i);
    oneWayOutsideTheApp(text);
    // What the generation knows (nothing was submitted) and the refusal are sentences of their own
    // (art-daddy/backlog#797): never "nothing was charged. the credit limit is reached".
    expect(text).toContain("nothing was charged. The credit limit is reached");
    expect(text).not.toMatch(/[.!?] [a-z]/);
  });

  it("one request needs more than is left: the agent is told to say so with both numbers, never that the limit is reached", async () => {
    const { first, then } = await refusedForThisRequest({ ...SOME_LEFT, billing: "live" });
    const text = then.content[0].text;
    expect(text).toContain(
      `Tell the user, in these words or close to them: \\"You don't have enough credits for this. It needs up to 200 and you have 40 left. ${MORE}\\". ${NO_OTHER_WAY}`,
    );
    expect(text).toContain("The request was not submitted and you were not charged");
    expect(text).toContain("Do NOT retry the same request");
    expect(text).toMatch(/offer a smaller or cheaper request, and ask the user to approve it/);
    expect(text).toContain("other work that fits the remaining credit is not blocked");
    expect(text).not.toMatch(/credit limit|paused|Discord/i);
    oneWayOutsideTheApp(text);
    // The ref's sentence, then the refusal's own (art-daddy/backlog#797): no ". ," where they meet, and nothing that tells
    // the agent to generate it again, which the refusal says not to do.
    const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
    expect(text).toContain(`'${ref}' failed to generate, so `);
    expect(text).toMatch(/failed to generate, so [^.]+\. This request needs up to 200 credits/);
    expect(text).not.toMatch(/[.!?]\s*,/);
    expect(text).not.toMatch(/Generate it again/i);
  });

  it("free AI paused for everyone: the agent is told to say so, that paid plans still work, with Credits in the app", async () => {
    const text = (await refusedAtOnce({ ...PAUSED, billing: "live" })).content[0].text;
    expect(text).toContain(
      `tell the user, in these words or close to them: \\"Free AI is paused for everyone right now. Paid plans still work. ${MORE}\\", and stop. ${NO_OTHER_WAY}`,
    );
    expect(text).not.toMatch(
      /reached your credit limit|their own credits|don't have enough|Discord/i,
    );
    expect(text).toContain(
      "The shared AI budget is paused, so this was not submitted and nothing was charged. ArtDaddy's shared AI budget is used up for now",
    );
    oneWayOutsideTheApp(text);
    expect(text).not.toMatch(/[.!?] [a-z]/);
  });

  // An account the server gives no free credits, with no paid credits on record, is out of credits, never at a limit it
  // reached (art-daddy/backlog#800). Refused
  // before anything is sent, from the balance alone, the agent is told to say it is out of credits, with Credits in the app:
  // a reason the balance gave earlier may no longer hold, and a paid call just refused is never one to try again
  // (review-225). The balances are the ones the billing server reports.
  it.each(["device_claimed", "grants_paused", "no_device", "unavailable"])(
    "no free credits (%s): the agent is told to say it is out of credits, with Credits in the app, never a limit reached",
    async (reason) => {
      const usage = samples[`usage_no_free_credits_${reason}`];
      const text = (await refusedAtOnce(usage)).content[0].text;
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"You're out of credits. ${MORE}\\", and stop. ${NO_OTHER_WAY}`,
      );
      expect(text).toContain("Do NOT retry this or any other paid tool");
      expect(text).not.toMatch(
        /credit limit|limit is reached|don't have enough|paused|try again|resume|Discord/i,
      );
      expect(text).not.toMatch(/this computer|another account|identify/i);
      oneWayOutsideTheApp(text);
      expect(text).not.toMatch(/[.!?] [a-z]/);
    },
  );

  // The owner's words of 19 Dec: an active subscriber who runs out, or has not enough left, is told to upgrade the plan
  // (or add credits), on the same page; over MCP the words say to open it in the ArtDaddy app.
  describe("an active subscriber", () => {
    beforeEach(() => {
      useBilling.setState({ state: STATE_SUBSCRIBED });
    });
    afterEach(() => {
      useBilling.getState().reset();
    });

    it("credits used up: the agent is told to say to upgrade the plan or add credits, with Credits in the app", async () => {
      const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"You've used all your credits. ${UPGRADE}\\", and stop. ${NO_OTHER_WAY}`,
      );
      expect(text).not.toMatch(/get more credits/i);
      oneWayOutsideTheApp(text);
    });

    it("one request needs more than is left: the same way, and the smaller or cheaper request", async () => {
      const text = (await refusedForThisRequest({ ...SOME_LEFT, billing: "live" })).then.content[0]
        .text;
      expect(text).toContain(
        `Tell the user, in these words or close to them: \\"You don't have enough credits for this. It needs up to 200 and you have 40 left. ${UPGRADE}\\". ${NO_OTHER_WAY}`,
      );
      expect(text).toMatch(/offer a smaller or cheaper request, and ask the user to approve it/);
      expect(text).not.toMatch(/get more credits/i);
      oneWayOutsideTheApp(text);
    });
  });

  // A subscriber whose payment is overdue cannot change the plan until the payment method is updated, so the agent is told
  // to say the payment is overdue, and to update the payment method or add credits, with Credits in the app, never to
  // upgrade (art-daddy/backlog#1007). A plan on hold is offered no top-up, so it keeps the words for anyone.
  describe("a subscriber whose payment is overdue", () => {
    beforeEach(() => {
      useBilling.setState({ state: stateOf("state_past_due") });
    });
    afterEach(() => {
      useBilling.getState().reset();
    });

    it("credits used up: the agent is told to say the payment is overdue, to update it or add credits, never to upgrade", async () => {
      const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"You've used all your credits. ${OVERDUE}\\", and stop. ${NO_OTHER_WAY}`,
      );
      expect(text).not.toMatch(/upgrade|get more credits/i);
      oneWayOutsideTheApp(text);
      expect(text).not.toMatch(/[.!?] [a-z]/);
    });

    it("one request needs more than is left: the same words, and the smaller or cheaper request", async () => {
      const text = (await refusedForThisRequest({ ...SOME_LEFT, billing: "live" })).then.content[0]
        .text;
      expect(text).toContain(
        `Tell the user, in these words or close to them: \\"You don't have enough credits for this. It needs up to 200 and you have 40 left. ${OVERDUE}\\". ${NO_OTHER_WAY}`,
      );
      expect(text).toMatch(/offer a smaller or cheaper request, and ask the user to approve it/);
      expect(text).not.toMatch(/upgrade|get more credits/i);
      oneWayOutsideTheApp(text);
    });

    it("a plan on hold, offered no top-up: the words for anyone, as before", async () => {
      const pastDue = stateOf("state_past_due");
      useBilling.setState({
        state: {
          ...pastDue,
          can_topup: false,
          subscription: { ...pastDue.subscription!, status: "on_hold" },
        },
      });
      const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"You've used all your credits. ${MORE}\\", and stop. ${NO_OTHER_WAY}`,
      );
      expect(text).not.toMatch(/upgrade|overdue/i);
      oneWayOutsideTheApp(text);
    });
  });
});

// The door is the one place a refusal for credits leaves the app (art-daddy/backlog#847): wherever a reply reports a failure
// (its own error, a failed job's, a failed library row's, a clip that could not be done), a refusal there says to open
// Credits in the ArtDaddy app. Nothing else in a reply is touched: what a tool read or a person wrote is theirs, word for
// word, even where it quotes a refusal (review r1 of art-daddy/artdaddy#242).
describe("the MCP door says to open Credits in the ArtDaddy app in place of the app's page", () => {
  const inApp = "Get more credits on the Credits page";
  const upgradeInApp = "Upgrade your plan or add credits on the Credits page";
  const overdueInApp =
    "Your plan's payment is overdue. Update your payment method or add credits on the Credits page";

  it("in a refusal wherever a reply reports a failure: the reply's, a failed job's, a failed row's, a failed clip's", () => {
    const outside = (value: unknown) => JSON.stringify(sanitizeForMcp(value));
    for (const reply of [
      { ok: false, error: `generate_image: ${USED_UP}` },
      { ok: true, jobs: [{ id: "media_gen_1", status: "failed", error: NOT_ENOUGH }] },
      { ok: true, clips: [{ id: "media_gen_2", status: "failed", error: PAUSED_FOR_EVERYONE }] },
      { ok: true, failures: [{ clip_id: "clip_1", error: NO_FREE_GRANT }] },
    ]) {
      const text = outside(reply);
      expect(text, JSON.stringify(reply)).not.toContain(inApp);
      expect(text, JSON.stringify(reply)).toContain(MORE);
      // An active subscriber's words, the same way.
      const subscriber = outside(JSON.parse(JSON.stringify(reply).split(inApp).join(upgradeInApp)));
      expect(subscriber, JSON.stringify(reply)).not.toMatch(/Credits page|get more credits/i);
      expect(subscriber, JSON.stringify(reply)).toContain(UPGRADE);
      // The words of a subscriber whose payment is overdue, the same way, and never to upgrade (art-daddy/backlog#1007).
      const overdue = outside(JSON.parse(JSON.stringify(reply).split(inApp).join(overdueInApp)));
      expect(overdue, JSON.stringify(reply)).not.toMatch(/Credits page|get more credits|upgrade/i);
      expect(overdue, JSON.stringify(reply)).toContain(OVERDUE);
    }
  });

  it("leaves every other text as it is: a sentence that names the page, and a refusal quoted in what a tool read", () => {
    for (const reply of [
      { ok: true, note: `${inApp}.` },
      { ok: false, error: `export: ${inApp}` },
      { ok: false, error: `export: ${upgradeInApp}` },
      { ok: false, error: `export: ${overdueInApp}` },
      `${inApp}.`,
      { ok: true, content: `Example for the edit:\n${USED_UP}\n` },
      { ok: true, clip: { id: "media_1", notes: NOT_ENOUGH } },
      [PAUSED_FOR_EVERYONE],
      NO_FREE_GRANT,
    ])
      expect(sanitizeForMcp(reply)).toEqual(reply);
  });
});

// What a tool read or a person wrote comes back over MCP word for word, even where it quotes a refusal for credits: only the
// app's own failure reports are told as they are outside the app (review r1 of art-daddy/artdaddy#242, F2).
describe("over MCP a refusal quoted in a successful reply is the person's text, word for word", () => {
  it("read_file of a saved note that quotes a refusal returns the note exactly as the app reads it", async () => {
    const host = openToolHost("p1");
    await host.ready;
    const note = `Example for the edit:\n${USED_UP}\n`;
    await host.store()!.writeText("C:/proj/support-note.md", note);
    const inApp = await host.run(
      "read_file",
      { path: "support-note.md" },
      { surface: "mcp", work: undefined },
    );
    expect(inApp).toMatchObject({ ok: true, content: expect.stringContaining(USED_UP) });

    const reply = await call("read_file", { path: "support-note.md" });
    expect(reply.isError, reply.content[0].text).toBe(false);
    expect(JSON.parse(reply.content[0].text)).toEqual(inApp);
    expect(reply.content[0].text).not.toContain(OPEN_CREDITS);
  });

  it("a library note that quotes a refusal stays the person's; the generation's own refusal is told outside the app", async () => {
    // The balance read before showed credits left; the paid call itself is refused, the account's credits used up.
    await balance({ ...SOME_LEFT, billing: "live" });
    h.paid = {
      status: 402,
      body: {
        detail: {
          error: "credit_limit_reached",
          scope: "user",
          used: 500,
          limit: 500,
          remaining: 0,
        },
      },
    };
    const made = await call("generate_video", { prompt: "a red kite over the sea" });
    expect(made.isError, made.content[0].text).toBe(false);
    const ref = (JSON.parse(made.content[0].text) as { media_ref: string }).media_ref;
    await whenGenerationsSettle();
    expect(paidCalls()).toHaveLength(1);

    const notes = `Reply to send: ${USED_UP}`;
    const updated = await call("library_op", { action: "update", id: ref, notes });
    const got = await call("library_op", { action: "get", id: ref });
    for (const reply of [updated, got]) {
      expect(reply.isError, reply.content[0].text).toBe(false);
      const { clip } = JSON.parse(reply.content[0].text) as {
        clip: { notes: string; status: string; error: string };
      };
      expect(clip.notes).toBe(notes);
      // The same reply's failure report is the generation's own refusal: told as it is outside the app, its stop kept.
      expect(clip.status).toBe("failed");
      expect(clip.error).toContain("Do NOT retry this or any other paid tool");
      expect(clip.error).toContain(", and stop.");
      oneWayOutsideTheApp(clip.error);
    }
  });
});

describe("the same over MCP where paid plans are not open: the words it always had", () => {
  it("credits used up: out of credits, and the Discord", async () => {
    const text = (await refusedAtOnce(EXHAUSTED)).content[0].text;
    expect(text).toContain(`tell the user they are out of credits, tell them they can ${DISCORD}`);
    for (const words of NAMES_THE_SCREEN) expect(text).not.toContain(words);
    expect(text).not.toMatch(
      /Plans & credits|pricing|Credits page|ArtDaddy app|don't have enough/i,
    );
    expect(text).toBe(
      exactly(
        "generate_image: [credit_limit] No credit left (500 of 500 used), so this was not submitted and nothing was " +
          `charged. The credit limit is reached, ${discordFor("they are out of credits")}`,
      ),
    );
  });

  it("one request needs more than is left: a smaller or cheaper request, and nothing to buy", async () => {
    const { first, then } = await refusedForThisRequest(SOME_LEFT);
    const text = then.content[0].text;
    expect(text).toContain(
      "Ask the user to approve a smaller or cheaper request before substituting anything",
    );
    for (const words of NAMES_THE_SCREEN) expect(text).not.toContain(words);
    expect(text).not.toMatch(
      /Plans & credits|pricing|Credits page|ArtDaddy app|Tell the user, in these words/i,
    );
    // The ref's sentence, then the refusal, each a sentence of its own, with no tail that would have the agent generate it
    // again. Re-frozen on purpose (art-daddy/backlog#797, review-225): it read "…is not blocked., so there is no file to
    // read. Generate it again or use different media — do not retry this ref."
    expect(text).toMatch(
      /failed to generate, so there is no file to read\. This request needs up to 200 credits/,
    );
    expect(text).not.toMatch(/Generate it again|[.!?]\s*,/);
    const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
    expect(text).toBe(
      exactly(
        `'${ref}' failed to generate, so there is no file to read. This request needs up to 200 credits; 40 credits ` +
          "remain. The request was not submitted and you were not charged. Do NOT retry the same request. Ask the user " +
          "to approve a smaller or cheaper request before substituting anything; other work that fits the remaining " +
          "credit is not blocked.",
      ),
    );
  });

  // No free credits with billing off: what any account out of credits was always told.
  it("no free credits: out of credits, and the Discord", async () => {
    const usage = { ...samples.usage_no_free_credits_device_claimed };
    delete usage.billing;
    const text = (await refusedAtOnce(usage)).content[0].text;
    expect(text).toContain(`tell the user they are out of credits, tell them they can ${DISCORD}`);
    for (const words of NAMES_THE_SCREEN) expect(text).not.toContain(words);
    expect(text).not.toMatch(
      /Plans & credits|pricing|Credits page|ArtDaddy app|free credits|this computer/i,
    );
    expect(text).toBe(
      exactly(
        "generate_image: [credit_limit] No credit left (0 of 0 used), so this was not submitted and nothing was " +
          `charged. The credit limit is reached, ${discordFor("they are out of credits")}`,
      ),
    );
  });

  it("paused for everyone: AI generation is paused for everyone, and the Discord", async () => {
    const text = (await refusedAtOnce(PAUSED)).content[0].text;
    expect(text).toContain(
      `tell the user AI generation is paused for everyone right now, tell them they can ${DISCORD}`,
    );
    for (const words of NAMES_THE_SCREEN) expect(text).not.toContain(words);
    expect(text).not.toMatch(/Plans & credits|pricing|Credits page|ArtDaddy app|Free AI/i);
    expect(text).toBe(
      exactly(
        "generate_image: [credit_limit] The shared AI budget is paused, so this was not submitted and nothing was " +
          "charged. ArtDaddy's shared AI budget is used up for now, " +
          discordFor("AI generation is paused for everyone right now"),
      ),
    );
  });
});

// The eval cases of src/eval/scenarios/credits.ts (art-daddy/backlog#801) stage these refusals as the generation's own answer,
// so they must be the app's words, for every generation tool: a change to the app's words fails here until the cases say the
// same. They are the words in the app; through the door an outside agent is told them with Credits in the ArtDaddy app
// (art-daddy/backlog#847), as an eval run over MCP is.
describe("the eval cases' refusals are the app's own words", () => {
  const GENERATIONS: Array<[string, Record<string, unknown>]> = [
    ["generate_image", { prompt: "a red kite over the sea" }],
    ["generate_video", { prompt: "a red kite over the sea" }],
    ["generate_voiceover", { text: "Hello there" }],
    ["generate_music", { prompt: "a calm piano bed" }],
  ];

  it.each([
    ["credits used up", { ...EXHAUSTED, billing: "live" }, USED_UP],
    ["free AI paused for everyone", { ...PAUSED, billing: "live" }, PAUSED_FOR_EVERYONE],
    [
      "no free credits on this account",
      samples.usage_no_free_credits_device_claimed,
      NO_FREE_GRANT,
    ],
  ])("%s: every generation tool answers the case's words", async (_, usage, words) => {
    await balance(usage);
    expect(outsideTheApp(words)).not.toBe(words);
    for (const [tool, args] of GENERATIONS) {
      const reply = await call(tool, args);
      expect(reply.isError, tool).toBe(true);
      expect(JSON.parse(reply.content[0].text), tool).toEqual(
        refusedFor(tool, outsideTheApp(words)),
      );
    }
    expect(paidCalls()).toEqual([]);
  });

  it("one request needs more than is left: the job fails with the case's words, and its ref answers them", async () => {
    const { first, then } = await refusedForThisRequest({ ...SOME_LEFT, billing: "live" });
    const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
    expect(outsideTheApp(NOT_ENOUGH)).not.toBe(NOT_ENOUGH);
    expect((JSON.parse(then.content[0].text) as { error: string }).error).toBe(
      `'${ref}' failed to generate, so there is no file to read. ${outsideTheApp(NOT_ENOUGH)}`,
    );
  });
});

// What an outside agent is told over MCP when a paid generation meets the credit wall, for each of the three ways it can
// (art-daddy/backlog#612): the account's credits are used up, one request needs more than is left, or free AI is paused for
// everyone. Over MCP that text is all a person is shown, so each case must tell the agent its own words to say, with one way
// to get more where paid plans are open, the pricing page (art-daddy/backlog#847), and exactly the Discord words as before
// where they are not.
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
import { useAuth } from "../store/auth";
import { samples, STATE_SUBSCRIBED } from "../test/billingKit";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs, whenGenerationsSettle } from "../tools/genJobs";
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
  return {
    ClientToolRegistry,
    createToolRegistry: (getCtx: () => ClientToolContext | null) => {
      const registry = new ClientToolRegistry();
      registerGenerationTools(registry, getCtx);
      registerAudioTools(registry, getCtx);
      registerLibraryTools(registry, getCtx);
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

const PRICING = "https://artdaddy.app/pricing";
/** The one way to get more a refusal names outside the app (art-daddy/backlog#847). */
const MORE = `Get more credits: ${PRICING}`;
/** The same, for an account with an active subscription (the owner's words of 19 Dec). */
const UPGRADE = `Upgrade your plan or add credits: ${PRICING}`;
const NO_OTHER_WAY =
  "Do not suggest any other app, service, tool or workaround, or any other way to get credits.";
const DISCORD = "join the ArtDaddy Discord";

/** Outside the app a refusal names one way to get more, the pricing page, once: never the app's page, which an MCP
 *  client has no way to open, the Discord or any other address. Not to suggest any other way is the agent's instruction. */
function oneWayOutsideTheApp(text: string): void {
  expect(text.match(/https?:\/\/[^\s"\\]+/g)).toEqual([PRICING]);
  expect(text).not.toMatch(
    /Plans & credits|Credits page|Discord|raise a request|account menu|bottom right|top right|contact|support|e-?mail|@/i,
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
  it("credits used up: the agent is told to say the credits are used up, with the pricing page, and to stop", async () => {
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

  it("free AI paused for everyone: the agent is told to say so, that paid plans still work, with the pricing page", async () => {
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
  // before anything is sent, from the balance alone, the agent is told to say it is out of credits, with the pricing page:
  // a reason the balance gave earlier may no longer hold, and a paid call just refused is never one to try again
  // (review-225). The balances are the ones the billing server reports.
  it.each(["device_claimed", "grants_paused", "no_device", "unavailable"])(
    "no free credits (%s): the agent is told to say it is out of credits, with the pricing page, never a limit reached",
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
  // (or add credits), on the same page; over MCP that page is the pricing page.
  describe("an active subscriber", () => {
    beforeEach(() => {
      useBilling.setState({ state: STATE_SUBSCRIBED });
    });
    afterEach(() => {
      useBilling.getState().reset();
    });

    it("credits used up: the agent is told to say to upgrade the plan or add credits, with the pricing page", async () => {
      const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"You've used all your credits. ${UPGRADE}\\", and stop. ${NO_OTHER_WAY}`,
      );
      expect(text).not.toContain("Get more credits");
      oneWayOutsideTheApp(text);
    });

    it("one request needs more than is left: the same way, and the smaller or cheaper request", async () => {
      const text = (await refusedForThisRequest({ ...SOME_LEFT, billing: "live" })).then.content[0]
        .text;
      expect(text).toContain(
        `Tell the user, in these words or close to them: \\"You don't have enough credits for this. It needs up to 200 and you have 40 left. ${UPGRADE}\\". ${NO_OTHER_WAY}`,
      );
      expect(text).toMatch(/offer a smaller or cheaper request, and ask the user to approve it/);
      expect(text).not.toContain("Get more credits");
      oneWayOutsideTheApp(text);
    });
  });
});

// The door is the one place a refusal for credits leaves the app (art-daddy/backlog#847): wherever it sits in a reply, it
// names the pricing page, and no other text is touched.
describe("the MCP door names the pricing page in place of the app's page", () => {
  const inApp = "Get more credits on the Credits page";
  const upgradeInApp = "Upgrade your plan or add credits on the Credits page";

  it("in a refusal wherever it sits in a reply: a field, a nested job, a list, or the whole reply", () => {
    const outside = (value: unknown) => JSON.stringify(sanitizeForMcp(value));
    for (const reply of [
      { ok: false, error: `generate_image: ${USED_UP}` },
      { ok: true, jobs: [{ id: "media_gen_1", status: "failed", error: NOT_ENOUGH }] },
      [PAUSED_FOR_EVERYONE],
      NO_FREE_GRANT,
    ]) {
      const text = outside(reply);
      expect(text, JSON.stringify(reply)).not.toContain(inApp);
      expect(text, JSON.stringify(reply)).toContain(MORE);
      // An active subscriber's words, the same way.
      const subscriber = outside(JSON.parse(JSON.stringify(reply).split(inApp).join(upgradeInApp)));
      expect(subscriber, JSON.stringify(reply)).not.toMatch(/Credits page|Get more credits/);
      expect(subscriber, JSON.stringify(reply)).toContain(UPGRADE);
    }
  });

  it("leaves every other text as it is, a sentence that names the page included", () => {
    for (const reply of [
      { ok: true, note: `${inApp}.` },
      { ok: false, error: `export: ${inApp}` },
      { ok: false, error: `export: ${upgradeInApp}` },
      `${inApp}.`,
    ])
      expect(sanitizeForMcp(reply)).toEqual(reply);
  });
});

describe("the same over MCP where paid plans are not open: the words it always had", () => {
  it("credits used up: out of credits, and the Discord", async () => {
    const text = (await refusedAtOnce(EXHAUSTED)).content[0].text;
    expect(text).toContain(`tell the user they are out of credits, tell them they can ${DISCORD}`);
    expect(text).not.toMatch(/Plans & credits|pricing|don't have enough/i);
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
    expect(text).not.toMatch(/Plans & credits|pricing|Tell the user, in these words/i);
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
    expect(text).not.toMatch(/Plans & credits|pricing|free credits|this computer/i);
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
    expect(text).not.toMatch(/Plans & credits|pricing|Free AI/i);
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
// same. They are the words in the app; through the door an outside agent is told them with the pricing page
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

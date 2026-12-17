// What an outside agent is told over MCP when a paid generation meets the credit wall, for each of the three ways it can
// (art-daddy/backlog#612): the account's credits are used up, one request needs more than is left, or free AI is paused for
// everyone. Over MCP that text is all a person is shown, so each case must tell the agent its own words to say, with the
// plans screen and the pricing page where paid plans are open, and exactly the Discord words as before where they are not.
//
// The door, the tool host, the registry, the REAL generation tools and the real job runner run; only the network is a stand-in
// (the balance the server reports, and its answer to the paid call), so nothing is paid and nothing leaves the test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setClerkTokenProvider } from "../api/auth";
import { clearUsage, refreshUsage } from "../api/usage";
import { formatDate } from "../billing/format";
import { freeGrantMessage } from "../billing/messages";
import { parseFreeGrant } from "../billing/parse";
import {
  NO_FREE_GRANT,
  NOT_ENOUGH,
  PAUSED_FOR_EVERYONE,
  refusedFor,
  USED_UP,
} from "../eval/creditRefusals";
import { useAuth } from "../store/auth";
import { samples } from "../test/billingKit";
import type { ClientToolContext } from "../tools/context";
import { __resetProjectJobs, whenGenerationsSettle } from "../tools/genJobs";
import { dispatch } from "./bridge";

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

const PLANS =
  "Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & credits in the account menu at the top right)";
const PRICING = "https://artdaddy.app/pricing";
const DISCORD = "join the ArtDaddy Discord";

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
  it("credits used up: the agent is told to say the credit limit is reached, with the plans screen and the pricing page, and to stop", async () => {
    const text = (await refusedAtOnce({ ...EXHAUSTED, billing: "live" })).content[0].text;
    expect(text).toContain(
      `tell the user, in these words or close to them: \\"You've reached your credit limit. You can get more credits on the ${PLANS}. Plans and prices: ${PRICING}\\", and stop.`,
    );
    expect(text).toContain("Do NOT retry this or any other paid tool");
    expect(text).not.toMatch(/don't have enough|paused|Discord/i);
    // What the generation knows (nothing was submitted) and the refusal are sentences of their own
    // (art-daddy/backlog#797): never "nothing was charged. the credit limit is reached".
    expect(text).toContain("nothing was charged. The credit limit is reached");
    expect(text).not.toMatch(/[.!?] [a-z]/);
  });

  it("one request needs more than is left: the agent is told to say so with both numbers, never that the limit is reached", async () => {
    const { first, then } = await refusedForThisRequest({ ...SOME_LEFT, billing: "live" });
    const text = then.content[0].text;
    expect(text).toContain(
      `Tell the user, in these words or close to them: \\"You don't have enough credits for this: it needs up to 200 and you have 40 left. You can get more on the Plans & credits screen in ArtDaddy, or see plans and prices at ${PRICING}\\".`,
    );
    expect(text).toContain("The request was not submitted and you were not charged");
    expect(text).toContain("Do NOT retry the same request");
    expect(text).toMatch(/offer a smaller or cheaper request, and ask the user to approve it/);
    expect(text).toContain("other work that fits the remaining credit is not blocked");
    expect(text).not.toMatch(/credit limit|paused|Discord/i);
    // The ref's sentence, then the refusal's own (art-daddy/backlog#797): no ". ," where they meet, and nothing that tells
    // the agent to generate it again, which the refusal says not to do.
    const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
    expect(text).toContain(`'${ref}' failed to generate, so `);
    expect(text).toMatch(/failed to generate, so [^.]+\. This request needs up to 200 credits/);
    expect(text).not.toMatch(/[.!?]\s*,/);
    expect(text).not.toMatch(/Generate it again/i);
  });

  it("free AI paused for everyone: the agent is told to say so, that paid plans keep working, with the plans screen and the pricing page", async () => {
    const text = (await refusedAtOnce({ ...PAUSED, billing: "live" })).content[0].text;
    expect(text).toContain(
      `tell the user, in these words or close to them: \\"Free AI is paused for everyone right now. Paid plans keep working: you can get more credits on the ${PLANS}. Plans and prices: ${PRICING}\\", and stop.`,
    );
    expect(text).not.toMatch(
      /reached your credit limit|their own credits|don't have enough|Discord/i,
    );
    expect(text).toContain(
      "The shared AI budget is paused, so this was not submitted and nothing was charged. ArtDaddy's shared AI budget is used up for now",
    );
    expect(text).not.toMatch(/[.!?] [a-z]/);
  });

  // An account the server gives no free credits (its computer already received the one free grant, or the grant waits for
  // it) never had any, so it reached no limit (art-daddy/backlog#800): the agent is told to say so, with the plans screen
  // and the pricing page. A reason about free credits for everyone is said in the words the profile shows; one free grant
  // per computer is the account settings' to explain, never the agent's (art-daddy/backlog#676, review-225). The balances
  // are the ones the real server reports.
  it.each(["device_claimed", "grants_paused", "no_device", "unavailable"])(
    "no free credits (%s): the agent is told to say so, with the plans screen and the pricing page, never a limit reached",
    async (reason) => {
      const usage = samples[`usage_no_free_credits_${reason}`];
      const text = (await refusedAtOnce(usage)).content[0].text;
      const why =
        reason === "device_claimed" || reason === "no_device"
          ? "No free credits are available on this account."
          : freeGrantMessage(parseFreeGrant(usage.free_grant)!, { canBuy: false, formatDate });
      expect(text).toContain(
        `tell the user, in these words or close to them: \\"${why} You can get more credits on the ${PLANS}. Plans and prices: ${PRICING}\\", and stop.`,
      );
      expect(text).toContain("Do NOT retry this or any other paid tool");
      expect(text).not.toMatch(
        /credit limit|limit is reached|don't have enough|paused for everyone|Discord/i,
      );
      expect(text).not.toMatch(/this computer|another account|identify/i);
      expect(text).not.toMatch(/[.!?] [a-z]/);
    },
  );
});

describe("the same over MCP where paid plans are not open: the words it always had", () => {
  it("credits used up: out of credits, and the Discord", async () => {
    const text = (await refusedAtOnce(EXHAUSTED)).content[0].text;
    expect(text).toContain(`tell the user they are out of credits, tell them they can ${DISCORD}`);
    expect(text).not.toMatch(/Plans & credits|pricing|don't have enough/i);
  });

  it("one request needs more than is left: a smaller or cheaper request, and nothing to buy", async () => {
    const text = (await refusedForThisRequest(SOME_LEFT)).then.content[0].text;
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
  });

  // No free credits with billing off: what any account out of credits was always told.
  it("no free credits: out of credits, and the Discord", async () => {
    const usage = { ...samples.usage_no_free_credits_device_claimed };
    delete usage.billing;
    const text = (await refusedAtOnce(usage)).content[0].text;
    expect(text).toContain(`tell the user they are out of credits, tell them they can ${DISCORD}`);
    expect(text).not.toMatch(/Plans & credits|pricing|free credits|this computer/i);
  });

  it("paused for everyone: AI generation is paused for everyone, and the Discord", async () => {
    const text = (await refusedAtOnce(PAUSED)).content[0].text;
    expect(text).toContain(
      `tell the user AI generation is paused for everyone right now, tell them they can ${DISCORD}`,
    );
    expect(text).not.toMatch(/Plans & credits|pricing|Free AI/i);
  });
});

// The eval cases of src/eval/scenarios/credits.ts (art-daddy/backlog#801) stage these refusals as the generation's own answer,
// so they must be the app's words, for every generation tool: a change to the app's words fails here until the cases say the
// same.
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
      "no free credits on this computer",
      samples.usage_no_free_credits_device_claimed,
      NO_FREE_GRANT,
    ],
  ])("%s: every generation tool answers the case's words", async (_, usage, words) => {
    await balance(usage);
    for (const [tool, args] of GENERATIONS) {
      const reply = await call(tool, args);
      expect(reply.isError, tool).toBe(true);
      expect(JSON.parse(reply.content[0].text), tool).toEqual(refusedFor(tool, words));
    }
    expect(paidCalls()).toEqual([]);
  });

  it("one request needs more than is left: the job fails with the case's words, and its ref answers them", async () => {
    const { first, then } = await refusedForThisRequest({ ...SOME_LEFT, billing: "live" });
    const ref = (JSON.parse(first.content[0].text) as { media_ref: string }).media_ref;
    expect((JSON.parse(then.content[0].text) as { error: string }).error).toBe(
      `'${ref}' failed to generate, so there is no file to read. ${NOT_ENOUGH}`,
    );
  });
});

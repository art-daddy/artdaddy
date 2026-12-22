// The balance the app holds is always the newest verdict the server gave on it, whatever order the replies land in, and work
// held for credits goes the moment the newest verdict shows credit (#264 round 2, art-daddy/backlog#848). The server's replies
// carry no time or revision of the balance, so the newest verdict is the one whose request was SENT last (./usage.ts
// balanceMark). Every writer of the balance below runs through the real request code and the real balance, against a server
// whose replies this test lets go in any order: each ordered pair of writers (a writer with itself too), in the three orders
// two replies can land in, while a transcript the assistant was told was not ready finishes and waits on the balance as the
// chat does (../store/speechWakeHost.ts). What is asserted is what the person and the assistant would see: the balance after
// every step, whether the transcript went to the chat or is held for credits, and how each call ended. The walk at the end
// keeps the matrix whole: a new way for a verdict to reach the balance fails it until it joins.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./appEvents", async (io) => {
  const actual = await io<typeof import("./appEvents")>();
  return { ...actual, reportCreditsExhausted: vi.fn(), resetCreditsExhausted: vi.fn() };
});

import { inferRound, inferRoundStreaming } from "../agent/api";
import { clearFacts } from "../lib/localFacts";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { __resetComposer } from "../store/composer";
import {
  __resetJobNotes,
  registerJobSink,
  SETTLE_WINDOW_MS,
  type SettledJob,
} from "../store/jobNotes";
import {
  __resetWakeHost,
  admitWordsWake,
  registerPendingWords,
  wakeBeginTurn,
  wakeEndTurn,
  wakeTargetOf,
  wakeViewOf,
  type Settled,
} from "../store/speechWakeHost";
import { deferred, samples } from "../test/billingKit";
import type { ClientToolContext } from "../tools/context";
import orderViews from "./__fixtures__/orderViews.json";
import { callAiProxy } from "./ai";
import { apiBase } from "./config";
import { __resetExportFlags } from "./exportFlags";
import { __resetOrderPolling, orderPolling, waitForOrder } from "./orders";
import { resetUploads, uploadClip } from "./uploads";
import { clearUsage, getUsage, refreshUsage, type UsageState } from "./usage";

type Balance = Partial<UsageState>;
type Signal = { promise: Promise<void>; resolve: (v: void) => void };

// ── a server whose replies land when the test says ────────────────────────────────────────────────────────────────────

/** One request the server will answer: matched by method and path, in the order the test armed them; its reply is made as
 *  it arrives and let go when the test says (at once when it has no gate). */
interface Claim {
  method: string;
  path: string;
  reply: () => Response;
  gate: Signal | null;
  arrived: Signal;
  taken: boolean;
}

let claims: Claim[] = [];
let unexpected: string[] = [];

async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
  );
  const base = new URL(apiBase());
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.pathname.slice(base.pathname.replace(/\/$/, "").length);
  const ours = url.host === base.host;
  const claim = ours
    ? claims.find((c) => !c.taken && c.method === method && c.path === path)
    : undefined;
  if (!claim) {
    // The balance read again after a refusal that was not written into it: the server cannot say now, so nothing is
    // written, and what stands is what the verdicts below left.
    if (ours && method === "GET" && path === "/usage") return new Response(null, { status: 503 });
    unexpected.push(`${method} ${url.host}${path}`);
    return new Response(null, { status: 400 });
  }
  claim.taken = true;
  const reply = claim.reply();
  claim.arrived.resolve();
  if (claim.gate) await claim.gate.promise;
  return reply;
}

function arm(method: string, path: string, reply: () => Response, gated = true): Claim {
  const claim: Claim = {
    method,
    path,
    reply,
    gate: gated ? deferred<void>() : null,
    arrived: deferred<void>(),
    taken: false,
  };
  claims.push(claim);
  return claim;
}

/** Let the app run, with no time passing, until `p` settles. */
async function until(p: Promise<unknown>, what: string): Promise<void> {
  let settled = false;
  void p.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let turn = 0; turn < 200 && !settled; turn += 1) await vi.advanceTimersByTimeAsync(0);
  if (!settled) throw new Error(`${what}: it never happened`);
}

/** A few turns more, for what a reply set going (the balance read again after a refusal that was not written). */
async function quiet(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await vi.advanceTimersByTimeAsync(0);
}

// ── the writers ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** One writer under way. */
interface Sent {
  arrived: Promise<void>;
  land: () => void;
  /** How the call ended: the error it threw, or null. */
  ended: Promise<unknown>;
  /** Its verdict stood the moment it was sent (nothing went to the server). */
  atOnce: boolean;
}

interface Writer {
  /** The file that hears this verdict (the walk below checks every file that hears a refusal has a writer here). */
  from: string;
  /** Arm the server's answer and send. `n` (1 or 2) tells the two copies of one writer in a pair apart. */
  send: (n: number) => Sent;
  /** The balance once this verdict stands; null for one that never stands. */
  verdict: (n: number) => Balance | null;
  /** The code of the credit wall the call ends with, or null when it ends without one. */
  ends: string | null;
}

function request(claim: Claim, call: () => Promise<unknown>): Sent {
  return {
    arrived: claim.arrived.promise,
    land: () => claim.gate?.resolve(),
    ended: call().then(
      () => null,
      (e: unknown) => e,
    ),
    atOnce: false,
  };
}

const read = (body: Record<string, unknown>) => () => Response.json(body);
const refused = (detail: Record<string, unknown>) => () =>
  Response.json({ detail }, { status: 402 });
/** The account's credits are used up. */
const usedUp = (at: number) => ({
  error: "credit_limit_reached",
  scope: "user",
  used: at,
  limit: at,
});
/** One request needs more than is left (900 credits, with `limit - used` left). */
const tooBig = (used: number, limit: number) => ({
  error: "credit_limit_reached",
  scope: "user",
  used,
  limit,
  remaining: limit - used,
  requested: 900,
});
const over = (at: number): Balance => ({
  metered: true,
  used: at,
  limit: at,
  remaining: 0,
  over: true,
});
const short = (used: number, limit: number): Balance => ({
  metered: true,
  used,
  limit,
  remaining: limit - used,
  over: false,
});
const refusedOrder = (id: string, detail: Record<string, unknown>) => () =>
  Response.json({
    order: {
      ...orderViews.failed_for_credit,
      order_id: id,
      error: { ...orderViews.failed_for_credit.error, detail },
    },
  });
const stillRunning = (id: string) => () =>
  Response.json({ order: { ...orderViews.views.running, order_id: id } });
const stream =
  (...frames: [string, unknown][]) =>
  () =>
    new Response(
      new TextEncoder().encode(
        frames
          .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          .join(""),
      ),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

let orders = 0;
const newOrderId = () => `0123456789abcdef0123456789ab${(++orders).toString(16).padStart(4, "0")}`;
const ROUND = { round_input: { user_text: "hi" } };
const PICTURE = { args: { prompt: "a picture" }, media: {} };

/** Every way a verdict on the balance reaches it. */
const WRITERS: Record<string, Writer> = {
  "a reading with credit": {
    from: "api/usage.ts",
    send: (n) =>
      request(
        arm(
          "GET",
          "/usage",
          read({
            ...samples.usage_billing_off,
            used: 400,
            limit: 500 + n,
            remaining: 100 + n,
            over: false,
          }),
        ),
        () => refreshUsage(),
      ),
    verdict: (n) => short(400, 500 + n),
    ends: null,
  },
  "a reading at the limit": {
    from: "api/usage.ts",
    send: (n) =>
      request(
        arm(
          "GET",
          "/usage",
          read({
            ...samples.usage_billing_off,
            used: 600 + n,
            limit: 600 + n,
            remaining: 0,
            over: true,
            pause_scope: "user",
          }),
        ),
        () => refreshUsage(),
      ),
    verdict: (n) => over(600 + n),
    ends: null,
  },
  "an unmetered reading": {
    from: "api/usage.ts",
    send: () => request(arm("GET", "/usage", read(samples.usage_unmetered)), () => refreshUsage()),
    verdict: () => ({ metered: false, over: false }),
    ends: null,
  },
  "a paid call refused, the credits used up": {
    from: "api/ai.ts",
    send: (n) =>
      request(arm("POST", "/ai/generate_image", refused(usedUp(610 + n))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    verdict: (n) => over(610 + n),
    ends: CREDIT_LIMIT,
  },
  "a paid call refused, needing more than is left": {
    from: "api/ai.ts",
    send: (n) =>
      request(arm("POST", "/ai/generate_image", refused(tooBig(460, 500 + n))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    verdict: (n) => short(460, 500 + n),
    ends: "credit_request_unaffordable",
  },
  "a round refused": {
    from: "agent/api.ts",
    send: (n) =>
      request(arm("POST", "/inference", refused(usedUp(620 + n))), () => inferRound(ROUND)),
    verdict: (n) => over(620 + n),
    ends: CREDIT_LIMIT,
  },
  "a streamed round refused, needing more than is left": {
    from: "agent/api.ts",
    send: (n) =>
      request(arm("POST", "/inference/stream", refused(tooBig(470, 510 + n))), () =>
        inferRoundStreaming(ROUND, () => undefined),
      ),
    verdict: (n) => short(470, 510 + n),
    ends: "credit_request_unaffordable",
  },
  "a streamed round ended by the credit limit": {
    from: "agent/api.ts",
    send: (n) =>
      request(
        arm(
          "POST",
          "/inference/stream",
          stream(["result", { kind: "error", final_text: "hello", credit_limit: usedUp(630 + n) }]),
        ),
        () => inferRoundStreaming(ROUND, () => undefined),
      ),
    verdict: (n) => over(630 + n),
    ends: CREDIT_LIMIT,
  },
  "an upload refused": {
    from: "api/uploads.ts",
    send: (n) =>
      request(arm("POST", "/uploads", refused(usedUp(640 + n))), () =>
        uploadClip(new Uint8Array([1, 2, 3])),
      ),
    verdict: (n) => over(640 + n),
    ends: CREDIT_LIMIT,
  },
  "an order refused, the credits used up": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      arm(
        "POST",
        "/ai/generate_image",
        () =>
          Response.json({ order: { ...orderViews.views.running, order_id: id } }, { status: 202 }),
        false,
      );
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, usedUp(650 + n))), () =>
        callAiProxy("generate_image", { ...PICTURE, order_id: id }),
      );
    },
    verdict: (n) => over(650 + n),
    ends: CREDIT_LIMIT,
  },
  "an order refused, needing more than is left": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      arm(
        "POST",
        "/ai/generate_image",
        () =>
          Response.json({ order: { ...orderViews.views.running, order_id: id } }, { status: 202 }),
        false,
      );
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, tooBig(480, 520 + n))), () =>
        callAiProxy("generate_image", { ...PICTURE, order_id: id }),
      );
    },
    verdict: (n) => short(480, 520 + n),
    ends: "credit_request_unaffordable",
  },
  // Asked about while it still ran: that answer says nothing of when the server made its verdict, which stays dated by the
  // request that made the order.
  "an order still running when first asked, then refused": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      arm(
        "POST",
        "/ai/generate_image",
        () =>
          Response.json({ order: { ...orderViews.views.running, order_id: id } }, { status: 202 }),
        false,
      );
      arm("GET", `/orders/${id}`, stillRunning(id), false);
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, usedUp(670 + n))), () =>
        callAiProxy("generate_image", { ...PICTURE, order_id: id }),
      );
    },
    verdict: (n) => over(670 + n),
    ends: CREDIT_LIMIT,
  },
  // The answer to its request was lost (the server failed after it may have made the order), so the order is asked for: its
  // verdict is dated by the request that made it, as a live order's is.
  "an order whose request's answer was lost, then refused": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      arm("POST", "/ai/generate_image", () => new Response(null, { status: 500 }), false);
      arm("GET", `/orders/${id}`, stillRunning(id), false);
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, usedUp(690 + n))), () =>
        callAiProxy("generate_image", { ...PICTURE, order_id: id }),
      );
    },
    verdict: (n) => over(690 + n),
    ends: CREDIT_LIMIT,
  },
  // Its request was sent by an earlier run, so this run has no mark of it: what it says is the verdict on that request,
  // never on the account as it stands now (the balance is read again instead).
  "an order taken over from an earlier run, refused": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, usedUp(660 + n))), () =>
        waitForOrder(id),
      );
    },
    verdict: () => null,
    ends: CREDIT_LIMIT,
  },
  // Taken over, it answers that it is still running before its refusal comes. That answer gives it no mark either: it once
  // did, and an old refusal then overwrote a newer verdict (#264).
  "an order taken over from an earlier run, still running when first asked, then refused": {
    from: "api/orders.ts",
    send: (n) => {
      const id = newOrderId();
      arm("GET", `/orders/${id}`, stillRunning(id), false);
      return request(arm("GET", `/orders/${id}`, refusedOrder(id, usedUp(680 + n))), () =>
        waitForOrder(id),
      );
    },
    verdict: () => null,
    ends: CREDIT_LIMIT,
  },
  "a sign-out": {
    from: "api/usage.ts",
    send: () => {
      clearUsage();
      return {
        arrived: Promise.resolve(),
        land: () => undefined,
        ended: Promise.resolve(null),
        atOnce: true,
      };
    },
    verdict: () => ({ metered: false, used: 0, limit: 0, remaining: 0, over: false }),
    ends: null,
  },
};

// ── the pairs ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type Step = readonly ["send" | "land", 0 | 1];
const ORDERS: Record<string, readonly Step[]> = {
  "each landing before the next is sent": [
    ["send", 0],
    ["land", 0],
    ["send", 1],
    ["land", 1],
  ],
  "both out, landing in the order they were sent": [
    ["send", 0],
    ["send", 1],
    ["land", 0],
    ["land", 1],
  ],
  "both out, the later one landing first": [
    ["send", 0],
    ["send", 1],
    ["land", 1],
    ["land", 0],
  ],
};

/** The balance every case starts from: a reading with credit. */
const BASELINE: Balance = { metered: true, used: 300, limit: 500, remaining: 200, over: false };
const DIR = "C:/projects/balance";
const SESSION = "chat-balance";
const CHAT = { dir: DIR, session: SESSION };

/** A chat that is always idle and asks the host, as the chat does, before it takes a wake; and one transcript the assistant
 *  was told was not ready, which finishes when the test says. */
function waitingForWords() {
  const delivered: SettledJob[] = [];
  registerJobSink(DIR, {
    isIdle: () => true,
    admit: (job) => admitWordsWake(DIR, SESSION, job),
    deliver: (jobs) => delivered.push(...jobs),
  });
  const target = wakeTargetOf(
    {
      store: { projectDir: DIR },
      runner: {},
      origin: { chatSessionId: SESSION, branchId: 0, executionId: 1 },
    } as unknown as ClientToolContext,
    "src-interview",
    "media_interview",
  );
  if (!target) throw new Error("the speech wake must be on");
  const settled = deferred<Settled>();
  wakeBeginTurn(CHAT, 1, false);
  registerPendingWords(target, "1-interview", 30, settled.promise);
  wakeEndTurn(CHAT, 1, "done");
  return { delivered, finish: () => settled.resolve({ ok: true }) };
}

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.clear();
  __resetWakeHost();
  __resetJobNotes();
  __resetExportFlags();
  __resetComposer();
  claims = [];
  unexpected = [];
  vi.stubGlobal("fetch", server);
  // An order still running is asked about again on the app's next turn: no time passes in this test.
  orderPolling.sleep = () => new Promise<void>((done) => setTimeout(done, 0));
  clearUsage();
  arm("GET", "/usage", read({ ...samples.usage_billing_off, ...BASELINE }), false);
  await until(refreshUsage(), "the first reading");
  expect(getUsage()).toMatchObject(BASELINE);
});

afterEach(async () => {
  for (const c of claims) c.gate?.resolve();
  await quiet();
  __resetWakeHost();
  __resetJobNotes();
  clearUsage();
  __resetOrderPolling();
  resetUploads();
  vi.useRealTimers();
  clearFacts();
  localStorage.clear();
});

const NAMES = Object.keys(WRITERS);
const CASES: [string, string, string][] = NAMES.flatMap((a) =>
  NAMES.flatMap((b) => Object.keys(ORDERS).map((order): [string, string, string] => [a, b, order])),
);

describe("the balance is the newest verdict, whatever order the replies land in", () => {
  it.each(CASES)("%s, then %s: %s", async (a, b, order) => {
    const pair = [WRITERS[a], WRITERS[b]];
    const names = [a, b];
    const sent: (Sent | null)[] = [null, null];
    const landed = [false, false];
    // The newest verdict that has landed: the one sent last whose verdict stands, else the balance before either.
    const newest = (): Balance => {
      for (const i of [1, 0]) {
        const verdict = landed[i] ? pair[i].verdict(i + 1) : null;
        if (verdict) return verdict;
      }
      return BASELINE;
    };
    const words = waitingForWords();
    let askedAt: Balance | null = null;

    for (const [what, i] of ORDERS[order]) {
      if (what === "send") {
        const s = pair[i].send(i + 1);
        sent[i] = s;
        await until(s.arrived, `${names[i]} reaching the server`);
        if (s.atOnce) landed[i] = true;
      } else {
        sent[i]!.land();
        await until(sent[i]!.ended, `${names[i]} ending`);
        await quiet();
        landed[i] = true;
        if (askedAt === null) {
          // The transcript finishes now; once the settling window closes the chat asks whether it may carry on.
          askedAt = newest();
          words.finish();
          await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
          expect(words.delivered, "when the chat asked").toHaveLength(askedAt.over ? 0 : 1);
        }
      }
      expect(getUsage(), `after the ${what} of ${names[i]}`).toMatchObject(newest());
    }

    // Held for credits only while the newest verdict says the account is over: held when the chat asked, the transcript
    // goes the moment a newer verdict shows credit.
    const last = newest();
    const goes = !askedAt!.over || !last.over;
    expect(words.delivered, JSON.stringify(wakeViewOf(CHAT).ready)).toEqual(
      goes ? [expect.objectContaining({ kind: "words", media_refs: ["media_interview"] })] : [],
    );
    if (!goes) expect(wakeViewOf(CHAT).ready).toMatchObject({ held: "credits" });
    for (const i of [0, 1]) {
      const ended = await sent[i]!.ended;
      if (pair[i].ends === null) expect(ended, names[i]).toBeNull();
      else expect(ended, names[i]).toMatchObject({ code: pair[i].ends });
    }
    expect(claims.filter((c) => !c.taken).map((c) => `${c.method} ${c.path}`)).toEqual([]);
    expect(unexpected).toEqual([]);
  });
});

// ── the matrix is whole ───────────────────────────────────────────────────────────────────────────────────────────────

// A refusal reaches the balance only through the credit wall (creditWall.test.ts: nothing else marks it over), so every file
// that hands the wall a refusal has its writers above, each sent with a mark of its own; and the balance's own writes are the
// ones the matrix drives.
describe("the matrix is every way a verdict reaches the balance", () => {
  const SRC = join(__dirname, "..");
  /** Each file that hands the credit wall a refusal, and how many places in it do. */
  const WALL_CALLS: Record<string, number> = {
    "agent/api.ts": 3, // a round's 402, a streamed round's 402, and a streamed round's end at the credit limit
    "api/ai.ts": 1,
    "api/orders.ts": 1,
    "api/uploads.ts": 1,
  };
  /** The balance's own writes (./usage.ts `set`): a reading, metered and not; a refusal for one request and for the
   *  account; a sign-out; and billing ending on a change of identity (billing only, never a verdict on the balance). */
  const BALANCE_WRITES = 6;

  // Asynchronous, so the test worker keeps answering vitest while it reads every source file on a loaded machine.
  async function walk(dir: string, out: string[] = []): Promise<string[]> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") await walk(p, out);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(entry.name)) {
        out.push(p);
      }
    }
    return out;
  }

  it(
    "every file that hands the credit wall a refusal has writers here, each sent with its own mark",
    { timeout: 120_000 },
    async () => {
      const calls: Record<string, number> = {};
      for (const file of await walk(SRC)) {
        const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
        if (rel === "api/creditWall.ts") continue;
        const text = await readFile(file, "utf8");
        const n = text.match(/\bcreditWall(?:FromBody)?\(/g)?.length ?? 0;
        if (n > 0) calls[rel] = n;
      }
      expect(calls).toEqual(WALL_CALLS);
      const covered = new Set(Object.values(WRITERS).map((w) => w.from));
      expect(Object.keys(WALL_CALLS).filter((rel) => !covered.has(rel))).toEqual([]);
      for (const rel of Object.keys(WALL_CALLS)) {
        const text = await readFile(join(SRC, rel), "utf8");
        // An order's verdict is dated by the mark of the request that made it, handed down from ./ai.ts.
        if (rel === "api/orders.ts") expect(text).toMatch(/creditWall\(detail, since\)/);
        else expect(text, rel).toMatch(/\bbalanceMark\(\)/);
      }
    },
  );

  it("the balance's own writes are the ones the matrix drives", async () => {
    const text = await readFile(join(SRC, "api/usage.ts"), "utf8");
    expect(text.match(/(?<![.\w])set\(\{/g)?.length ?? 0).toBe(BALANCE_WRITES);
  });
});

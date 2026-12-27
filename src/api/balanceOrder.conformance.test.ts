// The balance the app shows is always the server's newest verdict on it, whatever order the replies arrive in, and work
// held for credits goes the moment that verdict shows credit (art-daddy/backlog#1020). The server numbers its verdicts on an
// account's credits in the order it makes them (`balance_seq`, on a /usage reading and on every refusal for credits): of two
// verdicts for one account, the one with the larger number is the newer. Every writer of the balance below runs through the
// real request code and the real balance, against a server whose replies this test lets go in any order: each ordered pair
// of writers (a writer with itself too), in the three orders two replies can land in, numbered in the order they were sent
// and, wherever the server can have made them the other way round, against it. Meanwhile a transcript the assistant was told
// was not ready finishes and waits on the balance as the chat does (../store/speechWakeHost.ts). What is asserted is what the
// person and the assistant would see: the balance after every step, whether the transcript went to the chat or is held for
// credits, and how each call ended. The walk at the end keeps the matrix whole: a new way for a verdict to reach the balance
// fails it until a writer here drives it.
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./appEvents", async (io) => {
  const actual = await io<typeof import("./appEvents")>();
  return { ...actual, reportCreditsExhausted: vi.fn(), resetCreditsExhausted: vi.fn() };
});

import { compactConversation, inferRound, inferRoundStreaming } from "../agent/api";
import { clearFacts } from "../lib/localFacts";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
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
import { setSessionRenewer } from "./auth";
import { apiBase } from "./config";
import { __resetExportFlags } from "./exportFlags";
import { __resetOrderPolling, orderPolling, waitForOrder } from "./orders";
import { resetUploads, uploadClip } from "./uploads";
import { clearUsage, getUsage, refreshUsage, type UsageState } from "./usage";

type Balance = Partial<UsageState>;
type Signal = { promise: Promise<void>; resolve: (v: void) => void };

// ── a server whose replies land when the test says ────────────────────────────────────────────────────────────────────

/** One request the server will answer: matched by method, host and path, in the order the test armed them; its reply is
 *  made as it arrives and let go when the test says (at once when it has no gate). A reply that is an error is the
 *  connection failing. */
interface Claim {
  method: string;
  /** Another host (the bucket a result is read from); null for our own server, where `path` is under its base. */
  host: string | null;
  path: string;
  reply: () => Response | Error;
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
  const ours = url.host === base.host;
  const path = ours ? url.pathname.slice(base.pathname.replace(/\/$/, "").length) : url.pathname;
  const claim = claims.find(
    (c) =>
      !c.taken &&
      c.method === method &&
      c.path === path &&
      (c.host === null ? ours : c.host === url.host),
  );
  if (!claim) {
    // Nothing else may be asked: a request no writer armed is a way to the balance this matrix does not know.
    unexpected.push(`${method} ${url.host}${url.pathname}`);
    return new Response(null, { status: 400 });
  }
  claim.taken = true;
  const reply = claim.reply();
  claim.arrived.resolve();
  if (claim.gate) await claim.gate.promise;
  if (reply instanceof Error) throw reply;
  return reply;
}

function arm(
  method: string,
  path: string,
  reply: () => Response | Error,
  gated = true,
  host: string | null = null,
): Claim {
  const claim: Claim = {
    method,
    host,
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

/** A few turns more, for what a reply set going. */
async function quiet(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await vi.advanceTimersByTimeAsync(0);
}

// ── the writers ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** How a verdict reaches the balance. A reading is GET /usage. A refusal is heard for a call this run sent and waits on.
 *  A late refusal is heard for an order the app took over (after a restart, or from a call that never answered in time)
 *  or after the order's result was ready: the app can place it only by the server's number on it. A sign-out takes the
 *  balance at once; found signed out is the server saying the session is gone, which takes it when that answer lands. */
type Kind = "reading" | "refusal" | "late refusal" | "sign-out" | "found signed out";

/** One writer under way. */
interface Sent {
  arrived: Promise<void>;
  land: () => void;
  /** How the call ended: the error it threw, or null. */
  ended: Promise<unknown>;
}

interface Writer {
  kind: Kind;
  /** Each call its verdict passes on the way to the balance, as `file:caller:callee#n` (the walk below finds them in the
   *  source, numbered in source order). */
  through: string[];
  /** It is asked about while still running before its refusal comes. */
  running?: true;
  /** Arm the server's answers and send. `n` (1 or 2) tells the two copies of one writer in a pair apart; `seq` is the
   *  server's number on its verdict. */
  send: (n: number, seq: number) => Sent;
  /** The balance once this verdict stands. */
  verdict: (n: number) => Balance;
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
  };
}

const read = (body: Record<string, unknown>) => () => Response.json(body);
const refused = (detail: Record<string, unknown>) => () =>
  Response.json({ detail }, { status: 402 });
const numbered = (detail: Record<string, unknown>, seq: number) => ({
  ...detail,
  balance_seq: seq,
});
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
const SIGNED_OUT: Balance = { metered: false, used: 0, limit: 0, remaining: 0, over: false };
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
const STORAGE = "storage.example.test";
const resultPath = (id: string) => `/results/h/${id}/response.json`;

type Answer = [method: string, path: string, reply: () => Response | Error];
/** The server took the call as an order: it answers at once. */
const accepted = (id: string): Answer => [
  "POST",
  "/ai/generate_image",
  () => Response.json({ order: { ...orderViews.views.running, order_id: id } }, { status: 202 }),
];
/** The server failed after it may have made the order. */
const lost = (): Answer => [
  "POST",
  "/ai/generate_image",
  () => new Response(null, { status: 500 }),
];
/** The connection failed on the way: the request may still have reached the server. */
const dropped = (): Answer => [
  "POST",
  "/ai/generate_image",
  () => new TypeError("Failed to fetch"),
];
const running = (id: string): Answer => ["GET", `/orders/${id}`, stillRunning(id)];

/** A generation sent as an order: the server's first answers (none held) are `before`, then the order's refusal, held until
 *  the test lets it go. */
function orderRefused(before: (id: string) => Answer[], detail: Record<string, unknown>): Sent {
  const id = newOrderId();
  for (const [method, path, reply] of before(id)) arm(method, path, reply, false);
  return request(arm("GET", `/orders/${id}`, refusedOrder(id, detail)), () =>
    callAiProxy("generate_image", { ...PICTURE, order_id: id }),
  );
}

/** An order the app took over: it asks for it, and its refusal is held until the test lets it go. */
function takenOver(before: (id: string) => Answer[], detail: Record<string, unknown>): Sent {
  const id = newOrderId();
  for (const [method, path, reply] of before(id)) arm(method, path, reply, false);
  return request(arm("GET", `/orders/${id}`, refusedOrder(id, detail)), () => waitForOrder(id));
}

const via = (file: string, ...calls: string[]) => calls.map((call) => `${file}:${call}`);
const SENT = via("api/ai.ts", "callAiProxy:sendAiProxy#1");
const REFUSED = via("api/ai.ts", "sendAiProxy:creditWallFromBody#1");
const ORDER_REFUSED = [
  ...via("api/orders.ts", "waitForOrder:failedOrder#1"),
  ...via("api/ai.ts", "collectOrder:orderCreditWall#1", "orderCreditWall:creditWall#1"),
];
const AS_AN_ORDER = [...SENT, ...via("api/ai.ts", "sendAiProxy:collectOrder#1"), ...ORDER_REFUSED];
const ANSWER_LOST = [
  ...SENT,
  ...via("api/ai.ts", "sendAiProxy:recoverLostSubmit#2", "recoverLostSubmit:collectOrder#1"),
  ...ORDER_REFUSED,
];
const FAILED_ON_THE_WAY = [
  ...SENT,
  ...via("api/ai.ts", "sendAiProxy:recoverLostSubmit#1", "recoverLostSubmit:collectOrder#1"),
  ...ORDER_REFUSED,
];
const TAKEN_OVER = via(
  "api/orders.ts",
  "waitForOrder:failedOrder#1",
  "failedOrder:creditWallWords#1",
);

/** Every way a verdict on the balance reaches it. */
const WRITERS: Record<string, Writer> = {
  "a reading with credit": {
    kind: "reading",
    through: [],
    send: (n, seq) =>
      request(
        arm(
          "GET",
          "/usage",
          read({ ...samples.usage_billing_off, ...short(400, 500 + n), balance_seq: seq }),
        ),
        () => refreshUsage(),
      ),
    verdict: (n) => short(400, 500 + n),
    ends: null,
  },
  "a reading at the limit": {
    kind: "reading",
    through: [],
    send: (n, seq) =>
      request(
        arm(
          "GET",
          "/usage",
          read({
            ...samples.usage_billing_off,
            ...over(600 + n),
            pause_scope: "user",
            balance_seq: seq,
          }),
        ),
        () => refreshUsage(),
      ),
    verdict: (n) => over(600 + n),
    ends: null,
  },
  "a paid call refused, the credits used up": {
    kind: "refusal",
    through: [...SENT, ...REFUSED],
    send: (n, seq) =>
      request(arm("POST", "/ai/generate_image", refused(numbered(usedUp(610 + n), seq))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    verdict: (n) => over(610 + n),
    ends: CREDIT_LIMIT,
  },
  "a paid call refused, needing more than is left": {
    kind: "refusal",
    through: [...SENT, ...REFUSED],
    send: (n, seq) =>
      request(arm("POST", "/ai/generate_image", refused(numbered(tooBig(460, 500 + n), seq))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    verdict: (n) => short(460, 500 + n),
    ends: "credit_request_unaffordable",
  },
  // Its clip could not be uploaded (the server was busy), so it went inline, as it always did.
  "a paid call with a clip refused": {
    kind: "refusal",
    through: [...via("api/ai.ts", "callAiProxy:sendAiProxy#2"), ...REFUSED],
    send: (n, seq) => {
      arm("POST", "/uploads", () => new Response(null, { status: 503 }), false);
      return request(arm("POST", "/ai/video_ask", refused(numbered(usedUp(700 + n), seq))), () =>
        callAiProxy("video_ask", {
          args: { question: "what happens?" },
          media: { video: { clip: new Uint8Array([1, 2, 3]), ext: "mp4" } },
        }),
      );
    },
    verdict: (n) => over(700 + n),
    ends: CREDIT_LIMIT,
  },
  "a round refused": {
    kind: "refusal",
    through: via("agent/api.ts", "inferRound:postJson#1", "postJson:creditWallFromBody#1"),
    send: (n, seq) =>
      request(arm("POST", "/inference", refused(numbered(usedUp(620 + n), seq))), () =>
        inferRound(ROUND),
      ),
    verdict: (n) => over(620 + n),
    ends: CREDIT_LIMIT,
  },
  "a summary of the chat refused": {
    kind: "refusal",
    through: via("agent/api.ts", "compactConversation:postJson#1", "postJson:creditWallFromBody#1"),
    send: (n, seq) =>
      request(arm("POST", "/inference/compact", refused(numbered(usedUp(710 + n), seq))), () =>
        compactConversation({
          model: "a-model",
          requests: [],
          trigger: "manual",
          history_frames: [],
        }),
      ),
    verdict: (n) => over(710 + n),
    ends: CREDIT_LIMIT,
  },
  "a streamed round refused, needing more than is left": {
    kind: "refusal",
    through: via(
      "agent/api.ts",
      "inferRoundStreaming:streamRound#1",
      "streamRound:creditWallFromBody#1",
    ),
    send: (n, seq) =>
      request(arm("POST", "/inference/stream", refused(numbered(tooBig(470, 510 + n), seq))), () =>
        inferRoundStreaming(ROUND, () => undefined),
      ),
    verdict: (n) => short(470, 510 + n),
    ends: "credit_request_unaffordable",
  },
  "a streamed round ended by the credit limit": {
    kind: "refusal",
    through: via("agent/api.ts", "inferRoundStreaming:streamRound#1", "streamRound:creditWall#1"),
    send: (n, seq) =>
      request(
        arm(
          "POST",
          "/inference/stream",
          stream([
            "result",
            { kind: "error", final_text: "hello", credit_limit: numbered(usedUp(630 + n), seq) },
          ]),
        ),
        () => inferRoundStreaming(ROUND, () => undefined),
      ),
    verdict: (n) => over(630 + n),
    ends: CREDIT_LIMIT,
  },
  "an upload refused": {
    kind: "refusal",
    through: via(
      "api/uploads.ts",
      "uploadClip:askForTicket#1",
      "askForTicket:creditWallFromBody#1",
    ),
    send: (n, seq) =>
      request(arm("POST", "/uploads", refused(numbered(usedUp(640 + n), seq))), () =>
        uploadClip(new Uint8Array([1, 2, 3])),
      ),
    verdict: (n) => over(640 + n),
    ends: CREDIT_LIMIT,
  },
  "an order refused, the credits used up": {
    kind: "refusal",
    through: AS_AN_ORDER,
    send: (n, seq) => orderRefused((id) => [accepted(id)], numbered(usedUp(650 + n), seq)),
    verdict: (n) => over(650 + n),
    ends: CREDIT_LIMIT,
  },
  "an order refused, needing more than is left": {
    kind: "refusal",
    through: AS_AN_ORDER,
    send: (n, seq) => orderRefused((id) => [accepted(id)], numbered(tooBig(480, 520 + n), seq)),
    verdict: (n) => short(480, 520 + n),
    ends: "credit_request_unaffordable",
  },
  // Asked about while it still ran: the answer that it is running says nothing about the balance.
  "an order still running when first asked, then refused": {
    kind: "refusal",
    through: AS_AN_ORDER,
    running: true,
    send: (n, seq) =>
      orderRefused((id) => [accepted(id), running(id)], numbered(usedUp(670 + n), seq)),
    verdict: (n) => over(670 + n),
    ends: CREDIT_LIMIT,
  },
  // The answer to its request was lost (the server failed after it may have made the order), so the order is asked for.
  "an order whose request's answer was lost, then refused": {
    kind: "refusal",
    through: ANSWER_LOST,
    send: (n, seq) => orderRefused((id) => [lost(), running(id)], numbered(usedUp(690 + n), seq)),
    verdict: (n) => over(690 + n),
    ends: CREDIT_LIMIT,
  },
  "an order whose request's answer was lost, still running when asked, then refused": {
    kind: "refusal",
    through: ANSWER_LOST,
    running: true,
    send: (n, seq) =>
      orderRefused((id) => [lost(), running(id), running(id)], numbered(usedUp(740 + n), seq)),
    verdict: (n) => over(740 + n),
    ends: CREDIT_LIMIT,
  },
  // The connection failed on the way, and the request may still have reached the server: the order is asked for.
  "an order whose request failed on the way, then refused": {
    kind: "refusal",
    through: FAILED_ON_THE_WAY,
    send: (n, seq) =>
      orderRefused((id) => [dropped(), running(id)], numbered(usedUp(720 + n), seq)),
    verdict: (n) => over(720 + n),
    ends: CREDIT_LIMIT,
  },
  "an order whose request failed on the way, still running when asked, then refused": {
    kind: "refusal",
    through: FAILED_ON_THE_WAY,
    running: true,
    send: (n, seq) =>
      orderRefused((id) => [dropped(), running(id), running(id)], numbered(usedUp(730 + n), seq)),
    verdict: (n) => over(730 + n),
    ends: CREDIT_LIMIT,
  },
  // Its request was sent by an earlier run: what it says can be placed only by the server's number on it.
  "an order taken over from an earlier run, refused": {
    kind: "late refusal",
    through: TAKEN_OVER,
    send: (n, seq) => takenOver(() => [], numbered(usedUp(660 + n), seq)),
    verdict: (n) => over(660 + n),
    ends: CREDIT_LIMIT,
  },
  "an order taken over from an earlier run, refused for needing more than is left": {
    kind: "late refusal",
    through: TAKEN_OVER,
    send: (n, seq) => takenOver(() => [], numbered(tooBig(490, 530 + n), seq)),
    verdict: (n) => short(490, 530 + n),
    ends: "credit_request_unaffordable",
  },
  "an order taken over from an earlier run, still running when first asked, then refused": {
    kind: "late refusal",
    through: TAKEN_OVER,
    running: true,
    send: (n, seq) => takenOver((id) => [running(id)], numbered(usedUp(680 + n), seq)),
    verdict: (n) => over(680 + n),
    ends: CREDIT_LIMIT,
  },
  // Ready, but the link to its result did not work; asked about again for a fresh one, the order is refused. Heard after its
  // result was ready, it is placed only by its number.
  "an order refused once its result was ready": {
    kind: "late refusal",
    through: [
      ...SENT,
      ...via("api/ai.ts", "sendAiProxy:collectOrder#1"),
      ...via("api/orders.ts", "downloadOrderResult:failedOrder#1", "failedOrder:creditWallWords#1"),
    ],
    send: (n, seq) => {
      const id = newOrderId();
      const [method, path, reply] = accepted(id);
      arm(method, path, reply, false);
      arm(
        "GET",
        `/orders/${id}`,
        read({
          order: {
            ...orderViews.views.ready,
            order_id: id,
            result: {
              ...orderViews.views.ready.result,
              url: `https://${STORAGE}${resultPath(id)}?sig=abc`,
            },
          },
        }),
        false,
      );
      arm("GET", resultPath(id), () => new Response(null, { status: 403 }), false, STORAGE);
      return request(
        arm("GET", `/orders/${id}`, refusedOrder(id, numbered(usedUp(750 + n), seq))),
        () => callAiProxy("generate_image", { ...PICTURE, order_id: id }),
      );
    },
    verdict: (n) => over(750 + n),
    ends: CREDIT_LIMIT,
  },
  "a sign-out": {
    kind: "sign-out",
    through: via("store/auth.ts", "markLocked:clearUsage#1"),
    send: () => {
      useAuth.getState().markLocked();
      return { arrived: Promise.resolve(), land: () => undefined, ended: Promise.resolve(null) };
    },
    verdict: () => SIGNED_OUT,
    ends: null,
  },
  "the session found gone": {
    kind: "found signed out",
    through: via("store/auth.ts", "verify:clearUsage#1"),
    send: () =>
      request(
        arm("GET", "/auth/verify", () => new Response(null, { status: 401 })),
        () => useAuth.getState().verify(),
      ),
    verdict: () => SIGNED_OUT,
    ends: null,
  },
};

// ── the pairs ─────────────────────────────────────────────────────────────────────────────────────────────────────────

type Step = readonly ["send" | "land", 0 | 1];
const SEQUENTIAL = "each landing before the next is sent";
const ORDERS: Record<string, readonly Step[]> = {
  [SEQUENTIAL]: [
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
/** The server's numbers on the two verdicts; the balance shown before either is numbered 10. */
const NUMBERINGS: Record<string, readonly [number, number]> = {
  "numbered in the order sent": [11, 12],
  "numbered against the order sent": [12, 11],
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

const NAMES = Object.keys(WRITERS);
const SIGN_OUTS: readonly Kind[] = ["sign-out", "found signed out"];

/** The app as it starts each case: no time passes, and every request goes to the server above. */
function freshApp(): void {
  vi.useFakeTimers();
  localStorage.clear();
  __resetWakeHost();
  __resetJobNotes();
  __resetExportFlags();
  __resetComposer();
  claims = [];
  unexpected = [];
  vi.stubGlobal("fetch", server);
  // A session the server says is gone stays gone: nothing renews it here.
  setSessionRenewer(null);
  // An order still running is asked about again on the app's next turn: no time passes in this test.
  orderPolling.sleep = () => new Promise<void>((done) => setTimeout(done, 0));
  clearUsage();
}

async function tidyUp(): Promise<void> {
  for (const c of claims) c.gate?.resolve();
  await quiet();
  __resetWakeHost();
  __resetJobNotes();
  clearUsage();
  __resetOrderPolling();
  resetUploads();
  useAuth.setState({
    status: "checking",
    profile: null,
    profileFor: null,
    hasStoredSession: false,
  });
  vi.useRealTimers();
  clearFacts();
  localStorage.clear();
}
const CASES: [string, string, string, string][] = [];
for (const a of NAMES)
  for (const b of NAMES)
    for (const order of Object.keys(ORDERS))
      for (const [numbering, [first, second]] of Object.entries(NUMBERINGS)) {
        if (first > second) {
          // A sign-out carries no number, so how the other verdict's number stands against it says nothing.
          if (SIGN_OUTS.includes(WRITERS[a].kind) || SIGN_OUTS.includes(WRITERS[b].kind)) continue;
          // A verdict asked for after the other landed was made after it, unless it is an order's, made earlier and heard
          // only now.
          if (order === SEQUENTIAL && WRITERS[b].kind !== "late refusal") continue;
        }
        CASES.push([a, b, order, numbering]);
      }

describe("the balance is the server's newest verdict, whatever order the replies land in", () => {
  beforeEach(async () => {
    freshApp();
    arm(
      "GET",
      "/usage",
      read({ ...samples.usage_billing_off, ...BASELINE, balance_seq: 10 }),
      false,
    );
    await until(refreshUsage(), "the first reading");
    expect(getUsage()).toMatchObject(BASELINE);
  });

  afterEach(tidyUp);

  it.each(CASES)("%s, then %s: %s, %s", async (a, b, order, numbering) => {
    const pair = [WRITERS[a], WRITERS[b]];
    const names = [a, b];
    const seqs = NUMBERINGS[numbering];
    const sent: (Sent | null)[] = [null, null];
    // Who the app acted for when each was sent, counted in changes of identity (./identity.ts).
    const sentFor = [0, 0];
    let identity = 0;
    let shown: { balance: Balance; seq: number | null } = { balance: BASELINE, seq: 10 };
    const words = waitingForWords();
    let askedAt: Balance | null = null;

    for (const [what, i] of ORDERS[order]) {
      const writer = pair[i];
      if (what === "send") {
        sentFor[i] = identity;
        const s = writer.send(i + 1, seqs[i]);
        sent[i] = s;
        await until(s.arrived, `${names[i]} reaching the server`);
        if (writer.kind === "sign-out") {
          identity += 1;
          shown = { balance: writer.verdict(i + 1), seq: null };
        }
      } else {
        sent[i]!.land();
        await until(sent[i]!.ended, `${names[i]} ending`);
        await quiet();
        if (writer.kind === "found signed out") {
          identity += 1;
          shown = { balance: writer.verdict(i + 1), seq: null };
        } else if (writer.kind !== "sign-out" && sentFor[i] === identity) {
          // A verdict for the account the app still acts for stands when the server numbered it above the one shown. With
          // no numbered verdict shown (after a sign-out), one heard for a call this run sent stands, and one heard late
          // cannot be placed, so it does not.
          const newer = shown.seq === null ? writer.kind !== "late refusal" : seqs[i] > shown.seq;
          if (newer) shown = { balance: writer.verdict(i + 1), seq: seqs[i] };
        }
        if (askedAt === null) {
          // The transcript finishes now; once the settling window closes the chat asks whether it may carry on.
          askedAt = shown.balance;
          words.finish();
          await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
          expect(words.delivered, "when the chat asked").toHaveLength(askedAt.over ? 0 : 1);
        }
      }
      expect(getUsage(), `after the ${what} of ${names[i]}`).toMatchObject(shown.balance);
    }

    // Held for credits only while the newest verdict says the account is over: held when the chat asked, the transcript
    // goes the moment a newer verdict shows credit (at most one verdict lands after the chat asked).
    const goes = !askedAt!.over || !shown.balance.over;
    expect(words.delivered, JSON.stringify(wakeViewOf(CHAT).ready)).toEqual(
      goes ? [expect.objectContaining({ kind: "words", media_refs: ["media_interview"] })] : [],
    );
    if (!goes) expect(wakeViewOf(CHAT).ready).toMatchObject({ held: "credits" });
    for (const i of [0, 1]) {
      const ended = await sent[i]!.ended;
      if (pair[i].ends === null) expect(ended, names[i]).toBeNull();
      else expect(ended, names[i]).toMatchObject({ code: pair[i].ends });
    }
    expect(
      claims.filter((c) => !c.taken).map((c) => `${c.method} ${c.host ?? ""}${c.path}`),
    ).toEqual([]);
    expect(unexpected).toEqual([]);
  });
});

// ── the shared pause ──────────────────────────────────────────────────────────────────────────────────────────────────

// The shared pause on free AI is not the account's own row, so the server's number on a verdict says nothing of it (#289).
// What says how the pause stands is a reading, or a refusal for the shared window heard for a call this run sent, and of
// those the newest in the app's own order stands: a reading as of when the app asked for it, a refusal as of when it was
// heard. A refusal for the account's own credits says nothing of the shared window, and one heard late cannot be placed
// against what was said of it, so neither starts or ends a pause. The account's own figures go by the server's number as
// above; where the numbers cannot tell (the same, or one missing), by the same order, but one heard late never by it. Every
// pair of these writers in which one can speak of the pause runs from a pause and from an open window, in the three
// orders, numbered every way two verdicts can be: in the order sent, against it, the same, and one with no number. Two
// verdicts with the same number were made from the same row; their figures differ here only so the test can tell which
// one the balance shows.

/** A verdict that may speak of the shared pause. */
interface PauseWriter {
  kind: "reading" | "refusal" | "late refusal";
  /** What it says of the pause: on, off, or nothing. */
  says: boolean | null;
  /** Arm the server's answers and send. `seq` is the server's number on its verdict, null for none. */
  send: (n: number, seq: number | null) => Sent;
  /** The account's own balance once this verdict's figures are shown: `over` for the account's own credits alone. */
  figures: (n: number) => Balance;
  ends: string | null;
}

const withSeq = (body: Record<string, unknown>, seq: number | null) =>
  seq === null ? body : { ...body, balance_seq: seq };
/** A reading at `used` of 500 credits, with the shared window spent or open. */
const windowAt = (used: number, spent: boolean) => ({
  ...samples.usage_billing_off,
  ...short(used, 500),
  over: spent,
  pause_scope: spent ? "global" : null,
});
/** The shared window is spent: the server checks it before the account's own credits. */
const windowSpent = (used: number) => ({
  error: "credit_limit_reached",
  scope: "global",
  used,
  limit: 500,
});

const PAUSE_WRITERS: Record<string, PauseWriter> = {
  "a reading, free AI paused": {
    kind: "reading",
    says: true,
    send: (n, seq) =>
      request(arm("GET", "/usage", read(withSeq(windowAt(400 + n, true), seq))), () =>
        refreshUsage(),
      ),
    figures: (n) => short(400 + n, 500),
    ends: null,
  },
  "a reading, free AI open": {
    kind: "reading",
    says: false,
    send: (n, seq) =>
      request(arm("GET", "/usage", read(withSeq(windowAt(400 + n, false), seq))), () =>
        refreshUsage(),
      ),
    figures: (n) => short(400 + n, 500),
    ends: null,
  },
  // The window is open, or the server would have said it was spent.
  "a reading at the account's own limit": {
    kind: "reading",
    says: false,
    send: (n, seq) =>
      request(
        arm(
          "GET",
          "/usage",
          read(
            withSeq({ ...samples.usage_billing_off, ...over(600 + n), pause_scope: "user" }, seq),
          ),
        ),
        () => refreshUsage(),
      ),
    figures: (n) => over(600 + n),
    ends: null,
  },
  "a paid call refused for the shared window": {
    kind: "refusal",
    says: true,
    send: (n, seq) =>
      request(arm("POST", "/ai/generate_image", refused(withSeq(windowSpent(400 + n), seq))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    figures: (n) => short(400 + n, 500),
    ends: CREDIT_LIMIT,
  },
  "a paid call refused, needing more than is left": {
    kind: "refusal",
    says: null,
    send: (n, seq) =>
      request(arm("POST", "/ai/generate_image", refused(withSeq(tooBig(400 + n, 500), seq))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    figures: (n) => short(400 + n, 500),
    ends: "credit_request_unaffordable",
  },
  "a paid call refused, the credits used up": {
    kind: "refusal",
    says: null,
    send: (n, seq) =>
      request(arm("POST", "/ai/generate_image", refused(withSeq(usedUp(610 + n), seq))), () =>
        callAiProxy("generate_image", PICTURE),
      ),
    figures: (n) => over(610 + n),
    ends: CREDIT_LIMIT,
  },
  "an order taken over, refused for the shared window": {
    kind: "late refusal",
    says: true,
    send: (n, seq) => takenOver(() => [], withSeq(windowSpent(400 + n), seq)),
    figures: (n) => short(400 + n, 500),
    ends: CREDIT_LIMIT,
  },
  "an order taken over, refused for needing more than is left": {
    kind: "late refusal",
    says: null,
    send: (n, seq) => takenOver(() => [], withSeq(tooBig(400 + n, 500), seq)),
    figures: (n) => short(400 + n, 500),
    ends: "credit_request_unaffordable",
  },
  "an order taken over, the credits used up": {
    kind: "late refusal",
    says: null,
    send: (n, seq) => takenOver(() => [], withSeq(usedUp(660 + n), seq)),
    figures: (n) => over(660 + n),
    ends: CREDIT_LIMIT,
  },
};

/** Whether a writer can start or end the pause: it says how the pause stands, and was not heard late. */
const speaks = (w: PauseWriter) => w.says !== null && w.kind !== "late refusal";
const STARTS: Record<string, boolean> = {
  "from a pause": true,
  "from an open window": false,
};
const PAUSE_NUMBERINGS: Record<string, readonly [number | null, number | null]> = {
  ...NUMBERINGS,
  "numbered the same": [11, 11],
  "the first with no number": [null, 11],
  "the second with no number": [11, null],
};
const PAUSE_CASES: [string, string, string, string, string][] = [];
for (const start of Object.keys(STARTS))
  for (const a of Object.keys(PAUSE_WRITERS))
    for (const b of Object.keys(PAUSE_WRITERS)) {
      // Neither can speak of the pause: the matrix above has their figures.
      if (!speaks(PAUSE_WRITERS[a]) && !speaks(PAUSE_WRITERS[b])) continue;
      for (const order of Object.keys(ORDERS))
        for (const [numbering, [first, second]] of Object.entries(PAUSE_NUMBERINGS)) {
          // As above: one asked for after the other landed was made after it, unless it is heard late.
          const against = first !== null && second !== null && first > second;
          if (against && order === SEQUENTIAL && PAUSE_WRITERS[b].kind !== "late refusal") continue;
          PAUSE_CASES.push([a, b, start, order, numbering]);
        }
    }

describe("the shared pause is its own fact, ordered by the app and never by the account's number", () => {
  beforeEach(freshApp);
  afterEach(tidyUp);

  it.each(PAUSE_CASES)("%s, then %s, %s: %s, %s", async (a, b, start, order, numbering) => {
    const pair = [PAUSE_WRITERS[a], PAUSE_WRITERS[b]];
    const names = [a, b];
    const seqs = PAUSE_NUMBERINGS[numbering];
    arm("GET", "/usage", read({ ...windowAt(400, STARTS[start]), balance_seq: 10 }), false);
    await until(refreshUsage(), "the first reading");
    // The app's own order, one tick for each send and each landing; the first reading was asked at 0 and landed at 1.
    let tick = 1;
    /** The verdict whose figures are shown, and where it stands. */
    let account = {
      figures: short(400, 500),
      seq: 10 as number | null,
      at: 0,
      landed: 1,
    };
    /** The newest word on the pause, and when it was said. */
    let pause = { on: STARTS[start], at: 0 };
    const shown = (): Balance => ({
      ...account.figures,
      over: account.figures.over === true || pause.on,
    });
    expect(getUsage()).toMatchObject(shown());
    const sent: (Sent | null)[] = [null, null];
    const askedAt = [0, 0];
    const words = waitingForWords();
    let heldWhenAsked: boolean | null = null;

    for (const [what, i] of ORDERS[order]) {
      const writer = pair[i];
      if (what === "send") {
        askedAt[i] = ++tick;
        sent[i] = writer.send(i + 1, seqs[i]);
        await until(sent[i]!.arrived, `${names[i]} reaching the server`);
      } else {
        sent[i]!.land();
        await until(sent[i]!.ended, `${names[i]} ending`);
        await quiet();
        const landed = ++tick;
        const late = writer.kind === "late refusal";
        const reading = writer.kind === "reading";
        // A reading speaks as of when the app asked for it; a refusal, as of when it was heard.
        const at = reading ? askedAt[i] : landed;
        if (speaks(writer) && at > pause.at) pause = { on: writer.says === true, at };
        // The account's figures: a reading asked for after the verdict shown landed is newer, whatever its number; else
        // the larger number where both have one and they differ; else the later in the app's order, unless heard late.
        const seq = seqs[i];
        const newer =
          (reading && askedAt[i] > account.landed) ||
          (seq !== null && account.seq !== null && seq !== account.seq
            ? seq > account.seq
            : !late && at > account.at);
        if (newer) account = { figures: writer.figures(i + 1), seq, at, landed };
        if (heldWhenAsked === null) {
          // The transcript finishes now; once the settling window closes the chat asks whether it may carry on.
          heldWhenAsked = shown().over === true;
          words.finish();
          await vi.advanceTimersByTimeAsync(SETTLE_WINDOW_MS + 10);
          expect(words.delivered, "when the chat asked").toHaveLength(heldWhenAsked ? 0 : 1);
        }
      }
      const where = `after the ${what} of ${names[i]}`;
      expect(getUsage(), where).toMatchObject(shown());
      expect(getUsage().globalPaused, where).toBe(pause.on ? true : undefined);
    }

    const goes = !heldWhenAsked || shown().over !== true;
    expect(words.delivered, JSON.stringify(wakeViewOf(CHAT).ready)).toEqual(
      goes ? [expect.objectContaining({ kind: "words", media_refs: ["media_interview"] })] : [],
    );
    if (!goes) expect(wakeViewOf(CHAT).ready).toMatchObject({ held: "credits" });
    for (const i of [0, 1]) {
      const ended = await sent[i]!.ended;
      if (pair[i].ends === null) expect(ended, names[i]).toBeNull();
      else expect(ended, names[i]).toMatchObject({ code: pair[i].ends });
    }
    expect(
      claims.filter((c) => !c.taken).map((c) => `${c.method} ${c.host ?? ""}${c.path}`),
    ).toEqual([]);
    expect(unexpected).toEqual([]);
  });
});

// ── the matrix is whole ───────────────────────────────────────────────────────────────────────────────────────────────

// A verdict reaches the balance from outside ./usage.ts through the credit wall (./creditWall.ts, the one reader of refusals
// for credits: creditWall.test.ts keeps every other file from marking the balance itself) or through clearUsage. The walk
// reads every source file as code and finds each call of one of them, and each call of a function of the same file that
// leads to one; a function called from elsewhere (exported, or a method) is where a path starts, so a fallback that calls
// one, as a streamed round's does on an older server, is that function's path. Every call found must be one a writer above
// drives, and every call a writer names must still be in the source. The balance's own writes are counted.
describe("the matrix is every way a verdict reaches the balance", () => {
  const SRC = join(__dirname, "..");
  const SINKS = new Set([
    "creditWall",
    "creditWallFromBody",
    "creditWallWords",
    "markOverLimit",
    "markIfNewer",
    "clearUsage",
  ]);
  /** Each of these is told who the call was made or heard for (./identity.ts), by a name that holds what was read then. */
  const TOLD_WHO = new Set([...SINKS].filter((name) => name !== "clearUsage"));
  const MENTIONS = new RegExp(`\\b(?:${[...SINKS].join("|")})\\b`);
  /** How a refusal, once heard, reaches the balance. */
  const PLUMBING = "api/creditWall.ts";

  // Asynchronous, so the test worker keeps answering vitest while it reads every source file on a loaded machine.
  async function sources(dir: string, out: string[] = []): Promise<string[]> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "test", "__fixtures__"].includes(entry.name))
          await sources(full, out);
      } else if (
        /\.tsx?$/.test(entry.name) &&
        !/\.(?:test|spec|e2e|smoke)\.|\.d\.ts$/.test(entry.name)
      ) {
        out.push(full);
      }
    }
    return out;
  }

  /** The calls of one file on a verdict's way to the balance, as `caller:callee#n` in source order, and what in it the walk
   *  cannot follow. */
  function callsIn(rel: string, text: string): { keys: string[]; problems: string[] } {
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const file = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
    const where = (node: ts.Node) =>
      `${rel}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`;
    const problems: string[] = [];
    /** The functions this file declares, and whether each is called from elsewhere (exported, or a method). */
    const declared = new Map<string, boolean>();
    const found: { caller: string; callee: string }[] = [];

    const isFunction = (node: ts.Node | undefined): boolean =>
      node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
    const exported = (node: ts.Declaration): boolean =>
      (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0;
    const calleeOf = (call: ts.CallExpression): string | null =>
      ts.isIdentifier(call.expression)
        ? call.expression.text
        : ts.isPropertyAccessExpression(call.expression)
          ? call.expression.name.text
          : null;
    const callerOf = (node: ts.Node): string => {
      for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name)
          return p.name.getText(file);
        if (
          isFunction(p) &&
          (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent))
        )
          return (p.parent as ts.VariableDeclaration | ts.PropertyAssignment).name.getText(file);
      }
      return "(module)";
    };
    const called = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (ts.isCallExpression(parent)) return parent.expression === node;
      return (
        ts.isPropertyAccessExpression(parent) &&
        parent.name === node &&
        ts.isCallExpression(parent.parent) &&
        parent.parent.expression === parent
      );
    };

    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name) declared.set(node.name.text, exported(node));
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        isFunction(node.initializer)
      )
        declared.set(node.name.text, exported(node));
      else if (
        ts.isMethodDeclaration(node) ||
        (ts.isPropertyAssignment(node) && isFunction(node.initializer))
      )
        declared.set(node.name.getText(file), true);
      if (ts.isCallExpression(node)) {
        const callee = calleeOf(node);
        if (callee !== null) found.push({ caller: callerOf(node), callee });
        if (
          callee !== null &&
          TOLD_WHO.has(callee) &&
          !(node.arguments.length > 1 && ts.isIdentifier(node.arguments[1]))
        )
          problems.push(`${where(node)}: ${callee} is not told by name who the call was for`);
      }
      if (
        ts.isImportSpecifier(node) &&
        node.propertyName &&
        (SINKS.has(node.propertyName.text) || SINKS.has(node.name.text))
      )
        problems.push(`${where(node)}: ${node.propertyName.text} imported as ${node.name.text}`);
      if (
        rel !== PLUMBING &&
        ts.isIdentifier(node) &&
        SINKS.has(node.text) &&
        !called(node) &&
        !(ts.isImportSpecifier(node.parent) && !node.parent.propertyName)
      )
        problems.push(`${where(node)}: ${node.text} is used other than called`);
      ts.forEachChild(node, visit);
    };
    visit(file);

    // The functions of this file that lead to the balance, directly or through another of them.
    const leads = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const { caller, callee } of found)
        if (
          declared.has(caller) &&
          !leads.has(caller) &&
          (SINKS.has(callee) || leads.has(callee))
        ) {
          leads.add(caller);
          grew = true;
        }
    }
    const counted = new Map<string, number>();
    const keys: string[] = [];
    for (const { caller, callee } of found) {
      if (!SINKS.has(callee) && !(leads.has(callee) && declared.get(callee) === false)) continue;
      const call = `${caller}:${callee}`;
      counted.set(call, (counted.get(call) ?? 0) + 1);
      keys.push(`${call}#${counted.get(call)}`);
    }
    return { keys, problems };
  }

  it(
    "every call on a verdict's way to the balance is one a writer above drives",
    { timeout: 120_000 },
    async () => {
      const calls = new Set<string>();
      const problems: string[] = [];
      let plumbing: string[] = [];
      for (const full of await sources(SRC)) {
        const rel = relative(SRC, full).split(sep).join("/");
        if (rel === "api/usage.ts") continue;
        const text = await readFile(full, "utf8");
        if (!MENTIONS.test(text)) continue;
        const found = callsIn(rel, text);
        problems.push(...found.problems);
        if (rel === PLUMBING) plumbing = found.keys;
        else for (const key of found.keys) calls.add(`${rel}:${key}`);
        await nextTurn();
      }
      expect(problems).toEqual([]);
      // A refusal heard for a call this run sent is placed by its number against the verdict shown; one heard late is
      // written only when numbered above it.
      expect([...plumbing].sort()).toEqual([
        "creditWall:markOverLimit#1",
        "creditWallFromBody:creditWall#1",
        "creditWallWords:markIfNewer#1",
      ]);
      const driven = new Set(Object.values(WRITERS).flatMap((w) => w.through));
      expect([...calls].sort()).toEqual([...driven].sort());
    },
  );

  it("an order's refusal on each path is heard both on the first answer and after a running one", () => {
    const ASKED = "api/orders.ts:waitForOrder:failedOrder#1";
    const paths = new Map<string, Set<boolean>>();
    for (const w of Object.values(WRITERS))
      if (w.through.includes(ASKED)) {
        const path = [...w.through].sort().join(" ");
        paths.set(path, (paths.get(path) ?? new Set<boolean>()).add(w.running === true));
      }
    expect(paths.size).toBeGreaterThan(0);
    for (const [path, heard] of paths) expect([...heard].sort(), path).toEqual([false, true]);
  });

  // ./usage.ts writes the balance in seven places: a reading, metered and not; a refusal for one request and for the
  // account; a sign-out; billing ending on a change of identity (billing only, never a verdict on the balance); and the
  // shared pause alone, when a verdict newer on the pause is older for the account's figures. Three note the verdict whose
  // figures are shown (a reading, a refusal, a sign-out) and two the newest word on the pause (a verdict that says how it
  // stands, a sign-out).
  it("the balance's own writes are the ones the matrix drives", async () => {
    const text = await readFile(join(SRC, "api/usage.ts"), "utf8");
    expect(text.match(/(?<![.\w])set\(\{/g)?.length ?? 0).toBe(7);
    expect(text.match(/(?<![.\w])shownAccount = /g)?.length ?? 0).toBe(3);
    expect(text.match(/(?<![.\w])shownPause = /g)?.length ?? 0).toBe(2);
  });
});

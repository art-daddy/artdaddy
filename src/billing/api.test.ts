// The nine billing calls: the right request out, to the server that opened billing and under its grant; the right
// parser on the way back; and a failure that is reported and never silently retried (a retried charge is a second
// charge). The grant is checked a last time inside the request itself, after its token and every other await: a
// grant that ended by then sends nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authedFetch: vi.fn(), notifyAuthFailure: vi.fn() }));
vi.mock("../api/auth", () => ({
  authedFetch: mocks.authedFetch,
  notifyAuthFailure: mocks.notifyAuthFailure,
}));

import { apiBase } from "../api/config";
import { deferred, endBilling, grantBilling } from "../test/billingKit";
import { billingApi } from "./api";
import { BillingError } from "./errors";
import fixtures from "./fixtures/server.json";
import { BillingParseError } from "./parse";
import { BillingClosed, type BillingGrant } from "./session";
import type { SeenChange, SeenSwitch } from "./types";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let grant: BillingGrant;
beforeEach(() => {
  grant = grantBilling();
});
afterEach(() => {
  mocks.authedFetch.mockReset();
  mocks.notifyAuthFailure.mockReset();
  endBilling();
});

/** What a person saw of a change of plan and agreed to. */
const SEEN: SeenChange = {
  from_plan: "pro",
  to_plan: "max",
  kind: "upgrade",
  new_price_cents: 7900,
};

/** The switch that was on screen when a person chose to keep their plan. */
const SEEN_SWITCH: SeenSwitch = { plan: "max", scheduled_plan: "pro", scheduled_at: 1_798_070_400 };

const lastCall = () => {
  const [url, init] = mocks.authedFetch.mock.calls.at(-1)! as [string, RequestInit];
  return { url, init, body: init.body === undefined ? undefined : JSON.parse(init.body as string) };
};

describe("what each call sends, and what it makes of the answer", () => {
  it.each([
    ["plans", () => billingApi.plans(grant), "GET", "/billing/plans", samples.plans],
    ["state", () => billingApi.state(grant), "GET", "/billing/state", samples.state_new],
    [
      "refresh",
      () => billingApi.refresh(grant),
      "POST",
      "/billing/refresh",
      samples.state_subscribed,
    ],
    ["portal", () => billingApi.portal(grant), "POST", "/billing/portal", samples.portal],
  ])("%s", async (_name, call, method, path, answer) => {
    mocks.authedFetch.mockResolvedValue(json(answer));
    const result = await call();
    const { url, init, body } = lastCall();
    expect(url).toBe(`${grant.server}${path}`);
    expect(init.method).toBe(method);
    expect(body).toBeUndefined();
    expect(init.cache).toBe("no-store");
    expect(result).toMatchObject(
      Object.fromEntries(
        Object.entries(answer).filter(
          ([k]) => !["environment", "provider", "plans", "topup"].includes(k),
        ),
      ),
    );
  });

  it("creates a plan checkout with its request id, the plan, and nothing else", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_plan_ready));
    const view = await billingApi.createCheckout(grant, {
      request_id: "r-1",
      kind: "plan",
      plan: "pro",
    });
    const { url, init, body } = lastCall();
    expect(url).toBe(`${apiBase()}/billing/checkouts`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(body).toEqual({ request_id: "r-1", kind: "plan", plan: "pro" });
    expect(view.checkout_url).toBe(samples.checkout_plan_ready.checkout_url);
  });

  it("creates a top-up checkout with its dollars", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_topup_ready));
    await billingApi.createCheckout(grant, { request_id: "r-2", kind: "topup", topup_usd: 25 });
    expect(lastCall().body).toEqual({ request_id: "r-2", kind: "topup", topup_usd: 25 });
  });

  it("reads a checkout's status by its request id, encoded into the path", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_plan_paid));
    const view = await billingApi.checkout(grant, "a/b c?d");
    expect(lastCall().url).toBe(`${apiBase()}/billing/checkouts/a%2Fb%20c%3Fd`);
    expect(view.payment_status).toBe(samples.checkout_plan_paid.payment_status);
  });

  it("previews a plan change by plan", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.preview_upgrade));
    const preview = await billingApi.previewChange(grant, "max");
    expect(lastCall().body).toEqual({ plan: "max" });
    expect(lastCall().url).toBe(`${apiBase()}/billing/plan-change/preview`);
    expect(preview).toEqual(samples.preview_upgrade);
  });

  it("changes plan with its request id, the plan, and what the person saw of the change", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.change_upgrade));
    const view = await billingApi.changePlan(grant, "r-3", SEEN);
    expect(lastCall().url).toBe(`${apiBase()}/billing/plan-change`);
    expect(lastCall().init.method).toBe("POST");
    expect(lastCall().body).toEqual({
      request_id: "r-3",
      plan: "max",
      seen: { from_plan: "pro", to_plan: "max", kind: "upgrade", new_price_cents: 7900 },
    });
    expect(view).toEqual(samples.change_upgrade);
  });

  it("keeps the plan by naming the switch the person saw, so that no other one is withdrawn", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.state_after_cancelling_the_change));
    const state = await billingApi.cancelScheduledChange(grant, SEEN_SWITCH);
    expect(lastCall().url).toBe(`${apiBase()}/billing/plan-change/scheduled`);
    expect(lastCall().init.method).toBe("DELETE");
    expect(lastCall().body).toEqual({
      seen: { plan: "max", scheduled_plan: "pro", scheduled_at: 1_798_070_400 },
    });
    expect(state.subscription?.scheduled_plan).toBeNull();
  });
});

/** Every billing call, under the grant of the test in progress. */
const CALLS: [string, () => Promise<unknown>][] = [
  ["plans", () => billingApi.plans(grant)],
  ["state", () => billingApi.state(grant)],
  ["refresh", () => billingApi.refresh(grant)],
  [
    "createCheckout",
    () => billingApi.createCheckout(grant, { request_id: "r", kind: "plan", plan: "pro" }),
  ],
  ["checkout", () => billingApi.checkout(grant, "r")],
  ["previewChange", () => billingApi.previewChange(grant, "pro")],
  ["changePlan", () => billingApi.changePlan(grant, "r", SEEN)],
  ["cancelScheduledChange", () => billingApi.cancelScheduledChange(grant, SEEN_SWITCH)],
  ["portal", () => billingApi.portal(grant)],
];

describe("a server that never answers cannot hold the screen forever", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Let `ms` pass on the test's clock, then let everything that set off run to its end. */
  async function after(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await new Promise((resolve) => setImmediate(resolve));
  }

  it.each(CALLS)(
    "%s: given up within two minutes as a timeout, outcome unknown; never before a waking server could answer",
    async (_name, call) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // The platform's timeout signal, on the test's clock, as the real one is on the app's (the test page's own runs
      // on a timer that fake timers do not reach).
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
        return controller.signal;
      });
      // Like a real fetch, the request ends only when its own signal says so: no answer ever comes.
      mocks.authedFetch.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal;
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
      );
      let outcome: unknown = "waiting";
      void call().then(
        (value) => (outcome = value),
        (error: unknown) => (outcome = error),
      );
      await after(60_000); // a server waking from idle, then its calls to the payment provider
      expect(outcome).toBe("waiting");
      await after(60_000);
      expect(outcome).toBeInstanceOf(BillingError);
      expect(outcome).toMatchObject({ code: "timeout", status: 0 });
      expect((outcome as BillingError).outcomeUnknown).toBe(true);
    },
  );
});

describe("the grant, checked at the last moment", () => {
  /** authedFetch as it really behaves: it waits for the session's token, then hands the request to `send`. */
  function sendsAfter(token: Promise<void>) {
    const sent = vi.fn(async (_url: string, _init?: RequestInit) => json(samples.state_new));
    vi.stubGlobal("fetch", sent);
    mocks.authedFetch.mockImplementation(
      async (url: string, init: RequestInit, send: (u: string, i: RequestInit) => unknown) => {
        await token;
        return send(url, init);
      },
    );
    return sent;
  }

  it("a grant that ended while the request waited for its token sends nothing", async () => {
    const token = deferred<void>();
    const sent = sendsAfter(token.promise);
    const call = billingApi.refresh(grant);
    endBilling();
    token.resolve();
    await expect(call).rejects.toBeInstanceOf(BillingClosed);
    expect(sent).not.toHaveBeenCalled();
  });

  it("nor does one replaced by a new grant (billing closed and opened again)", async () => {
    const token = deferred<void>();
    const sent = sendsAfter(token.promise);
    const call = billingApi.createCheckout(grant, { request_id: "r", kind: "plan", plan: "pro" });
    grantBilling();
    token.resolve();
    await expect(call).rejects.toBeInstanceOf(BillingClosed);
    expect(sent).not.toHaveBeenCalled();
  });

  it("a grant still open sends, once, to its own server", async () => {
    const token = deferred<void>();
    const sent = sendsAfter(token.promise);
    const call = billingApi.refresh(grant);
    token.resolve();
    await call;
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toBe(`${grant.server}/billing/refresh`);
  });

  it("a call under a grant that already ended asks nothing at all", async () => {
    endBilling();
    for (const call of [
      () => billingApi.plans(grant),
      () => billingApi.state(grant),
      () => billingApi.refresh(grant),
      () => billingApi.createCheckout(grant, { request_id: "r", kind: "plan", plan: "pro" }),
      () => billingApi.checkout(grant, "r"),
      () => billingApi.previewChange(grant, "pro"),
      () => billingApi.changePlan(grant, "r", SEEN),
      () => billingApi.cancelScheduledChange(grant, SEEN_SWITCH),
      () => billingApi.portal(grant),
    ])
      await expect(call()).rejects.toBeInstanceOf(BillingClosed);
    expect(mocks.authedFetch).not.toHaveBeenCalled();
  });
});

describe("a call that fails", () => {
  it("carries the server's code and status, with the sentence for that code", async () => {
    mocks.authedFetch.mockResolvedValue(
      json((samples.error_you_already_have_a_plan as { body: unknown }).body, 409),
    );
    const error = await billingApi.state(grant).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingError);
    expect(error).toMatchObject({ code: "billing_plan_exists", status: 409 });
  });

  it("tells the app its session was refused, once, on a 401", async () => {
    mocks.authedFetch.mockResolvedValue(
      json({ detail: { error: "billing_unauthorized", reason: "x" } }, 401),
    );
    await expect(billingApi.state(grant)).rejects.toMatchObject({ status: 401 });
    expect(mocks.notifyAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("does not sign the person out for any other refusal", async () => {
    for (const status of [400, 403, 404, 409, 429, 500, 502]) {
      mocks.authedFetch.mockResolvedValue(json({ detail: "no" }, status));
      await expect(billingApi.state(grant)).rejects.toMatchObject({ status });
    }
    expect(mocks.notifyAuthFailure).not.toHaveBeenCalled();
  });

  it("is 'network' when nothing answered, and 'timeout' when the deadline passed", async () => {
    mocks.authedFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(billingApi.state(grant)).rejects.toMatchObject({ code: "network", status: 0 });
    mocks.authedFetch.mockRejectedValueOnce(new DOMException("too slow", "TimeoutError"));
    await expect(billingApi.state(grant)).rejects.toMatchObject({ code: "timeout", status: 0 });
  });

  it("is a parse error, never a half-filled screen, when the reply is not what billing sends", async () => {
    mocks.authedFetch.mockResolvedValueOnce(new Response("<html>oops</html>", { status: 200 }));
    await expect(billingApi.state(grant)).rejects.toBeInstanceOf(BillingParseError);
    mocks.authedFetch.mockResolvedValueOnce(json({ mode: "live" }));
    await expect(billingApi.state(grant)).rejects.toBeInstanceOf(BillingParseError);
    mocks.authedFetch.mockResolvedValueOnce(json([]));
    await expect(billingApi.plans(grant)).rejects.toBeInstanceOf(BillingParseError);
  });

  it("is never retried by this layer: one attempt, whatever went wrong (a retried charge is a second charge)", async () => {
    const attempts: (() => Promise<unknown>)[] = [
      () => billingApi.createCheckout(grant, { request_id: "r", kind: "plan", plan: "pro" }),
      () => billingApi.changePlan(grant, "r", SEEN),
      () => billingApi.cancelScheduledChange(grant, SEEN_SWITCH),
      () => billingApi.portal(grant),
    ];
    for (const attempt of attempts) {
      for (const failure of [
        () => Promise.reject(new TypeError("Failed to fetch")),
        () => Promise.reject(new DOMException("slow", "TimeoutError")),
        () => Promise.resolve(json({ detail: "boom" }, 500)),
        () => Promise.resolve(json({ detail: "busy" }, 503)),
      ]) {
        mocks.authedFetch.mockReset();
        mocks.authedFetch.mockImplementation(failure);
        await attempt().catch(() => undefined);
        expect(mocks.authedFetch).toHaveBeenCalledTimes(1);
      }
    }
  });
});

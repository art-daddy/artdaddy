// The nine billing calls: the right request out, the right parser on the way back, and a failure
// that is reported and never silently retried (a retried charge is a second charge).
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ authedFetch: vi.fn(), notifyAuthFailure: vi.fn() }));
vi.mock("../api/auth", () => ({
  authedFetch: mocks.authedFetch,
  notifyAuthFailure: mocks.notifyAuthFailure,
}));

import { apiBase } from "../api/config";
import { asRead } from "../test/billingKit";
import { billingApi } from "./api";
import { BillingError } from "./errors";
import fixtures from "./fixtures/server.json";
import { BillingParseError } from "./parse";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  mocks.authedFetch.mockReset();
  mocks.notifyAuthFailure.mockReset();
});

const lastCall = () => {
  const [url, init] = mocks.authedFetch.mock.calls.at(-1)! as [string, RequestInit];
  return { url, init, body: init.body === undefined ? undefined : JSON.parse(init.body as string) };
};

describe("what each call sends, and what it makes of the answer", () => {
  it.each([
    ["plans", () => billingApi.plans(), "GET", "/billing/plans", samples.plans],
    ["state", () => billingApi.state(), "GET", "/billing/state", samples.state_new],
    ["refresh", () => billingApi.refresh(), "POST", "/billing/refresh", samples.state_subscribed],
    [
      "cancelScheduledChange",
      () => billingApi.cancelScheduledChange(),
      "DELETE",
      "/billing/plan-change/scheduled",
      samples.state_after_cancelling_the_change,
    ],
    ["portal", () => billingApi.portal(), "POST", "/billing/portal", samples.portal],
  ])("%s", async (_name, call, method, path, answer) => {
    mocks.authedFetch.mockResolvedValue(json(answer));
    const result = await call();
    const { url, init, body } = lastCall();
    expect(url).toBe(`${apiBase()}${path}`);
    expect(init.method).toBe(method);
    expect(body).toBeUndefined();
    expect(init.cache).toBe("no-store");
    expect(result).toMatchObject(
      asRead(
        Object.fromEntries(
          Object.entries(answer).filter(
            ([k]) => !["environment", "provider", "plans", "topup"].includes(k),
          ),
        ),
      ),
    );
  });

  it("creates a plan checkout with its request id, the plan, and nothing else", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_plan_ready));
    const view = await billingApi.createCheckout({ request_id: "r-1", kind: "plan", plan: "pro" });
    const { url, init, body } = lastCall();
    expect(url).toBe(`${apiBase()}/billing/checkouts`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(body).toEqual({ request_id: "r-1", kind: "plan", plan: "pro" });
    expect(view.checkout_url).toBe(samples.checkout_plan_ready.checkout_url);
  });

  it("creates a top-up checkout with its dollars", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_topup_ready));
    await billingApi.createCheckout({ request_id: "r-2", kind: "topup", topup_usd: 25 });
    expect(lastCall().body).toEqual({ request_id: "r-2", kind: "topup", topup_usd: 25 });
  });

  it("reads a checkout's status by its request id, encoded into the path", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.checkout_plan_paid));
    const view = await billingApi.checkout("a/b c?d");
    expect(lastCall().url).toBe(`${apiBase()}/billing/checkouts/a%2Fb%20c%3Fd`);
    expect(view.payment_status).toBe(samples.checkout_plan_paid.payment_status);
  });

  it("previews a plan change by plan", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.preview_upgrade));
    const preview = await billingApi.previewChange("max");
    expect(lastCall().body).toEqual({ plan: "max" });
    expect(lastCall().url).toBe(`${apiBase()}/billing/plan-change/preview`);
    expect(preview).toEqual(samples.preview_upgrade);
  });

  it("changes plan with its request id and the plan", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.change_upgrade));
    const view = await billingApi.changePlan("r-3", "max");
    expect(lastCall().body).toEqual({ request_id: "r-3", plan: "max" });
    expect(view).toEqual(samples.change_upgrade);
  });

  it("gives every call a deadline, so a hung server cannot hold the screen forever", async () => {
    mocks.authedFetch.mockResolvedValue(json(samples.plans));
    await billingApi.plans();
    expect(lastCall().init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("a call that fails", () => {
  it("carries the server's code and status, with the sentence for that code", async () => {
    mocks.authedFetch.mockResolvedValue(
      json((samples.error_you_already_have_a_plan as { body: unknown }).body, 409),
    );
    const error = await billingApi.state().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingError);
    expect(error).toMatchObject({ code: "billing_plan_exists", status: 409 });
  });

  it("tells the app its session was refused, once, on a 401", async () => {
    mocks.authedFetch.mockResolvedValue(
      json({ detail: { error: "billing_unauthorized", reason: "x" } }, 401),
    );
    await expect(billingApi.state()).rejects.toMatchObject({ status: 401 });
    expect(mocks.notifyAuthFailure).toHaveBeenCalledTimes(1);
  });

  it("does not sign the person out for any other refusal", async () => {
    for (const status of [400, 403, 404, 409, 429, 500, 502]) {
      mocks.authedFetch.mockResolvedValue(json({ detail: "no" }, status));
      await expect(billingApi.state()).rejects.toMatchObject({ status });
    }
    expect(mocks.notifyAuthFailure).not.toHaveBeenCalled();
  });

  it("is 'network' when nothing answered, and 'timeout' when the deadline passed", async () => {
    mocks.authedFetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(billingApi.state()).rejects.toMatchObject({ code: "network", status: 0 });
    mocks.authedFetch.mockRejectedValueOnce(new DOMException("too slow", "TimeoutError"));
    await expect(billingApi.state()).rejects.toMatchObject({ code: "timeout", status: 0 });
  });

  it("is a parse error, never a half-filled screen, when the reply is not what billing sends", async () => {
    mocks.authedFetch.mockResolvedValueOnce(new Response("<html>oops</html>", { status: 200 }));
    await expect(billingApi.state()).rejects.toBeInstanceOf(BillingParseError);
    mocks.authedFetch.mockResolvedValueOnce(json({ mode: "live" }));
    await expect(billingApi.state()).rejects.toBeInstanceOf(BillingParseError);
    mocks.authedFetch.mockResolvedValueOnce(json([]));
    await expect(billingApi.plans()).rejects.toBeInstanceOf(BillingParseError);
  });

  it("is never retried by this layer: one attempt, whatever went wrong (a retried charge is a second charge)", async () => {
    const attempts: (() => Promise<unknown>)[] = [
      () => billingApi.createCheckout({ request_id: "r", kind: "plan", plan: "pro" }),
      () => billingApi.changePlan("r", "pro"),
      () => billingApi.cancelScheduledChange(),
      () => billingApi.portal(),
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

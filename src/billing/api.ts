// The billing routes of the server, typed. Nothing here retries a call that creates something: a
// retried charge is a second charge, so a failure is reported and the PERSON (or the screen, with
// the same request id) decides. Timeouts are generous on purpose: the server may be waking from
// idle (tens of seconds) and then makes up to three calls to Dodo.
//
// Every call needs the billing grant it was started under (./session.ts), goes to the server that gave it and to no
// other, and is checked against it a last time right before the request leaves (after the token and every other await
// of the request): a change of server or account in between, or billing closing, sends nothing.
import { authedFetch, notifyAuthFailure } from "../api/auth";
import { accountFetch } from "../api/sessionGate";
import { BillingError, errorFromResponse } from "./errors";
import {
  BillingParseError,
  parseBillingState,
  parseCheckout,
  parsePlanChange,
  parsePlanPreview,
  parsePlans,
  parsePortal,
} from "./parse";
import { BillingClosed, assertBilling, type BillingGrant } from "./session";
import type { SeenChange, SeenSwitch } from "./types";

const TIMEOUT_MS = 90_000;

export type CheckoutRequest =
  | { request_id: string; kind: "plan"; plan: string }
  | { request_id: string; kind: "topup"; topup_usd: number };

async function call<T>(
  grant: BillingGrant,
  method: "GET" | "POST" | "DELETE",
  path: string,
  parse: (value: unknown) => T,
  body?: unknown,
): Promise<T> {
  assertBilling(grant);
  let res: Response;
  try {
    res = await authedFetch(
      `${grant.server}${path}`,
      {
        method,
        cache: "no-store",
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (url, init) => {
        assertBilling(grant); // the last moment before it leaves
        return accountFetch(url, init);
      },
    );
  } catch (e) {
    if (e instanceof BillingClosed) throw e;
    const timedOut = e instanceof DOMException && e.name === "TimeoutError";
    throw new BillingError(
      0,
      timedOut ? "timeout" : "network",
      timedOut ? "timed out" : "unreachable",
    );
  }
  if (!res.ok) {
    if (res.status === 401) notifyAuthFailure();
    throw await errorFromResponse(res);
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new BillingParseError("the reply was not JSON");
  }
  return parse(json);
}

export const billingApi = {
  plans: (grant: BillingGrant) => call(grant, "GET", "/billing/plans", parsePlans),
  state: (grant: BillingGrant) => call(grant, "GET", "/billing/state", parseBillingState),
  /** Ask Dodo what it knows about this customer and apply it: what a missed notification would have done. */
  refresh: (grant: BillingGrant) => call(grant, "POST", "/billing/refresh", parseBillingState),
  createCheckout: (grant: BillingGrant, request: CheckoutRequest) =>
    call(grant, "POST", "/billing/checkouts", parseCheckout, request),
  /** What became of the checkout made under this request id: the way to recover an answer that was lost. */
  checkout: (grant: BillingGrant, requestId: string) =>
    call(grant, "GET", `/billing/checkouts/${encodeURIComponent(requestId)}`, parseCheckout),
  previewChange: (grant: BillingGrant, plan: string) =>
    call(grant, "POST", "/billing/plan-change/preview", parsePlanPreview, { plan }),
  /** Make the change of plan the person agreed to, and only that one: the server compares `seen` with what it has at that
   *  moment and otherwise changes nothing (409 billing_change_stale). It is never left out: without it the server makes
   *  whatever move the plan's name then means. */
  changePlan: (grant: BillingGrant, requestId: string, seen: SeenChange) =>
    call(grant, "POST", "/billing/plan-change", parsePlanChange, {
      request_id: requestId,
      plan: seen.to_plan,
      seen,
    }),
  /** Keep the plan: withdraw the switch the person saw, and only that one. The server compares `seen` with the switch that
   *  is set at that moment and otherwise withdraws none (409 billing_change_stale). A server that does not compare them
   *  withdraws whichever is set, so the account is read again right before this. */
  cancelScheduledChange: (grant: BillingGrant, seen: SeenSwitch) =>
    call(grant, "DELETE", "/billing/plan-change/scheduled", parseBillingState, { seen }),
  portal: (grant: BillingGrant) => call(grant, "POST", "/billing/portal", parsePortal),
};

export type BillingApi = typeof billingApi;

// The billing routes of the server, typed. Nothing here retries a call that creates something: a
// retried charge is a second charge, so a failure is reported and the PERSON (or the screen, with
// the same request id) decides. Timeouts are generous on purpose: the server may be waking from
// idle (tens of seconds) and then makes up to three calls to Dodo.
import { authedFetch, notifyAuthFailure } from "../api/auth";
import { apiBase } from "../api/config";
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

const TIMEOUT_MS = 90_000;

export type CheckoutRequest =
  | { request_id: string; kind: "plan"; plan: string }
  | { request_id: string; kind: "topup"; topup_usd: number };

async function call<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  parse: (value: unknown) => T,
  body?: unknown,
): Promise<T> {
  let res: Response;
  try {
    res = await authedFetch(`${apiBase()}${path}`, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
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
  plans: () => call("GET", "/billing/plans", parsePlans),
  state: () => call("GET", "/billing/state", parseBillingState),
  /** Ask Dodo what it knows about this customer and apply it: what a missed notification would have done. */
  refresh: () => call("POST", "/billing/refresh", parseBillingState),
  createCheckout: (request: CheckoutRequest) =>
    call("POST", "/billing/checkouts", parseCheckout, request),
  checkout: (requestId: string) =>
    call("GET", `/billing/checkouts/${encodeURIComponent(requestId)}`, parseCheckout),
  previewChange: (plan: string) =>
    call("POST", "/billing/plan-change/preview", parsePlanPreview, { plan }),
  changePlan: (requestId: string, plan: string) =>
    call("POST", "/billing/plan-change", parsePlanChange, { request_id: requestId, plan }),
  cancelScheduledChange: () => call("DELETE", "/billing/plan-change/scheduled", parseBillingState),
  portal: () => call("POST", "/billing/portal", parsePortal),
};

export type BillingApi = typeof billingApi;

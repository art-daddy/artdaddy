// The way back into the app after paying, and every other request to bring the billing screen forward.
//
// Dodo sends the browser to a page of ours (artdaddy.app/billing/return), whose button opens
// `artdaddy://billing/return`. That link is a NUDGE and nothing more: anything on the computer can
// open it, and the query string it arrives with is whatever the sender typed, so this reads none of
// it. All it does is bring the billing screen forward and ask the server what it knows (the server
// decides what was paid, from Dodo's own records). It credits nothing and trusts nothing it carries.
//
// A request to show billing is billing work (./session.ts): it is made only while billing is open, it belongs to the
// grant it was made under, and it is acted on only while that grant lasts. While billing is off nothing is asked or
// kept, and the link is not claimed here, so it goes exactly where it always went (src/components/AuthProvider.tsx).
// A sign-out or a change of server drops a request nobody has acted on yet.
import { billingAllowed, billingGrant, onBillingRevoked, type BillingGrant } from "./session";

/** Is this the billing return link? Exactly that scheme, host and path; a query or fragment is ignored. */
export function isBillingReturnUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "artdaddy:" &&
    parsed.hostname === "billing" &&
    (parsed.pathname === "/return" || parsed.pathname === "/return/") &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === ""
  );
}

export type BillingRequest = { version: number; kind: "open" | "return"; grant: BillingGrant };

let version = 0;
let pending: BillingRequest | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

onBillingRevoked(() => {
  if (pending === null) return;
  pending = null;
  notify();
});

/** Ask the app to show the billing screen (`return`: and refresh it, because a payment may have landed). False, and
 *  nothing kept, while billing is off. */
export function requestBillingScreen(kind: BillingRequest["kind"] = "open"): boolean {
  const grant = billingGrant();
  if (grant === null) return false;
  version += 1;
  pending = { version, kind, grant };
  notify();
  return true;
}

export function subscribeBillingRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes whenever a request is made or dropped (for useSyncExternalStore). */
export function billingRequestVersion(): number {
  return pending?.version ?? 0;
}

/** The request nobody has acted on yet, once, if its grant still holds: a screen that remounts later cannot replay
 *  it, and one from before a sign-out or a change of server is never acted on. */
export function takeBillingRequest(): BillingRequest | null {
  const taken = pending;
  if (taken === null) return null;
  pending = null;
  return billingAllowed(taken.grant) ? taken : null;
}

/** Give a deep link to billing. True when it was the billing return link AND billing is open, so it is handled here;
 *  false otherwise, and the link goes wherever it went before billing existed. */
export function handleBillingLink(url: string): boolean {
  return isBillingReturnUrl(url) && requestBillingScreen("return");
}

export function __resetBillingRequests(): void {
  version = 0;
  pending = null;
  listeners.clear();
}

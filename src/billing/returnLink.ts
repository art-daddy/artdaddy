// The way back into the app after paying.
//
// Dodo sends the browser to a page of ours (artdaddy.app/billing/return), whose button opens
// `artdaddy://billing/return`. That link is a NUDGE and nothing more: anything on the computer can
// open it, and the query string it arrives with is whatever the sender typed, so this reads none of
// it. All it does is bring the billing screen forward and ask the server what it knows (the server
// decides what was paid, from Dodo's own records). It credits nothing and trusts nothing it carries.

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

export type BillingRequest = { version: number; kind: "open" | "return" };

let current: BillingRequest = { version: 0, kind: "open" };
let handledVersion = 0;
const listeners = new Set<() => void>();

/** Ask the app to show the billing screen (`return`: and refresh it, because a payment may have landed). */
export function requestBillingScreen(kind: BillingRequest["kind"] = "open"): void {
  current = { version: current.version + 1, kind };
  for (const listener of [...listeners]) listener();
}

export function subscribeBillingRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getBillingRequest(): BillingRequest {
  return current;
}

/** The request nobody has acted on yet, once: a screen that remounts later cannot replay it. */
export function takeBillingRequest(): BillingRequest | null {
  if (current.version === handledVersion) return null;
  handledVersion = current.version;
  return current;
}

/** Give a deep link to billing. True when it was the billing return link (and so is handled). */
export function handleBillingLink(url: string): boolean {
  if (!isBillingReturnUrl(url)) return false;
  requestBillingScreen("return");
  return true;
}

export function __resetBillingRequests(): void {
  current = { version: 0, kind: "open" };
  handledVersion = 0;
  listeners.clear();
}

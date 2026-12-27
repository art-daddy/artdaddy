// Whether billing work may happen now, decided in one place.
//
// Billing is open only while the newest /usage reply of the CURRENT server, for the CURRENT signed-in account, says
// so: src/api/usage.ts, the one reader of /usage, grants it, and nothing else does. Every piece of billing work (a
// /billing request, a write of the billing screen's state or of a purchase's request id, a payment page opened, the
// reads a window focus or a timer starts, a request to bring the billing screen forward) captures the grant when it
// starts and checks it again right before its side effect, after its last await (`assertBilling`, called by ./api.ts,
// ./intents.ts, ./openLink.ts, ./store.ts and ./returnLink.ts). A change of server, a sign-out, a sign-in or a reply
// that closes billing ends the grant synchronously (src/api/identity.ts), and work captured under it then commits
// nothing. A grant never comes back: billing opened again is a new grant, so work from before cannot pass for work
// from after, even on the same server for the same account.
import { apiBase } from "../api/config";
import { identityEpoch } from "../api/identity";
import type { BillingMode } from "./types";

export interface BillingGrant {
  /** The server that opened billing. Billing requests go there and nowhere else. */
  readonly server: string;
  /** The identity it was opened for (src/api/identity.ts). */
  readonly epoch: number;
  readonly mode: BillingMode;
}

let current: BillingGrant | null = null;
const revoked = new Set<() => void>();

/** For src/api/usage.ts only: the grant its newest /usage reply carries, or null. Ending or replacing a grant tells
 *  every listener at once (the billing store resets, waiting navigation requests are dropped). */
export function setBillingGrant(next: BillingGrant | null): void {
  if (next === current) return;
  const before = current;
  current = next;
  if (before !== null) for (const fn of [...revoked]) fn();
}

/** The grant billing work may use right now, while the server and the account are still the ones it was given for.
 *  Null whenever billing is off. */
export function billingGrant(): BillingGrant | null {
  const grant = current;
  return grant !== null && grant.server === apiBase() && grant.epoch === identityEpoch()
    ? grant
    : null;
}

/** May work captured under `grant` still do anything? */
export function billingAllowed(grant: BillingGrant | null | undefined): grant is BillingGrant {
  return grant != null && grant === billingGrant();
}

/** Thrown at a side effect whose grant has ended: nothing was sent, written or opened. */
export class BillingClosed extends Error {
  constructor() {
    super("billing is not open for this account on this server");
    this.name = "BillingClosed";
  }
}

/** The check every billing side effect makes last, right before it acts. */
export function assertBilling(
  grant: BillingGrant | null | undefined,
): asserts grant is BillingGrant {
  if (!billingAllowed(grant)) throw new BillingClosed();
}

/** Called, synchronously, whenever a grant ends or is replaced. */
export function onBillingRevoked(fn: () => void): () => void {
  revoked.add(fn);
  return () => {
    revoked.delete(fn);
  };
}

// When the top bar offers more credits (art-daddy/backlog#846, round 4).
//
// The owner's rule (19 Dec): an account with no active subscription always has the way to more credits beside the profile
// button, wherever paid plans are open; an account with one has it only once it ran out. Running out is the credits used
// up, free AI paused, or a request refused for needing more credits than were left, until the credits rise again. An
// active subscription is what the account says it can do (`can_topup`: a plan that is active, or whose renewal is being
// retried), as the billing store read it; nothing here guesses a plan from the balance.
import { getUsage, subscribeUsage, type UsageState } from "../api/usage";
import { billingGrant, onBillingRevoked, type BillingGrant } from "./session";
import type { BillingState } from "./types";

/** The last request refused for needing more credits than were left: the account it was refused for, and what was left. */
interface NotEnough {
  grant: BillingGrant;
  remaining: number;
}

let record: NotEnough | null = null;
let stopWatching: (() => void) | null = null;
const listeners = new Set<() => void>();

function drop(): void {
  if (record === null) return;
  record = null;
  stopWatching?.();
  stopWatching = null;
  for (const fn of [...listeners]) fn();
}

/** The balance moved: the record goes once the credits rose above what was left, or the account is another. */
function follow(): void {
  if (
    record !== null &&
    (record.grant !== billingGrant() || getUsage().remaining > record.remaining)
  )
    drop();
}

/** For src/api/creditWall.ts, the one reader of refusals for credits: a request was refused for needing more than the
 *  `remaining` credits that were left. Kept only while paid plans are open, for the account it was refused for. A refusal
 *  the balance has already passed (it shows more credits than were left then: they rose since) is not kept, as one heard
 *  before that rise would have gone with it. */
export function noteNotEnough(remaining: number): void {
  const grant = billingGrant();
  if (grant === null || !Number.isFinite(remaining)) return;
  if (getUsage().remaining > remaining) return;
  record = { grant, remaining };
  stopWatching ??= subscribeUsage(follow);
  for (const fn of [...listeners]) fn();
}

/** What was left when a request was last refused for needing more, while that still stands for this account; else null. */
export function notEnoughLeft(): number | null {
  return record !== null && record.grant === billingGrant() ? record.remaining : null;
}

export function subscribeNotEnough(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// A grant that ends (a sign-out, a change of server, paid plans closing) takes the record with it.
onBillingRevoked(drop);

/** Does the top bar offer more credits? `state` is the account as the billing store read it, null while not known: an
 *  account with credits is then offered nothing until it is. */
export function showGetMoreCredits({
  usage,
  state,
  notEnough,
}: {
  usage: UsageState;
  state: BillingState | null;
  notEnough: number | null;
}): boolean {
  if (!usage.metered || usage.billing === undefined) return false;
  if (usage.over) return true; // credits used up, or free AI paused for everyone (the balance marks both over)
  if (notEnough !== null && usage.remaining <= notEnough) return true;
  return state !== null && !state.can_topup;
}

// One reader for every refusal for credits the server sends (a 402 from any paid request, a streamed round's, an order's), so a
// call and the upload made for it cannot disagree about what a refusal means, and the top bar hears of each one
// (art-daddy/backlog#846): a request refused for needing more than was left keeps its way to more credits until the credits
// rise again (../billing/getMoreCredits.ts).
import { noteNotEnough } from "../billing/getMoreCredits";
import { identityEpoch } from "./identity";
import { CreditLimitError, markIfNewer, markOverLimit } from "./usage";

/** The credit wall as the server says it: notes it in the balance and returns the error to throw. `askedUnder` is the identity
 *  the refused call was made for (./identity.ts identityEpoch, read when the call was sent): a refusal heard after it changed
 *  is another account's, and neither the balance nor the top bar keeps it (art-daddy/backlog#1020). A refusal for the shared
 *  window says free AI is paused; one for the account's own credits says nothing of that pause and never ends it: only a
 *  reading of the balance does (./usage.ts placeRefusal). */
export function creditWall(
  detail: unknown,
  askedUnder: number,
  context?: string,
): CreditLimitError {
  markOverLimit(detail, askedUnder);
  const error = new CreditLimitError(detail, context);
  if (error.code === "credit_request_unaffordable" && askedUnder === identityEpoch())
    noteNotEnough(Number((detail as { remaining?: unknown }).remaining));
  return error;
}

/** The credit wall's words alone, for a refusal heard for an order the app took over (after a restart, or from a call that
 *  never answered in time) or after its result was ready (./orders.ts): the agent and the person are told it as the credit
 *  wall, never in the server's bare words, which name no way to more credits (art-daddy/backlog#848). It is that order's
 *  verdict, made at a time the app can place only by the server's number on it: the balance shows its figures when that
 *  number is above the one of the verdict shown, for the identity it was heard for (`heardUnder`, read before the order was
 *  asked about), and otherwise nothing is written, as before: the next reading of the balance says where the account
 *  stands. Heard late, it never starts or ends the shared pause on free AI either (./usage.ts markIfNewer). */
export function creditWallWords(detail: unknown, heardUnder: number): CreditLimitError {
  markIfNewer(detail, heardUnder);
  return new CreditLimitError(detail);
}

/** The credit wall as a 402 response body says it. */
export function creditWallFromBody(
  text: string,
  askedUnder: number,
  context?: string,
): CreditLimitError {
  let detail: unknown = text;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail ?? text;
  } catch {
    /* keep the raw text */
  }
  return creditWall(detail, askedUnder, context);
}

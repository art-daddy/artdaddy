// One reader for every refusal for credits the server sends (a 402 from any paid request, a streamed round's, an order's), so a
// call and the upload made for it cannot disagree about what a refusal means, and the top bar hears of each one
// (art-daddy/backlog#846): a request refused for needing more than was left keeps its way to more credits until the credits
// rise again (../billing/getMoreCredits.ts).
//
// A refusal is written into the balance only when it is newer than the verdict the balance holds (art-daddy/backlog#848). The
// server's replies carry no time or revision of the balance, so verdicts are ordered by when their requests left: every
// request that can come back with one (a /usage reading, anything the server may refuse for credits) takes the next number
// right before it leaves (balanceMark), and whatever order the replies land in, the verdict of the request sent last stands.
// A refusal for a request sent before the verdict the balance holds (a reading made after it, credits bought in between) never
// overwrites it; the balance is read again instead. A refusal heard with no mark (an order's end heard after a restart, its
// request sent by an earlier run) never writes the balance: what it says is the verdict on that request, not on the account
// as it stands now.
import { noteNotEnough } from "../billing/getMoreCredits";
import {
  CreditLimitError,
  markOverLimit,
  newerThanTheBalance,
  refreshUsage,
  reportTheWall,
  type BalanceMark,
} from "./usage";

export { balanceMark, type BalanceMark } from "./usage";

/** The credit wall as the server says it, for a request sent at `since` (null when this run took no mark of it): written
 *  into the balance when it is newer than the balance, the balance read again when it is not; returns the error to throw. */
export function creditWall(
  detail: unknown,
  since: BalanceMark | null,
  context?: string,
): CreditLimitError {
  const newer = newerThanTheBalance(since);
  if (newer) markOverLimit(detail, since);
  else reportTheWall(detail);
  const error = new CreditLimitError(detail, context);
  if (!newer) void refreshUsage();
  else if (error.code === "credit_request_unaffordable")
    noteNotEnough(Number((detail as { remaining?: unknown }).remaining));
  return error;
}

/** The credit wall as a 402 response body says it. */
export function creditWallFromBody(
  text: string,
  since: BalanceMark | null,
  context?: string,
): CreditLimitError {
  let detail: unknown = text;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail ?? text;
  } catch {
    /* keep the raw text */
  }
  return creditWall(detail, since, context);
}

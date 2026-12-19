// One reader for every refusal for credits the server sends (a 402 from any paid request, a streamed round's, an order's), so a
// call and the upload made for it cannot disagree about what a refusal means, and the top bar hears of each one
// (art-daddy/backlog#846): a request refused for needing more than was left keeps its way to more credits until the credits
// rise again (../billing/getMoreCredits.ts).
import { noteNotEnough } from "../billing/getMoreCredits";
import { CreditLimitError, markOverLimit } from "./usage";

/** The credit wall as the server says it: notes it in the balance and returns the error to throw. */
export function creditWall(detail: unknown, context?: string): CreditLimitError {
  markOverLimit(detail);
  const error = new CreditLimitError(detail, context);
  if (error.code === "credit_request_unaffordable")
    noteNotEnough(Number((detail as { remaining?: unknown }).remaining));
  return error;
}

/** The credit wall as a 402 response body says it. */
export function creditWallFromBody(text: string, context?: string): CreditLimitError {
  let detail: unknown = text;
  try {
    detail = (JSON.parse(text) as { detail?: unknown }).detail ?? text;
  } catch {
    /* keep the raw text */
  }
  return creditWall(detail, context);
}

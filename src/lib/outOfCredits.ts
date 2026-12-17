// Tool results, job notes and MCP all flatten an error to its message, losing CreditLimitError's
// `code` — so the code rides inside the message, and every surface asks here instead of reading prose.
export const CREDIT_LIMIT = "credit_limit";
const MARK = `[${CREDIT_LIMIT}]`;

/** What a person is shown. True whether the user's credits or the shared budget ran out. */
export const OUT_OF_CREDITS = "Out of credits.";
/** The global kill-switch tripped: this user's own credits are not the problem. */
export const CREDITS_PAUSED = "AI generation is paused for everyone right now.";

/** The same two, where paid plans are open for the account: its credits are used up, or the free credits everyone
 *  shares are paused (a paid plan keeps working). The agent is told to say the same. */
export const CREDIT_LIMIT_REACHED = "Credit limit reached.";
export const FREE_AI_PAUSED = "Free AI is paused for everyone right now.";

/** The way out where paid plans are open for the account: the button every out-of-credits surface shows, and the
 *  screen it opens. Named once, so what the agent tells a person is what the person sees. */
export const GET_MORE_CREDITS = "Get more credits";
export const PLANS_SCREEN = "Plans & credits";

/** The first words the agent is told to say, where paid plans are open, when one request needs more credits than are
 *  left. Never "out of credits": other work that fits still runs. */
export const NOT_ENOUGH_CREDITS = "You don't have enough credits for this";

/** Which refusal a message was written for where paid plans were open for the account: its credits are used up
 *  (`limit`), free AI is paused for everyone (`paused`), or the server gives it no free credits at all and it has none
 *  (`no_grant`). The case rides in the marker, so a card or note shown later keeps the words it was written with,
 *  whatever the balance says by then. Billing off writes the bare marker, exactly as it always did. */
export type CreditRefusalCase = "limit" | "paused" | "no_grant";
const MARKED = /\[credit_limit(?::(limit|paused|no_grant))?\]/;

export function markOutOfCredits(text: string, refusal?: CreditRefusalCase): string {
  return `${refusal ? `[${CREDIT_LIMIT}:${refusal}]` : MARK} ${text}`;
}

export function isOutOfCredits(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return (
    MARKED.test(text) ||
    text === OUT_OF_CREDITS ||
    text === CREDITS_PAUSED ||
    text === CREDIT_LIMIT_REACHED ||
    text === FREE_AI_PAUSED
  );
}

/** What a person is shown for a refusal for credits that was already written, in the words it was written with: the
 *  case its marker carries where paid plans were open (an account with no free credits is out of credits, never at a
 *  limit it reached), and "Out of credits." for one written while billing was off, as every surface said then. Never
 *  the case of the moment: a pause for everyone that starts or ends later changes nothing in it. Null for any other
 *  text. */
export function outOfCreditsHeadline(text: unknown): string | null {
  if (typeof text !== "string" || !isOutOfCredits(text)) return null;
  const refusal = MARKED.exec(text)?.[1];
  if (refusal === "paused" || text === FREE_AI_PAUSED) return FREE_AI_PAUSED;
  if (refusal === "limit" || text === CREDIT_LIMIT_REACHED) return CREDIT_LIMIT_REACHED;
  return OUT_OF_CREDITS;
}

/** Whether a refusal for credits was written where paid plans were open: then it is whole sentences that already say
 *  what to do and what to tell the person, and whatever wraps it adds no instruction of its own. */
export function refusalWithPlansOpen(text: string): boolean {
  const refusal = MARKED.exec(text)?.[1];
  return refusal !== undefined || text.includes(`"${NOT_ENOUGH_CREDITS}`);
}

// Tool results, job notes and MCP all flatten an error to its message, losing CreditLimitError's
// `code` — so the code rides inside the message, and every surface asks here instead of reading prose.
export const CREDIT_LIMIT = "credit_limit";
const MARK = `[${CREDIT_LIMIT}]`;

/** What a person is shown. True whether the user's credits or the shared budget ran out. */
export const OUT_OF_CREDITS = "Out of credits.";
/** The global kill-switch tripped: this user's own credits are not the problem. */
export const CREDITS_PAUSED = "AI generation is paused for everyone right now.";

/** The way out where paid plans are open for the account: the button every out-of-credits surface shows, and the
 *  screen it opens. Named once, so what the agent tells a person is what the person sees. */
export const GET_MORE_CREDITS = "Get more credits";
export const PLANS_SCREEN = "Plans & credits";

/** AI is paused for everyone on an account the server says can buy: then no surface says the person's own credits ran
 *  out, and none offers more, since more would not help. False whenever billing is off, where every surface stays as
 *  it always was. */
export function pausedWithPlansOpen(usage: { billing?: unknown; globalPaused?: true }): boolean {
  return usage.billing !== undefined && usage.globalPaused === true;
}

export function markOutOfCredits(text: string): string {
  return `${MARK} ${text}`;
}

export function isOutOfCredits(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return text.includes(MARK) || text === OUT_OF_CREDITS || text === CREDITS_PAUSED;
}

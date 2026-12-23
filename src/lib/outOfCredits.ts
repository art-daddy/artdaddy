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
export const PLANS_SCREEN = "Credits";

/** The one way to get more the agent names in the app, where paid plans are open for the account (art-daddy/backlog#847),
 *  for an account with no active subscription: the button and the page it opens, as the person sees them, and never
 *  where on the screen they are. It ends the words to say, with no full stop of its own. Outside the app the MCP door
 *  says to open the same page in the app in its place (OPEN_CREDITS_IN_THE_APP). */
export const MORE_ON_THE_CREDITS_PAGE = `${GET_MORE_CREDITS} on the ${PLANS_SCREEN} page`;

/** The same way out for an account with an active subscription (billing/subscription.ts): a bigger plan, or credits
 *  added to the one it has, on the same page. */
export const UPGRADE_OR_ADD_CREDITS = "Upgrade your plan or add credits";
export const UPGRADE_ON_THE_CREDITS_PAGE = `${UPGRADE_OR_ADD_CREDITS} on the ${PLANS_SCREEN} page`;

/** The same way out for a subscription whose payment is overdue (billing/subscription.ts): its plan cannot be changed
 *  until the payment method is updated, so it is never told to upgrade. It is told the payment is overdue, and what the
 *  same page offers it: to update the payment method, or to add credits (art-daddy/backlog#1007). */
export const PAYMENT_OVERDUE = "Your plan's payment is overdue.";
export const OVERDUE_ON_THE_CREDITS_PAGE = `${PAYMENT_OVERDUE} Update your payment method or add credits on the ${PLANS_SCREEN} page`;

/** The same page, named outside the app (the MCP door, outsideTheApp in src/api/usage.ts), where there is no screen to
 *  click: the one place to get more credits is still in the app, never a web page (the owner, 19 Dec). */
export const OPEN_CREDITS_IN_THE_APP = `Open ${PLANS_SCREEN} in the ArtDaddy app`;

/** The agent's instruction beside the words to say where paid plans are open: never a sentence the person is told. */
export const NO_OTHER_WAY =
  "Do not suggest any other app, service, tool or workaround, or any other way to get credits.";

/** The first words the agent is told to say, where paid plans are open, when one request needs more credits than are
 *  left. Never "out of credits": other work that fits still runs. */
export const NOT_ENOUGH_CREDITS = "You don't have enough credits for this";

/** The first words the agent is told to say, where paid plans are open, when the account's credits are used up. */
export const USED_ALL_CREDITS = "You've used all your credits.";

/** What the agent is told to say after FREE_AI_PAUSED: the free credits everyone shares are paused, not paid ones. */
export const PAID_PLANS_STILL_WORK = "Paid plans still work.";

/** The first words the agent was told to say, where paid plans were open, when the account's credits were used up,
 *  before art-daddy/backlog#847. Kept to read the case of a refusal stored with them (caseOfStoredRefusal). */
const CREDIT_LIMIT_WORDS = "You've reached your credit limit.";

/** The words the agent is told to say, where paid plans are open, when a refusal says this account has no free credits:
 *  never why, which the account's own settings explain. */
export const NO_FREE_CREDITS = "No free credits are available on this account.";

/** The words the agent is told to say, where paid plans are open, when the account is out of credits and the refusal
 *  gives no reason it can act on. */
export const OUT_OF_CREDITS_WORDS = "You're out of credits.";

/** What every refusal of one request that needs more than is left says, billing on or off: it is whole sentences that
 *  already tell the agent not to try again. */
export const REQUEST_NOT_SUBMITTED =
  "The request was not submitted and you were not charged. Do NOT retry the same request.";

/** Which refusal a message was written for where paid plans were open for the account: its credits are used up
 *  (`limit`), free AI is paused for everyone (`paused`), or it is out of credits at a limit of 0 with no paid credits on
 *  record (`out`). The case rides in the marker, so a card or note shown later keeps the words it was written with,
 *  whatever the balance says by then. Billing off writes the bare marker, exactly as it always did. */
export type CreditRefusalCase = "limit" | "paused" | "out";
/** The marker, with its case. `no_grant` is what an earlier build of this change wrote for `out`, and a saved chat, ref
 *  or job note can still carry it: it is read as `out`, and only `out` is written. */
const MARKED = /\[credit_limit(?::(limit|paused|out|no_grant))?\]/;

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
 *  case its marker carries where paid plans were open (an account out of credits is never at a limit it reached), and
 *  "Out of credits." for one written while billing was off, as every surface said then. A refusal stored before the
 *  marker carried its case (art-daddy/artdaddy#215) still quotes the words the agent was told to say where paid plans
 *  were open, and keeps the case those words name (review-225). Never the case of the moment: a pause for everyone that
 *  starts or ends later changes nothing in it. Null for any other text. */
export function outOfCreditsHeadline(text: unknown): string | null {
  if (typeof text !== "string" || !isOutOfCredits(text)) return null;
  const refusal = MARKED.exec(text)?.[1] ?? caseOfStoredRefusal(text);
  if (refusal === "paused" || text === FREE_AI_PAUSED) return FREE_AI_PAUSED;
  if (refusal === "limit" || text === CREDIT_LIMIT_REACHED) return CREDIT_LIMIT_REACHED;
  return OUT_OF_CREDITS;
}

/** The case of a refusal stored with the bare marker, from the words it told the agent to say in quotes where paid plans
 *  were open. One written while billing was off quotes nothing, and has no case. */
function caseOfStoredRefusal(text: string): CreditRefusalCase | undefined {
  if (text.includes(`"${FREE_AI_PAUSED}`)) return "paused";
  if (text.includes(`"${CREDIT_LIMIT_WORDS}`)) return "limit";
  return undefined;
}

/** Whether a failure is a refusal for credits: then it is whole sentences that already say not to retry and what to tell
 *  the person, billing on or off, and whatever wraps it adds no instruction of its own. */
export function isCreditRefusal(text: string): boolean {
  return MARKED.test(text) || text.includes(REQUEST_NOT_SUBMITTED);
}

/** The words the agent is given to say, where a refusal for credits gives them (one request that needs more credits than
 *  are left, or any refusal where paid plans are open): what a person reads, never the instructions around them. Null
 *  when the text gives none. */
export function wordsToSay(text: string): string | null {
  return /in these words or close to them: "([^"]+)"/.exec(text)?.[1] ?? null;
}

/** A refusal written to follow another sentence: its first word a capital, its marker kept in front. */
export function asSentence(text: string): string {
  return text.replace(
    /^((?:\[credit_limit(?::[a-z_]+)?\] )?)([a-z])/,
    (_, mark: string, first: string) => mark + first.toUpperCase(),
  );
}

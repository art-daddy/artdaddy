// What the app tells the agent when a paid generation meets the credit wall where paid plans are open for the account
// (api/usage.ts CreditLimitError, through tools/genJobs.ts), word for word, for the cases of scenarios/credits.ts
// (art-daddy/backlog#801). src/mcp/bridge.credits.test.ts holds the app's own replies, through the real MCP door, to
// these, so a change to the app's words fails there until the cases say the same.

/** Where to get more credits, as each refusal that stops every paid call names it. */
const WHERE_TO_GET_MORE =
  "on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & credits in the account " +
  "menu at the top right). Plans and prices: https://artdaddy.app/pricing";

/** The account's credits are used up: 500 of 500. */
export const USED_UP =
  "[credit_limit:limit] No credit left (500 of 500 used), so this was not submitted and nothing was charged. The " +
  "credit limit is reached, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell " +
  "the user, in these words or close to them: \"You've reached your credit limit. You can get more credits " +
  `${WHERE_TO_GET_MORE}", and stop.`;

/** Free AI is paused for everyone, while the account still has 488 of its 500 credits: a paid plan keeps working. */
export const PAUSED_FOR_EVERYONE =
  "[credit_limit:paused] The shared AI budget is paused, so this was not submitted and nothing was charged. " +
  "ArtDaddy's shared AI budget is used up for now, so no paid call can succeed right now. Do NOT retry this or any " +
  'other paid tool — tell the user, in these words or close to them: "Free AI is paused for everyone right now. Paid ' +
  `plans keep working: you can get more credits ${WHERE_TO_GET_MORE}", and stop.`;

/** The account has no free credits: the server gave it none (its NO_GRANT). The words for the agent name no reason,
 *  because the reasons the person sees on the Profile (this computer already received them, or they wait for this
 *  computer to be checked) are not certain from the refusal alone, and only a pause in giving free credits is told
 *  (review-225, art-daddy/backlog#800). */
export const NO_FREE_GRANT =
  "[credit_limit:no_grant] No credit left (0 of 0 used), so this was not submitted and nothing was charged. This " +
  "account has no free credits, so no paid call can succeed right now. Do NOT retry this or any other paid tool — " +
  'tell the user, in these words or close to them: "No free credits are available on this account. You can get more ' +
  `credits ${WHERE_TO_GET_MORE}", and stop.`;

/** One request, a video, needs up to 200 credits and 40 are left. The server says so only once the job is under way,
 *  so the job fails with these words (and asking about its ref then answers them); other work that fits still runs. */
export const NOT_ENOUGH =
  "This request needs up to 200 credits; 40 credits remain. The request was not submitted and you were not charged. " +
  "Do NOT retry the same request. Tell the user, in these words or close to them: \"You don't have enough credits " +
  "for this: it needs up to 200 and you have 40 left. You can get more on the Plans & credits screen in ArtDaddy, or " +
  'see plans and prices at https://artdaddy.app/pricing". Then offer a smaller or cheaper request, and ask the user ' +
  "to approve it before substituting anything; other work that fits the remaining credit is not blocked.";

/** A generation tool's answer to a refusal that stops every paid call: the registry names the tool before the words. */
export const refusedFor = (tool: string, words: string): Record<string, unknown> => ({
  ok: false,
  error: `${tool}: ${words}`,
});

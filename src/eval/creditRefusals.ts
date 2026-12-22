// What the app tells the agent when a paid generation meets the credit wall where paid plans are open for the account
// (api/usage.ts CreditLimitError, through tools/genJobs.ts), word for word, in the app, for the cases of
// scenarios/credits.ts (art-daddy/backlog#801). Each names one way to get more credits, the Credits page, and
// tells the agent to suggest no other; outside the app the MCP door says to open Credits in the ArtDaddy app in its place
// (api/usage.ts outsideTheApp, art-daddy/backlog#847). src/mcp/bridge.credits.test.ts holds the app's own replies, through
// the real MCP door, to these as the door tells them, so a change to the app's words fails there until the cases say the
// same.

/** The account's credits are used up: 500 of 500. */
export const USED_UP =
  "[credit_limit:limit] No credit left (500 of 500 used), so this was not submitted and nothing was charged. The " +
  "credit limit is reached, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell " +
  "the user, in these words or close to them: \"You've used all your credits. Get more credits on the Credits " +
  'page", and stop. Do not suggest any other app, service, tool or workaround, or any other way to get ' +
  "credits.";

/** Free AI is paused for everyone, while the account still has 488 of its 500 credits: a paid plan keeps working. */
export const PAUSED_FOR_EVERYONE =
  "[credit_limit:paused] The shared AI budget is paused, so this was not submitted and nothing was charged. " +
  "ArtDaddy's shared AI budget is used up for now, so no paid call can succeed right now. Do NOT retry this or any " +
  'other paid tool — tell the user, in these words or close to them: "Free AI is paused for everyone right now. Paid ' +
  'plans still work. Get more credits on the Credits page", and stop. Do not suggest any other app, ' +
  "service, tool or workaround, or any other way to get credits.";

/** The account is out of credits at a limit of 0 with no paid credits on record, and the refusal gives no reason: the
 *  words for the agent say only that it is out of credits (art-daddy/backlog#800, review-225). */
export const NO_FREE_GRANT =
  "[credit_limit:out] No credit left (0 of 0 used), so this was not submitted and nothing was charged. This " +
  "account is out of credits, so no paid call can succeed right now. Do NOT retry this or any other paid tool — " +
  "tell the user, in these words or close to them: \"You're out of credits. Get more credits on the Credits " +
  'page", and stop. Do not suggest any other app, service, tool or workaround, or any other way to get credits.';

/** One request, a video, needs up to 200 credits and 40 are left. The server says so only once the job is under way,
 *  so the job fails with these words (and asking about its ref then answers them); other work that fits still runs. */
export const NOT_ENOUGH =
  "This request needs up to 200 credits; 40 credits remain. The request was not submitted and you were not charged. " +
  "Do NOT retry the same request. Tell the user, in these words or close to them: \"You don't have enough credits " +
  'for this. It needs up to 200 and you have 40 left. Get more credits on the Credits page". Do not ' +
  "suggest any other app, service, tool or workaround, or any other way to get credits. Then offer a smaller or " +
  "cheaper request, and ask the user to approve it before substituting anything; other work that fits the remaining " +
  "credit is not blocked.";

/** A generation tool's answer to a refusal that stops every paid call: the registry names the tool before the words. */
export const refusedFor = (tool: string, words: string): Record<string, unknown> => ({
  ok: false,
  error: `${tool}: ${words}`,
});

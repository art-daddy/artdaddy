// Refusals for credits saved as earlier builds of this client wrote them, word for word. A chat, a failed generation's
// library row and a background job's note keep the text they were written with, so every surface that reads a saved
// refusal is tested on these texts. Each was made by the build named beside it (git show <tag>:src/api/usage.ts, with
// the context src/tools/genJobs.ts gave then), or at the commit named, and pasted unedited.

/** Made by markOutOfCredits at 55954916 from a refusal for an account with no free credits. Its marker names the case
 *  `no_grant`, which every later build writes as `out`. */
export const SAVED_NO_GRANT_REFUSAL =
  '[credit_limit:no_grant] This account has no free credits, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user, in these words or close to them: "No free credits are available on this account. You can get more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing", and stop.';

/** v0.18.0, billing off: no marker, and no way to more credits named. */
export const SAVED_V0180_REFUSAL =
  "the credit limit is reached, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user their credits are exhausted and stop.";

/** v0.19.2, billing off: no marker, and the Discord without its address. */
export const SAVED_V0192_REFUSAL =
  "the credit limit is reached, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user their credits are exhausted, tell them they can join the ArtDaddy Discord and raise a request for more credits, and stop.";

/** v0.32.0, paid plans open: a picture refused at the account's credit limit (500 of 500 used), the job's words before
 *  it, and the Plans & credits screen and the pricing webpage as the way to get more. */
export const SAVED_V0320_USED_UP =
  '[credit_limit] no credit left (500 of 500 used), so this was not submitted and nothing was charged. the credit limit is reached, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user, in these words or close to them: "You\'ve reached your credit limit. You can get more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing", and stop.';

/** v0.32.0, paid plans open: a picture refused while the shared AI budget was paused for everyone, the job's words
 *  before it. */
export const SAVED_V0320_PAUSED =
  '[credit_limit] the shared AI budget is paused, so this was not submitted and nothing was charged. ArtDaddy\'s shared AI budget is used up for now, so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user, in these words or close to them: "Free AI is paused for everyone right now. Paid plans keep working: you can get more credits on the Plans & credits screen in ArtDaddy (Get more credits at the bottom right, or Plans & credits in the account menu at the top right). Plans and prices: https://artdaddy.app/pricing", and stop.';

/** v0.32.0, paid plans open: one request that needs 200 credits refused with 40 left. */
export const SAVED_V0320_NOT_ENOUGH =
  'This request needs up to 200 credits; 40 credits remain. The request was not submitted and you were not charged. Do NOT retry the same request. Tell the user, in these words or close to them: "You don\'t have enough credits for this: it needs up to 200 and you have 40 left. You can get more on the Plans & credits screen in ArtDaddy, or see plans and prices at https://artdaddy.app/pricing". Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything; other work that fits the remaining credit is not blocked.';

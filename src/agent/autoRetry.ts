// Auto tries a failed turn again by itself (art-daddy/backlog#899): which failures, how many times and after how long.
// Pure: the failure, the retry it would be and the mode in; the wait before it out, or none.
//
// Auto's retry is the existing Try again (store/chat.ts): the round sent again exactly as it was, with no tool run again,
// and checked by the server like any other request, credits included. So it is sent only for a failure Try again is
// offered for, and never for one the person has to act on or that would only fail the same way: out of credits, an
// update, a sign-in, a refusal of the content, a chat too long for the model, a request the service refused. Every
// server code and status, and every code of the app's own errors, is decided here, and the conformance tests
// (autoRetry.test.ts) fail on a code nobody decided. Ask ("default") never tries again by itself.
import { ArtDaddyError } from "../lib/errors";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { describeTurnFailure, RoundHttpError } from "./failureCopy";

/** The most times Auto tries one failure again in a row: the first try and 3 retries, 4 tries in all. */
export const AUTO_RETRIES = 3;

/** The wait before retry 1, 2 and 3. */
export const AUTO_RETRY_WAITS_MS: readonly number[] = [2_000, 5_000, 10_000];

/** What failed: something the round threw (an HTTP refusal, no answer at all, the app's own typed error), or the AI
 *  service's own answer that the round failed (an "error round"), by its code ("unknown" when it sent none). */
export type RoundFailure =
  { kind: "thrown"; error: unknown } | { kind: "error_round"; code: string };

/** The server's own refusals on the agent's route, by the code it sends (failureCodes.json `agent_round`). */
export const SERVER_CODE_RETRIES: Readonly<Record<string, number>> = {
  // A passing fault: the credit check or the tool list could not be read, or the service failed. Nothing ran.
  metering_unavailable: 3,
  catalog_unavailable: 3,
  internal_error: 3,
  // Busy: the app has already waited it out 3 times inside the try (about 15, 30 and 60 s).
  account_busy: 0,
  server_busy: 0,
  // The same request fails the same way: the chat must be compacted, another model picked, the app updated, or the
  // request made smaller.
  context_too_long: 0,
  missing_paid_request_context: 0,
  model_not_allowed: 0,
  model_requires_paid_plan: 0,
  invalid_request: 0,
  request_too_large: 0,
};

/** Never tried again by Auto: out of credits (part-way through a reply too) or not enough for this request, the shared
 *  budget paused, a sign-in or an update needed. The server's two codes typed elsewhere (failureCodes.json
 *  `typed_elsewhere`) arrive as the app's own errors with these codes. */
export const NEVER_RETRIED: ReadonlySet<string> = new Set([
  CREDIT_LIMIT,
  "credit_limit_reached",
  "credit_request_unaffordable",
  "session_expired",
  "client_update_required",
]);

/** The app's own errors (lib/errors.ts), by their code. A code not listed is not tried again until someone decides it
 *  here: the conformance test reads every error class in the app and fails on a code nobody decided. */
export const APP_CODE_RETRIES: Readonly<Record<string, number>> = {
  // The session could not be renewed for now (our server could not be reached to renew it): it passes.
  session_renewal_unavailable: 3,
  // Our server's 429 that outlasted the waits inside the try (api/http.ts): busy is not tried again.
  rate_limited: 0,
  // Never the failure of a round's request: a tool's failure is its answer to the model (agent/loop.ts), and these belong
  // to the project, the media, the generation orders, billing and the app's other routes. One that ended a turn would be
  // the app's own fault, which fails the same way.
  http: 0,
  project_closing: 0,
  mutation_conflict: 0,
  mutation_aborted: 0,
  op: 0,
  media_offline: 0,
  library_unreadable: 0,
  import_bytes_kept: 0,
  speech_deferred: 0,
  job_record_failed: 0,
  job_record_unreadable: 0,
  order_not_found: 0,
  order_expired: 0,
  order_collected: 0,
  order_wait_suspended: 0,
  order_owner_away: 0,
  order_result_unreadable: 0,
  billing_bad_reply: 0,
};

/** The AI service's own failure of a round (an error round), by its code. A code not listed is not tried again until
 *  someone decides it here. */
export const ERROR_ROUND_RETRIES: Readonly<Record<string, number>> = {
  // The AI service failed or timed out: passing problems. "unknown": it said no code.
  provider_unavailable: 3,
  provider_timeout: 3,
  unknown: 3,
  // The AI service's own rate limit: its sentence asks the person to wait minutes, as the busy answers above.
  provider_busy: 0,
  // A refusal of the content: the person decides (Try again stays).
  content_policy: 0,
  image_rejected: 0,
  // Too long for the model: its card offers Compact and retry.
  context_too_long: 0,
};

/** The same test the person's sentence is chosen by (failureCopy.ts): a connection that could not be made. */
const NO_CONNECTION = /fetch|network|load failed/i;

const own = (table: Readonly<Record<string, number>>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(table, key);

/** An HTTP answer without a code decided above, by its status. */
function statusRetries(status: number): number {
  // The service being updated (404, 405) or a timeout (408): an update finishes, a timeout passes.
  if (status === 404 || status === 405 || status === 408) return 3;
  // 413 and every other refusal fail the same way; a fault of the service (502, 503, 504 and the rest) may pass.
  return status >= 400 && status < 500 ? 0 : 3;
}

function isAbort(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AbortError";
}

/** How many times in a row Auto may try this failure again: 0 when never. */
export function retriesFor(failure: RoundFailure): number {
  if (failure.kind === "error_round")
    return own(ERROR_ROUND_RETRIES, failure.code) ? ERROR_ROUND_RETRIES[failure.code] : 0;
  const error = failure.error;
  // Stop is not a failure; and what Try again is not offered for is never sent again by itself.
  if (isAbort(error) || !describeTurnFailure(error).retryable) return 0;
  if (error instanceof RoundHttpError) {
    // Its code is the server's, or http_<status> when it sent none, which no table lists.
    if (NEVER_RETRIED.has(error.code)) return 0;
    if (own(SERVER_CODE_RETRIES, error.code)) return SERVER_CODE_RETRIES[error.code];
    return statusRetries(error.status);
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "RoundTimeoutError") return 1; // each try may take 10 minutes
  if (name === "StreamStalledError") return 3; // a dropped stream
  if (error instanceof ArtDaddyError) {
    if (NEVER_RETRIED.has(error.code)) return 0;
    return own(APP_CODE_RETRIES, error.code) ? APP_CODE_RETRIES[error.code] : 0;
  }
  if (error instanceof TypeError && NO_CONNECTION.test(error.message)) return 3;
  // "We couldn't tell why": it may be the app's own fault, which fails the same way each time. One retry covers a fluke.
  return 1;
}

/** The wait before Auto's retry `attempt` (1 for the first since the round last answered) of `failure` in `mode`, or
 *  null when it is not sent: not in Auto, not a failure Auto tries again, or its retries are used up. */
export function autoRetryWait(failure: RoundFailure, attempt: number, mode: string): number | null {
  if (mode !== "autopilot" || attempt > Math.min(AUTO_RETRIES, retriesFor(failure))) return null;
  return AUTO_RETRY_WAITS_MS[attempt - 1] ?? null; // a wait only for retry 1, 2 or 3: none for 0, -1 or 1.5
}

// Shared HTTP layer for the client's server calls. Adds a bounded
// retry-with-backoff on 429 (rate limit) for BOTH the model round (/inference)
// and the paid /ai proxy tools. Retry count + backoff ceiling are env-tunable
// (.env / VITE_*). On exhaustion the caller throws RateLimitError, so /inference
// can surface a clean "try again shortly" to the USER and a paid tool can tell
// the model to switch model or ask the user.
import { ArtDaddyError } from "../lib/errors";
import { assertCompatibleClient, fetchCompatibleClient } from "../update/compatibility";

function envInt(v: unknown, dflt: number, lo: number, hi: number): number {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

// Mutable so tests can shrink the waits; production reads the env defaults once.
// Backoff doubles from `baseS` (15s -> 30s -> 60s ...), clamped to `capS`.
export const rateLimitConfig = {
  retries: envInt(import.meta.env.VITE_RATE_LIMIT_RETRIES, 3, 0, 10),
  capS: envInt(import.meta.env.VITE_RATE_LIMIT_BACKOFF_CAP_S, 120, 1, 3600),
  baseS: 15,
  // Pause before re-firing a transient failure. Deliberately short: unlike a 429
  // this is not a "you are over quota, back off" signal.
  transientBackoffS: 1,
};

/** A 429 that persisted past the retry budget. Treated (like CreditLimitError)
 *  as an expected, non-Sentry error carrying a user/model-facing message. */
export class RateLimitError extends ArtDaddyError {
  readonly code = "rate_limited";
  readonly expected = true;
  constructor(
    message = "Rate-limited: the service is busy right now. Wait a moment and try again.",
  ) {
    super(message);
    this.name = "RateLimitError";
  }
}

/** A 401 from a live call. Expected, not a crash: the session is renewed before each request,
 *  so reaching this means the session was revoked or the refresh token is spent — the sign-in
 *  gate is already coming up (notifyAuthFailure), and the user needs a sentence, not an
 *  apology. Untyped, this read as "Something went wrong. Please try again." and was reported
 *  to Sentry as an error on every routine token rotation. */
export class SessionExpiredError extends ArtDaddyError {
  readonly code = "session_expired";
  readonly expected = true;
  constructor(message = "Your session expired. Sign in again and retry.") {
    super(message);
    this.name = "SessionExpiredError";
  }
}

/** The token ran out and the server could not be reached to renew it. Not a sign-out: the stored
 *  session is fine, the request just cannot go yet (UJ-010). */
export class SessionRenewalUnavailableError extends ArtDaddyError {
  readonly code = "session_renewal_unavailable";
  readonly expected = true;
  constructor(
    message = "Couldn't reach ArtDaddy to renew your session. Check your connection and try again.",
  ) {
    super(message);
    this.name = "SessionRenewalUnavailableError";
  }
}

/** Parse a Retry-After header (delta-seconds or an HTTP-date) to milliseconds. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const secs = Number(header.trim());
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(header);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null;
}

/** Exponential backoff (honoring Retry-After) with +0-20% jitter, capped. */
function backoffMs(attempt: number, retryAfter: number | null): number {
  const base = retryAfter ?? rateLimitConfig.baseS * 2 ** attempt * 1000;
  const capped = Math.min(base, rateLimitConfig.capS * 1000);
  return Math.round(capped + capped * 0.2 * Math.random());
}

/** setTimeout as a promise that rejects immediately when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RetryOpts {
  /** Extra attempts for a TRANSIENT failure — a 5xx or a dropped/timed-out
   *  connection. Opt-in, 0 by default: re-firing a non-idempotent paid call
   *  (generation) after an ambiguous timeout can bill the user twice. Only
   *  idempotent reads should set it. */
  transientRetries?: number;
}

/** `fetch` that retries a 429 with bounded exponential backoff (honoring
 *  Retry-After), plus — only when the caller opts in — a transient 5xx/timeout.
 *  Any other response (incl. 401/402/4xx) passes straight through. Aborts
 *  immediately when `signal` fires; a user Stop is never retried. */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  opts: RetryOpts = {},
): Promise<Response> {
  const transientCap = Math.max(0, Math.trunc(opts.transientRetries ?? 0));
  let transient = 0;
  let rateLimited = 0;
  for (;;) {
    assertCompatibleClient();
    let res: Response;
    try {
      res = await fetchCompatibleClient(url, { ...init, signal });
    } catch (e) {
      // Dropped / timed-out connection. A user Stop is an abort, not a transient.
      if (signal?.aborted || transient >= transientCap) throw e;
      transient += 1;
      await sleep(rateLimitConfig.transientBackoffS * 1000, signal);
      continue;
    }
    if (res.status >= 500 && transient < transientCap) {
      transient += 1;
      await res.body?.cancel().catch(() => undefined);
      await sleep(rateLimitConfig.transientBackoffS * 1000, signal);
      continue;
    }
    if (res.status !== 429 || rateLimited >= rateLimitConfig.retries) return res;
    // Free the 429 body before waiting to retry (avoid a dangling stream).
    await res.body?.cancel().catch(() => undefined);
    await sleep(backoffMs(rateLimited, retryAfterMs(res.headers.get("Retry-After"))), signal);
    rateLimited += 1;
  }
}

// The server's own "not now" answers. Both mean it has not started the request and has charged nothing, so asking again
// is free; any other 429 (an upstream rate limit, say) is not waited out here.
const BUSY_ERRORS = new Set(["account_busy", "server_busy"]);

/** What a model round is waiting on before it starts, for the chat to say: the connection is being re-made, or the
 *  server is still finishing the person's previous request. */
export type RoundWait = "reconnecting" | "busy";

/** Whether a 429 is the server's own busy answer, and how long it asked to wait (from the body: the header may not be
 *  readable by every host). Reads a COPY of the body so the caller can still read the original. */
async function busyAnswer(res: Response): Promise<{ delayMs: number | null } | null> {
  try {
    const body = (await res.clone().json()) as {
      detail?: { error?: unknown; retry_after_s?: unknown };
    } | null;
    const detail = body?.detail;
    if (typeof detail?.error !== "string" || !BUSY_ERRORS.has(detail.error)) return null;
    const seconds = Number(detail.retry_after_s);
    return { delayMs: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null };
  } catch {
    return null;
  }
}

/** `fetch` for the streaming chat route: waits out the server's typed busy answers (bounded by the same retry budget and
 *  ceiling as {@link fetchWithRetry}, honouring `Retry-After`) and hands every other answer back at once. A user Stop
 *  ends the wait immediately. Safe to repeat: a busy answer means nothing ran. `onWait` hears "busy" from the first busy
 *  answer until the call settles, whichever way. `onReach` hears true as each attempt goes out and false when the answer
 *  is a 4xx, a refusal that ran nothing. */
export async function fetchRetryingBusy(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  onWait?: (wait: RoundWait | null) => void,
  onReach?: (reached: boolean) => void,
): Promise<Response> {
  let waiting = false;
  try {
    for (let attempt = 0; ; attempt += 1) {
      onReach?.(true);
      const res = await fetchCompatibleClient(url, { ...init, signal });
      if (res.status >= 400 && res.status < 500) onReach?.(false);
      if (res.status !== 429 || attempt >= rateLimitConfig.retries) return res;
      const busy = await busyAnswer(res);
      if (!busy) return res;
      await res.body?.cancel().catch(() => undefined);
      if (!waiting) {
        waiting = true;
        onWait?.("busy");
      }
      await sleep(
        backoffMs(attempt, retryAfterMs(res.headers.get("Retry-After")) ?? busy.delayMs),
        signal,
      );
    }
  } finally {
    if (waiting) onWait?.(null);
  }
}

/** How long a round waits before the one retry of a connection that never answered. */
export const RECONNECT_DELAY_MS = 1000;
/** Answers that come from the network in front of the server (a restart, an overloaded or timed-out upstream), not from
 *  the route: nothing of the round came back. */
const GATEWAY_FAILURES = new Set([502, 503, 504]);

/** `fetch` for a model round: {@link fetchRetryingBusy}, plus ONE more try, 1 s later, when the connection dropped before
 *  the server answered at all (`fetch` rejected) or the answer was a 502, 503 or 504. Both happen before the first byte of
 *  the round's answer, so nothing has been shown to the person; after it, nothing here ever repeats a request. The retry
 *  sends the same request: a round that had in fact started on the server is asked for again, which is the exposure the
 *  owner accepted for not making the person retype. A Stop is never retried. The second answer is handed back whatever
 *  it is. `onWait` hears "reconnecting" from the pause until that answer arrives. `onLost` hears, before that pause, that
 *  the server may have the first try, whatever it answers to the next. */
export async function fetchRound(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  onWait?: (wait: RoundWait | null) => void,
  onReach?: (reached: boolean) => void,
  onLost?: () => void,
): Promise<Response> {
  try {
    const res = await fetchRetryingBusy(url, init, signal, onWait, onReach);
    if (!GATEWAY_FAILURES.has(res.status) || signal?.aborted) return res;
    await res.body?.cancel().catch(() => undefined);
  } catch (e) {
    // `fetch` reports every network failure as a TypeError; an abort is a DOMException, and is not one.
    if (signal?.aborted || !(e instanceof TypeError)) throw e;
  }
  onLost?.();
  onWait?.("reconnecting");
  try {
    await sleep(RECONNECT_DELAY_MS, signal);
    return await fetchRetryingBusy(url, init, signal, onWait, onReach);
  } finally {
    onWait?.(null);
  }
}

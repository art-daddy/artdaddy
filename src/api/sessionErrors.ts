// How a request that carries an account fails for want of a session. In a file of its own because the gate
// (./sessionGate.ts) and `authedFetch` (./auth.ts) throw these, and ./http.ts, where the rest of the app takes them
// from, loads both of those.
import { ArtDaddyError } from "../lib/errors";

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

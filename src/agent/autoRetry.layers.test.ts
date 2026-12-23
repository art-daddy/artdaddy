// Auto's own decision (art-daddy/backlog#899), on its own. Auto sends a failed turn again only when Try again is offered
// for it (failureCopy.ts) and autoRetry.ts says it may. Here Try again is offered for every failure, as if failureCopy
// changed one day: out of credits, a sign-in and an update must still never be sent again by themselves, and an HTTP
// answer without a code is still decided by its status as backlog#899 decided.
import { describe, expect, it, vi } from "vitest";

import { SessionExpiredError } from "../api/http";
import { CreditLimitError } from "../api/usage";
import { ArtDaddyError } from "../lib/errors";
import { ClientUpdateRequiredError } from "../update/updater";
import { retriesFor, type RoundFailure } from "./autoRetry";
import { describeTurnFailure, RoundHttpError } from "./failureCopy";

vi.mock("./failureCopy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./failureCopy")>()),
  describeTurnFailure: () => ({ message: "Try again.", retryable: true }),
}));

/** An error of the app's own with any code. */
class Coded extends ArtDaddyError {
  constructor(readonly code: string) {
    super(`failed: ${code}`);
  }
}

const thrown = (error: unknown): RoundFailure => ({ kind: "thrown", error });
const http = (status: number, code: string | null = null): RoundFailure =>
  thrown(new RoundHttpError(status, code, code ? JSON.stringify({ detail: { error: code } }) : ""));
const outOfCredits = () =>
  new CreditLimitError({ used: 100, limit: 100, remaining: 0, scope: "user" });
const notEnoughForThis = () =>
  new CreditLimitError({ used: 90, limit: 100, remaining: 10, requested: 40, scope: "user" });

/** Written out here, not read from autoRetry.ts: never out of credits, and never what the person must act on. */
const NEVER = [
  "credit_limit",
  "credit_limit_reached",
  "credit_request_unaffordable",
  "session_expired",
  "client_update_required",
];

/** backlog#899's table for an HTTP answer without a code, by its status. */
function decidedForStatus(status: number): number {
  if (status === 404 || status === 405) return 3; // "being updated": an update finishes
  if ([408, 502, 503, 504].includes(status)) return 3; // "restarting or overloaded": it passes
  if (status === 413) return 0; // "too big to send": it fails the same way
  if (status >= 400 && status <= 499) return 0; // "the service refused the request": the same
  return 3; // "the service ran into a problem", as internal_error: every other 5xx, and what is no refusal
}

describe("Auto's own decision, with Try again offered for every failure", () => {
  it("runs with Try again offered for every failure", () => {
    expect(describeTurnFailure(outOfCredits()).retryable).toBe(true);
    expect(describeTurnFailure(new SessionExpiredError()).retryable).toBe(true);
  });

  it("never tries again out of credits, a sign-in or an update, however it arrives", () => {
    for (const code of NEVER) {
      expect(retriesFor(thrown(new Coded(code))), code).toBe(0);
      for (let status = 100; status <= 599; status++)
        expect(retriesFor(http(status, code)), `${code} ${status}`).toBe(0);
    }
    for (const error of [
      outOfCredits(),
      notEnoughForThis(),
      new SessionExpiredError(),
      new ClientUpdateRequiredError(),
    ])
      expect(retriesFor(thrown(error)), error.code).toBe(0);
  });

  it("decides an HTTP answer without a code by its status, as backlog#899 decided", () => {
    for (let status = 100; status <= 599; status++)
      expect(retriesFor(http(status)), `status ${status}`).toBe(decidedForStatus(status));
  });
});

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { RateLimitError, SessionExpiredError, SessionRenewalUnavailableError } from "../api/http";
import { OrderFailedError } from "../api/orders";
import { StreamStalledError } from "../api/sse";
import { CreditLimitError } from "../api/usage";
import { ArtDaddyError } from "../lib/errors";
import { MutationConflictError, ProjectClosingError } from "../project/MutationGate";
import { ClientUpdateRequiredError } from "../update/updater";
import { RoundTimeoutError } from "./api";
import {
  APP_CODE_RETRIES,
  AUTO_RETRIES,
  autoRetryWait,
  ERROR_ROUND_RETRIES,
  NEVER_RETRIED,
  retriesFor,
  SERVER_CODE_RETRIES,
  type RoundFailure,
} from "./autoRetry";
import codes from "./failureCodes.json";
import {
  describeHttpFailure,
  describeTurnFailure,
  ROUND_SERVER_CODES,
  RoundHttpError,
} from "./failureCopy";

/** An error of the app's own with any code. */
class Coded extends ArtDaddyError {
  constructor(readonly code: string) {
    super(`failed: ${code}`);
  }
}

const thrown = (error: unknown): RoundFailure => ({ kind: "thrown", error });
const errorRound = (code: string): RoundFailure => ({ kind: "error_round", code });
const http = (status: number, code: string | null = null): RoundFailure =>
  thrown(new RoundHttpError(status, code, code ? JSON.stringify({ detail: { error: code } }) : ""));
const aborted = (): RoundFailure =>
  thrown(Object.assign(new Error("aborted"), { name: "AbortError" }));
const outOfCredits = () =>
  new CreditLimitError({ used: 100, limit: 100, remaining: 0, scope: "user" });
const notEnoughForThis = () =>
  new CreditLimitError({ used: 90, limit: 100, remaining: 10, requested: 40, scope: "user" });

/** Every wait Auto would take for a failure, from the first retry until it stops: what the person sees happen. */
function waitsFor(failure: RoundFailure, mode = "autopilot"): number[] {
  const waits: number[] = [];
  for (let attempt = 1; attempt <= 10; attempt++) {
    const wait = autoRetryWait(failure, attempt, mode);
    if (wait === null) break;
    waits.push(wait);
  }
  return waits;
}

describe("Auto's retries of a failed turn (art-daddy/backlog#899)", () => {
  it("waits 2, 5 and 10 seconds before the 1st, 2nd and 3rd retry, and sends no 4th", () => {
    expect(waitsFor(errorRound("provider_unavailable"))).toEqual([2_000, 5_000, 10_000]);
    expect(waitsFor(thrown(new TypeError("Failed to fetch")))).toEqual([2_000, 5_000, 10_000]);
    expect(autoRetryWait(errorRound("provider_unavailable"), 4, "autopilot")).toBeNull();
  });

  it("never tries again by itself in Ask", () => {
    expect(waitsFor(errorRound("provider_unavailable"), "default")).toEqual([]);
    expect(waitsFor(thrown(new TypeError("Failed to fetch")), "default")).toEqual([]);
  });

  const cases: Array<[string, RoundFailure, number]> = [
    // The owner's decisions (19 Dec): a refusal of the content is the person's to decide; busy is not tried again; a
    // round that timed out once, as each try may take 10 minutes; a failure nobody could explain once.
    ["a refusal of the content", errorRound("content_policy"), 0],
    ["a picture the AI service could not use", errorRound("image_rejected"), 0],
    ["the AI service's own rate limit", errorRound("provider_busy"), 0],
    ["our server busy with the account's last request", http(429, "account_busy"), 0],
    ["our server busy", http(503, "server_busy"), 0],
    ["our busy answer that outlasted the waits inside the try", thrown(new RateLimitError()), 0],
    ["a round that timed out", thrown(new RoundTimeoutError(600_000)), 1],
    ["a failure nobody could explain", thrown(new Error("boom")), 1],
    ["a thrown value that is not an error", thrown("boom"), 1],
    ["nothing thrown at all", thrown(undefined), 1],
    ["a TypeError that is not a lost connection", thrown(new TypeError("x is not a function")), 1],
    ["an error that only mentions the network", thrown(new Error("network down")), 1],
    // Passing problems: 3.
    ["the AI service failing", errorRound("provider_unavailable"), 3],
    ["the AI service timing out", errorRound("provider_timeout"), 3],
    ["an error round with no code", errorRound("unknown"), 3],
    ["a stream that went quiet", thrown(new StreamStalledError(90_000)), 3],
    ["a lost connection", thrown(new TypeError("Failed to fetch")), 3],
    [
      "a session that could not be renewed for now",
      thrown(new SessionRenewalUnavailableError()),
      3,
    ],
    ["the credit check down", http(503, "metering_unavailable"), 3],
    ["the tool list down", http(503, "catalog_unavailable"), 3],
    ["the service failing", http(500, "internal_error"), 3],
    ["a gateway restarting", http(502), 3],
    ["the streaming route missing", http(404), 3],
    // What the person must act on, or what only fails the same way: never.
    ["out of credits", thrown(outOfCredits()), 0],
    ["not enough credit for this request", thrown(notEnoughForThis()), 0],
    ["a session that expired", thrown(new SessionExpiredError()), 0],
    ["an update needed", thrown(new ClientUpdateRequiredError()), 0],
    ["a chat too long for the model (an error round)", errorRound("context_too_long"), 0],
    ["a chat too long for the model (refused by the server)", http(400, "context_too_long"), 0],
    ["a model that is not allowed", http(400, "model_not_allowed"), 0],
    ["a request too large", http(413), 0],
    ["a refusal without a code", http(400), 0],
    ["a Stop", aborted(), 0],
    // The app's own errors that are never a round's request's: if one ended a turn it would fail the same way.
    ["the project closing under the turn", thrown(new ProjectClosingError()), 0],
    ["a change that lost to another", thrown(new MutationConflictError()), 0],
    ["a generation order that failed", thrown(new OrderFailedError("It failed.")), 0],
  ];
  it.each(cases.map(([what, failure, budget]) => [what, budget, failure] as const))(
    "%s: %i retries",
    (_what, budget, failure) => {
      expect(retriesFor(failure)).toBe(budget);
      expect(waitsFor(failure)).toHaveLength(budget);
    },
  );

  it("decides a server code by the code, not the status it came with", () => {
    expect(retriesFor(http(400, "metering_unavailable"))).toBe(3);
    expect(retriesFor(http(503, "account_busy"))).toBe(0);
    expect(retriesFor(http(500, "client_update_required"))).toBe(0);
  });

  it("never tries again an error round whose code nobody has decided", () => {
    for (const code of ["brand_new_failure", "constructor", "toString", "__proto__", ""])
      expect(retriesFor(errorRound(code))).toBe(0);
  });

  it("never tries again an error of the app's own whose code nobody has decided", () => {
    for (const code of ["brand_new_failure", "constructor", "toString", "__proto__", ""])
      expect(retriesFor(thrown(new Coded(code))), code).toBe(0);
  });

  it("never reads an inherited name as a decision", () => {
    for (const code of ["constructor", "toString", "hasOwnProperty"])
      expect(retriesFor(http(500, code))).toBe(3); // decided by its status, as a code nobody sent before
    expect(retriesFor(http(400, "constructor"))).toBe(0);
  });
});

describe("the table walks every code and status (conformance)", () => {
  it("decides every code the server sends on the agent's route, and no other", () => {
    expect(Object.keys(SERVER_CODE_RETRIES).sort()).toEqual([...codes.agent_round].sort());
  });

  it("tries again by itself only server codes Try again is offered for", () => {
    for (const [code, budget] of Object.entries(SERVER_CODE_RETRIES))
      if (budget > 0) expect(ROUND_SERVER_CODES[code].retryable, code).toBe(true);
  });

  it("leaves to the person only the busy answers and a chat too long, of the codes Try again is offered for", () => {
    const leftToThePerson = Object.entries(SERVER_CODE_RETRIES)
      .filter(([code, budget]) => budget === 0 && ROUND_SERVER_CODES[code].retryable)
      .map(([code]) => code)
      .sort();
    expect(leftToThePerson).toEqual(["account_busy", "context_too_long", "server_busy"]);
  });

  it("tries again exactly the HTTP answers without a code that Try again is offered for", () => {
    for (let status = 100; status <= 599; status++)
      expect(retriesFor(http(status)) > 0, `status ${status}`).toBe(
        describeHttpFailure(status, null).retryable,
      );
  });

  it("never tries again a code typed elsewhere or one the person must act on, however it arrives", () => {
    for (const code of [...codes.typed_elsewhere, ...NEVER_RETRIED]) {
      expect(NEVER_RETRIED.has(code), code).toBe(true);
      expect(retriesFor(thrown(new Coded(code))), code).toBe(0);
      for (let status = 100; status <= 599; status++)
        expect(retriesFor(http(status, code)), `${code} ${status}`).toBe(0);
    }
  });

  it("gives every error round and app code it decides 0, 1 or 3 retries", () => {
    for (const [code, budget] of [
      ...Object.entries(ERROR_ROUND_RETRIES),
      ...Object.entries(APP_CODE_RETRIES),
    ])
      expect([0, 1, AUTO_RETRIES], code).toContain(budget);
  });
});

// Every typed error the app throws (ArtDaddyError, lib/errors.ts), read from the app's source: a new one is not tried
// again by itself until someone decides its code in autoRetry.ts.
describe("every code of the app's own errors is decided (conformance)", () => {
  const sources = import.meta.glob(
    [
      "../**/*.ts",
      "../**/*.tsx",
      "!../**/*.test.ts",
      "!../**/*.test.tsx",
      "!../**/*.e2e.ts",
      "!../test/**",
    ],
    { query: "?raw", import: "default", eager: true },
  ) as Record<string, string>;

  /** The body of the class whose declaration ends at `from`: its first "{" to the "}" that closes it. */
  function bodyAt(text: string, from: number): string {
    const open = text.indexOf("{", from);
    let depth = 0;
    for (let i = open; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}" && --depth === 0) return text.slice(open, i + 1);
    }
    return text.slice(open);
  }

  /** How a class declares its code: a word written in it (`readonly code = "a_word"`), a code set when each error is
   *  made, or none (its parent's). */
  type Code = { word: string } | "set when made" | "inherited";
  /** Every class in the app that extends another: its parent and its code. */
  const classes = new Map<string, { base: string; code: Code }>();
  for (const text of Object.values(sources))
    for (const m of text.matchAll(/\bclass\s+(\w+)(?:\s*<[^{]*?>)?\s+extends\s+(\w+)/g)) {
      const body = bodyAt(text, (m.index ?? 0) + m[0].length);
      const word = /\breadonly\s+code\s*=\s*(["'])([^"'`]*)\1/.exec(body)?.[2];
      const declared = /\breadonly\s+code\b|\bthis\.code\s*=[^=]/.test(body);
      const code: Code = word !== undefined ? { word } : declared ? "set when made" : "inherited";
      classes.set(m[1], { base: m[2], code });
    }

  /** The app's typed errors: every class that extends ArtDaddyError, or one that does. */
  const family = new Set(["ArtDaddyError"]);
  let size = 0;
  while (size !== family.size) {
    size = family.size;
    for (const [name, { base }] of classes) if (family.has(base)) family.add(name);
  }
  family.delete("ArtDaddyError");

  /** An error class's code: its own, or that of the nearest parent that declares one. ArtDaddyError's is abstract, so a
   *  class that reaches it without one has none the scan can read (a getter, say). */
  function codeOf(name: string): Code | "none" {
    const declared = classes.get(name);
    if (name === "ArtDaddyError" || !declared) return "none";
    return declared.code === "inherited" ? codeOf(declared.base) : declared.code;
  }
  /** Each error class whose code is a word written in it, with the word. */
  const words = new Map<string, string>();
  for (const name of family) {
    const code = codeOf(name);
    if (typeof code === "object") words.set(name, code.word);
  }

  it("reads the app's error classes, not nothing", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(100);
    expect(words.get("RateLimitError")).toBe("rate_limited");
    expect(words.get("SessionRenewalUnavailableError")).toBe("session_renewal_unavailable");
    expect(words.get("PendingPlacementError")).toBe("op"); // its parent's, OpError's
    expect(codeOf("RoundHttpError")).toBe("set when made");
  });

  it("decides the code of every error class that writes one", () => {
    const decided = new Set([...NEVER_RETRIED, ...Object.keys(APP_CODE_RETRIES)]);
    const undecided = [...words].filter(([, word]) => !decided.has(word));
    expect(undecided, "decide each code in APP_CODE_RETRIES (autoRetry.ts)").toEqual([]);
  });

  it("lists only codes the app's error classes write, and none it never tries again", () => {
    const written = new Set(words.values());
    for (const code of Object.keys(APP_CODE_RETRIES)) {
      expect(written.has(code), `no error class writes ${code}`).toBe(true);
      expect(NEVER_RETRIED.has(code), code).toBe(false);
    }
  });

  it("knows every error class whose code is set when it is made", () => {
    // RoundHttpError carries the server's code: decided by the server's table, or by its status. CreditLimitError is out
    // of credits or not enough for the request: never tried again. The orders', billing's and transcription's errors
    // (and the transcription's subclasses, whose code is its) carry the codes of their own routes, never a round's: none
    // is listed, so Auto never tries one again.
    const setWhenMade = [...family].filter((name) => classes.get(name)?.code === "set when made");
    expect(setWhenMade.sort()).toEqual([
      "BillingError",
      "CreditLimitError",
      "OrderFailedError",
      "RoundHttpError",
      "TranscriptionFailure",
    ]);
    const unread = [...family].filter((name) => codeOf(name) === "none");
    expect(unread, 'write each code as `readonly code = "a_word"`').toEqual([]);
  });
});

describe("properties", () => {
  const typed = [
    new RateLimitError(),
    new SessionExpiredError(),
    new SessionRenewalUnavailableError(),
    new ClientUpdateRequiredError(),
    outOfCredits(),
    notEnoughForThis(),
    new RoundTimeoutError(600_000),
    new StreamStalledError(90_000),
  ];
  const serverCodes = [...codes.agent_round, ...codes.typed_elsewhere, ...NEVER_RETRIED];
  const anyFailure: fc.Arbitrary<RoundFailure> = fc.oneof(
    fc.oneof(fc.constantFrom(...Object.keys(ERROR_ROUND_RETRIES)), fc.string()).map(errorRound),
    fc
      .tuple(
        fc.integer({ min: 100, max: 599 }),
        fc.option(fc.oneof(fc.constantFrom(...serverCodes), fc.string()), { nil: null }),
      )
      .map(([status, code]) => http(status, code)),
    fc.constantFrom(...typed).map(thrown),
    fc.string().map((m) => thrown(new TypeError(m))),
    fc
      .oneof(fc.constantFrom(...Object.keys(APP_CODE_RETRIES), ...NEVER_RETRIED), fc.string())
      .map((code) => thrown(new Coded(code))),
    fc.anything().map(thrown),
  );
  const anyAttempt = fc.oneof(fc.integer({ min: -3, max: 8 }), fc.double());
  const anyMode = fc.oneof(fc.constantFrom("autopilot", "default"), fc.string());

  it("sends a retry only in Auto, never more than 3 in a row, and each after a longer wait", () => {
    fc.assert(
      fc.property(anyFailure, anyAttempt, anyMode, (failure, attempt, mode) => {
        const wait = autoRetryWait(failure, attempt, mode);
        if (wait === null) return;
        expect(mode).toBe("autopilot");
        expect(Number.isInteger(attempt) && attempt >= 1 && attempt <= AUTO_RETRIES).toBe(true);
        expect(attempt).toBeLessThanOrEqual(retriesFor(failure));
        if (attempt > 1) expect(wait).toBeGreaterThan(autoRetryWait(failure, attempt - 1, mode)!);
      }),
    );
  });

  it("allows a retry for every attempt up to the failure's count, and none after it", () => {
    fc.assert(
      fc.property(anyFailure, (failure) => {
        const budget = retriesFor(failure);
        expect(Number.isInteger(budget) && budget >= 0 && budget <= AUTO_RETRIES).toBe(true);
        for (let attempt = 1; attempt <= AUTO_RETRIES + 1; attempt++)
          expect(autoRetryWait(failure, attempt, "autopilot") !== null).toBe(attempt <= budget);
      }),
    );
  });

  it("never tries again by itself a thrown failure Try again is not offered for", () => {
    fc.assert(
      fc.property(anyFailure, (failure) => {
        if (failure.kind === "thrown" && retriesFor(failure) > 0)
          expect(describeTurnFailure(failure.error).retryable).toBe(true);
      }),
    );
  });
});

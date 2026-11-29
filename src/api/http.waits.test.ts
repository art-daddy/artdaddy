// The waits of the shared HTTP layer that a person feels: how long a retry pauses, which "not now" answers are waited
// out, what the chat hears while it waits, and how far a build setting can move the retry budget. Each test checks when
// the next request leaves (on a fake clock) or what comes back. Where what the module decides when it loads is the
// point, the module is imported afresh inside the test, as the app loads it at start.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchRetryingBusy,
  fetchWithRetry,
  rateLimitConfig,
  SessionExpiredError,
  SessionRenewalUnavailableError,
} from "./http";
import { turnErrorCode } from "../agent/turnError";

const ORIGINAL = { ...rateLimitConfig };
const JSON_TYPE = { "Content-Type": "application/json" };

function answer(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

/** A fetch that replays a script of answers (then repeats the last), recording the fake-clock time of each request. */
function script(...answers: Array<Response | Error>) {
  const at: number[] = [];
  const fn = vi.fn(async () => {
    at.push(Date.now());
    const next = answers[Math.min(at.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    return next.clone();
  });
  vi.stubGlobal("fetch", fn);
  return { fn, at };
}

/** The module as a freshly started app loads it. */
async function fresh() {
  vi.resetModules();
  return import("./http");
}

beforeEach(() => {
  Object.assign(rateLimitConfig, ORIGINAL);
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.assign(rateLimitConfig, ORIGINAL);
});

describe("the pause before a retry", () => {
  it("jitter only ever lengthens a rate-limit wait, and by at most a fifth", async () => {
    const random = vi.spyOn(Math, "random");
    for (const r of [0, 0.5, 0.999]) {
      random.mockReturnValue(r);
      Object.assign(rateLimitConfig, { retries: 1, baseS: 15, capS: 3600 });
      const { at } = script(answer(429), answer(200));
      const pending = fetchWithRetry("/x", {});
      await vi.advanceTimersByTimeAsync(15_000 - 1);
      expect(at, `random ${r}: not before the 15 s wait`).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(3_000 + 1);
      expect(at, `random ${r}: within a fifth more`).toHaveLength(2);
      expect((await pending).status).toBe(200);
    }
  });

  it.each([
    ["an error answer", () => answer(503)],
    ["a dropped connection", () => new TypeError("Failed to fetch")],
  ])("a transient failure (%s) is retried after a pause, not at once", async (_case, first) => {
    const { at } = script(first(), answer(200));
    const pending = fetchWithRetry("/x", {}, undefined, { transientRetries: 1 });
    await vi.advanceTimersByTimeAsync(rateLimitConfig.transientBackoffS * 1000 - 1);
    expect(at).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    expect((await pending).status).toBe(200);
  });
});

describe("which 429s are the service's own busy answer", () => {
  it.each([
    ["an upstream rate limit", { detail: { error: "rate_limited" } }],
    ["a code that is not text", { detail: { error: 42 } }],
    ["a bare detail", { detail: "busy" }],
    ["no detail", {}],
  ])("%s is handed back at once, with no wait announced", async (_case, body) => {
    const { at } = script(answer(429, body, JSON_TYPE), answer(200));
    const onWait = vi.fn();
    const pending = fetchRetryingBusy("/x", {}, undefined, onWait);
    await vi.advanceTimersByTimeAsync(1);
    expect(onWait).not.toHaveBeenCalled();
    expect(at).toHaveLength(1);
    expect((await pending).status).toBe(429);
  });

  it("a busy answer that asks for a negative wait is waited out on the normal schedule", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { at } = script(
      answer(429, { detail: { error: "server_busy", retry_after_s: -5 } }, JSON_TYPE),
      answer(200),
    );
    const pending = fetchRetryingBusy("/x", {});
    await vi.advanceTimersByTimeAsync(rateLimitConfig.baseS * 1000 - 1);
    expect(at).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    expect((await pending).status).toBe(200);
  });

  it("a busy answer that asks for no wait at all is asked again at once", async () => {
    const { at } = script(
      answer(429, { detail: { error: "account_busy", retry_after_s: 0 } }, JSON_TYPE),
      answer(200),
    );
    const pending = fetchRetryingBusy("/x", {});
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    expect((await pending).status).toBe(200);
  });

  it("the chat hears 'busy' once for a whole wait, and the end of it once", async () => {
    const busy = answer(429, { detail: { error: "server_busy", retry_after_s: 1 } }, JSON_TYPE);
    script(busy, busy, answer(200));
    const heard: Array<string | null> = [];
    const pending = fetchRetryingBusy("/x", {}, undefined, (wait) => heard.push(wait));
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).status).toBe(200);
    expect(heard).toEqual(["busy", null]);
  });
});

describe("a freshly started app", () => {
  it.each(["account_busy", "server_busy"])("waits out the service's %s answer", async (error) => {
    const http = await fresh();
    const { at } = script(
      answer(429, { detail: { error, retry_after_s: 1 } }, JSON_TYPE),
      answer(200),
    );
    const pending = http.fetchRetryingBusy("/x", {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(at).toHaveLength(2);
    expect((await pending).status).toBe(200);
  });

  it.each([502, 503, 504])(
    "tries a model round once more after a %i from the gateway",
    async (status) => {
      const http = await fresh();
      const { at } = script(answer(status), answer(200));
      const pending = http.fetchRound("/x", {});
      await vi.advanceTimersByTimeAsync(http.RECONNECT_DELAY_MS);
      expect(at).toHaveLength(2);
      expect((await pending).status).toBe(200);
    },
  );

  it.each([
    ["99", 10],
    ["-5", 0],
    ["4", 4],
  ])("holds a build's retry setting of %s to %i retries", async (setting, retries) => {
    vi.stubEnv("VITE_RATE_LIMIT_RETRIES", setting);
    const http = await fresh();
    http.rateLimitConfig.baseS = 0;
    const { fn } = script(answer(429));
    const pending = http.fetchWithRetry("/x", {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await pending).status).toBe(429);
    expect(fn).toHaveBeenCalledTimes(retries + 1);
  });

  it.each([
    ["99999", 3600],
    ["0", 1],
    ["30", 30],
  ])("holds a build's wait ceiling of %s s to %i s", async (setting, capS) => {
    vi.stubEnv("VITE_RATE_LIMIT_BACKOFF_CAP_S", setting);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const http = await fresh();
    const { at } = script(answer(429, undefined, { "Retry-After": "86400" }), answer(200));
    const pending = http.fetchWithRetry("/x", {});
    await vi.advanceTimersByTimeAsync(capS * 1000 - 1);
    expect(at).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(at).toHaveLength(2);
    expect((await pending).status).toBe(200);
  });
});

it("a turn that ends on a session problem is reported with that problem's own code", () => {
  expect(turnErrorCode(new SessionRenewalUnavailableError())).toBe("session_renewal_unavailable");
  expect(turnErrorCode(new SessionExpiredError())).toBe("session_expired");
  expect(new SessionExpiredError().name).toBe("SessionExpiredError");
});

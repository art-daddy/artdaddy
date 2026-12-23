import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

import serverFixtures from "../billing/fixtures/server.json";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";

// usage.ts keeps a module-level singleton (the mirrored credit balance). Reset
// the module registry before each test so every test sees a fresh, empty store.
type UsageModule = typeof import("./usage");

async function load(): Promise<UsageModule> {
  vi.resetModules();
  return import("./usage");
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getUsage", () => {
  it("starts unmetered and empty", async () => {
    const { getUsage } = await load();
    expect(getUsage()).toEqual({ metered: false, used: 0, limit: 0, remaining: 0, over: false });
  });
});

describe("formatCredits", () => {
  it("never rounds a positive balance to zero for display", async () => {
    const { formatCredits } = await load();
    fc.assert(
      fc.property(
        fc.double({ min: Number.MIN_VALUE, max: 1, noNaN: true, noDefaultInfinity: true }),
        (remaining) => {
          expect(Number(formatCredits(remaining))).toBeGreaterThan(0);
        },
      ),
    );
  });

  // art-daddy/backlog#799, review-225: what is left to spend is never shown as more than it is. Six figures, cut rather
  // than rounded: 1234.567 left reads 1234.56, never 1234.57.
  it("never shows more credit left than there is in a refusal for one request", async () => {
    const { CreditLimitError } = await load();
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 99_999_999 }),
        fc.integer({ min: 1, max: 5_000 }),
        (milli, more) => {
          const remaining = milli / 1000;
          const said = new CreditLimitError({
            scope: "user",
            used: 0,
            limit: remaining,
            remaining,
            requested: remaining + more,
          }).userMessage;
          const shown = Number(/; ([\d.e+-]+) credits? remains?\.$/.exec(said)?.[1]);
          expect(shown, said).toBeLessThanOrEqual(remaining);
          expect(shown, said).toBeGreaterThan(remaining * (1 - 1e-5));
        },
      ),
    );
    expect(
      new CreditLimitError({
        scope: "user",
        used: 65.433,
        limit: 1300,
        remaining: 1234.567,
        requested: 1300,
      }).userMessage,
    ).toBe("This request needs up to 1300 credits; 1234.56 credits remain.");
  });

  // review-225: the balance the server sends is what is left, not a sum made here, so its own digits are cut and never
  // rounded first. 0.9999999999999999 left never reads 1.
  it("cuts the balance as the server sends it, never rounding it up first", async () => {
    const { CreditLimitError, formatCreditsLeft } = await load();
    for (const left of [0.9999999999999999, 1.9999999999999998, 499.99999999999994])
      expect(Number(formatCreditsLeft(left)), String(left)).toBeLessThanOrEqual(left);
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000_000 }), (whole) => {
        const left = whole * (1 - Number.EPSILON);
        expect(Number(formatCreditsLeft(left)), String(left)).toBeLessThan(whole);
      }),
    );
    fc.assert(
      fc.property(
        fc.double({ min: 1e-9, max: 1e15, noNaN: true, noDefaultInfinity: true }),
        (left) => {
          const shown = Number(formatCreditsLeft(left));
          expect(shown, String(left)).toBeLessThanOrEqual(left);
          expect(shown, String(left)).toBeGreaterThan(left * (1 - 1e-5));
        },
      ),
    );
    expect(
      new CreditLimitError({
        scope: "user",
        used: 0,
        limit: 1,
        remaining: 0.9999999999999999,
        requested: 1.003,
      }).userMessage,
    ).toBe("This request needs up to 1.003 credits; 0.999999 credits remain.");
  });

  // Every place that shows what is left to spend (the status bar, the approval, the profile, the plans screen and its paid
  // credits by kind, a refusal) goes through the one formatter that never rounds up: a new one cannot round up again
  // unseen.
  it(
    "shows every balance left to spend without rounding it up",
    async () => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const at = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(at);
          else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(at);
        }
      };
      walk(path.resolve("src"));
      const text = await readAhead(files);
      const rounded = files.flatMap((file) =>
        (
          text(file).match(
            /formatCredits\([^)]*\b(?:remaining|wallet\.(?:plan|topup|operator|spendable))\b[^)]*\)/g,
          ) ?? []
        ).map((call) => `${path.relative(path.resolve("src"), file)}: ${call}`),
      );
      expect(rounded).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );
});

describe("subscribeUsage", () => {
  it("notifies subscribers on a real change and stops after unsubscribe", async () => {
    const { subscribeUsage, markOverLimit, getUsage } = await load();
    const fn = vi.fn();
    const off = subscribeUsage(fn);

    markOverLimit({ used: 5, limit: 10 }); // changes state -> fires
    expect(fn).toHaveBeenCalledTimes(1);
    expect(getUsage().over).toBe(true);

    off();
    markOverLimit({ used: 6, limit: 10 }); // still changes state, but we're off
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not notify when nothing actually changed", async () => {
    const { subscribeUsage, markOverLimit } = await load();
    markOverLimit({ used: 5, limit: 10 });
    const fn = vi.fn();
    subscribeUsage(fn);
    markOverLimit({ used: 5, limit: 10 }); // identical -> no-op, no notify
    expect(fn).not.toHaveBeenCalled();
  });

  it("publishes a changed pause reason even when the credit numbers do not change", async () => {
    const { subscribeUsage, markOverLimit, getUsage, refreshUsage } = await load();
    markOverLimit({ used: 100, limit: 100, scope: "user" });
    const changed = vi.fn();
    const unsubscribe = subscribeUsage(changed);
    markOverLimit({ used: 100, limit: 100, scope: "global" });
    expect(getUsage()).toMatchObject({ remaining: 0, over: true, globalPaused: true });
    expect(changed).toHaveBeenCalledTimes(1);
    // A refusal for the account's own credits says nothing of the shared window, so the pause stands (#289)...
    markOverLimit({ used: 100, limit: 100, scope: "user" });
    expect(getUsage()).toMatchObject({ over: true, globalPaused: true });
    expect(changed).toHaveBeenCalledTimes(1);
    // ...until a reading says the window is open.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 100,
          limit: 100,
          remaining: 0,
          over: true,
          pause_scope: "user",
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toMatchObject({ remaining: 0, over: true });
    expect(getUsage().globalPaused).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe("markOverLimit", () => {
  it.each([
    { used: 3, limit: 100, remaining: 97 },
    { used: 110, limit: 100, remaining: 0 },
  ])(
    "preserves the actual account headroom on an immediate global refusal: %j",
    async (balance) => {
      const { markOverLimit, getUsage } = await load();
      markOverLimit({ used: balance.used, limit: balance.limit, scope: "global" });
      expect(getUsage()).toEqual({ metered: true, ...balance, over: true, globalPaused: true });
    },
  );

  it("keeps remaining credit when only this request's reservation is unaffordable", async () => {
    const { markOverLimit, getUsage } = await load();
    markOverLimit({ used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" });
    expect(getUsage()).toEqual({ metered: true, used: 99, limit: 100, remaining: 1, over: false });
  });

  it("does not turn the global pause into an affordable account refusal", async () => {
    const { markOverLimit, getUsage } = await load();
    markOverLimit({ used: 12, limit: 100, remaining: 88, requested: 90, scope: "global" });
    expect(getUsage().over).toBe(true);
  });

  it.each([
    { used: 100, limit: 100, remaining: 0, requested: 3, scope: "user" },
    { used: 99, limit: 100, remaining: 0, requested: 3, scope: "user" },
    { used: 99, limit: 100, remaining: -1, requested: 3, scope: "user" },
    { used: 99, limit: 100, requested: 3, scope: "user" },
    { used: 99, limit: 100, remaining: 1, requested: 3 },
    { used: 99, limit: 100, remaining: 1, requested: 3, scope: "unknown" },
    { used: 99, limit: 100, remaining: 2, requested: 3, scope: "user" },
    { used: 99, limit: 100, remaining: 1, requested: 1, scope: "user" },
    { used: 99, limit: 100, remaining: 1, requested: Infinity, scope: "user" },
    { used: 99, limit: 100, remaining: "1", requested: 3, scope: "user" },
    { used: -1, limit: 100, remaining: 1, requested: 3, scope: "user" },
    { used: 99, limit: NaN, remaining: 1, requested: 3, scope: "user" },
  ])("keeps ambiguous or exhausted refusals blocking: %j", async (detail) => {
    const { markOverLimit, getUsage, CreditLimitError } = await load();
    const { isOutOfCredits, CREDIT_LIMIT } = await import("../lib/outOfCredits");
    markOverLimit(detail);
    expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
    const error = new CreditLimitError(detail);
    expect(error.code).toBe(CREDIT_LIMIT);
    expect(isOutOfCredits(error.message)).toBe(true);
  });

  it("preserves valid headroom across fractional balances and reservation sizes", async () => {
    const { markOverLimit, getUsage, CreditLimitError } = await load();
    const { isOutOfCredits } = await import("../lib/outOfCredits");
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (usedUnits, remainingUnits, excessUnits) => {
          const used = usedUnits / 1000;
          const limit = (usedUnits + remainingUnits) / 1000;
          const remaining = limit - used;
          const requested = remaining + excessUnits / 1000;
          const detail = { used, limit, remaining, requested, scope: "user" };
          markOverLimit(detail);
          expect(getUsage()).toEqual({ metered: true, used, limit, remaining, over: false });
          const error = new CreditLimitError(detail);
          expect(isOutOfCredits(error.message)).toBe(false);
          expect(error.userMessage).not.toMatch(/(?:^|\s)0 credits remain/);
        },
      ),
    );
  });

  // The server keeps exact decimal balances and sends its own `remaining`, while `limit - used` here can fall one
  // floating-point step below it: a 500-credit grant plus 0.4 credits bought, 0.6 used, leaves 499.8, but 500.4 - 0.6 is
  // 499.79999999999995. A request that needs more than is left is still that, never the credits used up
  // (art-daddy/backlog#799).
  it("tells a request that needs more than is left from credits used up, at every decimal balance", async () => {
    const { markOverLimit, getUsage, CreditLimitError } = await load();
    const { isOutOfCredits } = await import("../lib/outOfCredits");
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (usedK, freeK, paidK, excessK) => {
          fc.pre(freeK + paidK > usedK);
          // Thousandths of a credit, as the server's JSON carries them.
          const used = usedK / 1000;
          const limit = (freeK + paidK) / 1000;
          const remaining = (freeK + paidK - usedK) / 1000;
          const requested = (freeK + paidK - usedK + excessK) / 1000;
          const detail = { used, limit, remaining, requested, scope: "user" };
          markOverLimit(detail);
          expect(getUsage()).toMatchObject({ over: false, remaining });
          const error = new CreditLimitError(detail);
          expect(error.code).toBe("credit_request_unaffordable");
          expect(isOutOfCredits(error.message)).toBe(false);
        },
      ),
      { examples: [[600, 500_000, 400, 1_000]] },
    );
  });

  // The other direction: a refusal whose `remaining` is more than its own balance leaves, by a thousandth or more, is
  // still ambiguous, and blocks.
  it("still blocks a refusal that claims more left than its balance leaves", async () => {
    const { markOverLimit, getUsage, CreditLimitError } = await load();
    const { isOutOfCredits, CREDIT_LIMIT } = await import("../lib/outOfCredits");
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (usedK, limitK, extraK, excessK) => {
          fc.pre(limitK >= usedK);
          const used = usedK / 1000;
          const limit = limitK / 1000;
          const remaining = (limitK - usedK + extraK) / 1000;
          const requested = (limitK - usedK + extraK + excessK) / 1000;
          const detail = { used, limit, remaining, requested, scope: "user" };
          markOverLimit(detail);
          expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
          const error = new CreditLimitError(detail);
          expect(error.code).toBe(CREDIT_LIMIT);
          expect(isOutOfCredits(error.message)).toBe(true);
        },
      ),
    );
  });

  // review-225 (art-daddy/backlog#799): only floating-point rounding is forgiven, at any balance. A refusal that claims a
  // millionth of a credit more than its balance leaves is still ambiguous at ten million credits, and blocks.
  it("forgives rounding only: a millionth of a credit more than the balance leaves still blocks", async () => {
    const { markOverLimit, getUsage, CreditLimitError } = await load();
    const { isOutOfCredits, CREDIT_LIMIT } = await import("../lib/outOfCredits");
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 0, max: 999 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 1e-6, max: 1e-3, noNaN: true }),
        (whole, thousandths, share, extra) => {
          const limit = whole + thousandths / 1000;
          const used = Math.round(limit * share * 1000) / 1000;
          const remaining = limit - used + extra;
          const detail = { used, limit, remaining, requested: remaining + 1, scope: "user" };
          markOverLimit(detail);
          expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
          const error = new CreditLimitError(detail);
          expect(error.code).toBe(CREDIT_LIMIT);
          expect(isOutOfCredits(error.message)).toBe(true);
        },
      ),
      { examples: [[5_000_000, 0, 0.5, 1e-4]] },
    );
  });

  it("clears a prior exhausted mirror and can still be cleared on sign-out", async () => {
    const { markOverLimit, clearUsage, getUsage } = await load();
    markOverLimit({ used: 100, limit: 100 });
    markOverLimit({ used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" });
    expect(getUsage()).toMatchObject({ over: false, remaining: 1 });
    clearUsage();
    expect(getUsage()).toEqual({ metered: false, used: 0, limit: 0, remaining: 0, over: false });
  });

  it("applies the detail's used/limit and flags over", async () => {
    const { markOverLimit, getUsage } = await load();
    markOverLimit({ used: 7, limit: 12 });
    expect(getUsage()).toEqual({ metered: true, used: 7, limit: 12, remaining: 0, over: true });
  });

  it("falls back to the current used/limit when the detail isn't an object", async () => {
    const { markOverLimit, getUsage } = await load();
    markOverLimit("boom");
    expect(getUsage()).toEqual({ metered: true, used: 0, limit: 0, remaining: 0, over: true });
  });
});

it("does not exhaust a fresh account when its first request is too expensive", async () => {
  const { markOverLimit, getUsage, CreditLimitError } = await load();
  const detail = { used: 0, limit: 1, remaining: 1, requested: 3, scope: "user" };
  markOverLimit(detail);
  expect(getUsage()).toEqual({ metered: true, used: 0, limit: 1, remaining: 1, over: false });
  expect(new CreditLimitError(detail).code).toBe("credit_request_unaffordable");
});

describe("refreshUsage", () => {
  it("replaces a known global pause with a reported user-only exhaustion", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 3, limit: 100, scope: "global" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 100,
          limit: 100,
          remaining: 0,
          over: true,
          pause_scope: "user",
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 100, limit: 100, remaining: 0, over: true });
  });

  it("does not invent a global scope for an unclassified pause", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          over: true,
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 3, limit: 100, remaining: 97, over: true });
  });

  it("does not invent a shared pause from a scope label without an over status", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          pause_scope: "global",
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 3, limit: 100, remaining: 97, over: false });
  });

  it("ignores a balance-shaped body on an unavailable HTTP response", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 3, limit: 100, scope: "global" });
    const before = getUsage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            metered: true,
            used: 0,
            limit: 100,
            remaining: 100,
            over: false,
            pause_scope: null,
          },
          503,
        ),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual(before);
  });

  it("keeps a reported shared-budget pause without erasing remaining account credit", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          over: true,
          pause_scope: "global",
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toMatchObject({ used: 3, remaining: 97, over: true, globalPaused: true });
  });

  it("does not clear a known shared pause using a legacy balance-only reply", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 3, limit: 100, scope: "global" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ metered: true, used: 3, limit: 100, remaining: 97 })),
    );
    await refreshUsage();
    expect(getUsage()).toMatchObject({ remaining: 97, over: true, globalPaused: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          over: false,
          pause_scope: null,
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 3, limit: 100, remaining: 97, over: false });
  });

  it("does not clear a known global pause from incomplete user-scope metadata", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 3, limit: 100, scope: "global" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          pause_scope: "user",
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({
      metered: true,
      used: 3,
      limit: 100,
      remaining: 97,
      over: true,
      globalPaused: true,
    });
  });

  it("retains a known shared pause when a legacy reply confirms only that work is blocked", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 3, limit: 100, scope: "global" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          metered: true,
          used: 3,
          limit: 100,
          remaining: 97,
          over: true,
        }),
      ),
    );
    await refreshUsage();
    expect(getUsage()).toMatchObject({ remaining: 97, over: true, globalPaused: true });
  });

  async function pendingRefresh(usage: UsageModule, balance: Record<string, unknown>) {
    let release!: () => void;
    let parsing!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const started = new Promise<void>((resolve) => (parsing = resolve));
    const response = jsonResponse(balance);
    vi.spyOn(response, "json").mockImplementation(async () => {
      parsing();
      await gate;
      return balance;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );
    const request = usage.refreshUsage();
    await started;
    return { request, release };
  }

  it.each(["sign-out", "credit-refusal"])(
    "a refresh after %s cannot make an older pending reply current again",
    async (transition) => {
      const usage = await load();
      const pending = await pendingRefresh(usage, {
        metered: true,
        used: 95,
        limit: 100,
        remaining: 5,
      });
      if (transition === "sign-out") usage.clearUsage();
      else usage.markOverLimit({ used: 100, limit: 100, scope: "user" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            metered: true,
            used: 7,
            limit: 20,
            remaining: 13,
            over: false,
            pause_scope: null,
          }),
        ),
      );
      await usage.refreshUsage();
      pending.release();
      await pending.request;
      expect(usage.getUsage()).toEqual({
        metered: true,
        used: 7,
        limit: 20,
        remaining: 13,
        over: false,
      });
    },
  );

  it("does not restore the old account's balance after sign-out", async () => {
    const usage = await load();
    const pending = await pendingRefresh(usage, {
      metered: true,
      used: 95,
      limit: 100,
      remaining: 5,
    });
    usage.clearUsage();
    pending.release();
    await pending.request;
    expect(usage.getUsage()).toEqual({
      metered: false,
      used: 0,
      limit: 0,
      remaining: 0,
      over: false,
    });
  });

  it("keeps the newer balance when an older response finishes last", async () => {
    const usage = await load();
    const pending = await pendingRefresh(usage, {
      metered: true,
      used: 95,
      limit: 100,
      remaining: 5,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ metered: true, used: 98, limit: 100, remaining: 2 })),
    );
    await usage.refreshUsage();
    pending.release();
    await pending.request;
    expect(usage.getUsage()).toEqual({
      metered: true,
      used: 98,
      limit: 100,
      remaining: 2,
      over: false,
    });
  });

  it("does not undo a newer credit refusal with an older response", async () => {
    const usage = await load();
    const pending = await pendingRefresh(usage, {
      metered: true,
      used: 95,
      limit: 100,
      remaining: 5,
    });
    usage.markOverLimit({ used: 100, limit: 100, remaining: 0, scope: "user" });
    pending.release();
    await pending.request;
    expect(usage.getUsage()).toEqual({
      metered: true,
      used: 100,
      limit: 100,
      remaining: 0,
      over: true,
    });
  });

  it("reflects a metered balance and hits GET /usage", async () => {
    const { refreshUsage, getUsage } = await load();
    const f = vi.fn(async () => jsonResponse({ metered: true, used: 3, limit: 10, remaining: 7 }));
    vi.stubGlobal("fetch", f);

    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 3, limit: 10, remaining: 7, over: false });
    expect(String((f.mock.calls[0] as unknown[])[0])).toContain("/usage");
  });

  it("marks over when a metered balance has no remaining", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ metered: true, used: 10, limit: 10, remaining: 0 })),
    );
    await refreshUsage();
    expect(getUsage().over).toBe(true);
  });

  it("defaults missing numeric fields to zero (and stays under limit)", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ metered: true })),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 0, limit: 0, remaining: 0, over: false });
  });

  it("clears the over flag when the server reports unmetered", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 5, limit: 5 }); // over = true first
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ metered: false })),
    );
    await refreshUsage();
    expect(getUsage()).toMatchObject({ metered: false, over: false });
  });

  it("ignores a non-ok response", async () => {
    const { refreshUsage, getUsage } = await load();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 500 })),
    );
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: false, used: 0, limit: 0, remaining: 0, over: false });
  });

  it("swallows network errors and keeps the last known balance", async () => {
    const { refreshUsage, markOverLimit, getUsage } = await load();
    markOverLimit({ used: 2, limit: 10 });
    const before = getUsage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    await refreshUsage();
    expect(getUsage()).toEqual(before);
  });
});

// art-daddy/backlog#1020: the server numbers each verdict on an account's credits (`balance_seq`, on a /usage reading and on
// a refusal for credits) in the order it makes them, so of two verdicts for one account the larger number is the newer,
// whatever order they reach the app in.
describe("the server's number on its verdicts (art-daddy/backlog#1020)", () => {
  /** What a verdict made while the account had used `used` of 100 shows: a reading and a refusal made then show the same. */
  const balanceAt = (used: number) => ({
    metered: true,
    used,
    limit: 100,
    remaining: 100 - used,
    over: used === 100,
  });

  /** A /usage request the server answers when the test says: its reply is made when the test makes it and read when it
   *  lands. */
  interface Asked {
    make: (body: Record<string, unknown>) => void;
    land: () => Promise<void>;
  }

  /** A server for `usage` where each /usage request takes the reply `ask` armed for it; anything else is answered with
   *  nothing. */
  function gatedServer(usage: UsageModule): () => Promise<Asked> {
    const armed: { gate: Promise<void>; body: () => unknown; arrived: () => void }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const usagePath = input.split("?")[0].endsWith("/usage");
        const next = usagePath ? armed.shift() : undefined;
        if (!next) return new Response(null, { status: usagePath ? 503 : 204 });
        const response = jsonResponse({});
        Object.defineProperty(response, "json", {
          value: async () => {
            await next.gate;
            return next.body();
          },
        });
        next.arrived();
        return response;
      }),
    );
    return async () => {
      let open!: () => void;
      let arrived!: () => void;
      let body: unknown = null;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      armed.push({ gate, body: () => body, arrived });
      const request = usage.refreshUsage();
      await reached;
      return {
        make: (made: Record<string, unknown>) => {
          body = made;
        },
        land: async () => {
          open();
          await request;
        },
      };
    };
  }

  it(
    "shows the verdict the server numbered highest, whatever order readings and refusals reach the app in",
    async () => {
      const usage = await load();
      const { identityEpoch } = await import("./identity");
      const ask = gatedServer(usage);
      const time = fc.integer({ min: 0, max: 99 });
      const inOrder = <T extends number[]>(times: T): T => [...times].sort((x, y) => x - y) as T;
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            start: fc.integer({ min: 0, max: 40 }),
            used: fc.integer({ min: 0, max: 100 }),
            readings: fc.array(fc.tuple(time, time, time).map(inOrder), {
              minLength: 1,
              maxLength: 4,
            }),
            refusals: fc.array(
              fc.record({ at: fc.tuple(time, time).map(inOrder), live: fc.boolean() }),
              { maxLength: 3 },
            ),
            writes: fc.array(fc.record({ at: time, used: fc.integer({ min: 0, max: 100 }) }), {
              maxLength: 4,
            }),
          }),
          async (script) => {
            usage.clearUsage();
            // The account's row on the server: every write raises its number.
            const row = { seq: script.start, used: script.used };
            const reading = () => ({ ...balanceAt(row.used), balance_seq: row.seq });
            const refusal = () =>
              row.used === 100
                ? { scope: "user", used: 100, limit: 100, balance_seq: row.seq }
                : {
                    scope: "user",
                    used: row.used,
                    limit: 100,
                    requested: 101 - row.used,
                    remaining: 100 - row.used,
                    balance_seq: row.seq,
                  };
            const first = await ask();
            first.make(reading());
            await first.land();
            let newest = { ...row };
            const heard = (made: { seq: number; used: number }) => {
              if (made.seq > newest.seq) newest = made;
              expect(usage.getUsage()).toMatchObject(balanceAt(newest.used));
            };
            // Each reading is sent, made and lands in that order; each refusal is made, then heard: live (for a call the app
            // is waiting on) or late (for an order it took over). Writes happen on the server in between.
            const events: { at: number; phase: number; run: () => unknown }[] = [];
            for (const [sendAt, makeAt, landAt] of script.readings) {
              let asked: Asked | null = null;
              let made = { ...row };
              events.push({
                at: sendAt,
                phase: 0,
                run: async () => {
                  asked = await ask();
                },
              });
              events.push({
                at: makeAt,
                phase: 1,
                run: () => {
                  made = { ...row };
                  asked!.make(reading());
                },
              });
              events.push({
                at: landAt,
                phase: 2,
                run: async () => {
                  await asked!.land();
                  heard(made);
                },
              });
            }
            for (const { at, live } of script.refusals) {
              let made = { ...row };
              let detail: unknown = null;
              events.push({
                at: at[0],
                phase: 1,
                run: () => {
                  made = { ...row };
                  detail = refusal();
                },
              });
              events.push({
                at: at[1],
                phase: 2,
                run: () => {
                  if (live) usage.markOverLimit(detail);
                  else usage.markIfNewer(detail, identityEpoch());
                  heard(made);
                },
              });
            }
            for (const write of script.writes)
              events.push({
                at: write.at,
                phase: 1,
                run: () => {
                  row.seq += 1;
                  row.used = write.used;
                },
              });
            events.sort((x, y) => x.at - y.at || x.phase - y.phase);
            for (const event of events) await event.run();
          },
        ),
        { numRuns: 100 },
      );
    },
    HANG_TIMEOUT_MS,
  );

  it.each([
    ["text", "99"],
    ["a fraction", 1.5],
    ["below zero", -1],
    ["not a number", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
    ["past the whole numbers a double holds exactly", 2 ** 53],
    ["null", null],
    ["true", true],
  ])("a number that is %s counts as none", async (_, value) => {
    const usage = await load();
    const { identityEpoch } = await import("./identity");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ...balanceAt(40), balance_seq: 50 })),
    );
    await usage.refreshUsage();
    const refusal = { scope: "user", used: 100, limit: 100, balance_seq: value };
    // Heard late, it cannot be placed against the balance shown, so it writes nothing...
    usage.markIfNewer(refusal, identityEpoch());
    expect(usage.getUsage()).toMatchObject(balanceAt(40));
    // ...and heard for a call the app is waiting on, it is written, as a refusal with no number always was.
    usage.markOverLimit(refusal);
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
  });

  it("a refusal numbered below the balance shown writes nothing; a reading asked for after is read whatever its number", async () => {
    const usage = await load();
    const { identityEpoch } = await import("./identity");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ...balanceAt(40), balance_seq: 50 })),
    );
    await usage.refreshUsage();
    usage.markOverLimit({ scope: "user", used: 100, limit: 100, balance_seq: 49 });
    expect(usage.getUsage()).toMatchObject(balanceAt(40));
    // A server that numbers lower than before (its account restored from a copy) is still read when the app asks again.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ...balanceAt(70), balance_seq: 3 })),
    );
    await usage.refreshUsage();
    expect(usage.getUsage()).toMatchObject(balanceAt(70));
    // Its number is the one the next verdict is placed against: a refusal numbered after it is written, even heard late.
    usage.markIfNewer({ scope: "user", used: 100, limit: 100, balance_seq: 4 }, identityEpoch());
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
  });

  it("a reading asked before a change of identity with no sign-out between is read as before: only when nothing came after it, its number set aside", async () => {
    const usage = await load();
    const identity = await import("./identity");
    const ask = gatedServer(usage);
    const first = await ask();
    first.make({ ...balanceAt(40), balance_seq: 50 });
    await first.land();
    const pending = await ask();
    pending.make({ ...balanceAt(90), balance_seq: 51 });
    // The app now acts for another account or server, with no sign-out in between, and asks nothing more.
    identity.identityChanged();
    await pending.land();
    expect(usage.getUsage()).toMatchObject(balanceAt(90));
    // Its number numbers the other identity's row: a refusal for the identity of now is not held to it.
    usage.markOverLimit({ scope: "user", used: 100, limit: 100, balance_seq: 3 });
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
    // One that lands after the app asked again writes nothing, whatever its number; the reading asked after it is read.
    const stale = await ask();
    stale.make({ ...balanceAt(20), balance_seq: 99 });
    identity.identityChanged();
    const fresh = await ask();
    fresh.make({ ...balanceAt(60), balance_seq: 4 });
    await stale.land();
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
    await fresh.land();
    expect(usage.getUsage()).toMatchObject(balanceAt(60));
  });

  it("a verdict for the identity the app acted for before writes nothing, whatever its number", async () => {
    const usage = await load();
    const identity = await import("./identity");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ...balanceAt(40), balance_seq: 50 })),
    );
    await usage.refreshUsage();
    const before = identity.identityEpoch();
    identity.identityChanged();
    usage.markIfNewer({ scope: "user", used: 100, limit: 100, balance_seq: 90 }, before);
    usage.markOverLimit({ scope: "user", used: 100, limit: 100, balance_seq: 90 }, before);
    expect(usage.getUsage()).toMatchObject(balanceAt(40));
    // The identity the app acts for now is not held to the number of the one before.
    usage.markOverLimit({ scope: "user", used: 100, limit: 100, balance_seq: 3 });
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
  });

  it.each(["a sign-out", "a reading for an account that is not metered"])(
    "after %s no verdict is held to the number before",
    async (what) => {
      const usage = await load();
      const { identityEpoch } = await import("./identity");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ ...balanceAt(40), balance_seq: 50 })),
      );
      await usage.refreshUsage();
      if (what === "a sign-out") usage.clearUsage();
      else {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => jsonResponse({ metered: false })),
        );
        await usage.refreshUsage();
      }
      // With no numbered verdict shown, a refusal heard late cannot be placed, so it writes nothing.
      usage.markIfNewer({ scope: "user", used: 100, limit: 100, balance_seq: 51 }, identityEpoch());
      expect(usage.getUsage()).toMatchObject({ metered: false, over: false });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ ...balanceAt(10), balance_seq: 2 })),
      );
      await usage.refreshUsage();
      expect(usage.getUsage()).toMatchObject(balanceAt(10));
      usage.markIfNewer({ scope: "user", used: 100, limit: 100, balance_seq: 1 }, identityEpoch());
      expect(usage.getUsage()).toMatchObject(balanceAt(10));
      usage.markIfNewer({ scope: "user", used: 100, limit: 100, balance_seq: 3 }, identityEpoch());
      expect(usage.getUsage()).toMatchObject(balanceAt(100));
    },
  );

  it("a refusal with no number is written as it always was, and a reading sent before it is not placed over it", async () => {
    const usage = await load();
    const ask = gatedServer(usage);
    const first = await ask();
    first.make({ ...balanceAt(40), balance_seq: 50 });
    await first.land();
    const pending = await ask();
    pending.make({ ...balanceAt(45), balance_seq: 60 });
    // An older server's refusal: nothing to place it by.
    usage.markOverLimit({ scope: "user", used: 100, limit: 100 });
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
    await pending.land();
    expect(usage.getUsage()).toMatchObject(balanceAt(100));
  });
});

describe("CreditLimitError", () => {
  it("describes an unaffordable request without saying all paid work is blocked", async () => {
    const { CreditLimitError } = await load();
    const { isOutOfCredits } = await import("../lib/outOfCredits");
    const { isExpected } = await import("../lib/errors");
    const err = new CreditLimitError({
      used: 99,
      limit: 100,
      remaining: 1,
      requested: 3,
      scope: "user",
    });
    expect(err.userMessage).toMatch(/3.*credits.*1.*remain/i);
    expect(err.code).toBe("credit_request_unaffordable");
    expect(isOutOfCredits(err.message)).toBe(false);
    expect(err.message).not.toMatch(/no paid call can succeed|they are out of credits/i);
    expect(err.message).toMatch(/not submitted|not charged/i);
    expect(err.message).toMatch(/ask.*user|user.*approv/i);
    expect(err.message).toMatch(/other work.*not blocked/i);
    expect(err.message.startsWith("This request needs up to ")).toBe(true);
    expect(isExpected(err)).toBe(true);
  });

  it.each([null, { used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" }])(
    "preserves caller context rather than hiding what was refused: %j",
    async (detail) => {
      const { CreditLimitError } = await load();
      const error = new CreditLimitError(detail, "The requested image was not submitted");
      expect(error.message).toContain("The requested image was not submitted");
    },
  );

  it("does not display a positive sub-cent remainder as zero", async () => {
    const { CreditLimitError } = await load();
    const err = new CreditLimitError({
      used: 99.999,
      limit: 100,
      remaining: 100 - 99.999,
      requested: 3,
      scope: "user",
    });
    expect(err.userMessage).toContain("0.001 credits remain");
    expect(err.code).toBe("credit_request_unaffordable");
  });

  it("uses singular credit for a one-credit remainder", async () => {
    const { CreditLimitError } = await load();
    const error = new CreditLimitError({
      used: 99,
      limit: 100,
      remaining: 1,
      requested: 3,
      scope: "user",
    });
    expect(error.userMessage).toContain("1 credit remains");
  });

  it("uses singular credit for a one-credit request", async () => {
    const { CreditLimitError } = await load();
    const error = new CreditLimitError({
      used: 99.5,
      limit: 100,
      remaining: 0.5,
      requested: 1,
      scope: "user",
    });
    expect(error.userMessage).toContain("needs up to 1 credit;");
  });

  it("does not make an unaffordable request appear to fit after display rounding", async () => {
    const { CreditLimitError } = await load();
    const error = new CreditLimitError({
      used: 0.0000002,
      limit: 1,
      remaining: 0.9999998,
      requested: 1,
      scope: "user",
    });
    // What is left is cut to six figures, as everywhere it is shown (formatCreditsLeft), never rounded up to the request.
    expect(error.userMessage).toContain("0.999999 credits remain");
    expect(error.userMessage).not.toContain("1 credit remains");
  });

  it("is an Error that carries the detail", async () => {
    const { CreditLimitError } = await load();
    const err = new CreditLimitError({ used: 1 });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("CreditLimitError");
    expect(err.detail).toEqual({ used: 1 });
  });

  it("separates what the MODEL is told from what the user is shown", async () => {
    const { CreditLimitError } = await load();
    const err = new CreditLimitError(null);
    // `message` becomes the tool result. It has to stop the model, or it moves on to the next
    // paid tool, which cannot succeed either.
    expect(err.message).toMatch(/do not retry/i);
    expect(err.message).toMatch(/credit/i);
    // `userMessage` is a sentence for a person, not an instruction aimed at a model.
    expect(err.userMessage).toMatch(/out of credits/i);
    expect(err.userMessage).not.toMatch(/do not retry/i);
  });

  // Free credits are one-time. "It resets at the start of your next window" sent people to wait
  // for a refill that will never come.
  it("never promises the credits come back on their own", async () => {
    const { CreditLimitError } = await load();
    for (const err of [new CreditLimitError(null), new CreditLimitError({ scope: "global" })]) {
      expect(err.userMessage).not.toMatch(/reset|renew|refill|next window|period/i);
      expect(err.message).not.toMatch(/reset|renew|refill|next window/i);
    }
  });

  // Over MCP this text is the only thing a person ever sees; a button exists only in our chat.
  it("names the Discord invite in the text an external agent receives, once the server said billing is off", async () => {
    const { CreditLimitError, refreshUsage } = await load();
    const { DISCORD_URL } = await import("../lib/community");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ metered: true, used: 5, limit: 5, remaining: 0, over: true }),
      ),
    );
    await refreshUsage();
    expect(new CreditLimitError(null).message).toContain(DISCORD_URL);
    expect(new CreditLimitError({ scope: "global" }).message).toContain(DISCORD_URL);
  });

  // art-daddy/backlog#848: a refusal can be heard before the first /usage reply (an order taken over as the app starts, a
  // /usage that failed). Paid plans may be open then, and the Discord is never the way while they are: the words name no
  // way to more credits at all and forbid any other, which is true either way. The marker is the bare one billing off
  // writes, so every surface reads it as out of credits.
  it("names no way to more credits, and forbids any, while the server has not said whether paid plans are open", async () => {
    const usage = await load();
    const { DISCORD_URL } = await import("../lib/community");
    const { isOutOfCredits, NO_OTHER_WAY } = await import("../lib/outOfCredits");
    const reservation = { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" };
    const check = (why: string) => {
      for (const detail of [null, { scope: "global" }, reservation]) {
        const told = new usage.CreditLimitError(detail).message;
        const where = `${why}: ${JSON.stringify(detail)}`;
        expect(told, where).not.toContain(DISCORD_URL);
        expect(told, where).not.toContain(PLANS_SCREEN);
        expect(told.split(NO_OTHER_WAY).length - 1, where).toBe(1);
        if (detail !== reservation) expect(isOutOfCredits(told), where).toBe(true);
      }
    };
    check("before any reply");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    await usage.refreshUsage();
    check("after a failed reply");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ metered: true, used: 5, limit: 5, remaining: 0, over: true }),
      ),
    );
    await usage.refreshUsage();
    usage.clearUsage();
    check("after a sign-out");
  });

  // With billing off the words are what they always were, to the byte: the agent sends the person to Discord, for either
  // scope, however the server says billing is off (art-daddy/backlog#612 changes them only where billing is on).
  it("tells the agent exactly what it always did while billing is off, however a server says so", async () => {
    const { DISCORD_URL } = await import("../lib/community");
    const before = {
      user:
        "[credit_limit] the credit limit is reached, so no paid call can succeed right now. Do NOT retry this or " +
        "any other paid tool — tell the user they are out of credits, tell them they can join the ArtDaddy " +
        `Discord (${DISCORD_URL}) and raise a request, and stop.`,
      global:
        "[credit_limit] ArtDaddy's shared AI budget is used up for now, so no paid call can succeed right now. " +
        "Do NOT retry this or any other paid tool — tell the user AI generation is paused for everyone right " +
        `now, tell them they can join the ArtDaddy Discord (${DISCORD_URL}) and raise a request, and stop.`,
      reservation:
        "This request needs up to 200 credits; 40 credits remain. The request was not submitted and you were not " +
        "charged. Do NOT retry the same request. Ask the user to approve a smaller or cheaper request before " +
        "substituting anything; other work that fits the remaining credit is not blocked.",
    };
    const reservation = { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" };
    // The refusal before a paid call (src/tools/genJobs.ts) and one for an account the server gives no free credits. The
    // first is re-frozen on purpose (art-daddy/backlog#797): with billing off too, what the caller knows and the refusal are
    // sentences of their own, never "nothing was charged. the credit limit". The second keeps the words it always had
    // (#800 changes them only where paid plans are open).
    const beforeSubmitting =
      "no credit left (500 of 500 used), so this was not submitted and nothing was charged";
    const noFreeCredits = {
      error: "credit_limit_reached",
      scope: "user",
      used: 0,
      limit: 0,
      free_grant: { state: "pending", reason: "device_claimed" },
    };
    for (const said of [
      {},
      { billing: null },
      { billing: "off" },
      { billing: "LIVE" },
      { billing: 1 },
    ]) {
      const usage = await load();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({ metered: true, used: 500, limit: 500, remaining: 0, over: true, ...said }),
        ),
      );
      await usage.refreshUsage();
      const why = JSON.stringify(said);
      expect(new usage.CreditLimitError(null).message, why).toBe(before.user);
      expect(new usage.CreditLimitError({ scope: "global" }).message, why).toBe(before.global);
      expect(new usage.CreditLimitError(reservation).message, why).toBe(before.reservation);
      expect(new usage.CreditLimitError(null, beforeSubmitting).message, why).toBe(
        "[credit_limit] No credit left (500 of 500 used), so this was not submitted and nothing was charged. The " +
          before.user.slice("[credit_limit] the ".length),
      );
      expect(new usage.CreditLimitError(noFreeCredits).message, why).toBe(before.user);
      expect(new usage.CreditLimitError(noFreeCredits).userMessage, why).toBe("Out of credits.");
      expect(new usage.CreditLimitError(null).userMessage, why).toBe("Out of credits.");
      expect(new usage.CreditLimitError({ scope: "global" }).userMessage, why).toBe(
        "AI generation is paused for everyone right now.",
      );
    }
  });

  // art-daddy/backlog#847 rewrites the words only where paid plans are open. With billing off, every refusal keeps its words
  // to the byte with what the caller knows said first as well, as 2a61a136 wrote them: the Discord where every paid call is
  // refused, and a smaller request where one request needs more than is left.
  it("keeps every refusal's words to the byte while billing is off, after what the caller knows too", async () => {
    const discord =
      "so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user they are " +
      "out of credits, tell them they can join the ArtDaddy Discord (https://discord.gg/cQqZfchard) and raise a " +
      "request, and stop.";
    const frozen: Array<[unknown, string | undefined, string]> = [
      [
        { used: 500, limit: 500 },
        "The requested image was not submitted",
        `[credit_limit] The requested image was not submitted. The credit limit is reached, ${discord}`,
      ],
      [
        {
          scope: "user",
          used: 0,
          limit: 0,
          free_grant: { state: "pending", reason: "device_claimed" },
        },
        "no credit left (0 of 0 used), so this was not submitted and nothing was charged",
        "[credit_limit] No credit left (0 of 0 used), so this was not submitted and nothing was charged. The credit " +
          `limit is reached, ${discord}`,
      ],
      [
        { scope: "global" },
        "the shared AI budget is paused, so this was not submitted and nothing was charged",
        "[credit_limit] The shared AI budget is paused, so this was not submitted and nothing was charged. ArtDaddy's " +
          "shared AI budget is used up for now, so no paid call can succeed right now. Do NOT retry this or any other " +
          "paid tool — tell the user AI generation is paused for everyone right now, tell them they can join the " +
          "ArtDaddy Discord (https://discord.gg/cQqZfchard) and raise a request, and stop.",
      ],
      [
        { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" },
        "The requested video was not submitted",
        "The requested video was not submitted. This request needs up to 200 credits; 40 credits remain. The request " +
          "was not submitted and you were not charged. Do NOT retry the same request. Ask the user to approve a smaller " +
          "or cheaper request before substituting anything; other work that fits the remaining credit is not blocked.",
      ],
    ];
    // A subscription the billing state still holds changes nothing while billing is off.
    for (const said of [{}, { billing: "off" }])
      for (const held of [null, "state_subscribed"]) {
        const usage = await load();
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            jsonResponse({
              metered: true,
              used: 500,
              limit: 500,
              remaining: 0,
              over: true,
              ...said,
            }),
          ),
        );
        await usage.refreshUsage();
        const { useBilling } = await import("../billing/store");
        const { parseBillingState } = await import("../billing/parse");
        const samples = serverFixtures.samples as unknown as Record<string, unknown>;
        useBilling.setState({ state: held ? parseBillingState(samples[held]) : null });
        for (const [detail, context, words] of frozen)
          expect(
            new usage.CreditLimitError(detail, context).message,
            JSON.stringify({ said, held }),
          ).toBe(words);
      }
  });

  // With paid plans open for the account, the agent is given the words for each case (art-daddy/backlog#612, the
  // owner's choices of 16 Dec): the credit limit, one request that needs more than is left, and free AI paused for
  // everyone. Each names one way to get more, the app's Credits page, in short sentences, and the agent is told to suggest
  // no other (art-daddy/backlog#847); the MCP door says to open Credits in the ArtDaddy app in its place
  // (src/mcp/bridge.ts).
  describe("with paid plans open for the account", () => {
    const MORE = `Get more credits on the ${PLANS_SCREEN} page`;
    const UPGRADE = `Upgrade your plan or add credits on the ${PLANS_SCREEN} page`;
    const OVERDUE = `Your plan's payment is overdue. Update your payment method or add credits on the ${PLANS_SCREEN} page`;
    const EXHAUSTED = `You've used all your credits. ${MORE}`;
    const PAUSED = `Free AI is paused for everyone right now. Paid plans still work. ${MORE}`;
    const NO_OTHER_WAY =
      "Do not suggest any other app, service, tool or workaround, or any other way to get credits.";
    const quoted = (words: string) =>
      `tell the user, in these words or close to them: "${words}", and stop. ${NO_OTHER_WAY}`;

    async function withBilling(reply: Record<string, unknown> = {}): Promise<UsageModule> {
      const usage = await load();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            metered: true,
            used: 500,
            limit: 500,
            remaining: 0,
            over: true,
            pause_scope: "user",
            billing: "live",
            ...reply,
          }),
        ),
      );
      await usage.refreshUsage();
      return usage;
    }

    it.each(["live", "test"])(
      "when the credits are used up, says so and where to get more, and never Discord (billing %s)",
      async (billing) => {
        const { CreditLimitError } = await withBilling({ billing });
        const { isOutOfCredits } = await import("../lib/outOfCredits");
        for (const told of [
          new CreditLimitError({ used: 500, limit: 500 }).message,
          new CreditLimitError(null, "The requested image was not submitted").message,
        ]) {
          expect(told).toContain(quoted(EXHAUSTED));
          expect(told).not.toMatch(/discord|raise a request/i);
          // Not the words of the other cases: nothing says one request is too big, or that AI is paused.
          expect(told).not.toMatch(/don't have enough|paused|they are out of credits/i);
          // Still the wall: the model stops, and every surface still knows it for what it is.
          expect(told).toMatch(/do not retry this or any other paid tool/i);
          expect(isOutOfCredits(told)).toBe(true);
        }
        expect(new CreditLimitError(null).userMessage).toBe("Credit limit reached.");
      },
    );

    // From the payloads of a billing server that gives an account no free credits, refused by a 402 that says why, read by
    // the one reader every paid request uses. With no paid credits on record it is out of credits, never at a limit it
    // reached: the agent says the account has no free credits, or that new free credits are paused where shared capacity
    // is why, and where to get credits
    // (art-daddy/backlog#800). A check that could not be made is told as out of credits: a paid call just refused is never
    // one to try again (review-225).
    it.each(["device_claimed", "grants_paused", "no_device", "unavailable"])(
      "tells an account with no free credits (%s) why, and where to get credits, never that it reached a limit",
      async (reason) => {
        const samples = serverFixtures.samples as unknown as Record<string, { body?: unknown }>;
        const usage = await load();
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => jsonResponse(samples[`usage_no_free_credits_${reason}`])),
        );
        await usage.refreshUsage();
        expect(usage.getUsage().billing).toBe("test");
        const { creditWallFromBody } = await import("./creditWall");
        const { identityEpoch } = await import("./identity");
        const { freeGrantMessage } = await import("../billing/messages");
        const { formatDate } = await import("../billing/format");
        const { isOutOfCredits, outOfCreditsHeadline } = await import("../lib/outOfCredits");
        const body = samples[`refused_402_no_free_credits_${reason}`].body;
        const refused = creditWallFromBody(JSON.stringify(body), identityEpoch());
        const grant = usage.getUsage().freeGrant;
        expect(grant?.reason).toBe(reason);
        const why =
          reason === "grants_paused"
            ? freeGrantMessage(grant!, { canBuy: false, formatDate })
            : reason === "unavailable"
              ? "You're out of credits."
              : "No free credits are available on this account.";
        expect(refused.message).toContain(quoted(`${why} ${MORE}`));
        expect(refused.message).not.toMatch(
          /credit limit|reached|discord|don't have enough|for everyone|this computer|another account|try again/i,
        );
        expect(refused.message).toMatch(/do not retry this or any other paid tool/i);
        expect(isOutOfCredits(refused.message)).toBe(true);
        expect(refused.userMessage).toBe("Out of credits.");
        expect(outOfCreditsHeadline(refused.message)).toBe("Out of credits.");
      },
    );

    it("still tells a subscriber with no free credits who spent what they bought that the credits are used up", async () => {
      const grant = { state: "pending", reason: "device_claimed" };
      const { CreditLimitError } = await withBilling({
        used: 6500,
        limit: 6500,
        free_grant: grant,
      });
      const refused = new CreditLimitError({
        error: "credit_limit_reached",
        scope: "user",
        used: 6500,
        limit: 6500,
        free_grant: grant,
      });
      expect(refused.message).toContain(quoted(EXHAUSTED));
      expect(refused.userMessage).toBe("Credit limit reached.");
    });

    // Each part of a refusal is a sentence of its own (art-daddy/backlog#797): what the caller knows (that nothing was
    // submitted), the refusal, and the words to say. Never "nothing was charged. the credit limit is reached".
    it("joins what the caller knows and the refusal as sentences, in every case", async () => {
      const contexts = [
        undefined,
        "no credit left (500 of 500 used), so this was not submitted and nothing was charged",
        "the shared AI budget is paused, so this was not submitted and nothing was charged",
        "Nothing was uploaded",
      ];
      const cases: Array<[Record<string, unknown>, unknown]> = [
        [{}, { used: 500, limit: 500 }],
        [{ used: 120, remaining: 380, pause_scope: "global" }, { scope: "global" }],
        [
          { used: 460, remaining: 40, over: false },
          { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" },
        ],
        [
          { used: 0, limit: 0, free_grant: { state: "pending", reason: "device_claimed" } },
          {
            scope: "user",
            used: 0,
            limit: 0,
            free_grant: { state: "pending", reason: "device_claimed" },
          },
        ],
        [
          { used: 0, limit: 0 },
          { scope: "user", used: 0, limit: 0 },
        ],
      ];
      for (const [reply, detail] of cases) {
        const { CreditLimitError } = await withBilling(reply);
        for (const context of contexts) {
          const told = new CreditLimitError(detail, context).message.replace(/^\[[a-z_:]+\] /, "");
          const why = JSON.stringify({ detail, context });
          expect(told[0], why).toBe(told[0].toUpperCase());
          expect(told, why).not.toMatch(/[.!?]\s+[a-z]/);
        }
      }
    });

    // art-daddy/backlog#847, the owner's words of 18 Dec: "just add one link - either taking the user to the in app credits
    // page or the web one", in sentences that are not "too verbose". In the app that is the Credits page, as the chat calls
    // it (his words of 19 Dec: "Credits" in the chat, the page keeps its title), named once and never where on the screen
    // it is: the app shows its button with the reply; never an address, the Discord or any other service. Not to suggest
    // any other way is the agent's instruction, never a sentence the person is told.
    it("names one way to get more, once, in short sentences, and tells the agent to suggest no other, in every case", async () => {
      const soon = Math.floor(Date.now() / 1000) + 30 * 86_400;
      const noFree = (reason: string, more: Record<string, unknown> = {}) => {
        const grant = { state: "pending", reason, ...more };
        return [
          { used: 0, limit: 0, free_grant: grant },
          { scope: "user", used: 0, limit: 0, free_grant: grant },
        ] as [Record<string, unknown>, unknown];
      };
      const cases: Array<[Record<string, unknown>, unknown]> = [
        [{}, { used: 500, limit: 500 }],
        [{}, null],
        [{ used: 120, remaining: 380, pause_scope: "global" }, { scope: "global" }],
        [
          { used: 460, remaining: 40, over: false },
          { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" },
        ],
        noFree("device_claimed"),
        noFree("no_device"),
        noFree("unavailable"),
        noFree("grants_paused", { resumes_at: soon }),
        [
          { used: 0, limit: 0 },
          { scope: "user", used: 0, limit: 0 },
        ],
      ];
      const times = (text: string, part: string) => text.split(part).length - 1;
      for (const [reply, detail] of cases) {
        const { CreditLimitError } = await withBilling(reply);
        for (const context of [undefined, "The requested video was not submitted"]) {
          const told = new CreditLimitError(detail, context).message;
          const why = JSON.stringify({ detail, context });
          const words = /in these words or close to them: "([^"]+)"/.exec(told)?.[1] ?? "";
          expect(words, why).not.toBe("");
          expect(words.endsWith(MORE), why).toBe(true);
          expect(times(told, MORE), why).toBe(1);
          expect(times(told, "Credits page"), why).toBe(1);
          expect(told, why).not.toContain("Plans & credits");
          expect(told, why).not.toMatch(
            /https?:|www\.|\.app\b|@|discord|raise a request|contact|support|e-?mail|website|account menu/i,
          );
          // Where on the screen it is, never: the app puts the button with the reply.
          expect(told, why).not.toMatch(
            /\b(top|bottom|upper|lower)[ -]?(right|left)\b|corner|top bar|menu bar|status bar|side ?bar|\babove\b|\bbelow\b/i,
          );
          expect(times(told, NO_OTHER_WAY), why).toBe(1);
          expect(words, why).not.toMatch(/suggest|workaround/i);
          for (const sentence of words.split(/(?<=[.!?])\s+/))
            expect(sentence.split(/\s+/).length, `${why}: ${sentence}`).toBeLessThanOrEqual(15);
        }
      }
    });

    // The offer of something smaller stays where one request needs more than is left (the owner's answer of 18 Dec, 14:19
    // IST): asked first, never substituted.
    it("still offers a smaller or cheaper request, asked first, where one request needs more than is left", async () => {
      const { CreditLimitError } = await withBilling({ used: 460, remaining: 40, over: false });
      const detail = { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" };
      for (const context of [undefined, "The requested video was not submitted"]) {
        const told = new CreditLimitError(detail, context).message;
        expect(told).toMatch(
          /"\. Do not suggest [^"]+\. Then offer a smaller or cheaper request, and ask the user to approve it before substituting anything; other work that fits the remaining credit is not blocked\.$/,
        );
      }
    });

    // The owner's words of 19 Dec: "if the user has an active subscription and runs outta credits/not enough credits left -
    // then the agent should tell them to upgrade their subscription on that same page". An active subscription is exactly
    // one the server offers a top-up to (`can_topup`: a plan active or past due, on an account that is not blocked), read
    // when the refusal is made from the one billing state the app keeps (src/billing/store.ts), so the agent's words and the
    // Credits page never disagree. A plan whose payment is overdue cannot be changed until the payment method is updated, so
    // it is never told to upgrade: it is told the payment is overdue, and to update the payment method or add credits, on
    // the same page (art-daddy/backlog#1007). Every account state the billing server produces, in every case; a state not
    // read yet is no subscription, and still gets the words that are true for anyone, as does a plan on hold, which the
    // server offers no top-up and no change of plan.
    it("tells an active subscriber to upgrade the plan or add credits, one whose payment is overdue that it is, and anyone else to get more, on the Credits page", async () => {
      const wayFor: Record<string, string> = {
        state_new: MORE,
        state_returning: MORE,
        state_blocked: MORE,
        state_subscribed: UPGRADE,
        state_past_due: OVERDUE,
        state_cancelling: UPGRADE,
        state_frozen: UPGRADE,
        state_with_topup: UPGRADE,
        state_pending_upgrade: UPGRADE,
        state_scheduled_downgrade: UPGRADE,
        state_after_cancelling_the_change: UPGRADE,
      };
      const samples = serverFixtures.samples as unknown as Record<string, unknown>;
      expect(Object.keys(wayFor).sort()).toEqual(
        Object.keys(samples)
          .filter((name) => name.startsWith("state_"))
          .sort(),
      );
      // The billing server's samples have no plan on hold: it is the past-due sample once the server holds the plan, which
      // then offers no top-up (its rule: a plan active or past due).
      const pastDue = samples.state_past_due as { subscription: Record<string, unknown> };
      const onHold = {
        ...pastDue,
        can_topup: false,
        subscription: { ...pastDue.subscription, status: "on_hold" },
      };
      const noFree = { state: "pending", reason: "device_claimed" };
      const cases: Array<[Record<string, unknown>, unknown, string]> = [
        [{}, { used: 500, limit: 500 }, "You've used all your credits."],
        [
          { used: 120, remaining: 380, pause_scope: "global" },
          { scope: "global" },
          "Free AI is paused for everyone right now. Paid plans still work.",
        ],
        [
          { used: 460, remaining: 40, over: false },
          { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" },
          "You don't have enough credits for this. It needs up to 200 and you have 40 left.",
        ],
        [
          { used: 0, limit: 0, free_grant: noFree },
          { scope: "user", used: 0, limit: 0, free_grant: noFree },
          "No free credits are available on this account.",
        ],
      ];
      for (const [reply, detail, said] of cases) {
        const { CreditLimitError, wayToGetMore } = await withBilling(reply);
        const { useBilling } = await import("../billing/store");
        const { parseBillingState } = await import("../billing/parse");
        const states: Array<[string, unknown, string]> = [["no state read yet", null, MORE]];
        for (const [name, way] of Object.entries(wayFor)) states.push([name, samples[name], way]);
        states.push(["a plan on hold", onHold, MORE]);
        for (const [name, sample, way] of states) {
          useBilling.setState({ state: sample === null ? null : parseBillingState(sample) });
          const why = `${name}: ${said}`;
          // A saved refusal worded when it is read names the way a refusal made then names (art-daddy/backlog#1001).
          expect(wayToGetMore(), why).toBe(way);
          for (const context of [undefined, "The requested video was not submitted"]) {
            const told = new CreditLimitError(detail, context).message;
            expect(/in these words or close to them: "([^"]+)"/.exec(told)?.[1], why).toBe(
              `${said} ${way}`,
            );
            for (const other of [MORE, UPGRADE, OVERDUE])
              if (other !== way) expect(told, why).not.toContain(other);
            if (way !== UPGRADE) expect(told, why).not.toMatch(/upgrade/i);
          }
        }
        // Once the state is emptied (a sign-out ends it), the next refusal is told as to anyone.
        for (const held of ["state_subscribed", "state_past_due"]) {
          useBilling.setState({ state: parseBillingState(samples[held]) });
          useBilling.getState().reset();
          expect(wayToGetMore(), held).toBe(MORE);
          expect(new CreditLimitError(detail).message, held).toContain(`${said} ${MORE}"`);
        }
      }
    });

    // One request that needs more than is left is not the credit limit: other work that fits still runs, so the words
    // give both numbers and where to get more, and the agent offers something smaller.
    it("for one request that needs more than is left, gives both numbers and never says the credit limit", async () => {
      const { CreditLimitError } = await withBilling({ used: 460, remaining: 40, over: false });
      const { isOutOfCredits } = await import("../lib/outOfCredits");
      const detail = { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" };
      for (const told of [
        new CreditLimitError(detail).message,
        new CreditLimitError(detail, "The requested video was not submitted").message,
      ]) {
        expect(told).toContain(
          "Tell the user, in these words or close to them: \"You don't have enough credits for this. It needs up to " +
            `200 and you have 40 left. Get more credits on the ${PLANS_SCREEN} page". Do not suggest any other app, ` +
            "service, tool or workaround, or any other way to get credits. Then offer a smaller or cheaper request, and " +
            "ask the user to approve it before substituting anything",
        );
        expect(told).toMatch(/not submitted/);
        expect(told).toMatch(/not charged/);
        expect(told).toContain("Do NOT retry the same request.");
        expect(told).toContain("other work that fits the remaining credit is not blocked.");
        expect(told).not.toMatch(/credit limit|discord|paused|no paid call can succeed/i);
        expect(isOutOfCredits(told)).toBe(false);
      }
      expect(new CreditLimitError(detail).userMessage).toBe(
        "This request needs up to 200 credits; 40 credits remain.",
      );
    });

    it("while free AI is paused for everyone, says so, that paid plans keep working, and where", async () => {
      const { CreditLimitError } = await withBilling({
        used: 120,
        remaining: 380,
        pause_scope: "global",
      });
      const { isOutOfCredits } = await import("../lib/outOfCredits");
      for (const told of [
        new CreditLimitError({ scope: "global", used: 9000, limit: 9000 }).message,
        new CreditLimitError(
          { scope: "global" },
          "the shared AI budget is paused, so this was not submitted and nothing was charged",
        ).message,
      ]) {
        expect(told).toContain(quoted(PAUSED));
        expect(told).not.toMatch(/their own credits|discord|raise a request/i);
        expect(told).not.toMatch(/credit limit|don't have enough|they are out of credits/i);
        expect(told).toMatch(/do not retry this or any other paid tool/i);
        expect(isOutOfCredits(told)).toBe(true);
      }
      expect(new CreditLimitError({ scope: "global" }).userMessage).toBe(
        "Free AI is paused for everyone right now.",
      );
    });

    // review-225 (art-daddy/backlog#800): a refusal that does not say why the account has no credits is told as out of
    // credits, whatever an earlier balance said: a reason given before may no longer hold, a check that could not be made
    // is no reason to try a refused paid call again, and a date already past is no date. The balance keeps its reason for
    // the account's settings.
    it("tells a refusal that gives no reason as out of credits, never a reason an earlier balance gave", async () => {
      const samples = serverFixtures.samples as unknown as Record<string, Record<string, unknown>>;
      for (const reply of [
        samples.usage_no_free_credits_device_claimed,
        samples.usage_no_free_credits_unavailable,
        {
          ...samples.usage_no_free_credits_grants_paused,
          free_grant: { state: "pending", reason: "grants_paused", resumes_at: 1_600_000_000 },
        },
        { used: 0, limit: 0, remaining: 0 },
      ]) {
        const usage = await withBilling(reply);
        const { creditWallFromBody } = await import("./creditWall");
        const { identityEpoch } = await import("./identity");
        const { outOfCreditsHeadline } = await import("../lib/outOfCredits");
        const said = usage.getUsage().freeGrant;
        const refused = creditWallFromBody(
          JSON.stringify({
            detail: { error: "credit_limit_reached", scope: "user", used: 0, limit: 0 },
          }),
          identityEpoch(),
        );
        const why = JSON.stringify(reply);
        expect(usage.getUsage().freeGrant, why).toEqual(said);
        expect(refused.message, why).toMatch(/^\[credit_limit:out\] /);
        expect(refused.message, why).toContain(quoted(`You're out of credits. ${MORE}`));
        expect(refused.message, why).not.toMatch(
          /try again|resume|no free credits|credit limit|reached/i,
        );
        expect(refused.userMessage, why).toBe("Out of credits.");
        expect(outOfCreditsHeadline(refused.message), why).toBe("Out of credits.");
      }
    });

    // A refusal that gives the date new free credits resume tells it only while it is still to come.
    it("tells the date free credits resume only while it is still to come", async () => {
      const soon = Math.floor(Date.now() / 1000) + 30 * 86_400;
      for (const [resumesAt, toCome] of [
        [1_600_000_000, false],
        [soon, true],
      ] as const) {
        const grant = { state: "pending", reason: "grants_paused", resumes_at: resumesAt };
        await withBilling({ used: 0, limit: 0, free_grant: grant });
        const { creditWallFromBody } = await import("./creditWall");
        const { identityEpoch } = await import("./identity");
        const { formatDate } = await import("../billing/format");
        const told = creditWallFromBody(
          JSON.stringify({
            detail: {
              error: "credit_limit_reached",
              scope: "user",
              used: 0,
              limit: 0,
              free_grant: grant,
            },
          }),
          identityEpoch(),
        ).message;
        const why = String(resumesAt);
        expect(told, why).toContain("New free credits are paused for now");
        expect(told.includes(`They resume around ${formatDate(resumesAt)}.`), why).toBe(toCome);
        if (!toCome) expect(told, why).not.toMatch(/resume/i);
        expect(told, why).not.toMatch(/try again|credit limit|reached/i);
      }
    });

    // Whether the account ever had paid credits is read from the newest balance, and a refusal at a limit of 0 that does
    // not say why is never told as an account that had none: a balance with no paid credits on record, then one whose paid
    // credits are spent, tell the same refusal out of credits, then the credit limit (review-225). What was already told
    // keeps its words.
    it("tells a refusal at a limit of 0 out of credits until the balance shows paid credits spent", async () => {
      const usage = await withBilling({ used: 0, limit: 0, remaining: 0 });
      const { creditWallFromBody } = await import("./creditWall");
      const { identityEpoch } = await import("./identity");
      const { outOfCreditsHeadline } = await import("../lib/outOfCredits");
      const body = JSON.stringify({
        detail: { error: "credit_limit_reached", scope: "user", used: 0, limit: 0 },
      });
      const before = creditWallFromBody(body, identityEpoch());
      expect(before.message).toMatch(/^\[credit_limit:out\] /);
      expect(before.message).toContain(quoted(`You're out of credits. ${MORE}`));
      expect(before.message).not.toMatch(/no free credits|never had|credit limit/i);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            metered: true,
            used: 0,
            limit: 0,
            remaining: 0,
            over: true,
            pause_scope: "user",
            billing: "live",
            wallet: { plan: 0, topup: 0, spendable: 0, frozen: false },
          }),
        ),
      );
      await usage.refreshUsage();
      const after = creditWallFromBody(body, identityEpoch());
      expect(after.message).toMatch(/^\[credit_limit:limit\] /);
      expect(after.message).toContain(quoted(EXHAUSTED));
      expect(after.userMessage).toBe("Credit limit reached.");
      expect(before.userMessage).toBe("Out of credits.");
      expect(outOfCreditsHeadline(before.message)).toBe("Out of credits.");
    });

    // A plan whose paid credits are spent: the limit reads 0 and the balance shows paid credits on record. It had credits
    // and used them.
    it("tells a subscriber with no free credits whose paid credits are spent that the credits are used up", async () => {
      const { CreditLimitError } = await withBilling({
        used: 0,
        limit: 0,
        remaining: 0,
        pool: "paid",
        wallet: { plan: 0, topup: 0, spendable: 0, frozen: false },
        free_grant: { state: "pending", reason: "device_claimed" },
      });
      const refused = new CreditLimitError({
        error: "credit_limit_reached",
        scope: "user",
        used: 0,
        limit: 0,
      });
      expect(refused.message).toContain(quoted(EXHAUSTED));
      expect(refused.message).not.toMatch(/no free credits|another account|computer/i);
      expect(refused.userMessage).toBe("Credit limit reached.");
    });

    // Why an account has no free credits is the account's own settings' to say, not the agent's: in chat and over MCP the
    // agent says the account has no free credits and where to get credits.
    it.each(["device_claimed", "no_device"])(
      "keeps the agent's words to the account for a reason the account's settings explain (%s)",
      async (reason) => {
        const grant = { state: "pending", reason };
        const { CreditLimitError } = await withBilling({
          used: 0,
          limit: 0,
          free_grant: grant,
        });
        const told = new CreditLimitError({
          error: "credit_limit_reached",
          scope: "user",
          used: 0,
          limit: 0,
          free_grant: grant,
        }).message;
        expect(told).not.toMatch(/computer|another account|identify/i);
        expect(told).toMatch(/no free credits/i);
        expect(told).toContain(MORE);
      },
    );

    // A sign-out ends billing, and nothing is known of the next account's until its server says: the words name no way to
    // more credits until a reply says billing is off, then the Discord (art-daddy/backlog#848).
    it("goes back to the Discord once the server says billing is off for the account, and not before", async () => {
      const { DISCORD_URL } = await import("../lib/community");
      const usage = await withBilling();
      expect(new usage.CreditLimitError(null).message).not.toContain(DISCORD_URL);
      usage.clearUsage(); // a sign-out
      const unknown = new usage.CreditLimitError(null).message;
      expect(unknown).not.toContain(DISCORD_URL);
      expect(unknown).not.toContain(PLANS_SCREEN);
      expect(unknown).toMatch(/do not retry this or any other paid tool/i);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({ metered: true, used: 5, limit: 5, remaining: 0, over: true }),
        ),
      );
      await usage.refreshUsage();
      expect(new usage.CreditLimitError(null).message).toContain(DISCORD_URL);
    });
  });

  // The kill-switch is everyone's budget. Telling this user THEIR credits are gone would be
  // false, and they would ask for credits they already have.
  it("does not tell someone their own credits are gone when the shared budget tripped", async () => {
    const { CreditLimitError } = await load();
    const shared = new CreditLimitError({ scope: "global", used: 12, limit: 500 });
    expect(shared.userMessage).toMatch(/everyone/i);
    expect(shared.message).not.toMatch(/they are out of credits/i);
    expect(new CreditLimitError({ scope: "user" }).userMessage).not.toMatch(/everyone/i);
  });

  // art-daddy/backlog#797, review-225: with billing off too, what the caller knows (nothing was submitted, nothing was
  // uploaded) and the refusal are sentences of their own, for every caller that says something first; and before the
  // server has said whether billing is on (art-daddy/backlog#848).
  it.each(["off", "not yet known"])(
    "with billing %s, joins what the caller knows and the refusal as sentences",
    async (billing) => {
      const { CreditLimitError, refreshUsage } = await load();
      if (billing === "off") {
        vi.stubGlobal(
          "fetch",
          vi.fn(async () =>
            jsonResponse({ metered: true, used: 5, limit: 5, remaining: 0, over: true }),
          ),
        );
        await refreshUsage();
      }
      for (const context of [
        "no credit left (500 of 500 used), so this was not submitted and nothing was charged",
        "the shared AI budget is paused, so this was not submitted and nothing was charged",
        "Nothing was uploaded",
      ]) {
        for (const detail of [
          null,
          { scope: "global" },
          { used: 460, limit: 500, remaining: 40, requested: 200, scope: "user" },
        ]) {
          const told = new CreditLimitError(detail, context).message.replace(/^\[[a-z_:]+\] /, "");
          const why = JSON.stringify({ detail, context });
          expect(told[0], why).toBe(told[0].toUpperCase());
          expect(told, why).not.toMatch(/[.!?]\s+[a-z]/);
          expect(told, why).not.toMatch(/[.!?]\s*,/);
        }
      }
    },
  );
});

describe("request headroom through the real HTTP wrappers", () => {
  it.each(["generation", "plain round", "streamed round"])(
    "preserves the balance on %s",
    async (sender) => {
      const { getUsage, CreditLimitError } = await load();
      const detail = { used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" };
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse({ detail }, 402)),
      );
      const response =
        sender === "generation"
          ? (await import("./ai")).callAiProxy("generate_image", { args: {} })
          : sender === "plain round"
            ? (await import("../agent/api")).inferRound({ round_input: { user_text: "hi" } })
            : (await import("../agent/api")).inferRoundStreaming(
                { round_input: { user_text: "hi" } },
                () => {},
              );
      const error = await response.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(CreditLimitError);
      expect(error).toMatchObject({ code: "credit_request_unaffordable" });
      expect(getUsage()).toEqual({
        metered: true,
        used: 99,
        limit: 100,
        remaining: 1,
        over: false,
      });
    },
  );
});

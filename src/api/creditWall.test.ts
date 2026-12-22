// Every refusal for credits the server sends is read in one place (art-daddy/backlog#846, round 4): the balance shows it
// at once, and a request refused for needing more credits than are left is remembered, for the account it was refused
// for, until the credits rise again. The top bar keeps its way to more credits for that long, for an account with a plan
// too. Through the REAL balance as /usage sets it, from the payloads the server produced.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./appEvents", async (io) => {
  const actual = await io<typeof import("./appEvents")>();
  return { ...actual, reportCreditsExhausted: vi.fn() };
});

import { notEnoughLeft, subscribeNotEnough } from "../billing/getMoreCredits";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { samples } from "../test/billingKit";
import { reportCreditsExhausted } from "./appEvents";
import { balanceMark, creditWall, creditWallFromBody } from "./creditWall";
import { identityChanged } from "./identity";
import { clearUsage, CreditLimitError, getUsage, refreshUsage } from "./usage";

const FREE = samples.usage_free_account;
const SOME_LEFT = { ...FREE, used: 710, remaining: 40 };
const NOT_ENOUGH = {
  error: "credit_limit_reached",
  scope: "user",
  used: 710,
  limit: 750,
  remaining: 40,
  requested: 200,
};
const USED_UP = { error: "credit_limit_reached", scope: "user", used: 750, limit: 750 };
const body = (detail: unknown) => JSON.stringify({ detail });

/** The balance as /usage gives it; returns the server, so a test can see the balance asked for again. */
async function balance(reply: Record<string, unknown>) {
  const usage = vi.fn(
    async () =>
      new Response(JSON.stringify(reply), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", usage);
  await refreshUsage();
  return usage;
}

afterEach(() => {
  clearUsage();
  vi.unstubAllGlobals();
});

describe("a refusal for credits", () => {
  it("for one request needing more than is left is remembered with what was left, and the top bar is told", async () => {
    await balance(SOME_LEFT);
    const told = vi.fn();
    const stop = subscribeNotEnough(told);
    const e = creditWallFromBody(body(NOT_ENOUGH), balanceMark());
    stop();
    expect(e).toBeInstanceOf(CreditLimitError);
    expect(e.code).toBe("credit_request_unaffordable");
    expect(getUsage()).toMatchObject({ over: false, remaining: 40 });
    expect(notEnoughLeft()).toBe(40);
    expect(told).toHaveBeenCalled();
  });

  it("a streamed round's refusal is read the same way", async () => {
    await balance(SOME_LEFT);
    expect(creditWall(NOT_ENOUGH, balanceMark()).code).toBe("credit_request_unaffordable");
    expect(notEnoughLeft()).toBe(40);
  });

  it("is not remembered for credits used up, free AI paused, or where paid plans are closed", async () => {
    await balance(SOME_LEFT);
    creditWallFromBody(
      body({ error: "credit_limit_reached", scope: "user", used: 750, limit: 750 }),
      balanceMark(),
    );
    expect(getUsage().over).toBe(true);
    expect(notEnoughLeft()).toBeNull();

    await balance(SOME_LEFT);
    creditWallFromBody(
      body({ error: "credit_limit_reached", scope: "global", used: 9000, limit: 9000 }),
      balanceMark(),
    );
    expect(notEnoughLeft()).toBeNull();

    await balance(samples.usage_billing_off);
    creditWallFromBody(body(NOT_ENOUGH), balanceMark());
    expect(notEnoughLeft()).toBeNull();
  });

  it("goes once the credits rise above what was left, and with the account", async () => {
    await balance(SOME_LEFT);
    creditWallFromBody(body(NOT_ENOUGH), balanceMark());
    await balance({ ...SOME_LEFT, used: 720, remaining: 30 }); // a little more spent: still short
    expect(notEnoughLeft()).toBe(40);
    await balance({ ...SOME_LEFT, limit: 1250, remaining: 540 }); // credits bought
    expect(notEnoughLeft()).toBeNull();

    await balance(SOME_LEFT);
    creditWallFromBody(body(NOT_ENOUGH), balanceMark());
    expect(notEnoughLeft()).toBe(40);
    clearUsage(); // signed out
    expect(notEnoughLeft()).toBeNull();
  });
});

// A refusal is the server's verdict on one request, made after that request left; a /usage reading asked for after it
// left may have been made after the refusal (credits bought in between), so whichever order the two land in, the reading
// stands (art-daddy/backlog#848): a transcription waiting for credits would otherwise wait on credits the account has. Each
// request takes its own number as it leaves (balanceMark), so two verdicts are never level: the one sent last stands.
describe("a refusal is written into the balance only when it is newer than the balance", () => {
  it("is, for a request that left after the last reading", async () => {
    await balance(SOME_LEFT);
    const since = balanceMark(); // the request leaves
    creditWallFromBody(body(USED_UP), since);
    expect(getUsage()).toMatchObject({ over: true, remaining: 0 });
  });

  it("is not, for a request that left before a reading asked for since; the balance is read again", async () => {
    await balance(SOME_LEFT);
    const since = balanceMark(); // the request leaves
    const bought = await balance({ ...SOME_LEFT, limit: 1250, remaining: 540 }); // then credits are bought
    const e = creditWallFromBody(body(USED_UP), since);
    expect(e).toBeInstanceOf(CreditLimitError);
    expect(e.code).toBe(CREDIT_LIMIT);
    expect(getUsage()).toMatchObject({ over: false, remaining: 540 });
    await vi.waitFor(() => expect(bought).toHaveBeenCalledTimes(2));
    expect(getUsage()).toMatchObject({ over: false, remaining: 540 });

    creditWallFromBody(body(NOT_ENOUGH), since);
    expect(notEnoughLeft()).toBeNull();
  });

  it("is not, for a refusal heard with no mark (an order taken over after a restart); the balance is read again", async () => {
    const read = await balance(SOME_LEFT);
    expect(creditWall(USED_UP, null).code).toBe(CREDIT_LIMIT);
    expect(getUsage()).toMatchObject({ over: false, remaining: 40 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    creditWall(NOT_ENOUGH, null);
    expect(notEnoughLeft()).toBeNull();
  });

  it("is not, for a request sent for an account the app no longer acts for", async () => {
    await balance(SOME_LEFT);
    const since = balanceMark();
    identityChanged(); // a sign-in while the request was out
    creditWall(USED_UP, since);
    expect(getUsage()).toMatchObject({ over: false, remaining: 40 });

    await balance(SOME_LEFT);
    const before = balanceMark();
    clearUsage(); // signed out
    creditWall(USED_UP, before);
    expect(getUsage()).toMatchObject({ metered: false, over: false });
  });

  it("is, for each of two requests out at once refused in the order they left: each has a number of its own", async () => {
    await balance(SOME_LEFT);
    const first = balanceMark();
    const second = balanceMark();
    creditWallFromBody(body(NOT_ENOUGH), first);
    expect(notEnoughLeft()).toBe(40);
    creditWallFromBody(body(USED_UP), second);
    expect(getUsage().over).toBe(true);
  });

  it("the funnel hears of a refusal either way", async () => {
    await balance(SOME_LEFT);
    vi.mocked(reportCreditsExhausted).mockClear();
    creditWall(USED_UP, null);
    await vi.waitFor(() =>
      expect(reportCreditsExhausted).toHaveBeenCalledWith("user limit: 750/750"),
    );
    expect(getUsage().over).toBe(false);
  });
});

// One reader, so a refusal cannot be shown in the balance without being remembered: anything else that marks the balance
// over its limit would be a refusal the top bar never hears of.
describe("every refusal for credits is read by it", () => {
  const SRC = join(__dirname, "..");
  const ALLOWED = ["api/usage.ts", "api/creditWall.ts"];

  function walk(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(p, out);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(entry.name)) {
        out.push(p);
      }
    }
    return out;
  }

  // Reads every source file: about a second alone, but 34 s once under the pre-push run's full load beside other work.
  it("nothing else marks the balance over its limit", { timeout: 120_000 }, () => {
    const offenders = walk(SRC)
      .map((f) => f.slice(SRC.length + 1).replace(/\\/g, "/"))
      .filter(
        (rel) =>
          !ALLOWED.includes(rel) && /markOverLimit\(/.test(readFileSync(join(SRC, rel), "utf8")),
      );
    expect(offenders).toEqual([]);
    expect(readFileSync(join(SRC, "api/creditWall.ts"), "utf8")).toMatch(/markOverLimit\(/);
  });
});

// Every refusal for credits the server sends is read in one place (art-daddy/backlog#846, round 4): the balance shows it
// at once, and a request refused for needing more credits than are left is remembered, for the account it was refused
// for, until the credits rise again. The top bar keeps its way to more credits for that long, for an account with a plan
// too. Through the REAL balance as /usage sets it, from the payloads the server produced.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { notEnoughLeft, subscribeNotEnough } from "../billing/getMoreCredits";
import { samples } from "../test/billingKit";
import { creditWall, creditWallFromBody } from "./creditWall";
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
const body = (detail: unknown) => JSON.stringify({ detail });

async function balance(reply: Record<string, unknown>): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
  await refreshUsage();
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
    const e = creditWallFromBody(body(NOT_ENOUGH));
    stop();
    expect(e).toBeInstanceOf(CreditLimitError);
    expect(e.code).toBe("credit_request_unaffordable");
    expect(getUsage()).toMatchObject({ over: false, remaining: 40 });
    expect(notEnoughLeft()).toBe(40);
    expect(told).toHaveBeenCalled();
  });

  it("a streamed round's refusal is read the same way", async () => {
    await balance(SOME_LEFT);
    expect(creditWall(NOT_ENOUGH).code).toBe("credit_request_unaffordable");
    expect(notEnoughLeft()).toBe(40);
  });

  it("is not remembered for credits used up, free AI paused, or where paid plans are closed", async () => {
    await balance(SOME_LEFT);
    creditWallFromBody(
      body({ error: "credit_limit_reached", scope: "user", used: 750, limit: 750 }),
    );
    expect(getUsage().over).toBe(true);
    expect(notEnoughLeft()).toBeNull();

    await balance(SOME_LEFT);
    creditWallFromBody(
      body({ error: "credit_limit_reached", scope: "global", used: 9000, limit: 9000 }),
    );
    expect(notEnoughLeft()).toBeNull();

    await balance(samples.usage_billing_off);
    creditWallFromBody(body(NOT_ENOUGH));
    expect(notEnoughLeft()).toBeNull();
  });

  it("goes once the credits rise above what was left, and with the account", async () => {
    await balance(SOME_LEFT);
    creditWallFromBody(body(NOT_ENOUGH));
    await balance({ ...SOME_LEFT, used: 720, remaining: 30 }); // a little more spent: still short
    expect(notEnoughLeft()).toBe(40);
    await balance({ ...SOME_LEFT, limit: 1250, remaining: 540 }); // credits bought
    expect(notEnoughLeft()).toBeNull();

    await balance(SOME_LEFT);
    creditWallFromBody(body(NOT_ENOUGH));
    expect(notEnoughLeft()).toBe(40);
    clearUsage(); // signed out
    expect(notEnoughLeft()).toBeNull();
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

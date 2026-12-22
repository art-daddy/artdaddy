// The additive billing fields of /usage and of a 402, read from the payloads the real server
// produced. What matters: the app learns whether billing exists for this account and why free
// credits are missing, never trusts a malformed field, keeps nothing of billing while it is off,
// and never keeps one account's billing view for the next.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import fixtures from "../billing/fixtures/server.json";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;

type UsageModule = typeof import("./usage");
async function load(): Promise<UsageModule> {
  vi.resetModules();
  return import("./usage");
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const serve = (data: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => json(data)),
  );

afterEach(() => vi.unstubAllGlobals());

describe("/usage as the real server sends it", () => {
  it("knows whether billing exists for the account, for every captured reply", async () => {
    for (const [name, sample] of Object.entries(samples).filter(([n]) => n.startsWith("usage_"))) {
      const { refreshUsage, getUsage } = await load();
      serve(sample);
      await refreshUsage();
      const expected = sample.metered === true ? (sample.billing as string | undefined) : undefined;
      expect(getUsage().billing, name).toBe(expected);
    }
  });

  it("shows no billing at all for an account with billing off, or one that is not metered", async () => {
    for (const name of ["usage_billing_off", "usage_unmetered"]) {
      const { refreshUsage, getUsage } = await load();
      serve(samples[name]);
      await refreshUsage();
      expect(getUsage().billing, name).toBeUndefined();
      expect(getUsage().wallet, name).toBeUndefined();
      expect(getUsage().freeGrant, name).toBeUndefined();
    }
  });

  it("reads the paid credits by kind for a subscriber, as the server counted them", async () => {
    const { refreshUsage, getUsage } = await load();
    serve(samples.usage_subscriber);
    await refreshUsage();
    const wallet = samples.usage_subscriber.wallet as Record<string, unknown>;
    expect(getUsage().wallet).toEqual({
      plan: wallet.plan,
      topup: wallet.topup,
      spendable: wallet.spendable,
      frozen: wallet.frozen,
    });
    expect(getUsage().remaining).toBe(samples.usage_subscriber.remaining);
  });

  it("gives the reason an account has no free credits, for EVERY reason the server can give", async () => {
    expect(fixtures.free_grant_reasons.length).toBe(4);
    for (const reason of fixtures.free_grant_reasons) {
      const { refreshUsage, getUsage } = await load();
      serve(samples[`usage_no_free_credits_${reason}`]);
      await refreshUsage();
      expect(getUsage().freeGrant?.reason, reason).toBe(reason);
    }
  });

  it("holds a free grant when there is nothing to explain (no reason shown)", async () => {
    const { refreshUsage, getUsage } = await load();
    serve(samples.usage_free_account);
    await refreshUsage();
    expect(getUsage().freeGrant).toBeUndefined();
  });

  it("drops a reason once the server stops giving one (the grant arrived)", async () => {
    const { refreshUsage, getUsage } = await load();
    serve(samples.usage_no_free_credits_no_device);
    await refreshUsage();
    expect(getUsage().freeGrant).toBeDefined();
    serve(samples.usage_free_account);
    await refreshUsage();
    expect(getUsage().freeGrant).toBeUndefined();
  });

  it("an account that was billing and is then reported as not metered loses its billing view", async () => {
    const { refreshUsage, getUsage } = await load();
    serve(samples.usage_subscriber);
    await refreshUsage();
    expect(getUsage().billing).toBeDefined();
    expect(getUsage().wallet).toBeDefined();
    serve(samples.usage_unmetered);
    await refreshUsage();
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
    expect(getUsage().freeGrant).toBeUndefined();
  });

  it("is unchanged for an older server that sends none of it", async () => {
    const { refreshUsage, getUsage } = await load();
    serve({ metered: true, used: 3, limit: 100, remaining: 97, over: false });
    await refreshUsage();
    expect(getUsage()).toEqual({ metered: true, used: 3, limit: 100, remaining: 97, over: false });
    expect(getUsage().billing).toBeUndefined();
  });

  it("does not trust a field that is not what it should be", async () => {
    const { refreshUsage, getUsage } = await load();
    serve({
      metered: true,
      used: 1,
      limit: 100,
      remaining: 99,
      over: false,
      billing: "gold",
      wallet: { plan: "lots", topup: 5, spendable: 5 },
      free_grant: { state: "pending" },
    });
    await refreshUsage();
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
    expect(getUsage().freeGrant).toBeUndefined();
    expect(getUsage().remaining).toBe(99); // the balance itself is unaffected
  });

  it("does not stir the app when a refresh brings nothing new (no re-render churn)", async () => {
    const { refreshUsage, subscribeUsage } = await load();
    serve(samples.usage_subscriber);
    await refreshUsage();
    const heard = vi.fn();
    subscribeUsage(heard);
    await refreshUsage();
    await refreshUsage();
    expect(heard).not.toHaveBeenCalled();
  });

  it("does stir the app when only the paid credits moved", async () => {
    const { refreshUsage, subscribeUsage, getUsage } = await load();
    serve(samples.usage_subscriber);
    await refreshUsage();
    const heard = vi.fn();
    subscribeUsage(heard);
    const sample = samples.usage_subscriber;
    const wallet = sample.wallet as Record<string, number>;
    serve({
      ...sample,
      wallet: { ...wallet, topup: wallet.topup + 100, spendable: wallet.spendable + 100 },
    });
    await refreshUsage();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(getUsage().wallet?.topup).toBe(wallet.topup + 100);
  });
});

describe("a 402 as the real server sends it", () => {
  it("shows why there are no free credits at once, before the next refresh, where billing is on", async () => {
    for (const reason of fixtures.free_grant_reasons) {
      const { markOverLimit, balanceMark, refreshUsage, getUsage } = await load();
      serve(samples.usage_free_account);
      await refreshUsage();
      const body = samples[`refused_402_no_free_credits_${reason}`].body as { detail: unknown };
      markOverLimit(body.detail, balanceMark());
      expect(getUsage().over, reason).toBe(true);
      expect(getUsage().freeGrant?.reason, reason).toBe(reason);
    }
  });

  it("keeps the reason to itself where billing is off: the refusal looks as it always did", async () => {
    for (const reason of fixtures.free_grant_reasons) {
      const { markOverLimit, balanceMark, refreshUsage, getUsage } = await load();
      serve(samples.usage_billing_off);
      await refreshUsage();
      const body = samples[`refused_402_no_free_credits_${reason}`].body as { detail: unknown };
      markOverLimit(body.detail, balanceMark());
      expect(getUsage().over, reason).toBe(true);
      expect(getUsage().freeGrant, reason).toBeUndefined();
      expect(Object.keys(getUsage()).sort(), reason).toEqual(
        ["limit", "metered", "over", "remaining", "used"].sort(),
      );
    }
  });

  it("shows no reason when the 402 gives none", async () => {
    const { markOverLimit, balanceMark, refreshUsage, getUsage } = await load();
    serve(samples.usage_no_free_credits_device_claimed);
    await refreshUsage();
    markOverLimit({ used: 100, limit: 100, error: "credit_limit_reached" }, balanceMark());
    expect(getUsage().over).toBe(true);
    expect(getUsage().freeGrant).toBeUndefined();
  });
});

describe("billing off", () => {
  it("keeps nothing of billing, whatever else the reply carries", async () => {
    const { refreshUsage, getUsage } = await load();
    serve({
      ...samples.usage_subscriber,
      billing: undefined,
      free_grant: { state: "pending", reason: "device_claimed" },
    });
    await refreshUsage();
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
    expect(getUsage().freeGrant).toBeUndefined();
    expect(Object.keys(getUsage()).sort()).toEqual(
      ["limit", "metered", "over", "remaining", "used"].sort(),
    );
  });

  it("is anything but exactly live or test (property)", async () => {
    const { refreshUsage, getUsage } = await load();
    await fc.assert(
      fc.asyncProperty(
        fc.jsonValue().filter((value) => value !== "live" && value !== "test"),
        async (billing) => {
          serve({ ...samples.usage_subscriber, billing });
          await refreshUsage();
          expect(getUsage().billing).toBeUndefined();
          expect(getUsage().wallet).toBeUndefined();
        },
      ),
      { numRuns: 100 },
    );
  });

  it("goes when a later reply stops saying it is open", async () => {
    const { refreshUsage, getUsage } = await load();
    serve(samples.usage_subscriber);
    await refreshUsage();
    expect(getUsage().billing).toBe("test");
    serve(samples.usage_billing_off);
    await refreshUsage();
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
  });
});

describe("signing out", () => {
  it("forgets the account's billing view, so the next account never sees it", async () => {
    const { refreshUsage, clearUsage, getUsage } = await load();
    serve(samples.usage_no_free_credits_device_claimed);
    await refreshUsage();
    serve(samples.usage_subscriber);
    await refreshUsage();
    expect(getUsage().billing).toBeDefined();
    expect(getUsage().wallet).toBeDefined();
    clearUsage();
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
    expect(getUsage().freeGrant).toBeUndefined();
    expect(getUsage().metered).toBe(false);
  });

  it("a reply that was already on its way when the account left is dropped", async () => {
    const { refreshUsage, clearUsage, getUsage } = await load();
    let release!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const reading = refreshUsage();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    clearUsage();
    release(json(samples.usage_subscriber));
    await reading;
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
  });
});

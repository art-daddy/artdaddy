// A purchase's request id: kept until the server says how its purchase ended, then dropped. Both directions matter
// and both cost money when wrong: a lost id on a retry can make a second checkout, and a kept id after the end hands
// the next purchase the old, already-paid one. Time plays no part. Ids belong to one account on one server, and
// writing one is billing work: it happens only under the billing grant.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setApiBase } from "../api/config";
import { endBilling, grantBilling } from "../test/billingKit";
import {
  __resetIntents,
  changeIntent,
  clearIntent,
  heldIntent,
  intentId,
  intentsStored,
  newRequestId,
  planIntent,
  topupIntent,
  type IntentStorage,
} from "./intents";
import { BillingClosed, type BillingGrant } from "./session";

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORED = "artdaddy.billing.intents.v2";
const ME = "user_me";

function memory(
  initial: Record<string, string> = {},
): IntentStorage & { items: Map<string, string> } {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
  };
}

let grant: BillingGrant;
beforeEach(() => {
  grant = grantBilling();
});
afterEach(() => {
  endBilling();
  setApiBase(null);
  __resetIntents();
});

describe("the id of a purchase", () => {
  it("is the same on a retry, so the server can hand back what it already made", () => {
    const store = memory();
    const first = intentId(grant, ME, "plan:pro", store);
    expect(intentId(grant, ME, "plan:pro", store)).toBe(first);
  });

  it("is new once the server said the purchase ended (re-sending the old id would return the old paid checkout)", () => {
    const store = memory();
    const first = intentId(grant, ME, "topup:10", store);
    clearIntent(grant, ME, "topup:10", first, store);
    const second = intentId(grant, ME, "topup:10", store);
    expect(second).not.toBe(first);
  });

  it("is never given up because time passed: there is no clock in it at all", () => {
    const store = memory();
    const first = intentId(grant, ME, "plan:pro", store);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const at of ["2026-12-10T10:11:00Z", "2027-06-01T00:00:00Z", "1999-01-01T00:00:00Z"]) {
        vi.setSystemTime(new Date(at));
        expect(intentId(grant, ME, "plan:pro", store), at).toBe(first);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("an end said about an OLD id does not drop a newer one", () => {
    const store = memory();
    const first = intentId(grant, ME, "plan:pro", store);
    clearIntent(grant, ME, "plan:pro", first, store);
    const second = intentId(grant, ME, "plan:pro", store);
    clearIntent(grant, ME, "plan:pro", first, store); // a late word about the first purchase
    expect(intentId(grant, ME, "plan:pro", store)).toBe(second);
  });

  it("is separate for separate purchases, and finishing one leaves the others alone", () => {
    const store = memory();
    const pro = intentId(grant, ME, planIntent("pro"), store);
    const max = intentId(grant, ME, planIntent("max"), store);
    const ten = intentId(grant, ME, topupIntent(10), store);
    const fifty = intentId(grant, ME, topupIntent(50), store);
    expect(new Set([pro, max, ten, fifty]).size).toBe(4);
    clearIntent(grant, ME, planIntent("pro"), pro, store);
    expect(intentId(grant, ME, planIntent("max"), store)).toBe(max);
    expect(intentId(grant, ME, topupIntent(10), store)).toBe(ten);
    expect(intentId(grant, ME, topupIntent(50), store)).toBe(fifty);
    expect(intentId(grant, ME, planIntent("pro"), store)).not.toBe(pro);
    expect(changeIntent("pro")).not.toBe(planIntent("pro"));
  });

  it("belongs to one account: another account on this computer never gets it, nor clears it", () => {
    const store = memory();
    const mine = intentId(grant, ME, "plan:pro", store);
    const theirs = intentId(grant, "user_other", "plan:pro", store);
    expect(theirs).not.toBe(mine);
    clearIntent(grant, "user_other", "plan:pro", mine, store);
    clearIntent(grant, "user_other", "plan:pro", theirs, store);
    expect(intentId(grant, ME, "plan:pro", store)).toBe(mine);
  });

  it("belongs to one server: the same account on another server gets its own", () => {
    const store = memory();
    const onFirst = intentId(grant, ME, "plan:pro", store);
    setApiBase("https://other.billing.test");
    const other = grantBilling();
    const onSecond = intentId(other, ME, "plan:pro", store);
    expect(onSecond).not.toBe(onFirst);
    setApiBase(null);
    const back = grantBilling();
    expect(intentId(back, ME, "plan:pro", store)).toBe(onFirst);
  });

  it("can be looked for without making one: this account's, on this server, for this purchase, while it is held", () => {
    const store = memory();
    const key = changeIntent("pro");
    expect(heldIntent(grant, ME, key, store)).toBeNull();
    expect(store.items.size, "looking writes nothing").toBe(0);
    const id = intentId(grant, ME, key, store);
    expect(heldIntent(grant, ME, key, store)).toBe(id);
    expect(heldIntent(grant, ME, planIntent("pro"), store)).toBeNull();
    expect(heldIntent(grant, ME, changeIntent("max"), store)).toBeNull();
    expect(heldIntent(grant, "user_other", key, store)).toBeNull();
    setApiBase("https://other.billing.test");
    expect(heldIntent(grantBilling(), ME, key, store)).toBeNull();
    setApiBase(null);
    const back = grantBilling();
    clearIntent(back, ME, key, id, store);
    expect(heldIntent(back, ME, key, store)).toBeNull();
  });

  it("is written only under the billing grant: once it ends, nothing new is written or cleared", () => {
    const store = memory();
    const kept = intentId(grant, ME, "plan:pro", store);
    const before = store.items.get(STORED);
    endBilling();
    expect(() => intentId(grant, ME, "topup:10", store)).toThrow(BillingClosed);
    expect(() => clearIntent(grant, ME, "plan:pro", kept, store)).toThrow(BillingClosed);
    expect(store.items.get(STORED)).toBe(before);
  });

  it("is a valid version-4 UUID, and different every time one is made", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newRequestId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(UUID4);
  });

  it("is still a valid UUID where the platform has no randomUUID", () => {
    const real = globalThis.crypto;
    vi.stubGlobal("crypto", { getRandomValues: real.getRandomValues.bind(real) });
    for (let i = 0; i < 50; i++) expect(newRequestId()).toMatch(UUID4);
  });

  it("survives a reload: it is read back from storage, not from memory", () => {
    const store = memory();
    const first = intentId(grant, ME, "plan:pro", store);
    const reloaded = memory(Object.fromEntries(store.items));
    expect(intentId(grant, ME, "plan:pro", reloaded)).toBe(first);
  });

  it("does not stumble on storage that holds rubbish", () => {
    for (const rubbish of [
      "",
      "not json",
      "null",
      "[]",
      "42",
      '{"x":"x"}',
      '{"x":{"id":1}}',
      '{"x":{"id":""}}',
      '{"x":{}}',
      '{"x":null}',
    ]) {
      const store = memory({ [STORED]: rubbish });
      expect(intentId(grant, ME, "plan:pro", store), rubbish).toMatch(UUID4);
    }
  });

  it("is read back from the webview's own storage after the page reloads (its memory is gone)", async () => {
    const first = intentId(grant, ME, "plan:pro");
    vi.resetModules();
    const reloaded = await import("./intents");
    expect(reloaded.intentId(grant, ME, "plan:pro")).toBe(first);
  });

  it("a store that refuses to write still lets a retry in the same session reuse its id", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    });
    const first = intentId(grant, ME, "plan:pro");
    expect(intentId(grant, ME, "plan:pro")).toBe(first);
    clearIntent(grant, ME, "plan:pro", first);
    expect(intentId(grant, ME, "plan:pro")).not.toBe(first);
  });

  /** The webview's storage, which can fill up: then it goes on reading, and takes nothing more. */
  function fillable() {
    const items = new Map<string, string>();
    const storage = { full: false };
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (storage.full) throw new DOMException("no room", "QuotaExceededError");
        items.set(key, value);
      },
      removeItem: (key: string) => void items.delete(key),
    });
    return storage;
  }

  it("is the session's own once storage is full: the copy storage still has is from before", async () => {
    const storage = fillable();
    const key = changeIntent("pro");
    const old = intentId(grant, ME, key);
    storage.full = true;
    clearIntent(grant, ME, key, old); // that change ended, and storage does not take it
    expect(heldIntent(grant, ME, key)).toBeNull();
    const next = intentId(grant, ME, key);
    expect(next).not.toBe(old);
    expect(intentId(grant, ME, key), "a retry in this session").toBe(next);

    storage.full = false;
    intentId(grant, ME, changeIntent("max")); // the next write takes every id along
    vi.resetModules();
    const reloaded = await import("./intents");
    expect(reloaded.heldIntent(grant, ME, key)).toBe(next);
  });

  it("is said to outlive the session only while storage has it", () => {
    const storage = fillable();
    intentId(grant, ME, changeIntent("pro"));
    expect(intentsStored()).toBe(true);
    storage.full = true;
    intentId(grant, ME, changeIntent("max"));
    expect(intentsStored()).toBe(false);
    storage.full = false;
    intentId(grant, ME, changeIntent("starter"));
    expect(intentsStored()).toBe(true);
    vi.stubGlobal("localStorage", undefined); // a webview without any
    intentId(grant, ME, planIntent("pro"));
    expect(intentsStored()).toBe(false);
  });

  it("holds as a property: an id repeats until its purchase ends, and an ended id never comes back", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.constantFrom("plan:pro", "plan:max", "topup:10", "topup:25", "change:pro"),
            fc.constantFrom("user_a", "user_b"),
            fc.boolean(),
          ),
          { minLength: 1, maxLength: 40 },
        ),
        (steps) => {
          const store = memory();
          const issued = new Map<string, string>();
          const ended = new Set<string>();
          for (const [key, account, ends] of steps) {
            const id = intentId(grant, account, key, store);
            const before = issued.get(`${account} ${key}`);
            if (before !== undefined) expect(id).toBe(before);
            expect(ended.has(id)).toBe(false);
            issued.set(`${account} ${key}`, id);
            if (ends) {
              clearIntent(grant, account, key, id, store);
              issued.delete(`${account} ${key}`);
              ended.add(id);
            }
          }
          // and no id was ever handed to two accounts
          const all = [...issued.values(), ...ended];
          expect(new Set(all).size).toBe(all.length);
        },
      ),
      { numRuns: 200 },
    );
  });
});

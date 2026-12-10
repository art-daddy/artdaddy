// A purchase's request id: kept across a retry, dropped when it is finished. Both directions matter
// and both cost money when wrong: a lost id on a retry can make a second checkout, and a kept id
// after success hands the next purchase the old, already-paid one.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  INTENT_TTL_MS,
  __resetIntents,
  changeIntent,
  clearIntent,
  intentId,
  newRequestId,
  planIntent,
  topupIntent,
  type IntentStorage,
} from "./intents";

const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

afterEach(() => __resetIntents());

describe("the id of a purchase", () => {
  it("is the same on a retry, so the server can hand back what it already made", () => {
    const store = memory();
    const first = intentId("plan:pro", 1_000, store);
    expect(intentId("plan:pro", 2_000, store)).toBe(first);
    expect(intentId("plan:pro", 1_000 + INTENT_TTL_MS - 1, store)).toBe(first);
  });

  it("is new once the purchase is finished (re-sending the old id would return the old paid checkout)", () => {
    const store = memory();
    const first = intentId("topup:10", 1_000, store);
    clearIntent("topup:10", store);
    const second = intentId("topup:10", 1_001, store);
    expect(second).not.toBe(first);
  });

  it("is new once it is too old to matter", () => {
    const store = memory();
    const first = intentId("plan:pro", 1_000, store);
    expect(intentId("plan:pro", 1_000 + INTENT_TTL_MS, store)).not.toBe(first);
  });

  it("is new when the clock has gone backwards (an id from the future is not trusted)", () => {
    const store = memory();
    const first = intentId("plan:pro", 5_000_000, store);
    expect(intentId("plan:pro", 1_000, store)).not.toBe(first);
  });

  it("is separate for separate purchases, and finishing one leaves the others alone", () => {
    const store = memory();
    const pro = intentId(planIntent("pro"), 1, store);
    const max = intentId(planIntent("max"), 1, store);
    const ten = intentId(topupIntent(10), 1, store);
    const fifty = intentId(topupIntent(50), 1, store);
    expect(new Set([pro, max, ten, fifty]).size).toBe(4);
    clearIntent(planIntent("pro"), store);
    expect(intentId(planIntent("max"), 2, store)).toBe(max);
    expect(intentId(topupIntent(10), 2, store)).toBe(ten);
    expect(intentId(topupIntent(50), 2, store)).toBe(fifty);
    expect(intentId(planIntent("pro"), 2, store)).not.toBe(pro);
    expect(changeIntent("pro")).not.toBe(planIntent("pro"));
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
    const first = intentId("plan:pro", 1_000, store);
    const reloaded = memory(Object.fromEntries(store.items));
    expect(intentId("plan:pro", 2_000, reloaded)).toBe(first);
  });

  it("does not stumble on storage that holds rubbish", () => {
    for (const rubbish of [
      "",
      "not json",
      "null",
      "[]",
      "42",
      '{"plan:pro":"x"}',
      '{"plan:pro":{"id":1,"at":"no"}}',
      '{"plan:pro":{"id":5,"at":1000}}',
      '{"plan:pro":{"at":1000}}',
      '{"plan:pro":null}',
    ]) {
      const store = memory({ "artdaddy.billing.intents.v1": rubbish });
      expect(intentId("plan:pro", 1_000, store), rubbish).toMatch(UUID4);
    }
  });

  it("is read back from the webview's own storage after the page reloads (its memory is gone)", async () => {
    const first = intentId("plan:pro", 1_000);
    vi.resetModules();
    const reloaded = await import("./intents");
    expect(reloaded.intentId("plan:pro", 2_000)).toBe(first);
  });

  it("drops the ones that have grown old while writing a new one, so storage does not fill up", () => {
    const store = memory();
    intentId("plan:old", 1, store);
    intentId("plan:new", INTENT_TTL_MS + 10, store);
    const kept = JSON.parse(store.items.get("artdaddy.billing.intents.v1")!) as Record<
      string,
      unknown
    >;
    expect(Object.keys(kept)).toEqual(["plan:new"]);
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
    const first = intentId("plan:pro", 1_000);
    expect(intentId("plan:pro", 2_000)).toBe(first);
    clearIntent("plan:pro");
    expect(intentId("plan:pro", 3_000)).not.toBe(first);
  });

  it("holds as a property: young ids repeat, finished ids never come back", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("plan:pro", "plan:max", "topup:10", "topup:25", "change:pro"), {
          minLength: 1,
          maxLength: 30,
        }),
        fc.array(fc.boolean(), { minLength: 30, maxLength: 30 }),
        (keys, finishes) => {
          const store = memory();
          const issued = new Map<string, string>();
          const finished = new Set<string>();
          let now = 1_000;
          keys.forEach((key, i) => {
            now += 1_000;
            const id = intentId(key, now, store);
            const before = issued.get(key);
            // an id the person has not finished is the one they get again
            if (before !== undefined) expect(id).toBe(before);
            // a finished id is never handed out again
            expect(finished.has(id) && before === undefined).toBe(false);
            issued.set(key, id);
            if (finishes[i]) {
              clearIntent(key, store);
              issued.delete(key);
              finished.add(id);
            }
          });
        },
      ),
      { numRuns: 200 },
    );
  });
});

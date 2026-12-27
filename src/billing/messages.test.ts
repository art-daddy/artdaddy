// Every error the server can send has its own sentence, and the sentences keep the money rules.
import { describe, expect, it } from "vitest";

import fixtures from "./fixtures/server.json";
import { BillingError, errorFromResponse } from "./errors";
import {
  FREE_GRANT_REASONS,
  SUPPORT,
  UNSAVED_REQUEST,
  billingMessage,
  freeGrantMessage,
  messageForCode,
  movedSwitchMessage,
  replacedSwitchMessage,
} from "./messages";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;

const dateOf = (seconds: number) => `D${seconds}`;

/** What is said of a change of plan when an earlier try of it was never answered, or what it did could not be seen. */
const IN_DOUBT = [
  "billing_change_still_unsure",
  "billing_change_moved",
  "billing_change_not_shown",
  "billing_change_unseen",
];

describe("error messages", () => {
  it("has an explicit sentence for EVERY code the server can send (a new code must not read as a generic failure)", () => {
    expect(fixtures.error_codes.length).toBeGreaterThan(20);
    for (const code of fixtures.error_codes) {
      expect(messageForCode(code), code).not.toBeNull();
      expect(messageForCode(code)!.length, code).toBeGreaterThan(10);
    }
  });

  it("the sentences describe the person's situation, not our internals", () => {
    for (const code of [...fixtures.error_codes, "network", "timeout"]) {
      const text = messageForCode(code)!;
      expect(text, code).not.toMatch(
        /billing_|Dodo|webhook|ledger|Cosmos|exception|stack|undefined|null/i,
      );
    }
  });

  it("never promises that the person was not charged unless the server refused the call", () => {
    // An answer that did not arrive may still have made a charge: only an outright refusal may say "not charged".
    // ("so you are not charged twice" is advice to look first, which assumes a charge may have happened.)
    for (const code of [
      "network",
      "timeout",
      "billing_provider_unavailable",
      "billing_checkout_unresolved",
      "billing_change_unresolved",
    ]) {
      const text = messageForCode(code)!.replace(/not charged twice/gi, "");
      expect(text, code).not.toMatch(
        /not (been )?charged|no charge|won't be charged|nothing was charged/i,
      );
    }
  });

  it("tells the person to look before paying again whenever the outcome is unknown", () => {
    for (const code of ["timeout", "billing_provider_unavailable", "billing_change_unresolved"]) {
      expect(messageForCode(code), code).toMatch(/check your plan|before trying again/i);
    }
  });

  it("an unconfirmed change or checkout says to come back, and that the same request is what a retry sends", () => {
    expect(messageForCode("billing_change_unresolved")).toMatch(/again later/i);
    expect(messageForCode("billing_change_unresolved")).toMatch(/won't make a second change/i);
    expect(messageForCode("billing_checkout_unresolved")).toMatch(/same checkout, not a new one/i);
  });

  it("has sentences for the app's own codes too, in the same plain words, promising nothing about money", () => {
    for (const code of [
      "billing_account_unknown",
      "billing_payment_failed",
      "billing_change_unchecked",
      ...IN_DOUBT,
    ]) {
      const text = messageForCode(code);
      expect(text, code).not.toBeNull();
      expect(text!, code).not.toMatch(/billing_|Dodo|ledger|exception|undefined|null/i);
      expect(text!, code).not.toMatch(/not (been )?charged|no charge|refund/i);
    }
  });

  it("says that nothing was changed when a change of plan was refused as no longer the one shown, or never sent", () => {
    for (const code of ["billing_change_stale", "billing_change_unchecked"]) {
      expect(messageForCode(code), code).toMatch(/so nothing was changed\./);
    }
  });

  it("does not say so while an earlier try of the change, or the change itself, may have been made", () => {
    for (const code of [...IN_DOUBT, "billing_change_unresolved", "timeout"]) {
      expect(messageForCode(code), code).not.toMatch(/nothing was changed/i);
      expect(messageForCode(code), code).toMatch(/check your plan|look at it again/i);
    }
  });

  it("promises no safe retry after a restart for a request this computer did not keep", () => {
    expect(UNSAVED_REQUEST).toMatch(/check your plan before you close ArtDaddy/i);
    expect(UNSAVED_REQUEST).toMatch(/after a restart, another try would be a new one/);
  });

  it("falls back to what the status means for a code it has never seen", () => {
    expect(billingMessage("brand_new_code", 401)).toMatch(/sign in/i);
    expect(billingMessage("brand_new_code", 403)).toMatch(/access/i);
    expect(billingMessage("brand_new_code", 404)).toMatch(/couldn't find/i);
    expect(billingMessage("brand_new_code", 429)).toMatch(/busy/i);
    expect(billingMessage("brand_new_code", 500)).toMatch(/problem/i);
    expect(billingMessage("brand_new_code", 503)).toMatch(/problem/i);
    expect(billingMessage("brand_new_code", 499)).toMatch(/went wrong/i);
    expect(billingMessage("brand_new_code", 418)).toMatch(/went wrong/i);
  });

  it("does not look a code up on the object prototype", () => {
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(messageForCode(code), code).toBeNull();
    }
  });

  it("names the support address wherever a person must write to us", () => {
    expect(billingMessage("billing_blocked", 403)).toContain(SUPPORT);
    expect(billingMessage("billing_customer_unresolved", 409)).toContain(SUPPORT);
  });
});

describe("the switch of plan a change takes the place of", () => {
  it("is named, or not spoken of when none is set, or spoken of in general when it may be another by then", () => {
    expect(replacedSwitchMessage("Starter")).toContain("your switch to Starter");
    expect(replacedSwitchMessage(null)).toBeNull();
    expect(replacedSwitchMessage(undefined)).toMatch(/any other switch of plan you have set/);
  });
});

describe("a switch of plan that was made otherwise than it was shown", () => {
  const moved = { to: "Pro", day: "24 January", shownDay: null, planNow: null, inAccount: true };
  it("names the day it really starts, never as the one that was shown, and how to undo it", () => {
    for (const inAccount of [true, false]) {
      const said = movedSwitchMessage({ ...moved, shownDay: "24 December", inAccount });
      expect(said).toMatch(/(on|for) 24 January\b/);
      expect(said).toMatch(/not (on|for) 24 December as you were shown/);
      expect(said).toContain('"Keep my current plan"');
      expect(said.includes("can take a moment to show"), String(inAccount)).toBe(!inAccount);
    }
  });

  it("names the plan it starts from when that is another one now, and no day it does not have", () => {
    const said = movedSwitchMessage({ ...moved, day: null, planNow: "Starter" });
    expect(said).toMatch(/^You are on Starter now\. Your plan will switch to Pro at your next/);
    expect(said).not.toMatch(/null|as you were shown/);
    expect(said).toContain('"Keep my current plan"');
  });
});

describe("a failed billing call, built from the captured error bodies", () => {
  it("reads the code and reason the server sent, for every captured refusal", async () => {
    const refusals = Object.entries(samples).filter(([name]) => name.startsWith("error_"));
    expect(refusals.length).toBeGreaterThan(5);
    for (const [name, sample] of refusals) {
      const res = new Response(JSON.stringify(sample.body), { status: sample.status as number });
      const error = await errorFromResponse(res);
      const detail = (sample.body as { detail: { error: string } }).detail;
      expect(error.code, name).toBe(detail.error);
      expect(error.status, name).toBe(sample.status);
      expect(error.expected, name).toBe(true);
      // and the person reads the sentence for THAT code
      expect(error.userMessage, name).toBe(messageForCode(detail.error));
    }
  });

  it("keeps the status when the body is not the server's envelope", async () => {
    for (const body of ["<html>bad gateway</html>", "", "null", "[]", '{"detail":42}']) {
      const error = await errorFromResponse(new Response(body, { status: 502 }));
      expect(error.code).toBe("http_502");
      expect(error.userMessage).toMatch(/problem/i);
    }
  });

  it("accepts a plain-text detail", async () => {
    const error = await errorFromResponse(
      new Response(JSON.stringify({ detail: "slow down" }), { status: 429 }),
    );
    expect(error.reason).toBe("slow down");
    expect(error.code).toBe("http_429");
  });

  it("says an outcome is unknown only when no answer came or the server failed", () => {
    expect(new BillingError(0, "network", "").outcomeUnknown).toBe(true);
    expect(new BillingError(0, "timeout", "").outcomeUnknown).toBe(true);
    expect(new BillingError(500, "x", "").outcomeUnknown).toBe(true);
    expect(new BillingError(503, "x", "").outcomeUnknown).toBe(true);
    expect(new BillingError(409, "billing_plan_exists", "").outcomeUnknown).toBe(false);
    expect(new BillingError(400, "billing_topup_amount", "").outcomeUnknown).toBe(false);
  });
});

describe("why an account has no free credits", () => {
  const grant = (reason: string, resumes_at: number | null = null) => ({
    state: "pending" as const,
    reason,
    resumes_at,
  });

  it("has a sentence for every reason the server can give", () => {
    expect([...FREE_GRANT_REASONS].sort()).toEqual([...fixtures.free_grant_reasons].sort());
    for (const reason of fixtures.free_grant_reasons) {
      const text = freeGrantMessage(grant(reason), { canBuy: false, formatDate: dateOf });
      expect(text, reason).not.toMatch(/Free credits aren't available on this account right now/);
    }
  });

  it("offers a plan only when buying is open, and never otherwise", () => {
    for (const reason of fixtures.free_grant_reasons) {
      const open = freeGrantMessage(grant(reason), { canBuy: true, formatDate: dateOf });
      const closed = freeGrantMessage(grant(reason), { canBuy: false, formatDate: dateOf });
      expect(closed, reason).not.toMatch(/buy a plan/i);
      if (reason !== "unavailable") expect(open, reason).toMatch(/buy a plan/i);
    }
  });

  it("gives the resume time when there is one, and does not invent one when there is not", () => {
    const soon = Math.floor(Date.now() / 1000) + 30 * 86_400;
    const withTime = freeGrantMessage(grant("grants_paused", soon), {
      canBuy: false,
      formatDate: dateOf,
    });
    expect(withTime).toContain(dateOf(soon));
    const without = freeGrantMessage(grant("grants_paused"), { canBuy: false, formatDate: dateOf });
    expect(without).not.toContain("resume around");
  });

  // A resume time already past is no time at all: never "they resume around" a day that has gone (review-225).
  it("gives no resume time that is already past", () => {
    for (const past of [1_600_000_000, Math.floor(Date.now() / 1000) - 60]) {
      const text = freeGrantMessage(grant("grants_paused", past), {
        canBuy: true,
        formatDate: dateOf,
      });
      expect(text, String(past)).not.toMatch(/resume/i);
      expect(text, String(past)).not.toContain(dateOf(past));
      expect(text, String(past)).toBe(
        freeGrantMessage(grant("grants_paused"), { canBuy: true, formatDate: dateOf }),
      );
    }
  });

  it("shows an unknown reason generically instead of hiding it", () => {
    const text = freeGrantMessage(grant("brand_new"), { canBuy: true, formatDate: dateOf });
    expect(text).toMatch(/aren't available/);
  });

  it("says to contact support for a computer it could not identify", () => {
    expect(freeGrantMessage(grant("no_device"), { canBuy: false, formatDate: dateOf })).toContain(
      SUPPORT,
    );
  });
});

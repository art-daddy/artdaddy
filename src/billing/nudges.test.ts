// The two quiet hints, tested against what they MEAN rather than how they are computed. The break-even
// is checked as the point where the next plan and this plan plus top-ups cost the same (worked out here
// from prices), the hint as "this plan plus the typed top-up costs at least the next plan" (in dollars,
// with no credits in it), and a renewal as late only after its date. The catalogue and the accounts are
// the real ones the server sent (fixtures/server.json), never ones written here to fit.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { PLANS, STATE_SUBSCRIBED, samples, stateOf } from "../test/billingKit";
import { parseTopupDollars } from "./format";
import { SUPPORT, maxNudgeMessage, renewalProcessingMessage } from "./messages";
import {
  RENEWAL_STALE_AFTER_SECONDS,
  breakEvenCredits,
  maxNudge,
  renewalProcessing,
} from "./nudges";
import type { BillingState, PlanInfo, SubscriptionView, TopupInfo } from "./types";

const TOPUP = PLANS.topup;
const byRank = [...PLANS.plans].sort((a, b) => a.rank - b.rank);
const LOWEST = byRank[0];
const TOP = byRank[byRank.length - 1];
const SUB = STATE_SUBSCRIBED.subscription!;
const HOUR = 3600;

const nextOf = (plan: PlanInfo) => byRank.find((p) => p.rank > plan.rank);

/** US cents a month for `credits` on `plan`: its price, plus top-ups at the published rate for the rest. */
const costWithTopups = (plan: PlanInfo, credits: number, topup: TopupInfo) =>
  plan.price_cents + (Math.max(0, credits - plan.monthly_credits) / topup.credits_per_usd) * 100;

/** The captured subscribed account, moved onto another plan, status or flag. */
function onPlan(
  plan: string | null,
  over: Partial<BillingState> = {},
  sub: Partial<SubscriptionView> = {},
): BillingState {
  return { ...STATE_SUBSCRIBED, ...over, subscription: { ...SUB, plan, ...sub } };
}

const nudgeFor = (state: BillingState, usd: number | null, plans = PLANS) =>
  maxNudge({ state, plans, usd });

/** A plan for a catalogue that is not the real one. */
const makePlan = (key: string, rank: number, credits: number, cents: number): PlanInfo => ({
  key,
  label: key.toUpperCase(),
  rank,
  monthly_credits: credits,
  price_cents: cents,
  launch_price_cents: null,
  includes: [],
});

const SMALL_TOPUP: TopupInfo = {
  label: "Top-up",
  min_usd: 10,
  max_usd: 50,
  credits_per_usd: 100,
  validity_months: 12,
};

describe("breakEvenCredits", () => {
  it("is where the next plan costs exactly what this plan plus top-ups costs, for every neighbouring pair of the real catalogue", () => {
    expect(byRank.length).toBeGreaterThan(2);
    for (let i = 0; i + 1 < byRank.length; i++) {
      const current = byRank[i];
      const next = byRank[i + 1];
      const at = breakEvenCredits(current, next, TOPUP);
      expect(at, current.key).not.toBeNull();
      expect(costWithTopups(current, at!, TOPUP), current.key).toBeCloseTo(next.price_cents, 6);
      // a little below it this plan plus top-ups is the cheaper way, a little above it the dearer
      expect(costWithTopups(current, at! - 1, TOPUP), current.key).toBeLessThan(next.price_cents);
      expect(costWithTopups(current, at! + 1, TOPUP), current.key).toBeGreaterThan(
        next.price_cents,
      );
    }
  });

  it("works from the regular prices: an introductory price on either plan changes nothing", () => {
    const [current, next] = byRank;
    const regular = breakEvenCredits(current, next, TOPUP);
    expect(regular).not.toBeNull();
    for (const launch of [null, 0, 1, current.price_cents, next.price_cents, 10_000_000]) {
      const priced = breakEvenCredits(
        { ...current, launch_price_cents: launch },
        { ...next, launch_price_cents: launch },
        TOPUP,
      );
      expect(priced, String(launch)).toBe(regular);
    }
  });

  it("says nothing when it makes no sense: the next plan is not dearer, a top-up buys nothing, or a number is missing or not finite", () => {
    const [current, next] = byRank;
    expect(breakEvenCredits(next, current, TOPUP)).toBeNull(); // downhill
    expect(breakEvenCredits(current, current, TOPUP)).toBeNull(); // itself
    expect(
      breakEvenCredits(current, { ...next, price_cents: current.price_cents }, TOPUP),
    ).toBeNull(); // the same price
    const broken = [NaN, Infinity, -Infinity, -1];
    for (const bad of [0, ...broken]) {
      const topup = { ...TOPUP, credits_per_usd: bad };
      expect(breakEvenCredits(current, next, topup), `rate ${bad}`).toBeNull();
    }
    for (const bad of broken) {
      expect(
        breakEvenCredits({ ...current, monthly_credits: bad }, next, TOPUP),
        `credits ${bad}`,
      ).toBeNull();
      expect(
        breakEvenCredits({ ...current, price_cents: bad }, next, TOPUP),
        `price ${bad}`,
      ).toBeNull();
      expect(
        breakEvenCredits(current, { ...next, price_cents: bad }, TOPUP),
        `next ${bad}`,
      ).toBeNull();
    }
    // fields missing altogether, as in an object the parser did not make
    const gone = undefined as unknown as number;
    expect(breakEvenCredits({ ...current, monthly_credits: gone }, next, TOPUP)).toBeNull();
    expect(breakEvenCredits({ ...current, price_cents: gone }, next, TOPUP)).toBeNull();
    expect(breakEvenCredits(current, { ...next, price_cents: gone }, TOPUP)).toBeNull();
    expect(breakEvenCredits(current, next, { ...TOPUP, credits_per_usd: gone })).toBeNull();
  });

  const planArb = fc.record({
    key: fc.constant("p"),
    label: fc.constant("P"),
    rank: fc.integer({ min: 1, max: 9 }),
    monthly_credits: fc.integer({ min: 0, max: 100_000 }),
    price_cents: fc.integer({ min: 0, max: 100_000 }),
    launch_price_cents: fc.constant(null),
    includes: fc.constant([]),
  });

  it("is above what the plan already includes and is the cost-parity point, for any prices and rate (property)", () => {
    fc.assert(
      fc.property(
        planArb,
        fc.integer({ min: 1, max: 100_000 }), // how much dearer the next plan is, in cents
        fc.double({ min: 0.5, max: 1000, noNaN: true }), // credits per dollar
        (current, extraCents, rate) => {
          const next = { ...current, price_cents: current.price_cents + extraCents };
          const topup = { ...TOPUP, credits_per_usd: rate };
          const at = breakEvenCredits(current, next, topup);
          expect(at).not.toBeNull();
          expect(at!).toBeGreaterThan(current.monthly_credits);
          expect(costWithTopups(current, at!, topup)).toBeCloseTo(next.price_cents, 6);
          expect(costWithTopups(current, at! + 1, topup)).toBeGreaterThan(next.price_cents);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("rises with the price gap and with the top-up rate (property)", () => {
    fc.assert(
      fc.property(
        planArb,
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (current, gap, widerBy, rate, fasterBy) => {
          const at = (cents: number, perUsd: number) =>
            breakEvenCredits(
              current,
              { ...current, price_cents: current.price_cents + cents },
              { ...TOPUP, credits_per_usd: perUsd },
            )!;
          expect(at(gap + widerBy, rate)).toBeGreaterThan(at(gap, rate));
          expect(at(gap, rate + fasterBy)).toBeGreaterThan(at(gap, rate));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("never hands back a number that is not finite, whatever it is given (property)", () => {
    const anything = fc.oneof(
      fc.double(),
      fc.constantFrom(0, -0, 1, -1, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE),
    );
    fc.assert(
      fc.property(anything, anything, anything, anything, (credits, price, nextPrice, rate) => {
        const at = breakEvenCredits(
          { ...LOWEST, monthly_credits: credits, price_cents: price },
          { ...LOWEST, price_cents: nextPrice },
          { ...TOPUP, credits_per_usd: rate },
        );
        if (at !== null) {
          expect(Number.isFinite(at)).toBe(true);
          expect(at).toBeGreaterThan(credits);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

describe("maxNudge", () => {
  it("appears exactly when this plan plus the typed top-up costs at least as much as the next plan, for every plan and every amount the server allows", () => {
    let shown = 0;
    let hidden = 0;
    for (const plan of byRank) {
      const next = nextOf(plan);
      for (let usd = TOPUP.min_usd; usd <= TOPUP.max_usd; usd++) {
        const nudge = nudgeFor(onPlan(plan.key), usd);
        const expected = next !== undefined && plan.price_cents + usd * 100 >= next.price_cents;
        expect(nudge !== null, `${plan.key} + $${usd}`).toBe(expected);
        if (nudge === null) {
          hidden++;
          continue;
        }
        shown++;
        expect(nudge.nextPlan).toEqual(next);
        expect(nudge.projectedCredits).toBe(plan.monthly_credits + usd * TOPUP.credits_per_usd);
        expect(nudge.breakEven).toBeGreaterThan(plan.monthly_credits);
        expect(nudge.breakEven).toBeLessThanOrEqual(nudge.projectedCredits);
        expect(nudge.breakEven).toBeLessThan(nudge.nextPlan.monthly_credits);
      }
    }
    // it has to have seen both sides, or it proves nothing
    expect(shown).toBeGreaterThan(0);
    expect(hidden).toBeGreaterThan(0);
  });

  it("never speaks for the top plan, whatever is typed: nothing is above it", () => {
    for (let usd = TOPUP.min_usd; usd <= TOPUP.max_usd; usd++) {
      expect(nudgeFor(onPlan(TOP.key), usd), `$${usd}`).toBeNull();
    }
  });

  it("never speaks without a plan it could be about", () => {
    const biggest = TOPUP.max_usd;
    expect(nudgeFor(onPlan(LOWEST.key), biggest)).not.toBeNull(); // the same account does hear it
    expect(nudgeFor({ ...STATE_SUBSCRIBED, subscription: null }, biggest)).toBeNull();
    expect(nudgeFor(onPlan(null), biggest)).toBeNull(); // a subscription that names no plan
    expect(nudgeFor(onPlan("a-plan-the-list-does-not-have"), biggest)).toBeNull();
    const missing = { ...STATE_SUBSCRIBED, subscription: undefined as unknown as null };
    expect(nudgeFor(missing, biggest)).toBeNull();
  });

  it("speaks only for the two statuses a person can still top up in", () => {
    for (const status of ["active", "past_due"]) {
      expect(nudgeFor(onPlan(LOWEST.key, {}, { status }), TOPUP.max_usd), status).not.toBeNull();
    }
    const others = ["on_hold", "paused", "cancelled", "expired", "failed", "pending", ""];
    for (const status of [...others, "ACTIVE", " active", "past due", "brand_new"]) {
      const nudge = nudgeFor(onPlan(LOWEST.key, {}, { status }), TOPUP.max_usd);
      expect(nudge, JSON.stringify(status)).toBeNull();
    }
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== "active" && s !== "past_due"),
        (status) => {
          expect(nudgeFor(onPlan(LOWEST.key, {}, { status }), TOPUP.max_usd)).toBeNull();
        },
      ),
    );
  });

  it("stays silent when the server says the person may not top up, or may not buy at all", () => {
    const base = onPlan(LOWEST.key);
    const biggest = TOPUP.max_usd;
    expect(nudgeFor(base, biggest)).not.toBeNull();
    expect(nudgeFor({ ...base, can_topup: false }, biggest)).toBeNull();
    expect(nudgeFor({ ...base, blocked: true }, biggest)).toBeNull();
    expect(nudgeFor({ ...base, can_topup: false, blocked: true }, biggest)).toBeNull();
    const gone = undefined as unknown as boolean;
    expect(nudgeFor({ ...base, can_topup: gone }, biggest)).toBeNull();
    expect(nudgeFor({ ...base, blocked: gone }, biggest)).toBeNull();
  });

  it("ignores an amount that is missing, not whole dollars, or outside the range the server allows", () => {
    const state = onPlan(LOWEST.key);
    expect(nudgeFor(state, TOPUP.max_usd)).not.toBeNull();
    const refused = [
      null,
      0,
      -1,
      -TOPUP.max_usd,
      NaN,
      Infinity,
      -Infinity,
      TOPUP.min_usd - 1,
      TOPUP.max_usd + 1,
      TOPUP.max_usd + 0.5,
      0.5,
      1e-9,
      1e9,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_VALUE,
    ];
    for (const usd of refused) expect(nudgeFor(state, usd), String(usd)).toBeNull();
  });

  it("only ever speaks for an amount the server would accept, and always with finite numbers (property)", () => {
    const typed = fc.oneof(fc.double(), fc.integer({ min: -10, max: 200 }), fc.constant(null));
    fc.assert(
      fc.property(typed, (usd) => {
        const nudge = nudgeFor(onPlan(LOWEST.key), usd);
        if (nudge === null) return;
        expect(Number.isInteger(usd)).toBe(true);
        expect(usd).toBeGreaterThanOrEqual(TOPUP.min_usd);
        expect(usd).toBeLessThanOrEqual(TOPUP.max_usd);
        expect(Number.isFinite(nudge.projectedCredits)).toBe(true);
        expect(Number.isFinite(nudge.breakEven)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("takes the amount exactly as the page's own parser reads the text", () => {
    const state = onPlan(LOWEST.key);
    const next = nextOf(LOWEST)!;
    const texts = ["", " ", "abc", "9", "10", " 14 ", "14", "13", "25", "00050", "50", "51"];
    for (const text of [...texts, "25.5", "1e1", "-20", "+20", "１４", "99999"]) {
      const usd = parseTopupDollars(text, TOPUP);
      const expected = usd !== null && LOWEST.price_cents + usd * 100 >= next.price_cents;
      expect(nudgeFor(state, usd) !== null, JSON.stringify(text)).toBe(expected);
    }
  });

  it("recommends only the plan one rank up, however the list is ordered or numbered", () => {
    const small = makePlan("a", 10, 1000, 1000);
    const middle = makePlan("b", 20, 5000, 2000);
    const large = makePlan("c", 30, 9000, 3000);
    for (const listed of [
      [large, small, middle],
      [small, middle, large],
      [middle, large, small],
    ]) {
      const plans = { ...PLANS, plans: listed, topup: SMALL_TOPUP };
      expect(maxNudge({ state: onPlan("a"), plans, usd: 10 })?.nextPlan.key).toBe("b");
      expect(maxNudge({ state: onPlan("b"), plans, usd: 10 })?.nextPlan.key).toBe("c");
      // the top is the top, wherever it is listed
      expect(maxNudge({ state: onPlan("c"), plans, usd: 50 })).toBeNull();
    }
  });

  it("ignores a plan whose rank is not a number, and settles two plans of one rank the same way in any order", () => {
    const small = makePlan("a", 10, 1000, 1000);
    const twinX = makePlan("x", 20, 5000, 2000);
    const twinY = makePlan("y", 20, 5000, 2000);
    const unranked = makePlan("z", NaN, 9000, 1500);
    for (const listed of [
      [small, twinX, twinY, unranked],
      [unranked, twinY, twinX, small],
    ]) {
      const plans = { ...PLANS, plans: listed, topup: SMALL_TOPUP };
      expect(maxNudge({ state: onPlan("a"), plans, usd: 10 })?.nextPlan.key).toBe("x");
    }
  });

  it("gives the same answer whatever order the server lists the plans in (property)", () => {
    const n = PLANS.plans.length;
    fc.assert(
      fc.property(
        fc.shuffledSubarray([...PLANS.plans], { minLength: n, maxLength: n }),
        fc.constantFrom(...byRank.map((p) => p.key)),
        fc.integer({ min: TOPUP.min_usd, max: TOPUP.max_usd }),
        (listed, key, usd) => {
          const state = onPlan(key);
          const reordered = maxNudge({ state, plans: { ...PLANS, plans: listed }, usd });
          expect(reordered).toEqual(nudgeFor(state, usd));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("once it appears it stays as the amount grows: more credits never make the next plan look worse", () => {
    for (const plan of byRank) {
      let seen = false;
      for (let usd = TOPUP.min_usd; usd <= TOPUP.max_usd; usd++) {
        const shown = nudgeFor(onPlan(plan.key), usd) !== null;
        if (seen) expect(shown, `${plan.key} at $${usd}`).toBe(true);
        seen = seen || shown;
      }
    }
  });

  it("never calls the next plan cheaper when it does not even include the break-even", () => {
    // $30 more a month buys only 500 more plan credits, while $30 of top-ups buys 3000: the dearer way.
    const small = makePlan("a", 1, 1000, 1000);
    const dear = makePlan("b", 2, 1500, 4000);
    const plans = { ...PLANS, plans: [small, dear], topup: SMALL_TOPUP };
    const breakEven = breakEvenCredits(small, dear, SMALL_TOPUP)!;
    // the premise: past the break-even the next plan really is the dearer one
    expect(breakEven).toBeGreaterThan(dear.monthly_credits);
    expect(costWithTopups(dear, breakEven, SMALL_TOPUP)).toBeGreaterThan(
      costWithTopups(small, breakEven, SMALL_TOPUP),
    );
    for (let usd = SMALL_TOPUP.min_usd; usd <= SMALL_TOPUP.max_usd; usd++) {
      expect(maxNudge({ state: onPlan("a"), plans, usd }), `$${usd}`).toBeNull();
    }
  });

  it("works from the regular prices: the introductory price, and the first-time-buyer flag, change nothing", () => {
    const base = nudgeFor(onPlan(LOWEST.key), TOPUP.max_usd);
    expect(base).not.toBeNull();
    const cheapened = {
      ...PLANS,
      plans: PLANS.plans.map((p) => ({ ...p, launch_price_cents: 1 })),
    };
    const state = onPlan(LOWEST.key, { launch_eligible: true });
    const priced = maxNudge({ state, plans: cheapened, usd: TOPUP.max_usd });
    expect(priced?.breakEven).toBe(base?.breakEven);
    expect(priced?.projectedCredits).toBe(base?.projectedCredits);
    expect(priced?.nextPlan.key).toBe(base?.nextPlan.key);
  });
});

describe("renewalProcessing", () => {
  const DUE = SUB.renews_at!;
  const active = (over: Partial<SubscriptionView> = {}): SubscriptionView => ({ ...SUB, ...over });

  it("is silent until the renewal date has passed, and says so from the moment after", () => {
    for (const offset of [-30 * 24 * HOUR, -HOUR, -1, 0]) {
      expect(renewalProcessing(SUB, DUE + offset), `${offset}s`).toBeNull();
    }
    expect(renewalProcessing(SUB, DUE + 0.001)).toEqual({ since: DUE, stale: false });
    expect(renewalProcessing(SUB, DUE + 1)).toEqual({ since: DUE, stale: false });
  });

  it("is calm for the first 72 hours, which cover a slow bank's debit at 48 to 51, and stale only after them", () => {
    expect(RENEWAL_STALE_AFTER_SECONDS).toBe(72 * HOUR);
    for (const hours of [1, 24, 48, 49, 50, 51, 71, 72]) {
      const late = renewalProcessing(SUB, DUE + hours * HOUR);
      expect(late, `${hours}h`).toEqual({ since: DUE, stale: false });
    }
    for (const seconds of [72 * HOUR + 1, 73 * HOUR, 96 * HOUR, 30 * 24 * HOUR]) {
      const late = renewalProcessing(SUB, DUE + seconds);
      expect(late, `${seconds}s`).toEqual({ since: DUE, stale: true });
    }
  });

  it("is for a plainly active plan only: every other status, however unfamiliar, gets nothing", () => {
    const late = DUE + 49 * HOUR;
    expect(renewalProcessing(active(), late)).not.toBeNull();
    const others = ["past_due", "on_hold", "paused", "cancelled", "expired", "failed", "pending"];
    for (const status of [...others, "", "ACTIVE", " active", "brand_new"]) {
      expect(renewalProcessing(active({ status }), late), JSON.stringify(status)).toBeNull();
    }
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== "active"),
        (status) => {
          expect(renewalProcessing(active({ status }), late)).toBeNull();
        },
      ),
    );
  });

  it("says nothing for a plan that is set to end, at any time, or when that is not known", () => {
    for (const cancels_at of [DUE, DUE + 1, 0, -1, 1e12]) {
      for (const offset of [1, 49 * HOUR, 73 * HOUR, 400 * 24 * HOUR]) {
        const late = renewalProcessing(active({ cancels_at }), DUE + offset);
        expect(late, `ends ${cancels_at}, ${offset}s on`).toBeNull();
      }
    }
    const ending = stateOf("state_cancelling").subscription;
    expect(ending?.cancels_at).not.toBeNull(); // the captured account really is ending
    expect(renewalProcessing(ending, DUE + 49 * HOUR)).toBeNull();
    const unsure = active({ cancels_at: undefined as unknown as null });
    expect(renewalProcessing(unsure, DUE + 49 * HOUR)).toBeNull();
  });

  it("needs a real renewal date", () => {
    const missing = undefined as unknown as null;
    const text = String(DUE) as unknown as number; // the right number, in the wrong type
    for (const renews_at of [null, NaN, Infinity, -Infinity, missing, text]) {
      const late = renewalProcessing(active({ renews_at }), DUE + 49 * HOUR);
      expect(late, String(renews_at)).toBeNull();
    }
  });

  it("needs a real clock reading, and treats a huge one as simply very late", () => {
    for (const now of [NaN, Infinity, -Infinity]) {
      expect(renewalProcessing(SUB, now), String(now)).toBeNull();
    }
    expect(renewalProcessing(SUB, undefined as unknown as number)).toBeNull();
    expect(renewalProcessing(SUB, Number.MAX_VALUE)).toEqual({ since: DUE, stale: true });
  });

  it("says nothing without a subscription", () => {
    expect(renewalProcessing(null, DUE + 49 * HOUR)).toBeNull();
    expect(renewalProcessing(undefined as unknown as null, DUE + 49 * HOUR)).toBeNull();
  });

  it("never un-says it: once late it stays late, and once stale it stays stale (property)", () => {
    const time = fc.double({ min: DUE - 10 * 24 * HOUR, max: DUE + 10 * 24 * HOUR, noNaN: true });
    fc.assert(
      fc.property(time, time, (a, b) => {
        const first = renewalProcessing(SUB, Math.min(a, b));
        const second = renewalProcessing(SUB, Math.max(a, b));
        if (first === null) return;
        expect(second).not.toBeNull();
        if (first.stale) expect(second?.stale).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("fits every captured account: only a plainly active plan with no end date ever gets it", () => {
    const names = Object.keys(samples).filter((n) => n.startsWith("state_"));
    let got = 0;
    for (const name of names) {
      const sub = stateOf(name).subscription;
      const late = renewalProcessing(sub, DUE + 49 * HOUR);
      const plain = sub !== null && sub.status === "active" && sub.cancels_at === null;
      expect(late !== null, name).toBe(plain);
      if (late !== null) got++;
    }
    expect(got).toBeGreaterThan(0);
    expect(got).toBeLessThan(names.length); // and some were left alone, or it says it to everyone
  });
});

describe("the words", () => {
  const dateOf = (seconds: number) => `D${seconds}`;
  const next = makePlan("z", 9, 7777, 4242);
  const nudge = { nextPlan: next, breakEven: 5555.4, projectedCredits: 6666.6 };

  it("puts each figure where it belongs, rounds the estimates, and says 'about' before both", () => {
    const text = maxNudgeMessage(nudge, {
      currentLabel: "Alpha",
      credits: (n) => `<${n}c>`,
      usd: (cents) => `<${cents}p>`,
    });
    expect(text).toContain("add up to about <6667c> credits this month");
    expect(text).toContain("Z includes <7777c> credits for <4242p> a month");
    expect(text).toContain(
      "costs less than Alpha plus top-ups above about <5555c> credits a month",
    );
  });

  it("writes no figure of its own: every number in a sentence is handed in", () => {
    const blank = { currentLabel: "Alpha", credits: () => "#", usd: () => "#" };
    expect(maxNudgeMessage(nudge, blank)).not.toMatch(/\d/);
    const calm = renewalProcessingMessage({ since: 1, stale: false }, { formatDate: () => "#" });
    const stale = renewalProcessingMessage({ since: 1, stale: true }, { formatDate: () => "#" });
    expect(calm).not.toMatch(/\d/);
    expect(stale).not.toMatch(/\d/);
  });

  it("claims no saving: the only money in the nudge is the next plan's own price", () => {
    const text = maxNudgeMessage(nudge, {
      currentLabel: "Alpha",
      credits: String,
      usd: (cents) => `$${cents / 100}`,
    });
    expect(text.match(/\$/g)).toHaveLength(1);
    expect(text).not.toMatch(/\bsav/i);
  });

  it("the renewal note is calm at first, and when late says so and gives the support address", () => {
    const since = SUB.renews_at!;
    const calm = renewalProcessingMessage({ since, stale: false }, { formatDate: dateOf });
    expect(calm).toMatch(/^Renewal processing/);
    expect(calm).toMatch(/current credits keep working/);
    expect(calm).not.toContain(SUPPORT);
    expect(calm).not.toMatch(/longer than expected/);
    const stale = renewalProcessingMessage({ since, stale: true }, { formatDate: dateOf });
    expect(stale).toMatch(/^Renewal processing/);
    expect(stale).toMatch(/longer than expected/);
    expect(stale).toContain(SUPPORT);
    expect(stale).toContain(dateOf(since));
    expect(stale).not.toMatch(/keep working/); // it cannot promise that any more
  });
});

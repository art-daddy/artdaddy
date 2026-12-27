// The Best Value tag and the lines a downgrade gives up, as rules over generated plan lists. The real prices are never
// the subject here: today Max wins by about 1% over Pro, so a test of that answer would pin a price, not the rule.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { bestValuePlan, lostLines, shownPriceCents } from "./bestValue";
import type { PlanInfo, PlanLine } from "./types";

/** A plan's terms as a server could send them. The small value sets make equal credits per dollar common, so ties are
 *  tried; the wide ones try everything else. A price of 0 stands for a plan shown at $0, as Free is. */
const terms = fc.record({
  rank: fc.integer({ min: -3, max: 12 }),
  monthly_credits: fc.oneof(
    fc.integer({ min: 0, max: 12 }).map((n) => n * 500),
    fc.integer({ min: 0, max: 1_000_000 }),
  ),
  price_cents: fc.oneof(
    fc.constantFrom(0, 500, 1000, 1500, 3000),
    fc.integer({ min: 0, max: 100_000 }),
  ),
  launch_price_cents: fc.option(
    fc.oneof(fc.constantFrom(0, 500, 1000, 1500), fc.integer({ min: 0, max: 100_000 })),
    { nil: null },
  ),
});
type Terms = typeof terms extends fc.Arbitrary<infer T> ? T : never;

const asPlans = (rows: readonly Terms[]): PlanInfo[] =>
  rows.map((row, i) => ({ key: `plan${i}`, label: `Plan ${i}`, includes: [], ...row }));

/** Plans with distinct ranks, as the server's plan file has them, in any order. */
const plansArb = fc.uniqueArray(terms, { selector: (t) => t.rank, maxLength: 6 }).map(asPlans);
/** Plans whose ranks may repeat: a server mistake the screen must still survive. */
const loosePlansArb = fc.array(terms, { maxLength: 6 }).map(asPlans);

/** What the column shows, from the rule as the scrum master wrote it: the launch price while the launch offer is shown
 *  (and the plan has one), else the regular price. */
const shown = (plan: PlanInfo, launch: boolean): number =>
  launch && plan.launch_price_cents !== null ? plan.launch_price_cents : plan.price_cents;

/** Credits per dollar of `a` against `b` at the shown prices, exactly (no division): 1 when `a` gives more. */
const compare = (a: PlanInfo, b: PlanInfo, launch: boolean): number => {
  const ab = BigInt(a.monthly_credits) * BigInt(shown(b, launch));
  const ba = BigInt(b.monthly_credits) * BigInt(shown(a, launch));
  return ab === ba ? 0 : ab > ba ? 1 : -1;
};

const chosen = (plans: readonly PlanInfo[], launch: boolean): PlanInfo | undefined => {
  const key = bestValuePlan(plans, launch);
  return plans.find((plan) => plan.key === key);
};

describe("the Best Value plan", () => {
  it("is exactly one plan shown above $0 whenever there is one", () => {
    fc.assert(
      fc.property(loosePlansArb, fc.boolean(), (plans, launch) => {
        fc.pre(plans.some((plan) => shown(plan, launch) > 0));
        const key = bestValuePlan(plans, launch);
        const matches = plans.filter((plan) => plan.key === key);
        expect(matches).toHaveLength(1);
        expect(shown(matches[0], launch)).toBeGreaterThan(0);
      }),
    );
  });

  it("is no plan at all when no plan is shown above $0, as on a list with only Free", () => {
    const free = (row: Terms): Terms => ({
      ...row,
      price_cents: 0,
      launch_price_cents: row.launch_price_cents === null ? null : 0,
    });
    fc.assert(
      fc.property(fc.array(terms.map(free), { maxLength: 6 }), fc.boolean(), (rows, launch) => {
        expect(bestValuePlan(asPlans(rows), launch)).toBeNull();
      }),
    );
    // A plan is judged at the price it is shown at: free during the launch offer is free.
    const launchFree = asPlans([
      { rank: 1, monthly_credits: 500, price_cents: 1000, launch_price_cents: 0 },
    ]);
    expect(bestValuePlan(launchFree, true)).toBeNull();
    expect(bestValuePlan(launchFree, false)).toBe("plan0");
  });

  it("gives at least as many credits per dollar, at the shown price, as every other plan with a price", () => {
    fc.assert(
      fc.property(loosePlansArb, fc.boolean(), (plans, launch) => {
        const best = chosen(plans, launch);
        fc.pre(best !== undefined);
        for (const plan of plans) {
          if (shown(plan, launch) > 0)
            expect(compare(best!, plan, launch), plan.key).toBeGreaterThanOrEqual(0);
        }
      }),
    );
  });

  it("goes, when plans give the same credits per dollar, to the higher plan", () => {
    fc.assert(
      fc.property(loosePlansArb, fc.boolean(), (plans, launch) => {
        const best = chosen(plans, launch);
        fc.pre(best !== undefined);
        for (const plan of plans) {
          if (shown(plan, launch) > 0 && compare(plan, best!, launch) === 0) {
            expect(plan.rank, plan.key).toBeLessThanOrEqual(best!.rank);
          }
        }
      }),
    );
    // The example the rule was written for: the same rate, and the higher plan wins whichever comes first.
    const tied = asPlans([
      { rank: 2, monthly_credits: 6000, price_cents: 3000, launch_price_cents: null },
      { rank: 1, monthly_credits: 3000, price_cents: 1500, launch_price_cents: null },
    ]);
    expect(bestValuePlan(tied, false)).toBe("plan0");
    expect(bestValuePlan([...tied].reverse(), false)).toBe("plan0");
  });

  it("does not depend on the order the plans come in", () => {
    fc.assert(
      fc.property(plansArb, fc.boolean(), fc.nat(), (plans, launch, turn) => {
        const at = plans.length === 0 ? 0 : turn % plans.length;
        const rotated = [...plans.slice(at), ...plans.slice(0, at)];
        const key = bestValuePlan(plans, launch);
        expect(bestValuePlan([...plans].reverse(), launch)).toBe(key);
        expect(bestValuePlan(rotated, launch)).toBe(key);
      }),
    );
  });

  it("weighs a plan at its launch price only while the launch offer is shown", () => {
    fc.assert(
      fc.property(plansArb, (plans) => {
        // Shown at regular prices, the launch prices change nothing.
        const otherLaunch = plans.map((plan) => ({
          ...plan,
          launch_price_cents: plan.launch_price_cents === null ? 1 : null,
        }));
        expect(bestValuePlan(otherLaunch, false)).toBe(bestValuePlan(plans, false));
        // Shown at launch prices, each plan counts as if its launch price (or, without one, its price) were its price.
        const atLaunch = plans.map((plan) => ({
          ...plan,
          price_cents: plan.launch_price_cents ?? plan.price_cents,
          launch_price_cents: null,
        }));
        expect(bestValuePlan(plans, true)).toBe(bestValuePlan(atLaunch, false));
      }),
    );
  });

  it("is judged at the price the column shows", () => {
    fc.assert(
      fc.property(plansArb, fc.boolean(), (plans, launch) => {
        for (const plan of plans) expect(shownPriceCents(plan, launch)).toBe(shown(plan, launch));
      }),
    );
  });
});

describe("the lines a downgrade gives up", () => {
  const line = fc.record({
    id: fc.constantFrom(
      "generation",
      "credits_renew",
      "topups",
      "branding_off",
      "priority",
      "editor",
    ),
    text: fc.string({ maxLength: 12 }),
  });
  const list = fc.uniqueArray(line, { selector: (l) => l.id, maxLength: 6 });

  it("are the current plan's lines whose id the lower plan does not list, in the current plan's order", () => {
    fc.assert(
      fc.property(list, list, (from, to) => {
        const lost = lostLines(from, to);
        const listed = (l: PlanLine) => to.some((other) => other.id === l.id);
        // Every line of the current plan is either kept by the lower plan or lost, never both, never neither.
        for (const l of from) expect(lost.includes(l), l.id).toBe(!listed(l));
        // Nothing else is lost, and the order is the current plan's.
        expect(lost).toEqual(from.filter((l) => lost.includes(l)));
      }),
    );
  });

  it("goes by the line's id, so the same line in other words is not lost", () => {
    const from: PlanLine[] = [
      { id: "branding_off", text: "Remove watermark" },
      { id: "topups", text: "Add credits at any time" },
    ];
    const to: PlanLine[] = [
      { id: "branding_off", text: "No watermark" },
      { id: "other", text: "Add credits at any time" },
    ];
    expect(lostLines(from, to)).toEqual([from[1]]);
    expect(lostLines(from, from)).toEqual([]);
    expect(lostLines(from, [])).toEqual(from);
  });
});

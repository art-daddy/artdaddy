// Where a paid plan stands (./planStatus), over every status and every set of dates: only an active plan names a renewal
// or a date, and a plan whose payment is owed reads as overdue whatever dates come with it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { formatDate } from "./format";
import { planFact, scheduledSwitchSentence, switchStillBacked } from "./planStatus";

const OWED = ["past_due", "on_hold"];
const KNOWN = ["active", ...OWED, "paused", "pending", "cancelled", "expired", "failed"];
const status = fc.oneof(fc.constantFrom(...KNOWN), fc.string({ maxLength: 12 }));
// Epoch seconds, 2020 to 2039.
const when = fc.option(fc.integer({ min: 1_577_836_800, max: 2_208_988_800 }), { nil: null });
// Plan names carry no digits, so a digit in what is said can only be a date the code put there.
const toLabel = fc.constantFrom("Starter", "Pro", "Max", "Creator Plus");
const subscription = fc.record({
  status,
  renews_at: when,
  cancels_at: when,
  scheduled_plan: fc.option(fc.constantFrom("starter", "pro", "max"), { nil: null }),
  scheduled_at: when,
});

describe("a plan that is not active", () => {
  it("is said with no renewal, no end and no date, whatever dates come with it", () => {
    fc.assert(
      fc.property(subscription, toLabel, (sub, to) => {
        fc.pre(sub.status !== "active");
        const fact = planFact(sub);
        const said = [fact?.label, fact?.value, scheduledSwitchSentence(sub, to)].join(" ");
        expect(said).not.toMatch(/renew|ends? on/i);
        expect(said).not.toMatch(/\d/);
      }),
    );
  });

  it("reads 'Payment: Overdue', as a warning, while its payment is owed", () => {
    fc.assert(
      fc.property(subscription, fc.constantFrom(...OWED), (sub, owed) => {
        expect(planFact({ ...sub, status: owed })).toEqual({
          label: "Payment",
          value: "Overdue",
          warn: true,
        });
      }),
    );
  });
});

it.each([...KNOWN, "brand_new"])(
  "warns of a plan that is %s only if its payment is owed",
  (status) => {
    fc.assert(
      fc.property(subscription, (sub) => {
        expect(planFact({ ...sub, status })?.warn === true).toBe(OWED.includes(status));
      }),
    );
  },
);

describe("an active plan", () => {
  it("names the day it ends when it was set to end, and never that it renews", () => {
    fc.assert(
      fc.property(
        subscription,
        fc.integer({ min: 1_577_836_800, max: 2_208_988_800 }),
        (sub, end) => {
          expect(planFact({ ...sub, status: "active", cancels_at: end })).toEqual({
            label: "Ends on",
            value: formatDate(end),
            warn: false,
          });
        },
      ),
    );
  });

  it("names the day it renews when it was not set to end, and says nothing without one", () => {
    fc.assert(
      fc.property(subscription, (sub) => {
        const fact = planFact({ ...sub, status: "active", cancels_at: null });
        if (sub.renews_at === null) expect(fact).toBeNull();
        else
          expect(fact).toEqual({
            label: "Renews on",
            value: formatDate(sub.renews_at),
            warn: false,
          });
      }),
    );
  });

  it("names the day a switch of plan happens, or its next renewal when the switch has no day", () => {
    fc.assert(
      fc.property(subscription, toLabel, (sub, to) => {
        const said = scheduledSwitchSentence(
          { ...sub, status: "active", scheduled_plan: "starter" },
          to,
        );
        if (sub.scheduled_at === null) expect(said).toMatch(/next renewal/);
        else expect(said).toContain(formatDate(sub.scheduled_at));
      }),
    );
  });
});

it("names the plan a switch goes to in every status, and says nothing of a switch that is not set", () => {
  fc.assert(
    fc.property(subscription, toLabel, (sub, to) => {
      const said = scheduledSwitchSentence(sub, to);
      if (sub.scheduled_plan === null) expect(said).toBeNull();
      else expect(said).toContain(` ${to}`);
    }),
  );
});

// What the person was told when they set a switch of plan names the switch and its date; each read of the account
// after it says whether that still stands.
describe("a switch of plan the person was told about", () => {
  const key = fc.constantFrom("starter", "pro", "max");
  const read = fc.record({
    status,
    plan: fc.option(key, { nil: null }),
    scheduled_plan: fc.option(key, { nil: null }),
  });
  const before = fc.option(read, { nil: null });

  it("is backed by no plan that is not active, and by no plan at all", () => {
    fc.assert(
      fc.property(before, read, key, (previous, next, to) => {
        fc.pre(next.status !== "active");
        expect(switchStillBacked(previous, next, to)).toBe(false);
        expect(switchStillBacked(previous, null, to)).toBe(false);
      }),
    );
  });

  it("is backed by no plan that is already the one it switches to", () => {
    fc.assert(
      fc.property(before, read, key, (previous, next, to) => {
        expect(switchStillBacked(previous, { ...next, plan: to }, to)).toBe(false);
      }),
    );
  });

  it("is backed by an active plan that has the switch set", () => {
    fc.assert(
      fc.property(before, read, key, (previous, next, to) => {
        fc.pre(next.plan !== to);
        expect(
          switchStillBacked(previous, { ...next, status: "active", scheduled_plan: to }, to),
        ).toBe(true);
      }),
    );
  });

  it("is still backed by an active read without the switch until a read has shown it, and not after", () => {
    fc.assert(
      fc.property(before, read, key, (previous, next, to) => {
        fc.pre(next.plan !== to && next.scheduled_plan !== to);
        const shown = previous !== null && previous.scheduled_plan === to;
        expect(switchStillBacked(previous, { ...next, status: "active" }, to)).toBe(!shown);
      }),
    );
  });
});

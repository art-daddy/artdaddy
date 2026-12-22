// Where a paid plan stands (./planStatus), over every status and every set of dates: only an active plan names a renewal
// or a date, and a plan whose payment is owed reads as overdue whatever dates come with it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { formatDate } from "./format";
import { planFact, scheduledSwitchSentence, toldSwitchAfter } from "./planStatus";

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

// What the person was told when they set a switch of plan names the switch and its day; each read of the account after
// it says whether that still stands.
describe("a switch of plan the person was told about", () => {
  const key = fc.constantFrom("starter", "pro", "max");
  const LABEL: Record<string, string> = { starter: "Starter", pro: "Pro", max: "Max" };
  const day = fc.integer({ min: 1_577_836_800, max: 2_208_988_800 });
  const told = fc.record({ plan: key, at: fc.option(day, { nil: null }), seen: fc.boolean() });
  const read = fc.record({
    status,
    plan: fc.option(key, { nil: null }),
    cancels_at: when,
    scheduled_plan: fc.option(key, { nil: null }),
    scheduled_at: when,
  });
  // A read the switch could stand on: an active plan that is not set to end.
  const live = read.map((r) => ({ ...r, status: "active", cancels_at: null }));

  it("does not stand on no read, a plan that is not active, a plan already switched, or one set to end", () => {
    fc.assert(
      fc.property(told, read, day, fc.boolean(), (t, r, end, knows) => {
        expect(toldSwitchAfter(t, null, knows)).toBeNull();
        if (r.status !== "active") expect(toldSwitchAfter(t, r, knows)).toBeNull();
        const active = { ...r, status: "active" };
        expect(toldSwitchAfter(t, { ...active, plan: t.plan }, knows)).toBeNull();
        expect(toldSwitchAfter(t, { ...active, cancels_at: end }, knows)).toBeNull();
      }),
    );
  });

  it("stands on a read asked for before it was set, whatever switch that read shows, and is not seen by it", () => {
    fc.assert(
      fc.property(told, live, (t, r) => {
        fc.pre(r.plan !== t.plan);
        expect(toldSwitchAfter(t, r, false)).toBe(t);
      }),
    );
  });

  it("does not stand on a read from after it that shows another switch", () => {
    fc.assert(
      fc.property(told, live, key, (t, r, other) => {
        fc.pre(r.plan !== t.plan && other !== t.plan);
        expect(toldSwitchAfter(t, { ...r, scheduled_plan: other }, true)).toBeNull();
      }),
    );
  });

  it("does not stand on a read from after it that shows this switch on another day", () => {
    fc.assert(
      fc.property(told, live, day, day, (t, r, at, other) => {
        fc.pre(r.plan !== t.plan && formatDate(other) !== formatDate(at));
        const onAnotherDay = { ...r, scheduled_plan: t.plan, scheduled_at: other };
        expect(toldSwitchAfter({ ...t, at }, onAnotherDay, true)).toBeNull();
      }),
    );
  });

  it("stands on a read from after it that shows this switch, and is seen; the screen's line then names this plan and day", () => {
    fc.assert(
      fc.property(told, live, fc.boolean(), (t, r, dated) => {
        fc.pre(r.plan !== t.plan);
        const shows = { ...r, scheduled_plan: t.plan, scheduled_at: dated ? t.at : null };
        expect(toldSwitchAfter(t, shows, true)).toEqual({ ...t, seen: true });
        const line = scheduledSwitchSentence(shows, LABEL[t.plan]);
        expect(line).toContain(LABEL[t.plan]);
        if (shows.scheduled_at !== null) expect(line).toContain(formatDate(shows.scheduled_at));
      }),
    );
  });

  it("stands on a read from after it without a switch until a read has shown it, and not after", () => {
    fc.assert(
      fc.property(told, live, (t, r) => {
        fc.pre(r.plan !== t.plan);
        expect(toldSwitchAfter(t, { ...r, scheduled_plan: null }, true)).toBe(t.seen ? null : t);
      }),
    );
  });

  it("compares days as the screen shows them: the same day to another second stands, the next day does not", () => {
    const t = { plan: "starter", at: 1_802_592_000, seen: false };
    const on = (at: number) => ({
      status: "active",
      plan: "pro",
      cancels_at: null,
      scheduled_plan: "starter",
      scheduled_at: at,
    });
    expect(toldSwitchAfter(t, on(t.at + 60), true)).toEqual({ ...t, seen: true });
    expect(toldSwitchAfter(t, on(t.at + 24 * 3600), true)).toBeNull();
  });
});

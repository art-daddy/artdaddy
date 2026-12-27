import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  formatDate,
  formatMoney,
  formatUsd,
  parseTopupDollars,
  planLabel,
  topupCredits,
} from "./format";
import fixtures from "./fixtures/server.json";
import { parsePlans } from "./parse";
import type { PlanInfo, TopupInfo } from "./types";

const TOPUP: TopupInfo = {
  label: "Top-up",
  min_usd: 10,
  max_usd: 50,
  credits_per_usd: 175,
  validity_months: 12,
};

describe("formatUsd", () => {
  it("writes whole dollars plainly and cents with two digits", () => {
    expect(formatUsd(1500)).toBe("$15");
    expect(formatUsd(1550)).toBe("$15.50");
    expect(formatUsd(1505)).toBe("$15.05");
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(99)).toBe("$0.99");
  });

  it("is the plan price exactly, for every plan the server has (property of the real catalogue)", () => {
    const { plans } = parsePlans((fixtures.samples as unknown as Record<string, unknown>).plans);
    for (const plan of plans) {
      const text = formatUsd(plan.price_cents);
      expect(Number(text.slice(1)) * 100).toBeCloseTo(plan.price_cents, 6);
    }
  });

  it("reads back as the same number of cents for any amount (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), (cents) => {
        expect(Math.round(Number(formatUsd(cents).slice(1)) * 100)).toBe(cents);
      }),
    );
  });
});

describe("formatMoney", () => {
  it("uses the currency's own number of decimals (a yen is not a hundredth of a yen)", () => {
    expect(formatMoney(2900, "USD")).toMatch(/29\.00/);
    expect(formatMoney(500, "JPY")).toMatch(/500/);
    expect(formatMoney(500, "JPY")).not.toMatch(/5\.00/);
  });

  it("still shows the amount for a currency code it cannot format", () => {
    expect(formatMoney(500, "not-a-currency")).toBe("5.00 not-a-currency");
  });
});

describe("formatDate", () => {
  it("is a calendar date in the person's own locale, from epoch seconds", () => {
    const text = formatDate(1_908_000_000); // mid-2030: the same year in every timezone
    expect(text).toMatch(/2030/);
  });
});

describe("planLabel", () => {
  const plans: PlanInfo[] = [
    {
      key: "pro",
      label: "Pro",
      rank: 2,
      monthly_credits: 3000,
      price_cents: 3500,
      launch_price_cents: null,
      includes: [],
    },
  ];

  it("uses the server's name for a plan", () => {
    expect(planLabel("pro", plans)).toBe("Pro");
  });

  it("uses the server's name even where it is not the key in capitals", () => {
    const renamed: PlanInfo[] = [{ ...plans[0], key: "pro_plus", label: "Pro Plus" }];
    expect(planLabel("pro_plus", renamed)).toBe("Pro Plus");
  });

  it("makes a readable name of a plan the list does not know, instead of showing nothing", () => {
    expect(planLabel("ultra", plans)).toBe("Ultra");
  });

  it("says 'your plan' when the plan is not known at all", () => {
    expect(planLabel(null, plans)).toBe("your plan");
    expect(planLabel("", plans)).toBe("your plan");
  });
});

describe("top-ups", () => {
  it("shows what a whole-dollar top-up is worth at the published rate", () => {
    expect(topupCredits(10, TOPUP)).toBe(1750);
    expect(topupCredits(50, TOPUP)).toBe(8750);
  });

  it("accepts a whole number of dollars inside the range, whatever surrounds it", () => {
    expect(parseTopupDollars("10", TOPUP)).toBe(10);
    expect(parseTopupDollars(" 25 ", TOPUP)).toBe(25);
    expect(parseTopupDollars("50", TOPUP)).toBe(50);
  });

  it("refuses everything the server would: outside the range, fractions, signs, exponents, letters", () => {
    for (const text of [
      "",
      " ",
      "9",
      "51",
      "0",
      "10.5",
      "10.0",
      "-10",
      "+10",
      "1e1",
      "ten",
      "10$",
      "$10",
      "１０",
      "10 0",
      "99999",
    ]) {
      expect(parseTopupDollars(text, TOPUP), JSON.stringify(text)).toBeNull();
    }
  });

  it("accepts exactly the integers from the minimum to the maximum (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100, max: 10_000 }), (n) => {
        const parsed = parseTopupDollars(String(n), TOPUP);
        expect(parsed).toBe(n >= TOPUP.min_usd && n <= TOPUP.max_usd ? n : null);
      }),
      { numRuns: 500 },
    );
  });

  it("follows the range the server publishes, not a number written here", () => {
    const wider = { ...TOPUP, min_usd: 5, max_usd: 200 };
    expect(parseTopupDollars("5", wider)).toBe(5);
    expect(parseTopupDollars("200", wider)).toBe(200);
    expect(parseTopupDollars("201", wider)).toBeNull();
  });
});

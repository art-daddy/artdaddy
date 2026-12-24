// The rules of a question about a change of plan (./planChange.ts), over any account and any plan list: what a question
// says is true of the account and the list it is shown beside, it goes when any of that stops being true and not before,
// and it counts as the one the person answered only when it would be put to them in the same words now.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  PLANS,
  PREVIEW_DOWNGRADE,
  PREVIEW_UPGRADE,
  STATE_SUBSCRIBED,
  stateOf,
} from "../test/billingKit";
import {
  downgradeQuestion,
  isChangeSeen,
  planQuestion,
  questionStands,
  sameQuestion,
  type PlanQuestion,
} from "./planChange";
import type { BillingState, PlanChangeView, PlanPreviewView, PlansView, SeenChange } from "./types";

const KEYS = PLANS.plans.map((plan) => plan.key);
const RENEWS_AT = STATE_SUBSCRIBED.subscription!.renews_at!;
const MONTH = 30 * 24 * 3600;

/** An account and a plan list, as far as a question about a change of plan could depend on them. */
interface World {
  /** A plan the list has, or one it does not. */
  plan: string;
  status: string;
  /** The plan it is set to switch to. */
  scheduled: string | null;
  /** It is set to end. */
  ends: boolean;
  /** The plan an upgrade that is not paid yet goes to. */
  waiting: string | null;
  changeable: boolean;
  blocked: boolean;
  renews: number | null;
  credits: number;
  prices: { [key: string]: number };
  listed: string[];
  /** The plans are ranked the other way round. */
  turned: boolean;
  /** How an upgrade is paid, and what it costs now. */
  collect: "payment_link" | "saved_method";
  amount: number;
  currency: string;
}

const price = fc.constantFrom(1500, 2900, 3100);
const FIELDS: { [Field in keyof World]: fc.Arbitrary<World[Field]> } = {
  plan: fc.constantFrom(...KEYS, "legacy"),
  status: fc.constantFrom("active", "past_due"),
  scheduled: fc.constantFrom(null, ...KEYS),
  ends: fc.boolean(),
  waiting: fc.constantFrom(null, ...KEYS),
  changeable: fc.constantFrom(true, true, true, false),
  blocked: fc.boolean(),
  renews: fc.constantFrom(RENEWS_AT, RENEWS_AT + MONTH, null),
  credits: fc.nat(1000),
  prices: fc.record(Object.fromEntries(KEYS.map((key) => [key, price]))),
  listed: fc.oneof(fc.constant(KEYS), fc.subarray(KEYS, { minLength: 1 })),
  turned: fc.constantFrom(false, false, false, true),
  collect: fc.constantFrom("payment_link", "saved_method"),
  amount: fc.constantFrom(1400, 1600),
  currency: fc.constantFrom("USD", "EUR"),
};
const world: fc.Arbitrary<World> = fc.record(FIELDS);
/** A world and what it has become, with a few things about it another way, or none. */
const thenAndLater = fc
  .tuple(world, world, fc.subarray(Object.keys(FIELDS) as (keyof World)[], { maxLength: 3 }))
  .map(([then, other, moved]): [World, World] => [
    then,
    { ...then, ...Object.fromEntries(moved.map((field) => [field, other[field]])) },
  ]);
const target = fc.constantFrom(...KEYS);

const accountIn = (w: World): BillingState => ({
  ...STATE_SUBSCRIBED,
  can_change_plan: w.changeable,
  blocked: w.blocked,
  pending_change:
    w.waiting === null
      ? null
      : { to_plan: w.waiting, payment_link: "https://pay.example/1", expires_at: null },
  subscription: {
    ...STATE_SUBSCRIBED.subscription!,
    plan: w.plan,
    status: w.status,
    renews_at: w.renews,
    cancels_at: w.ends ? RENEWS_AT : null,
    scheduled_plan: w.scheduled,
    scheduled_at: w.scheduled === null ? null : w.renews,
  },
  wallet: { ...STATE_SUBSCRIBED.wallet!, plan: w.credits, spendable: w.credits },
});
const rankIn = (w: World, key: string) => KEYS.indexOf(key) * (w.turned ? -1 : 1);
const listIn = (w: World): PlansView => ({
  ...PLANS,
  plans: PLANS.plans
    .filter((plan) => w.listed.includes(plan.key))
    .map((plan) => ({ ...plan, rank: rankIn(w, plan.key), price_cents: w.prices[plan.key] })),
});
const wayIn = (w: World, to: string) =>
  rankIn(w, to) > rankIn(w, w.plan) ? "upgrade" : "downgrade";
/** The way a move goes as the list shows it; null when the list does not have both plans. */
const listedWay = (w: World, to: string) =>
  w.listed.includes(w.plan) && w.listed.includes(to) ? wayIn(w, to) : null;

/** What the service says of a move to `to` by this account. */
const previewIn = (w: World, to: string): PlanPreviewView =>
  wayIn(w, to) === "upgrade"
    ? {
        ...PREVIEW_UPGRADE,
        from_plan: w.plan,
        to_plan: to,
        collect: w.collect,
        total_amount: w.amount,
        currency: w.currency,
        renews_at: w.renews,
      }
    : {
        ...PREVIEW_DOWNGRADE,
        from_plan: w.plan,
        to_plan: to,
        effective_at: w.renews,
        new_price_cents: w.prices[to],
      };
const questionIn = (w: World, to: string): PlanQuestion | null =>
  w.plan === to ? null : planQuestion(previewIn(w, to), accountIn(w), listIn(w));

/** What about the account a question rests on beside what it says. */
const RESTS_ON = [
  "plan",
  "status",
  "scheduled",
  "ends",
  "waiting",
  "changeable",
  "blocked",
] as const;
const unmoved = (a: World, b: World) => RESTS_ON.every((field) => a[field] === b[field]);
const RUNS = { numRuns: 3000 };

describe("a question about a change of plan", () => {
  it("is there when the service, the account and the list agree, and says what all three say", () => {
    let agreed = 0;
    let not = 0;
    fc.assert(
      fc.property(thenAndLater, target, ([service, read], to) => {
        fc.pre(service.plan !== to);
        const way = wayIn(service, to);
        const agree =
          read.changeable &&
          read.plan === service.plan &&
          read.listed.includes(to) &&
          (listedWay(read, to) ?? way) === way &&
          (way === "upgrade" || read.prices[to] === service.prices[to]); // an upgrade's preview names no price
        const question = planQuestion(previewIn(service, to), accountIn(read), listIn(read));
        expect(question?.seen ?? null).toEqual(
          agree
            ? { from_plan: read.plan, to_plan: to, kind: way, new_price_cents: read.prices[to] }
            : null,
        );
        if (question === null) return void (not += 1);
        agreed += 1;
        expect(questionStands(question, accountIn(read), listIn(read))).toBe(true);
      }),
      RUNS,
    );
    expect(Math.min(agreed, not)).toBeGreaterThan(300);
  });

  it("stays exactly as long as what it says, and what it rests on, is so", () => {
    let stayed = 0;
    let went = 0;
    fc.assert(
      fc.property(thenAndLater, target, ([asked, later], to) => {
        const question = questionIn(asked, to);
        fc.pre(question !== null);
        const { kind, new_price_cents } = question.seen;
        const stays =
          unmoved(asked, later) &&
          later.listed.includes(to) &&
          (listedWay(later, to) ?? kind) === kind &&
          later.prices[to] === new_price_cents;
        expect(questionStands(question, accountIn(later), listIn(later))).toBe(stays);
        if (stays) stayed += 1;
        else went += 1;
      }),
      RUNS,
    );
    expect(Math.min(stayed, went)).toBeGreaterThan(300);
  });

  it("is still the one that was answered only when nothing it rests on moved and it reads the same", () => {
    // All a person is told that no payment page tells them again: the price a month, the day of a move down, and what is
    // charged at once.
    const reads = (w: World, to: string) =>
      JSON.stringify(
        wayIn(w, to) === "downgrade"
          ? ["down", w.prices[to], w.renews]
          : ["up", w.prices[to], w.collect, w.collect === "saved_method" && [w.amount, w.currency]],
      );
    // Nearly always the same plan is asked about both times.
    const targets = fc
      .tuple(target, target, fc.nat(3))
      .map(([to, other, turn]) => (turn === 0 ? [to, other] : [to, to]));
    let same = 0;
    let other = 0;
    fc.assert(
      fc.property(thenAndLater, targets, ([asked, later], [to, toNow]) => {
        const [shown, now] = [questionIn(asked, to), questionIn(later, toNow)];
        fc.pre(shown !== null && now !== null && asked.renews !== null && later.renews !== null);
        const still =
          to === toNow && unmoved(asked, later) && reads(asked, to) === reads(later, toNow);
        expect(sameQuestion(shown, now)).toBe(still);
        if (still) same += 1;
        else other += 1;
      }),
      RUNS,
    );
    expect(Math.min(same, other)).toBeGreaterThan(300);
  });

  it("is not another one because one of the two gives no day for the switch", () => {
    const question = planQuestion(PREVIEW_DOWNGRADE, STATE_SUBSCRIBED, PLANS)!;
    const undated = { ...question, effective_at: null };
    expect(sameQuestion(question, undated)).toBe(true);
    expect(sameQuestion(undated, question)).toBe(true);
  });

  it("is not made of a move down that would cost something now: its words name no payment", () => {
    expect(planQuestion(PREVIEW_DOWNGRADE, STATE_SUBSCRIBED, PLANS)).not.toBeNull();
    for (const collect of ["saved_method", "payment_link"] as const)
      expect(planQuestion({ ...PREVIEW_DOWNGRADE, collect }, STATE_SUBSCRIBED, PLANS)).toBeNull();
  });
});

describe("the question of the downgrade dialog, made before the service is asked", () => {
  it("is there for a move down and nothing else, and is the one the service would put", () => {
    let asked = 0;
    fc.assert(
      fc.property(world, target, (w, to) => {
        const own = downgradeQuestion(accountIn(w), listIn(w), to);
        const down = w.changeable && w.plan !== to && listedWay(w, to) === "downgrade";
        expect(own !== null).toBe(down);
        if (own === null) return;
        asked += 1;
        const put = questionIn(w, to)!;
        expect(own.seen).toEqual(put.seen);
        expect(own.effective_at).toBe(put.effective_at);
        expect(sameQuestion(own, put)).toBe(true);
      }),
      RUNS,
    );
    expect(asked).toBeGreaterThan(300);
  });

  it("is the one the real service put for that account", () => {
    const { from_plan, to_plan } = PREVIEW_DOWNGRADE;
    expect(STATE_SUBSCRIBED.subscription?.plan).toBe(from_plan);
    const own = downgradeQuestion(STATE_SUBSCRIBED, PLANS, to_plan)!;
    expect(sameQuestion(own, planQuestion(PREVIEW_DOWNGRADE, STATE_SUBSCRIBED, PLANS)!)).toBe(true);
  });

  it("is not there for an account without a plan", () => {
    for (const key of KEYS)
      expect(downgradeQuestion(stateOf("state_returning"), PLANS, key)).toBeNull();
  });
});

it("an answer is about the change agreed to when it starts, ends and goes the same way", () => {
  const change: fc.Arbitrary<SeenChange> = fc.record({
    from_plan: target,
    to_plan: target,
    kind: fc.constantFrom("upgrade", "downgrade"),
    new_price_cents: price,
  });
  fc.assert(
    fc.property(change, change, (done, agreed) => {
      const { kind, from_plan, to_plan } = done;
      const answer: PlanChangeView = {
        kind,
        from_plan,
        to_plan,
        request_id: "req-1",
        state: "ready",
        payment_link: null,
        expires_at: null,
        effective_at: null,
      };
      expect(isChangeSeen(answer, agreed)).toBe(
        kind === agreed.kind && from_plan === agreed.from_plan && to_plan === agreed.to_plan,
      );
      // A plan the service leaves out contradicts nothing.
      expect(isChangeSeen({ ...answer, from_plan: null, to_plan: null }, agreed)).toBe(
        kind === agreed.kind,
      );
    }),
    RUNS,
  );
});

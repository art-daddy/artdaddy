// The rules of a question about a change of plan (./planChange.ts), over any account and any plan list: what a question
// says is true of the account and the list it is shown beside, it goes when any of that stops being true and not before,
// and it counts as the one the person answered only when it would be put to them in the same words now. And what the
// account has to show before a change is told of as made.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  DOWNGRADE,
  PLANS,
  PREVIEW_DOWNGRADE,
  PREVIEW_UPGRADE,
  STATE_SUBSCRIBED,
  stateOf,
  UPGRADE,
} from "../test/billingKit";
import {
  changeInAccount,
  downgradeQuestion,
  isChangeSeen,
  planQuestion,
  questionStands,
  sameQuestion,
  sameSwitch,
  switchShown,
  type PlanQuestion,
} from "./planChange";
import type { BillingState, PlanChangeView, PlanPreviewView, PlansView, SeenChange } from "./types";

const KEYS = PLANS.plans.map((plan) => plan.key);
const RENEWS_AT = STATE_SUBSCRIBED.subscription!.renews_at!;
const MONTH = 30 * 24 * 3600;
const FACTS = ["scheduled_plan", "current_renews_at"];
/** Stands for the plan of a switch the service has no name for: it gives such a switch a day and no plan. */
const NAMELESS = "nameless";

/** An account, a plan list and a service, as far as a question about a change of plan could depend on them. */
interface World {
  /** A plan the list has, or one it does not. */
  plan: string;
  status: string;
  /** The plan it is set to switch to, or `NAMELESS`. */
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
  /** What the service's list says a change is held to beside the move and its price (nothing, for one that says
   *  nothing of it), and whether its previews tell the switch that is set and the renewal. */
  held: string[] | undefined;
  told: boolean;
}

const price = fc.constantFrom(1500, 2900, 3100);
const FIELDS: { [Field in keyof World]: fc.Arbitrary<World[Field]> } = {
  plan: fc.constantFrom(...KEYS, "legacy"),
  status: fc.constantFrom("active", "past_due"),
  scheduled: fc.constantFrom(null, NAMELESS, ...KEYS),
  ends: fc.boolean(),
  waiting: fc.constantFrom(null, ...KEYS),
  changeable: fc.constantFrom(true, true, true, false),
  blocked: fc.boolean(),
  // The same renewal is written with or without a part of a second.
  renews: fc.constantFrom(RENEWS_AT, RENEWS_AT + 0.25, RENEWS_AT + MONTH, null),
  credits: fc.nat(1000),
  prices: fc.record(Object.fromEntries(KEYS.map((key) => [key, price]))),
  listed: fc.oneof(fc.constant(KEYS), fc.subarray(KEYS, { minLength: 1 })),
  turned: fc.constantFrom(false, false, false, true),
  collect: fc.constantFrom("payment_link", "saved_method"),
  amount: fc.constantFrom(1400, 1600),
  currency: fc.constantFrom("USD", "EUR"),
  held: fc.constantFrom(FACTS, FACTS, [...FACTS, "another"], FACTS.slice(0, 1), [], undefined),
  told: fc.constantFrom(true, true, true, false),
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

const nameOf = (scheduled: string | null) => (scheduled === NAMELESS ? null : scheduled);
/** The day of the switch that is set. A nameless one always has one: without it nothing would tell of that switch. */
const switchDay = (w: World) =>
  w.scheduled === null ? null : w.scheduled === NAMELESS ? RENEWS_AT : w.renews;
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
    scheduled_plan: nameOf(w.scheduled),
    scheduled_at: switchDay(w),
  },
  wallet: { ...STATE_SUBSCRIBED.wallet!, plan: w.credits, spendable: w.credits },
});
const rankIn = (w: World, key: string) => KEYS.indexOf(key) * (w.turned ? -1 : 1);
const listIn = (w: World): PlansView => ({
  ...PLANS,
  plans: PLANS.plans
    .filter((plan) => w.listed.includes(plan.key))
    .map((plan) => ({ ...plan, rank: rankIn(w, plan.key), price_cents: w.prices[plan.key] })),
  ...(w.held === undefined ? {} : { seen_fields: w.held }),
});
const wayIn = (w: World, to: string) =>
  rankIn(w, to) > rankIn(w, w.plan) ? "upgrade" : "downgrade";
/** The way a move goes as the list shows it; null when the list does not have both plans. */
const listedWay = (w: World, to: string) =>
  w.listed.includes(w.plan) && w.listed.includes(to) ? wayIn(w, to) : null;

/** What the service says of a move to `to` by this account. */
const previewIn = (w: World, to: string): PlanPreviewView => ({
  ...(wayIn(w, to) === "upgrade"
    ? {
        ...PREVIEW_UPGRADE,
        collect: w.collect,
        total_amount: w.amount,
        currency: w.currency,
        renews_at: w.renews,
      }
    : { ...PREVIEW_DOWNGRADE, effective_at: w.renews, new_price_cents: w.prices[to] }),
  from_plan: w.plan,
  to_plan: to,
  ...(w.told && w.scheduled !== NAMELESS ? { scheduled_plan: w.scheduled } : {}),
  ...(w.told ? { current_renews_at: w.renews } : {}),
});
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
const second = (at: number | null) => at && Math.floor(at);
/** Whether a change is held to the switch and the renewal by a service with this list and these previews. A preview that
 *  cannot name the switch does not say what it is. */
const holds = (list: World, preview: World) =>
  FACTS.every((fact) => list.held?.includes(fact)) &&
  preview.told &&
  preview.scheduled !== NAMELESS;
const RUNS = { numRuns: 3000 };

describe("a question about a change of plan", () => {
  it("is there when the service, the account and the list agree, and says what all three say", () => {
    const seen = { held: 0, notHeld: 0, not: 0 };
    fc.assert(
      fc.property(thenAndLater, target, ([service, read], to) => {
        fc.pre(service.plan !== to);
        const way = wayIn(service, to);
        const held = holds(read, service);
        const agree =
          read.changeable &&
          read.plan === service.plan &&
          read.listed.includes(to) &&
          (listedWay(read, to) ?? way) === way &&
          (way === "upgrade" || read.prices[to] === service.prices[to]) && // an upgrade's preview names no price
          (!held || read.scheduled === service.scheduled) &&
          (!held || second(read.renews) === second(service.renews));
        const question = planQuestion(previewIn(service, to), accountIn(read), listIn(read));
        const change = {
          from_plan: read.plan,
          to_plan: to,
          kind: way,
          new_price_cents: read.prices[to],
        };
        // The switch and the renewal are in it only when the service holds the change to them, and then to these.
        const facts = held
          ? { scheduled_plan: service.scheduled, current_renews_at: service.renews }
          : {};
        expect(question?.seen ?? null).toEqual(agree ? { ...change, ...facts } : null);
        if (question === null) return void (seen.not += 1);
        seen[held ? "held" : "notHeld"] += 1;
        // The only day it can name is the one the change is held to.
        expect(question.effective_at).toBe(held && way === "downgrade" ? service.renews : null);
        expect(questionStands(question, accountIn(read), listIn(read))).toBe(true);
      }),
      RUNS,
    );
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(300);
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
          later.prices[to] === new_price_cents &&
          (!holds(asked, asked) || second(asked.renews) === second(later.renews));
        expect(questionStands(question, accountIn(later), listIn(later))).toBe(stays);
        if (stays) stayed += 1;
        else went += 1;
      }),
      RUNS,
    );
    expect(Math.min(stayed, went)).toBeGreaterThan(300);
  });

  it("is still the one that was answered only when nothing it rests on moved and it reads the same", () => {
    // All a person is told that no payment page tells them again: the price a month, the switch it takes the place of and
    // the day of the renewal where the change is held to them, and what is charged at once until when.
    const reads = (w: World, to: string) =>
      JSON.stringify([
        wayIn(w, to),
        w.prices[to],
        holds(w, w) && [w.scheduled, second(w.renews)],
        wayIn(w, to) === "upgrade" && [
          w.collect,
          w.collect === "saved_method" && [w.amount, w.currency, second(w.renews)],
        ],
      ]);
    // Nearly always the same plan is asked about both times.
    const targets = fc
      .tuple(target, target, fc.nat(3))
      .map(([to, other, turn]) => (turn === 0 ? [to, other] : [to, to]));
    let same = 0;
    let other = 0;
    fc.assert(
      fc.property(thenAndLater, targets, ([asked, later], [to, toNow]) => {
        const [shown, now] = [questionIn(asked, to), questionIn(later, toNow)];
        fc.pre(shown !== null && now !== null);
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
        // A service whose list says more than its previews do is asked about once more, in the preview's words.
        const agree = w.told || !holds(w, { ...w, told: true });
        expect(sameQuestion(own, put)).toBe(agree);
        if (!agree) return;
        expect(own.seen).toEqual(put.seen);
        expect(own.effective_at).toBe(put.effective_at);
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

it("the switch a person undoes is the one the account shows, and another once its plans or its day are", () => {
  const seen = { none: 0, same: 0, other: 0 };
  fc.assert(
    fc.property(thenAndLater, ([then, later]) => {
      const [shown, now] = [switchShown(accountIn(then)), switchShown(accountIn(later))];
      if (then.scheduled === null) {
        expect(shown).toBeNull();
        return void (seen.none += 1);
      }
      expect(shown).toEqual({
        plan: then.plan,
        scheduled_plan: nameOf(then.scheduled),
        scheduled_at: switchDay(then),
      });
      expect(now === null).toBe(later.scheduled === null);
      if (now === null) return;
      const same =
        then.plan === later.plan &&
        then.scheduled === later.scheduled &&
        second(switchDay(then)) === second(switchDay(later));
      expect(sameSwitch(shown!, now)).toBe(same);
      seen[same ? "same" : "other"] += 1;
    }),
    RUNS,
  );
  // About 350 of these draws are another switch, now and then under 300.
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(100);
  expect(switchShown(null)).toBeNull();
  expect(switchShown(stateOf("state_returning"))).toBeNull();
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

describe("what the account shows of a change the service says it made", () => {
  const [LOW, MIDDLE, HIGH] = [...PLANS.plans].sort((a, b) => a.rank - b.rank).map((p) => p.key);
  const link = UPGRADE.payment_link!;
  type Now = Partial<NonNullable<BillingState["subscription"]>> & { waiting?: [string, string] };
  const after = ({ waiting, ...sub }: Now): BillingState => ({
    ...STATE_SUBSCRIBED,
    can_change_plan: waiting === undefined,
    pending_change: waiting
      ? { to_plan: waiting[0], payment_link: waiting[1], expires_at: null }
      : null,
    subscription: { ...STATE_SUBSCRIBED.subscription!, plan: MIDDLE, scheduled_plan: null, ...sub },
  });
  /** The question about a move from the middle plan, and the service's answer once that was made. */
  const moveTo = (to: string, payment_link: string | null, before: Now = {}) => {
    const up = to === HIGH;
    const preview = {
      ...(up ? PREVIEW_UPGRADE : PREVIEW_DOWNGRADE),
      from_plan: MIDDLE,
      to_plan: to,
    };
    const price_cents = PLANS.plans.find((p) => p.key === to)!.price_cents;
    const question = planQuestion(
      { ...preview, new_price_cents: up ? null : price_cents },
      after(before),
      PLANS,
    )!;
    return { question, view: { ...(up ? UPGRADE : DOWNGRADE), payment_link } };
  };
  const switched = moveTo(LOW, null);
  const toPay = moveTo(HIGH, link);
  const paid = moveTo(HIGH, null);

  it.each<[string, typeof switched, Now, "made" | "behind" | "gone"]>([
    ["a switch that is set", switched, { scheduled_plan: LOW }, "made"],
    ["a switch whose day has come", switched, { plan: LOW }, "made"],
    ["a switch it does not have", switched, {}, "behind"],
    ["a switch another one took the place of", switched, { scheduled_plan: HIGH }, "gone"],
    ["a switch, on another plan by now", switched, { plan: HIGH }, "gone"],
    ["a switch, set to end by now", switched, { cancels_at: RENEWS_AT }, "gone"],
    ["an upgrade that waits on the page of the answer", toPay, { waiting: [HIGH, link] }, "made"],
    ["an upgrade that is paid", toPay, { plan: HIGH }, "made"],
    ["an upgrade it does not list", toPay, {}, "behind"],
    ["an upgrade while another page waits", toPay, { waiting: [HIGH, `${link}-2`] }, "gone"],
    ["an upgrade while one to another plan waits", toPay, { waiting: [LOW, link] }, "gone"],
    ["an upgrade, on another plan by now", toPay, { plan: LOW }, "gone"],
    ["its page, on another plan by now", toPay, { plan: LOW, waiting: [HIGH, link] }, "gone"],
    ["a switch it has no name for", switched, { scheduled_at: RENEWS_AT }, "gone"],
    ["an upgrade charged at once", paid, { plan: HIGH }, "made"],
    ["an upgrade charged at once it does not show", paid, {}, "behind"],
    ["an upgrade charged at once, only set for later", paid, { scheduled_plan: HIGH }, "gone"],
  ])("%s", (_, { question, view }, now, shows) => {
    expect(changeInAccount(view, question, after(now))).toBe(shows);
  });

  it("an account without a plan shows none", () => {
    for (const { question, view } of [switched, toPay, paid])
      expect(changeInAccount(view, question, stateOf("state_returning"))).toBe("gone");
  });

  it("a switch that was set to that plan already is there, whoever set it", () => {
    const { question, view } = moveTo(LOW, null, { scheduled_plan: LOW });
    expect(changeInAccount(view, question, after({ scheduled_plan: LOW }))).toBe("made");
    expect(changeInAccount(view, question, after({}))).toBe("gone");
  });
});

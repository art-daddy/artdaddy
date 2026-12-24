// The service's side of a change of plan, in miniature, for tests of the app's side of it.
//
// One account that can move at any moment (on the website, at a renewal, when a payment fails) and the plan list it is
// shown beside. Every answer is built from payloads the real service produced (./billingKit.ts), so no test invents a
// shape; what this adds is the behaviour, in the service's order: a request id that was used before brings back the change
// made under it; a request that says what the person saw (`seen`) is made only while all of it still holds; and one that
// does not say it is made as whatever the plan's name means by then. `made` is what each change really did, for a test to
// hold beside what was on screen. `storeOn` puts the app's own store, billing calls and readers in front of it.
import { vi } from "vitest";

import { billingApi } from "../billing/api";
import { createBillingStore } from "../billing/store";
import type { SeenChange } from "../billing/types";
import { grantBilling, samples, type Sample } from "./billingKit";

const LIST = samples.plans.plans as { key: string; rank: number; price_cents: number }[];
export const PLAN_KEYS = LIST.map((plan) => plan.key);
const rankOf = (key: string | null): number => LIST.find((plan) => plan.key === key)?.rank ?? 0;
const MONTH = 30 * 24 * 3600;

export const CHANGE = "/billing/plan-change";
export const PREVIEW = "/billing/plan-change/preview";
export const STATE = "/billing/state";
export const REFRESH = "/billing/refresh";
export const PLAN_LIST = "/billing/plans";

export interface PlanAccount {
  /** Null once the plan has ended. */
  plan: string | null;
  /** The last payment failed: the plan is kept for now and cannot be changed. */
  unpaid: boolean;
  /** The lower plan it is set to switch to at the next renewal. */
  scheduled: string | null;
  /** It is set to end at the next renewal. */
  ending: boolean;
  /** The plan an upgrade that is not paid yet goes to. */
  waiting: string | null;
  /** The next renewal, in epoch seconds. */
  renewsAt: number;
  credits: number;
}

interface ChangeRequest {
  request_id: string;
  plan: string;
  seen?: SeenChange;
}

const refuse = (status: number, code: string): Response =>
  Response.json({ detail: { error: code, reason: "refused by the test's service" } }, { status });

const sameChange = (a: SeenChange, b: SeenChange): boolean =>
  a.from_plan === b.from_plan &&
  a.to_plan === b.to_plan &&
  a.kind === b.kind &&
  a.new_price_cents === b.new_price_cents;

export class FakePlanServer {
  account: PlanAccount;
  /** The monthly price of each plan now, in US cents. */
  readonly prices = Object.fromEntries(LIST.map((plan) => [plan.key, plan.price_cents]));
  /** How an upgrade is paid. */
  collect: "payment_link" | "saved_method" = "payment_link";
  /** A service from before `seen`, which refuses a request with a field it does not know. */
  older = false;
  /** Every change of plan it made, as what it really did. */
  readonly made: SeenChange[] = [];
  /** Every request the app sent it, in order, a lost one too. */
  readonly requests: { call: string; body?: Sample }[] = [];
  private readonly changes = new Map<string, Sample>();
  private readonly meanwhile = new Map<string, () => void>();
  private readonly losses = new Map<string, "request" | "answer">();
  private readonly failures = new Map<string, Response>();
  private record: PlanAccount | null = null;

  constructor(plan: string) {
    const { renews_at } = samples.state_subscribed.subscription as { renews_at: number };
    this.account = {
      plan,
      unpaid: false,
      scheduled: null,
      ending: false,
      waiting: null,
      renewsAt: renews_at,
      credits: 1000,
    };
  }

  /** The next time this route is asked, this happens first: after the request left, before the service looks. */
  before(path: string, happens: () => void): void {
    this.meanwhile.set(path, happens);
  }

  /** The next request for this route never arrives, or its answer never comes back. */
  lose(path: string, what: "request" | "answer"): void {
    this.losses.set(path, what);
  }

  /** The next request for this route is refused with this code, and does nothing. */
  fail(path: string, status: number, code: string): void {
    this.failures.set(path, refuse(status, code));
  }

  /** Forget what was arranged above for a request that never came. */
  calm(): void {
    this.meanwhile.clear();
    this.losses.clear();
    this.failures.clear();
  }

  /** The service's own record of the account falls behind, as it does until a notification of a move lands: `STATE` is
   *  answered from it until the service asks again (a refresh) or changes the plan itself. A preview and a change always
   *  look at the account as it is. */
  fallBehind(): void {
    this.record ??= { ...this.account };
  }

  /** The bodies of the requests for a change of plan. */
  asked(): Sample[] {
    return this.requests.filter((r) => r.call === `POST ${CHANGE}`).map((r) => r.body ?? {});
  }

  /** The change it would make now if it were asked for this plan; null when it would refuse. */
  offer(to: string): SeenChange | null {
    return this.refusal(to) === null && this.account.waiting === null ? this.move(to) : null;
  }

  /** All that a question about a change to this plan says or rests on, as it really is: two of these are equal exactly
   *  when a person who was asked the question then would be asked the same one now. */
  facts(to: string): string {
    const { unpaid, scheduled, ending, waiting, renewsAt } = this.account;
    const offer = this.offer(to);
    const day = offer?.kind === "downgrade" ? renewsAt : null; // only the question about a move down names it
    return JSON.stringify([offer, unpaid, scheduled, ending, waiting, day]);
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const call = `${init.method ?? "GET"} ${path}`;
    const take = <T>(from: Map<string, T>): T | undefined => {
      const value = from.get(path);
      from.delete(path);
      return value;
    };
    const body = init.body == null ? undefined : (JSON.parse(String(init.body)) as Sample);
    this.requests.push({ call, body });
    const lost = take(this.losses);
    if (lost === "request") throw new TypeError("Failed to fetch");
    take(this.meanwhile)?.();
    const answer = take(this.failures) ?? this.answer(call, body ?? {});
    if (lost === "answer") throw new TypeError("Failed to fetch");
    return answer;
  };

  private answer(call: string, body: Sample): Response {
    switch (call) {
      case `GET ${PLAN_LIST}`:
        return Response.json({
          ...samples.plans,
          plans: LIST.map((plan) => ({ ...plan, price_cents: this.prices[plan.key] })),
        });
      case `GET ${STATE}`:
        return Response.json(this.state(this.record ?? this.account));
      case `POST ${REFRESH}`:
        this.record = null;
        return Response.json(this.state(this.account));
      case `POST ${PREVIEW}`:
        return this.preview(String(body.plan));
      case `POST ${CHANGE}`:
        return this.change(body as unknown as ChangeRequest);
      default:
        return refuse(404, "not_found");
    }
  }

  private state(account: PlanAccount): Sample {
    const { plan, unpaid, scheduled, ending, waiting, renewsAt, credits } = account;
    if (plan === null) return samples.state_returning;
    const paid = samples.state_subscribed;
    return {
      ...paid,
      can_change_plan: !unpaid && waiting === null,
      pending_change:
        waiting === null
          ? null
          : { ...(samples.state_pending_upgrade.pending_change as Sample), to_plan: waiting },
      subscription: {
        ...((unpaid ? samples.state_past_due : paid).subscription as Sample),
        plan,
        renews_at: renewsAt,
        cancels_at: ending ? renewsAt : null,
        scheduled_plan: scheduled,
        scheduled_at: scheduled === null ? null : renewsAt,
      },
      wallet: { ...(paid.wallet as Sample), plan: credits, spendable: credits },
    };
  }

  private refusal(to: string): Response | null {
    if (this.account.plan === null) return refuse(404, "billing_no_subscription");
    if (this.account.unpaid) return refuse(409, "billing_plan_not_active");
    return this.account.plan === to ? refuse(409, "billing_same_plan") : null;
  }

  private move(to: string): SeenChange {
    const from = this.account.plan;
    return {
      from_plan: from ?? "",
      to_plan: to,
      kind: rankOf(to) > rankOf(from) ? "upgrade" : "downgrade",
      new_price_cents: this.prices[to],
    };
  }

  private preview(to: string): Response {
    const refused = this.refusal(to);
    if (refused !== null) return refused;
    const { from_plan, kind, new_price_cents } = this.move(to);
    const { renewsAt } = this.account;
    return Response.json(
      kind === "upgrade"
        ? {
            ...samples.preview_upgrade,
            from_plan,
            to_plan: to,
            collect: this.collect,
            total_amount: new_price_cents - this.prices[from_plan],
            renews_at: renewsAt,
          }
        : {
            ...samples.preview_downgrade,
            from_plan,
            to_plan: to,
            effective_at: renewsAt,
            new_price_cents,
          },
    );
  }

  private change({ request_id, plan, seen }: ChangeRequest): Response {
    if (this.older && seen !== undefined) return refuse(400, "invalid_request");
    const before = this.changes.get(request_id);
    if (before !== undefined)
      return before.to_plan === plan
        ? Response.json(before)
        : refuse(409, "billing_request_conflict");
    const refused = this.refusal(plan);
    if (refused !== null) return refused;
    const change = this.move(plan);
    if (seen !== undefined && !sameChange(seen, change)) return refuse(409, "billing_change_stale");
    const { from_plan, kind } = change;
    const { account } = this;
    if (account.waiting !== null)
      return kind === "upgrade" && account.waiting === plan
        ? Response.json({ ...samples.change_upgrade, from_plan, to_plan: plan })
        : refuse(409, "billing_change_pending");

    this.made.push(change);
    this.record = null;
    let answer: Sample;
    if (kind === "downgrade") {
      this.account = { ...account, scheduled: plan };
      answer = { ...samples.change_downgrade, effective_at: account.renewsAt };
    } else if (this.collect === "payment_link") {
      this.account = { ...account, scheduled: null, waiting: plan };
      answer = samples.change_upgrade;
    } else {
      this.account = { ...account, scheduled: null, plan };
      answer = { ...samples.change_upgrade, payment_link: null, expires_at: null };
    }
    answer = { ...answer, request_id, from_plan, to_plan: plan };
    this.changes.set(request_id, answer);
    return Response.json(answer);
  }
}

/** The billing store of a signed-in person whose service this is, with a clock the test moves. What it sends goes
 *  through the real calls and comes back through the real readers. `endBilling` (./billingKit.ts) ends it. */
export function storeOn(server: FakePlanServer) {
  vi.stubGlobal("fetch", server.fetch);
  grantBilling();
  let clock = 1_700_000_000_000;
  const openLink = vi.fn(async (_url: string) => true);
  const store = createBillingStore({
    api: billingApi,
    openLink,
    now: () => clock,
    onChanged: () => {},
    account: () => "user_test",
  });
  return { store, openLink, advance: (ms: number) => void (clock += ms) };
}

/** What was started and not waited for has come back: the service answers at once, so a few turns of the loop do. */
export async function quiet(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

const becomes =
  (plan: string | null) =>
  (s: FakePlanServer): void => {
    s.account = { ...s.account, plan, unpaid: false, scheduled: null, waiting: null };
  };
const costsMore = (plan: string) => (s: FakePlanServer) => void (s.prices[plan] += 100);
const account =
  (change: (now: PlanAccount) => Partial<PlanAccount>) =>
  (s: FakePlanServer): void => {
    if (s.account.plan !== null) s.account = { ...s.account, ...change(s.account) };
  };

/** What can happen to an account or a price while a person looks at the screen, here or anywhere else. */
export const HAPPENINGS = {
  "the plan became Starter": becomes("starter"),
  "the plan became Pro": becomes("pro"),
  "the plan became Max": becomes("max"),
  "the plan ended": becomes(null),
  "Starter's price went up": costsMore("starter"),
  "Pro's price went up": costsMore("pro"),
  "Max's price went up": costsMore("max"),
  "a payment failed": account(() => ({ unpaid: true })),
  "the payment was made good": account(() => ({ unpaid: false })),
  "a switch down was set": account(({ plan, waiting }) =>
    plan === "starter" || waiting !== null ? {} : { scheduled: "starter" },
  ),
  "the switch was undone": account(() => ({ scheduled: null })),
  "the plan was set to end": account(() => ({ ending: true })),
  "the plan was set to go on": account(() => ({ ending: false })),
  "an upgrade was started": account(({ plan }) =>
    plan === "max" ? {} : { waiting: "max", scheduled: null },
  ),
  "the upgrade's payment page ran out": account(() => ({ waiting: null })),
  "the plan renewed": account(({ plan, scheduled, ending, renewsAt }) => ({
    plan: ending ? null : (scheduled ?? plan),
    scheduled: null,
    ending: false,
    renewsAt: renewsAt + MONTH,
  })),
  "credits were spent": account(({ credits }) => ({ credits: credits - 10 })),
  "the service's record fell behind": (s) => s.fallBehind(),
} satisfies Record<string, (s: FakePlanServer) => void>;

export type Happening = keyof typeof HAPPENINGS;
export const EVERY_HAPPENING = Object.keys(HAPPENINGS) as Happening[];

// The service's side of a change of plan, in miniature, for tests of the app's side of it.
//
// One account that can move at any moment (on the website, at a renewal, when a payment fails) and the plan list it is
// shown beside. Every answer is built from payloads the real service produced (./billingKit.ts), so no test invents a
// shape; what this adds is the behaviour, in the service's order: a request id that was used before brings back the change
// made under it, whatever has become of that change since (unless it took back its payment page for a later one); a request
// that says what the person saw (`seen`) is made only while all of it still holds; and one that does not say it is made as
// whatever the plan's name means by then. `knows` is how much of `seen` the service understands. `made` is what each change
// really did and `withdrawn` which switch was undone, for a test to hold beside what was on screen. `storeOn` puts the app's
// own store, billing calls and readers in front of it.
import { vi } from "vitest";

import { billingApi } from "../billing/api";
import { createBillingStore } from "../billing/store";
import type { SeenChange, SeenSwitch } from "../billing/types";
import { grantBilling, samples, type Sample } from "./billingKit";

const LIST = samples.plans.plans as { key: string; rank: number; price_cents: number }[];
export const PLAN_KEYS = LIST.map((plan) => plan.key);
const rankOf = (key: string | null): number => LIST.find((plan) => plan.key === key)?.rank ?? 0;
const DAY = 24 * 3600;
const MONTH = 30 * DAY;

export const CHANGE = "/billing/plan-change";
export const PREVIEW = "/billing/plan-change/preview";
export const KEEP = "/billing/plan-change/scheduled";
export const STATE = "/billing/state";
export const REFRESH = "/billing/refresh";
export const PLAN_LIST = "/billing/plans";

const THE_CHANGE = ["from_plan", "to_plan", "kind", "new_price_cents"];
const THE_ACCOUNT = ["scheduled_plan", "current_renews_at"];
/** What of `seen` the service compares, in the order it learned it: nothing at first, then the change itself, then what
 *  about the account the change rests on too (which its plan list says, and its preview reports). A request with a field
 *  it does not know is refused whole. */
const UNDERSTOOD = {
  nothing: [] as string[],
  "the change": THE_CHANGE,
  "the account": [...THE_CHANGE, ...THE_ACCOUNT],
};
export type Knows = keyof typeof UNDERSTOOD;

/** The plan of a switch to something that is not in the plan list: the service has no name to give it. */
export const UNNAMED = "not in the plan list";

/** The service asks its payment provider about an account at most this often. A refresh in between is answered from its
 *  record. */
const ASKS_EVERY_MS = 5_000;

/** An upgrade that is not paid yet: the request that started it, and the page it is paid on. */
export interface Upgrade {
  id: string;
  to: string;
  link: string;
}

export interface PlanAccount {
  /** Null once the plan has ended. */
  plan: string | null;
  /** The last payment failed: the plan is kept for now and cannot be changed. */
  unpaid: boolean;
  /** The lower plan it is set to switch to at the next renewal, or `UNNAMED`. */
  scheduled: string | null;
  /** It is set to end at the next renewal. */
  ending: boolean;
  waiting: Upgrade | null;
  /** The next renewal, in epoch seconds. */
  renewsAt: number;
  credits: number;
}

/** What a change of plan really did: the move, the switch it took the place of, the renewal it starts from (the day a move
 *  down starts), and the page an upgrade is paid on. */
export interface MadeChange extends Required<SeenChange> {
  link: string | null;
}

interface ChangeRequest {
  request_id: string;
  plan: string;
  seen?: SeenChange;
}

/** What can be lost of a request on its way: all of it; its answer; the end of the answer; or the answer to a gateway in
 *  between, which says that it waited too long. In the last three the service did what it was asked. */
export const LOSSES = [
  "the request",
  "the answer",
  "the end of the answer",
  "the answer to a gateway's timeout",
] as const;
export type Loss = (typeof LOSSES)[number];

const refuse = (status: number, code: string): Response =>
  Response.json({ detail: { error: code, reason: "refused by the test's service" } }, { status });

export class FakePlanServer {
  account: PlanAccount;
  /** The monthly price of each plan now, in US cents. */
  readonly prices = Object.fromEntries(LIST.map((plan) => [plan.key, plan.price_cents]));
  /** How an upgrade is paid. */
  collect: "payment_link" | "saved_method" = "payment_link";
  /** The day it is, in epoch seconds: an upgrade's new month starts today, and costs more the less is left of this one. */
  today: number;
  /** The time by the app's clock and the service's, in milliseconds. */
  clock = 1_700_000_000_000;
  /** Payment pages say when they run out. One that does not is never listed with the account. */
  dated = true;
  /** Every change of plan it made, as what it really did. */
  readonly made: MadeChange[] = [];
  /** Every switch of plan it withdrew. */
  readonly withdrawn: SeenSwitch[] = [];
  /** The requests of the upgrades that were paid. */
  readonly paid = new Set<string>();
  /** Every request the app sent it, in order, a lost one too, with the status the app was answered with: null when no
   *  whole answer of the service's came back. */
  readonly requests: { call: string; body?: Sample; got: number | null }[] = [];
  /** The plan in each account it answered a read with, in order; null once the plan has ended. */
  readonly answered: (string | null)[] = [];
  private readonly changes = new Map<string, Sample>();
  /** The requests whose payment page was taken back, unpaid, when a later change was made. */
  private readonly retired = new Set<string>();
  private readonly meanwhile = new Map<string, () => void>();
  private asMade: (() => void) | null = null;
  private readonly losses = new Map<string, Loss>();
  private readonly failures = new Map<string, Response>();
  private readonly monthStarted: number;
  private record: PlanAccount | null = null;
  private lagging = false;
  private askedAt = -Infinity;
  private pages = 0;

  constructor(
    plan: string,
    readonly knows: Knows = "the account",
  ) {
    const { renews_at } = samples.state_subscribed.subscription as { renews_at: number };
    this.today = this.monthStarted = renews_at - 7 * DAY;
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

  /** This happens as the next change of plan is made: after the service compared the account with what the person saw, and
   *  before its payment provider makes the change. The change is then made on the account as it is by that time. */
  asItIsMade(happens: () => void): void {
    this.asMade = happens;
  }

  /** This is lost of the next request for this route. */
  lose(path: string, what: Loss): void {
    this.losses.set(path, what);
  }

  /** The next request for this route is refused with this code, and does nothing. */
  fail(path: string, status: number, code: string): void {
    this.failures.set(path, refuse(status, code));
  }

  /** Forget what was arranged above for a request that never came. */
  calm(): void {
    this.asMade = null;
    this.meanwhile.clear();
    this.losses.clear();
    this.failures.clear();
  }

  /** The service's own record of the account falls behind, as it does until a notification of a move lands: `STATE` is
   *  answered from it until the service asks again (a refresh, unless it asked a moment ago) or changes the plan itself. A
   *  preview and a change always look at the account as it is. */
  fallBehind(): void {
    this.record ??= { ...this.account };
  }

  /** The same, and asking again does not help until it has caught up: what the service is told is itself a moment old. */
  lag(): void {
    this.fallBehind();
    this.lagging = true;
  }
  catchUp(): void {
    this.record = null;
    this.lagging = false;
  }

  /** The account as far as the service can know it, by asking again. */
  get known(): PlanAccount {
    return (this.lagging ? this.record : null) ?? this.account;
  }

  /** An upgrade to this plan, as one that is started somewhere else than in the app. */
  startedElsewhere(to: string): Upgrade {
    const link = this.newPage();
    return { id: `elsewhere-${this.pages}`, to, link };
  }

  /** The bodies of the requests for a change of plan. */
  asked(): Sample[] {
    return this.requests.filter((r) => r.call === `POST ${CHANGE}`).map((r) => r.body ?? {});
  }

  /** The id of a request for a change to this plan the app was never told the outcome of: no whole answer to it came
   *  back, and none since that says what became of the change made under it. */
  unanswered(plan: string): unknown {
    let id: unknown = null;
    for (const { call, body, got } of this.requests) {
      if (call !== `POST ${CHANGE}` || body?.plan !== plan) continue;
      if (got === null) id = body.request_id;
      else if (got === 200 && body.request_id === id && this.changes.has(String(id))) id = null;
    }
    return id;
  }

  /** What a question about a change to this plan has to say now, as far as the service holds the change to it; null when
   *  there is none to ask. */
  offer(to: string): SeenChange | null {
    if (this.refusal(to) !== null || this.listed(this.account) !== null) return null;
    const { scheduled_plan, current_renews_at, ...change } = this.move(to);
    return this.knows === "the account" && scheduled_plan !== UNNAMED
      ? { ...change, scheduled_plan, current_renews_at }
      : change;
  }

  /** All that a question about a change to this plan says or rests on, as it really is: two of these are equal exactly
   *  when a person who was asked the question then would be asked the same one now. */
  facts(to: string): string {
    const { unpaid, scheduled, ending, waiting } = this.account;
    const offer = this.offer(to);
    const atOnce = offer?.kind === "upgrade" && this.collect === "saved_method";
    const charged = atOnce ? [this.costNow(to), this.today] : null; // a payment page says these itself
    return JSON.stringify([offer, unpaid, scheduled, ending, waiting, charged]);
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const call = `${init.method ?? "GET"} ${path}`;
    const take = <T>(from: Map<string, T>): T | undefined => {
      const value = from.get(path);
      from.delete(path);
      return value;
    };
    const request: (typeof this.requests)[number] = { call, got: null };
    if (init.body != null) request.body = JSON.parse(String(init.body)) as Sample;
    this.requests.push(request);
    const lost = take(this.losses);
    if (lost === "the request") throw new TypeError("Failed to fetch");
    take(this.meanwhile)?.();
    const answer = take(this.failures) ?? this.answer(call, request.body ?? {});
    if (lost === "the answer") throw new TypeError("Failed to fetch");
    if (lost === "the answer to a gateway's timeout")
      return new Response("upstream request timeout", { status: 504 });
    if (lost === "the end of the answer")
      return new Response((await answer.text()).slice(0, 20), { status: answer.status });
    request.got = answer.status;
    return answer;
  };

  private answer(call: string, body: Sample): Response {
    switch (call) {
      case `GET ${PLAN_LIST}`:
        return Response.json({
          ...samples.plans,
          plans: LIST.map((plan) => ({ ...plan, price_cents: this.prices[plan.key] })),
          ...(this.knows === "the account" ? { seen_fields: THE_ACCOUNT } : {}),
        });
      case `GET ${STATE}`:
        return Response.json(this.state(this.record ?? this.account));
      case `POST ${REFRESH}`:
        if (this.clock - this.askedAt >= ASKS_EVERY_MS) {
          this.askedAt = this.clock;
          if (!this.lagging) this.record = null;
        }
        return Response.json(this.state(this.record ?? this.account));
      case `POST ${PREVIEW}`:
        return this.preview(String(body.plan));
      case `POST ${CHANGE}`:
        return this.change(body as unknown as ChangeRequest);
      case `DELETE ${KEEP}`:
        return this.keep(body.seen as SeenSwitch | undefined);
      default:
        return refuse(404, "not_found");
    }
  }

  private newPage(): string {
    this.pages += 1;
    return `${String(samples.change_upgrade.payment_link)}-${this.pages}`;
  }

  /** The upgrade that is waiting for its payment, as far as the service can say that there is one. */
  private listed(account: PlanAccount): Upgrade | null {
    return this.dated ? account.waiting : null;
  }

  private state(account: PlanAccount): Sample {
    const { plan, unpaid, scheduled, ending, renewsAt, credits } = account;
    this.answered.push(plan);
    if (plan === null) return samples.state_returning;
    const paid = samples.state_subscribed;
    const waiting = this.listed(account);
    return {
      ...paid,
      can_change_plan: !unpaid && waiting === null,
      pending_change: waiting && {
        ...(samples.state_pending_upgrade.pending_change as Sample),
        to_plan: waiting.to,
        payment_link: waiting.link,
      },
      subscription: {
        ...((unpaid ? samples.state_past_due : paid).subscription as Sample),
        plan,
        renews_at: renewsAt,
        cancels_at: ending ? renewsAt : null,
        scheduled_plan: scheduled === UNNAMED ? null : scheduled,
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

  private move(to: string): Required<SeenChange> {
    const { plan, scheduled, renewsAt } = this.account;
    return {
      from_plan: plan ?? "",
      to_plan: to,
      kind: rankOf(to) > rankOf(plan) ? "upgrade" : "downgrade",
      new_price_cents: this.prices[to],
      scheduled_plan: scheduled,
      current_renews_at: renewsAt,
    };
  }

  /** What an upgrade to this plan costs today, in US cents. */
  private costNow(to: string): number {
    const days = (this.today - this.monthStarted) / DAY;
    return this.prices[to] - this.prices[this.account.plan ?? to] + 10 * days;
  }

  private preview(to: string): Response {
    const refused = this.refusal(to);
    if (refused !== null) return refused;
    const { from_plan, kind, new_price_cents, scheduled_plan, current_renews_at } = this.move(to);
    return Response.json({
      ...(kind === "upgrade"
        ? {
            ...samples.preview_upgrade,
            collect: this.collect,
            total_amount: this.costNow(to),
            renews_at: this.today + MONTH,
          }
        : { ...samples.preview_downgrade, effective_at: current_renews_at, new_price_cents }),
      from_plan,
      to_plan: to,
      ...(this.knows === "the account"
        ? { ...(scheduled_plan === UNNAMED ? {} : { scheduled_plan }), current_renews_at }
        : {}),
    });
  }

  private change({ request_id, plan, seen }: ChangeRequest): Response {
    const understood = UNDERSTOOD[this.knows];
    if (seen !== undefined && !Object.keys(seen).every((field) => understood.includes(field)))
      return refuse(400, "invalid_request");
    const before = this.changes.get(request_id);
    if (before !== undefined) {
      if (before.to_plan !== plan) return refuse(409, "billing_request_conflict");
      if (!this.retired.has(request_id)) return Response.json(before);
      return this.knows === "the account"
        ? Response.json({ ...before, state: "rejected", payment_link: null, expires_at: null })
        : refuse(409, "billing_change_unresolved");
    }
    const refused = this.refusal(plan);
    if (refused !== null) return refused;
    const change = this.move(plan);
    const fields = Object.keys(seen ?? {}) as (keyof SeenChange)[];
    if (!fields.every((field) => seen?.[field] === change[field]))
      return refuse(409, "billing_change_stale");
    const { from_plan, kind } = change;
    const { account } = this;
    const waiting = this.listed(account);
    if (waiting !== null)
      return kind === "upgrade" && waiting.to === plan
        ? Response.json({
            ...samples.change_upgrade,
            request_id: waiting.id,
            from_plan,
            to_plan: plan,
            payment_link: waiting.link,
          })
        : refuse(409, "billing_change_pending");

    this.asMade?.();
    this.asMade = null;
    const then = this.account;
    // The provider makes no change to the plan that is there, and none in the place of a switch it was not told of.
    const untold = this.knows === "the account" && account.scheduled === null && !!then.scheduled;
    if (then.plan === null || then.plan === plan || untold)
      return refuse(502, "billing_provider_unavailable");
    const done = { ...this.move(plan), kind };
    let link: string | null = null;
    if (kind === "downgrade") {
      this.account = { ...then, scheduled: plan, waiting: null };
    } else if (this.collect === "saved_method") {
      this.account = { ...then, scheduled: null, waiting: null, plan };
    } else {
      link = this.newPage();
      this.account = { ...then, scheduled: null, waiting: { id: request_id, to: plan, link } };
    }
    this.made.push({ ...done, link });
    for (const [id, { payment_link }] of this.changes)
      if (payment_link !== null && !this.paid.has(id)) this.retired.add(id);
    if (!this.lagging) this.record = null;
    const from = this.knows === "the account" ? then : account; // the older one names the day it compared
    const answer: Sample = {
      ...(kind === "downgrade"
        ? { ...samples.change_downgrade, effective_at: from.renewsAt }
        : { ...samples.change_upgrade, payment_link: link }),
      request_id,
      from_plan,
      to_plan: plan,
    };
    if (link === null || !this.dated) answer.expires_at = null;
    this.changes.set(request_id, answer);
    return Response.json(answer);
  }

  /** Keep the plan: withdraw the switch that is set. A service that knows what was seen withdraws no other than that. */
  private keep(seen?: SeenSwitch): Response {
    const { plan, scheduled, renewsAt } = this.account;
    if (plan === null) return refuse(404, "billing_no_subscription");
    if (scheduled === null) return refuse(409, "billing_no_scheduled_change");
    const compared = this.knows === "the account" && seen !== undefined;
    const same =
      seen?.plan === plan &&
      seen.scheduled_plan === (scheduled === UNNAMED ? null : scheduled) &&
      seen.scheduled_at === renewsAt;
    if (compared && !same) return refuse(409, "billing_change_stale");
    this.withdrawn.push({ plan, scheduled_plan: scheduled, scheduled_at: renewsAt });
    this.account = { ...this.account, scheduled: null };
    if (!this.lagging) this.record = null;
    return Response.json(this.state(this.known));
  }
}

/** The billing store of a signed-in person whose service this is, with a clock the test moves. What it sends goes
 *  through the real calls and comes back through the real readers. `endBilling` (./billingKit.ts) ends it. */
export function storeOn(server: FakePlanServer) {
  vi.stubGlobal("fetch", server.fetch);
  grantBilling();
  const advance = (ms: number) => void (server.clock += ms);
  const openLink = vi.fn(async (_url: string) => true);
  const store = createBillingStore({
    api: billingApi,
    openLink,
    now: () => server.clock,
    wait: async (ms) => advance(ms),
    onChanged: () => {},
    account: () => "user_test",
  });
  return { store, openLink, advance };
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
  (change: (now: PlanAccount, s: FakePlanServer) => Partial<PlanAccount>) =>
  (s: FakePlanServer): void => {
    if (s.account.plan !== null) s.account = { ...s.account, ...change(s.account, s) };
  };
/** A switch to this lower plan is set, in the place of any other. */
const switchesTo = (to: string) =>
  account(({ plan, waiting }) =>
    rankOf(plan) <= rankOf(to) || waiting !== null ? {} : { scheduled: to },
  );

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
  "a switch to Starter was set": switchesTo("starter"),
  "a switch to Pro was set": switchesTo("pro"),
  "the switch was undone": account(() => ({ scheduled: null })),
  "the plan was set to end": account(() => ({ ending: true })),
  "the plan was set to go on": account(() => ({ ending: false })),
  "an upgrade was started": account(({ plan }, s) =>
    plan === "max" ? {} : { waiting: s.startedElsewhere("max"), scheduled: null },
  ),
  "the upgrade's payment page ran out": account(() => ({ waiting: null })),
  "the upgrade was paid": account(({ plan, waiting }, s) => {
    if (waiting !== null) s.paid.add(waiting.id);
    return { plan: waiting?.to ?? plan, waiting: null };
  }),
  "the plan renewed": account(({ plan, scheduled, ending, renewsAt }) => ({
    plan: ending ? null : (scheduled ?? plan),
    scheduled: null,
    ending: false,
    renewsAt: renewsAt + MONTH,
  })),
  "a day passed": (s) => void (s.today += DAY),
  "credits were spent": account(({ credits }) => ({ credits: credits - 10 })),
  "the service's record fell behind": (s) => s.fallBehind(),
  "the service was told late": (s) => s.lag(),
  "the service caught up": (s) => s.catchUp(),
} satisfies Record<string, (s: FakePlanServer) => void>;

export type Happening = keyof typeof HAPPENINGS;
export const EVERY_HAPPENING = Object.keys(HAPPENINGS) as Happening[];

// Shared by the billing tests: a fake server built from payloads the REAL service produced
// (src/billing/fixtures/server.json, the server exporter's public copy), so no test invents a shape the server never
// sends; and the billing grant the tests run under (src/billing/session.ts), given the way /usage gives it.
import { expect, vi } from "vitest";

import { apiBase } from "../api/config";
import { identityEpoch } from "../api/identity";
import fixtures from "../billing/fixtures/server.json";
import {
  parseBillingState,
  parseCheckout,
  parsePlanChange,
  parsePlanPreview,
  parsePlans,
  parsePortal,
} from "../billing/parse";
import { setBillingGrant, type BillingGrant } from "../billing/session";
import { createBillingStore } from "../billing/store";
import type {
  BillingMode,
  BillingState,
  CheckoutView,
  PlanChangeView,
  PlanPreviewView,
  SeenChange,
  SeenSwitch,
} from "../billing/types";

export type Sample = Record<string, unknown>;
export const samples = fixtures.samples as unknown as Record<string, Sample>;
export { fixtures };

export const PLANS = parsePlans(samples.plans);
/** The same list of a service that holds a change of plan to the switch that is set and to the renewal too. */
export const PLANS_HELD = parsePlans({
  ...samples.plans,
  seen_fields: ["scheduled_plan", "current_renews_at"],
});
export const stateOf = (name: string): BillingState => parseBillingState(samples[name]);
export const STATE_NEW = stateOf("state_new");
export const STATE_SUBSCRIBED = stateOf("state_subscribed");
export const READY = parseCheckout(samples.checkout_plan_ready);
export const TOPUP_READY = parseCheckout(samples.checkout_topup_ready);
export const PAID = parseCheckout(samples.checkout_plan_paid);
export const UPGRADE = parsePlanChange(samples.change_upgrade);
export const DOWNGRADE = parsePlanChange(samples.change_downgrade);
export const PREVIEW_UPGRADE = parsePlanPreview(samples.preview_upgrade);
export const PREVIEW_DOWNGRADE = parsePlanPreview(samples.preview_downgrade);

const planInList = (key: string) => PLANS.plans.find((plan) => plan.key === key);

/** What the service says of a move between two plans of the list, made of the previews it produced: a move up is paid
 *  on a payment page, a move down costs nothing and happens at the next renewal, at the lower plan's price. */
export function previewOf(from: string, to: string): PlanPreviewView {
  const up = (planInList(to)?.rank ?? 0) > (planInList(from)?.rank ?? 0);
  return up
    ? { ...PREVIEW_UPGRADE, from_plan: from, to_plan: to }
    : {
        ...PREVIEW_DOWNGRADE,
        from_plan: from,
        to_plan: to,
        new_price_cents: planInList(to)?.price_cents ?? null,
      };
}

/** What the service answers this request with, once it has made the change the person agreed to. */
export function changeOf(seen: SeenChange, request_id: string): PlanChangeView {
  const made = seen.kind === "upgrade" ? UPGRADE : DOWNGRADE;
  return { ...made, request_id, from_plan: seen.from_plan, to_plan: seen.to_plan };
}

/** Billing opened for the account signed in now on the server in use, as a /usage reply that says so opens it
 *  (src/api/usage.ts is the only caller outside tests). A new grant every time. */
export function grantBilling(mode: BillingMode = "test"): BillingGrant {
  const grant: BillingGrant = { server: apiBase(), epoch: identityEpoch(), mode };
  setBillingGrant(grant);
  return grant;
}

/** Billing closed, as a /usage reply without it closes it. */
export function endBilling(): void {
  setBillingGrant(null);
}

export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A billing store wired to a fake server and a fake browser, with a clock the test moves, under a billing grant. */
export function harness(options: { account?: string | null } = {}) {
  let t = 1_700_000_000_000;
  let account = options.account === undefined ? "user_test" : options.account;
  const api = {
    plans: vi.fn(async (_grant: BillingGrant) => PLANS),
    state: vi.fn(async (_grant: BillingGrant) => STATE_NEW),
    refresh: vi.fn(async (_grant: BillingGrant) => STATE_NEW),
    createCheckout: vi.fn(
      async (_grant: BillingGrant, _request: unknown): Promise<CheckoutView> => READY,
    ),
    checkout: vi.fn(async (_grant: BillingGrant, _id: string): Promise<CheckoutView> => READY),
    // The account it answers for is the one on screen; a test in which the two differ says so itself.
    previewChange: vi.fn(async (_grant: BillingGrant, plan: string): Promise<PlanPreviewView> => {
      const sub = store.getState().state?.subscription;
      return {
        ...previewOf(sub?.plan ?? "", plan),
        scheduled_plan: sub?.scheduled_plan ?? null,
        current_renews_at: sub?.renews_at ?? null,
      };
    }),
    changePlan: vi.fn(
      async (_grant: BillingGrant, id: string, seen: SeenChange): Promise<PlanChangeView> =>
        changeOf(seen, id),
    ),
    cancelScheduledChange: vi.fn(async (_grant: BillingGrant, _seen: SeenSwitch) =>
      stateOf("state_after_cancelling_the_change"),
    ),
    portal: vi.fn(async (_grant: BillingGrant) => parsePortal(samples.portal)),
  };
  const openLink = vi.fn(async (_url: string, _grant: BillingGrant) => true);
  const onChanged = vi.fn();
  const grant = grantBilling();
  const store = createBillingStore({
    api,
    openLink,
    now: () => t,
    wait: async (ms) => void (t += ms),
    onChanged,
    account: () => account,
  });
  return {
    api,
    openLink,
    onChanged,
    store,
    grant,
    s: () => store.getState(),
    advance: (ms: number) => void (t += ms),
    signInAs: (next: string | null) => void (account = next),
    idsSent: () =>
      api.createCheckout.mock.calls.map((call) => (call[1] as { request_id: string }).request_id),
  };
}

/** A harness whose screen is already loaded, as the buttons need. */
export async function loaded(state: BillingState = STATE_NEW) {
  const h = harness();
  h.api.state.mockResolvedValue(state);
  h.api.refresh.mockResolvedValue(state);
  await h.s().load();
  await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalled());
  h.advance(10_000); // past this side's pause between reads
  h.api.refresh.mockClear();
  h.onChanged.mockClear();
  return h;
}

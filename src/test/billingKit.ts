// Shared by the billing tests: a fake server built from payloads the REAL service produced
// (src/billing/fixtures/server.json), so no test invents a shape the server never sends.
import { expect, vi } from "vitest";

import fixtures from "../billing/fixtures/server.json";
import {
  parseBillingState,
  parseCheckout,
  parsePlanChange,
  parsePlanPreview,
  parsePlans,
  parsePortal,
} from "../billing/parse";
import { createBillingStore } from "../billing/store";
import type { BillingState, CheckoutView, PlanChangeView } from "../billing/types";

export type Sample = Record<string, unknown>;
export const samples = fixtures.samples as unknown as Record<string, Sample>;
export { fixtures };

/** Fields of the paid-credit summary the app never shows, so never reads. */
export const UNREAD_IN_WALLET = ["standing", "lots"];

/** A captured payload as the app reads it: its wallet without the fields the app never shows. */
export function asRead(sample: Sample): Sample {
  const wallet = sample.wallet;
  if (typeof wallet !== "object" || wallet === null) return sample;
  return {
    ...sample,
    wallet: Object.fromEntries(
      Object.entries(wallet).filter(([key]) => !UNREAD_IN_WALLET.includes(key)),
    ),
  };
}

export const PLANS = parsePlans(samples.plans);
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

export function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A billing store wired to a fake server and a fake browser, with a clock the test moves. */
export function harness() {
  let t = 1_700_000_000_000;
  const api = {
    plans: vi.fn(async () => PLANS),
    state: vi.fn(async () => STATE_NEW),
    refresh: vi.fn(async () => STATE_NEW),
    createCheckout: vi.fn(async (_request: unknown): Promise<CheckoutView> => READY),
    checkout: vi.fn(async (_id: string): Promise<CheckoutView> => READY),
    previewChange: vi.fn(async (_plan: string) => PREVIEW_UPGRADE),
    changePlan: vi.fn(async (_id: string, _plan: string): Promise<PlanChangeView> => UPGRADE),
    cancelScheduledChange: vi.fn(async () => stateOf("state_after_cancelling_the_change")),
    portal: vi.fn(async () => parsePortal(samples.portal)),
  };
  const openLink = vi.fn(async (_url: string) => true);
  const onChanged = vi.fn();
  const store = createBillingStore({ api, openLink, now: () => t, onChanged });
  return {
    api,
    openLink,
    onChanged,
    store,
    s: () => store.getState(),
    advance: (ms: number) => void (t += ms),
    idsSent: () =>
      api.createCheckout.mock.calls.map((call) => (call[0] as { request_id: string }).request_id),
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

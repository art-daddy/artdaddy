// The billing store: every rule that touches money, driven through a fake server built from the
// payloads the real service produced. What is asserted is what was SENT (which request id, how many
// times) and what the person is left looking at, not how the store arranges its own variables.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../observability/sentry", () => ({ captureError: mocks.captureError }));

import {
  DOWNGRADE,
  PAID,
  PLANS,
  PREVIEW_DOWNGRADE,
  PREVIEW_UPGRADE,
  READY,
  STATE_NEW,
  STATE_SUBSCRIBED,
  TOPUP_READY,
  UPGRADE,
  deferred,
  harness,
  loaded,
  samples,
  stateOf,
} from "../test/billingKit";
import { BillingError } from "./errors";
import { __resetIntents, INTENT_TTL_MS } from "./intents";
import { BillingParseError } from "./parse";
import { signatureOf } from "./store";
import type { BillingState, CheckoutView } from "./types";

beforeEach(() => __resetIntents());
afterEach(() => {
  mocks.captureError.mockReset();
  __resetIntents();
});

describe("opening the screen", () => {
  it("shows the fast read, then asks the server to look at Dodo (which finds a missed notification)", async () => {
    const h = harness();
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().load();
    expect(h.s().plans).toEqual(PLANS);
    expect(h.s().loading).toBe(false);
    await vi.waitFor(() => expect(h.s().state).toEqual(STATE_SUBSCRIBED));
    expect(h.api.refresh).toHaveBeenCalledTimes(1);
  });

  it("says so, in words, when the account cannot be read; and does not pretend to have plans", async () => {
    const h = harness();
    h.api.plans.mockRejectedValue(new BillingError(409, "billing_not_available", "off"));
    await h.s().load();
    expect(h.s().error).toMatch(/isn't available/);
    expect(h.s().plans).toBeNull();
    expect(h.s().state).toBeNull();
    expect(h.s().loading).toBe(false);
    expect(h.api.refresh).not.toHaveBeenCalled();
  });
});

describe("buying a plan", () => {
  it("opens Dodo's payment page and then waits for the ACCOUNT to change, not for the link", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    expect(h.api.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "plan", plan: "pro" }),
    );
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url);
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().error).toBeNull();
    expect(h.s().busy).toBeNull();
  });

  it("sends a UUID of its own as the request id", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    expect(h.idsSent()[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("a second click while the first is in flight does nothing (one purchase, not two)", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const first = h.s().buyPlan("pro");
    await h.s().buyPlan("pro");
    await h.s().buyPlan("max");
    await h.s().buyTopup(10);
    expect(h.api.createCheckout).toHaveBeenCalledTimes(1);
    expect(h.s().busy).toBe("plan:pro");
    gate.resolve(READY);
    await first;
    expect(h.s().busy).toBeNull();
  });

  it("a RETRY after a lost answer re-sends the SAME id, so the server hands back what it made", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(new BillingError(0, "timeout", "timed out"));
    await h.s().buyPlan("pro");
    expect(h.s().error).toMatch(/took too long/);
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).toBe(first);
  });

  it("a LATER purchase (after the page was opened) is a new request with a new id", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    h.s().stopWaiting();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).not.toBe(first);
  });

  it("an id older than its few minutes is not re-sent", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(new BillingError(0, "network", "down"));
    await h.s().buyPlan("pro");
    h.advance(INTENT_TTL_MS + 1);
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).not.toBe(first);
  });

  it("different plans are different purchases", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValue(new BillingError(409, "billing_checkout_open", "open"));
    await h.s().buyPlan("pro");
    await h.s().buyPlan("max");
    const [pro, max] = h.idsSent();
    expect(max).not.toBe(pro);
  });

  it("when the browser cannot be opened the person is told, nothing is waited for, and the id is kept", async () => {
    const h = await loaded();
    h.openLink.mockResolvedValueOnce(false);
    await h.s().buyPlan("pro");
    expect(h.s().error).toMatch(/couldn't open your browser/);
    expect(h.s().waiting).toBeNull();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).toBe(first);
  });

  it("a payment page already paid is not opened again, and the account is read at once", async () => {
    const h = await loaded();
    h.api.createCheckout.mockResolvedValueOnce(PAID);
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().buyPlan("pro");
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.api.refresh).toHaveBeenCalled();
    expect(h.s().notice).toMatch(/already gone through/);
    // a purchase that finished is finished: the next one is new
    h.s().stopWaiting();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).not.toBe(first);
  });

  it("a payment still being processed is waited for, not re-opened, and its id stays", async () => {
    const h = await loaded();
    h.api.createCheckout.mockResolvedValueOnce({
      ...READY,
      payment_id: "pay_1",
      payment_status: "processing",
    });
    await h.s().buyPlan("pro");
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().notice).toMatch(/being processed/);
    h.api.createCheckout.mockResolvedValueOnce(READY);
    h.s().stopWaiting();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).toBe(first);
  });

  it("a failed payment attempt opens the same page again so the person can pay again", async () => {
    const h = await loaded();
    h.api.createCheckout.mockResolvedValueOnce({
      ...READY,
      payment_id: "pay_1",
      payment_status: "failed",
    });
    await h.s().buyPlan("pro");
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url);
  });

  it("an outright rejection is told as such and the next try is a new request", async () => {
    const h = await loaded();
    h.api.createCheckout.mockResolvedValueOnce({ ...READY, state: "rejected", checkout_url: null });
    await h.s().buyPlan("pro");
    expect(h.s().error).toMatch(/isn't available right now/);
    expect(h.openLink).not.toHaveBeenCalled();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).not.toBe(first);
  });
});

describe("a checkout the server cannot yet vouch for", () => {
  it("is READ by its own id (the server says never to start a new one), and opened if it turns out ready", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(
      new BillingError(409, "billing_checkout_unresolved", "in progress"),
    );
    h.api.checkout.mockResolvedValueOnce(READY);
    await h.s().buyPlan("pro");
    const [id] = h.idsSent();
    expect(h.api.checkout).toHaveBeenCalledWith(id);
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url);
    expect(h.s().error).toBeNull();
  });

  it("stays unresolved, with its id kept, when it is still not known", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValue(
      new BillingError(409, "billing_checkout_unresolved", "in progress"),
    );
    h.api.checkout.mockResolvedValue({ ...READY, state: "unknown", checkout_url: null });
    await h.s().buyPlan("pro");
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().error).toMatch(/couldn't confirm that checkout/);
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).toBe(first);
  });

  it("a status still being prepared is the same: wait, keep the id, open nothing", async () => {
    for (const state of ["pending", "preparing", "dispatching", "retryable"] as const) {
      const h = await loaded();
      h.api.createCheckout.mockResolvedValueOnce({ ...READY, state, checkout_url: null });
      await h.s().buyPlan("pro");
      expect(h.openLink, state).not.toHaveBeenCalled();
      expect(h.s().error, state).toMatch(/couldn't confirm/);
      expect(h.s().waiting, state).toBeNull();
    }
  });

  it("a 'ready' answer that carries no link is not trusted (nothing is opened)", async () => {
    const h = await loaded();
    h.api.createCheckout.mockResolvedValueOnce({ ...READY, checkout_url: null });
    await h.s().buyPlan("pro");
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().error).not.toBeNull();
  });
});

describe("topping up", () => {
  it("sends the whole dollars and opens the page", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(25);
    expect(h.api.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "topup", topup_usd: 25 }),
    );
    expect(h.openLink).toHaveBeenCalledWith(TOPUP_READY.checkout_url);
  });

  it("a retry of the same amount repeats its id; another amount is another purchase", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.createCheckout.mockRejectedValue(new BillingError(0, "network", "down"));
    await h.s().buyTopup(25);
    await h.s().buyTopup(25);
    await h.s().buyTopup(10);
    const [a, b, c] = h.idsSent();
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });
});

describe("a payment landing", () => {
  it("ends the waiting only when the account is DIFFERENT, and says so", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    expect(h.s().waiting).not.toBeNull();

    h.api.refresh.mockResolvedValue(STATE_NEW); // nothing has happened yet
    await h.s().refresh({ force: true });
    expect(h.s().waiting).not.toBeNull();

    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().refresh({ force: true });
    expect(h.s().waiting).toBeNull();
    expect(h.s().notice).toMatch(/account has been updated/);
    expect(h.s().state).toEqual(STATE_SUBSCRIBED);
  });

  it("opening a payment page, or coming back to the app, is NOT evidence of payment", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    h.api.refresh.mockResolvedValue(STATE_NEW);
    for (let i = 0; i < 5; i++) await h.s().refresh({ force: true });
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().state).toEqual(STATE_NEW);
    expect(h.s().notice).toBeNull();
  });

  it("tells the rest of the app only when something moved (not on every poll)", async () => {
    const h = await loaded();
    h.api.refresh.mockResolvedValue(STATE_NEW);
    await h.s().refresh({ force: true });
    await h.s().refresh({ force: true });
    expect(h.onChanged).not.toHaveBeenCalled();
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().refresh({ force: true });
    expect(h.onChanged).toHaveBeenCalledTimes(1);
  });

  it("each kind of movement changes the signature, and an unrelated field does not", () => {
    const base = STATE_SUBSCRIBED;
    const sig = signatureOf(base);
    const sub = base.subscription!;
    const wallet = base.wallet!;
    const changed: BillingState[] = [
      { ...base, subscription: { ...sub, plan: "max" } },
      { ...base, subscription: { ...sub, status: "past_due" } },
      { ...base, subscription: { ...sub, scheduled_plan: "starter" } },
      { ...base, pending_change: { to_plan: "max", payment_link: "x", expires_at: null } },
      { ...base, wallet: { ...wallet, plan: wallet.plan + 1 } },
      { ...base, wallet: { ...wallet, topup: wallet.topup + 1 } },
      { ...base, wallet: { ...wallet, operator: wallet.operator + 1 } },
      { ...base, wallet: { ...wallet, frozen: !wallet.frozen } },
      { ...base, blocked: !base.blocked },
    ];
    for (const next of changed) expect(signatureOf(next)).not.toBe(sig);
    expect(
      signatureOf({ ...base, upgrade_collection: "other", launch_eligible: !base.launch_eligible }),
    ).toBe(sig);
  });

  it("a payment whose status is read before the state was ever loaded adopts the first state as its baseline", async () => {
    const h = harness();
    h.api.createCheckout.mockResolvedValueOnce(READY);
    await h.s().buyPlan("pro");
    expect(h.s().waiting).not.toBeNull();
    h.api.refresh.mockResolvedValue(STATE_NEW);
    await h.s().refresh({ force: true });
    expect(h.s().waiting).not.toBeNull(); // the first state seen is the baseline, not a change
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().refresh({ force: true });
    expect(h.s().waiting).toBeNull();
  });
});

describe("reading the account", () => {
  it("shares a read that is already out, and pauses between reads, so Dodo is not hammered", async () => {
    const h = await loaded();
    const gate = deferred<BillingState>();
    h.api.refresh.mockReturnValueOnce(gate.promise);
    const a = h.s().refresh();
    const b = h.s().refresh({ force: true });
    gate.resolve(STATE_NEW);
    await Promise.all([a, b]);
    expect(h.api.refresh).toHaveBeenCalledTimes(1);
    await h.s().refresh(); // too soon
    expect(h.api.refresh).toHaveBeenCalledTimes(1);
    h.advance(5_000);
    await h.s().refresh();
    expect(h.api.refresh).toHaveBeenCalledTimes(2);
    await h.s().refresh({ force: true }); // forced: this side's pause is skipped
    expect(h.api.refresh).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed quiet read off the screen, and shows a failed asked-for one", async () => {
    const h = await loaded();
    h.api.refresh.mockRejectedValue(new BillingError(0, "network", "down"));
    await h.s().refresh({ quiet: true, force: true });
    expect(h.s().error).toBeNull();
    await h.s().refresh({ force: true });
    expect(h.s().error).toMatch(/couldn't reach the server/);
  });

  it("recovers from a failed read: the next one still works", async () => {
    const h = await loaded();
    h.api.refresh.mockRejectedValueOnce(new BillingError(500, "x", "boom"));
    await h.s().refresh({ quiet: true, force: true });
    h.api.refresh.mockResolvedValueOnce(STATE_SUBSCRIBED);
    await h.s().refresh({ force: true });
    expect(h.s().state).toEqual(STATE_SUBSCRIBED);
  });
});

describe("an outcome nobody can vouch for", () => {
  it("re-reads the account after an answer that never came, before anything is tried again", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(new BillingError(0, "timeout", "timed out"));
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().buyPlan("pro");
    await vi.waitFor(() => expect(h.s().state).toEqual(STATE_SUBSCRIBED));
  });

  it("does not re-read after a plain refusal (the server decided; nothing is in doubt)", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(
      new BillingError(409, "billing_plan_exists", "has one"),
    );
    await h.s().buyPlan("pro");
    expect(h.api.refresh).not.toHaveBeenCalled();
    expect(h.s().error).toMatch(/already have a plan/);
  });
});

describe("changing plan", () => {
  it("shows what it would do first, and does nothing until it is confirmed", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    await h.s().previewChange("max");
    expect(h.api.previewChange).toHaveBeenCalledWith("max");
    expect(h.s().preview).toEqual(PREVIEW_UPGRADE);
    expect(h.api.changePlan).not.toHaveBeenCalled();
    h.s().dismissPreview();
    expect(h.s().preview).toBeNull();
    await h.s().confirmChange();
    expect(h.api.changePlan).not.toHaveBeenCalled();
  });

  it("an upgrade with a payment link opens it and waits", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.api.changePlan).toHaveBeenCalledTimes(1);
    expect(h.api.changePlan.mock.calls[0][1]).toBe(PREVIEW_UPGRADE.to_plan);
    expect(h.openLink).toHaveBeenCalledWith(UPGRADE.payment_link);
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().preview).toBeNull();
  });

  it("a downgrade needs no payment and says when it takes effect", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue(PREVIEW_DOWNGRADE);
    h.api.changePlan.mockResolvedValue(DOWNGRADE);
    await h.s().previewChange("starter");
    await h.s().confirmChange();
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().notice).toMatch(/switch to .* on /);
    expect(h.s().notice).toMatch(/keep your current plan until then/);
  });

  it("a retry after a failure re-sends the same change id; after success it does not", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockRejectedValueOnce(
      new BillingError(409, "billing_change_unresolved", "unknown"),
    );
    await h.s().previewChange("max");
    await h.s().confirmChange();
    await h.s().previewChange("max");
    await h.s().confirmChange();
    await h.s().previewChange("max");
    await h.s().confirmChange();
    const ids = h.api.changePlan.mock.calls.map((c) => c[0]);
    expect(ids[1]).toBe(ids[0]); // the server says: read the status, never use a new id
    expect(ids[2]).not.toBe(ids[1]); // that one succeeded: the next change is a new decision
  });

  it("an unresolved change closes the preview, re-reads the account and says to check the plan", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockRejectedValueOnce(
      new BillingError(409, "billing_change_unresolved", "unknown"),
    );
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.s().preview).toBeNull();
    expect(h.s().error).toMatch(/Check your plan below/);
    await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalled());
  });

  it("a refusal keeps the preview open so the person can read it again or cancel", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockRejectedValueOnce(
      new BillingError(409, "billing_change_pending", "pending"),
    );
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.s().preview).not.toBeNull();
    expect(h.s().error).toMatch(/waiting for payment/);
  });

  it("keeping the current plan cancels the scheduled switch and shows the account as it now is", async () => {
    const h = await loaded(stateOf("state_scheduled_downgrade"));
    await h.s().keepPlan();
    expect(h.api.cancelScheduledChange).toHaveBeenCalledTimes(1);
    expect(h.s().state).toEqual(stateOf("state_after_cancelling_the_change"));
    expect(h.s().notice).toMatch(/stay as it is/);
  });

  it("continuing a waiting upgrade opens the link the server kept", async () => {
    const h = await loaded(stateOf("state_pending_upgrade"));
    await h.s().continueUpgrade();
    expect(h.openLink).toHaveBeenCalledWith(
      stateOf("state_pending_upgrade").pending_change!.payment_link,
    );
    expect(h.s().waiting).not.toBeNull();
  });

  it("continuing does nothing when there is no waiting upgrade", async () => {
    const h = await loaded();
    await h.s().continueUpgrade();
    expect(h.openLink).not.toHaveBeenCalled();
  });
});

describe("the billing portal", () => {
  it("opens the page the server made", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    await h.s().openPortal();
    expect(h.openLink).toHaveBeenCalledWith((samples.portal as { portal_url: string }).portal_url);
    expect(h.s().error).toBeNull();
  });

  it("says so when the browser cannot be opened", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.openLink.mockResolvedValueOnce(false);
    await h.s().openPortal();
    expect(h.s().error).toMatch(/couldn't open your browser/);
  });

  it("explains an account that has no billing profile yet", async () => {
    const h = await loaded();
    h.api.portal.mockRejectedValueOnce(new BillingError(404, "billing_customer_not_found", "none"));
    await h.s().openPortal();
    expect(h.s().error).toMatch(/created when you buy a plan/);
  });
});

describe("signing out while something is in flight", () => {
  it("drops an answer that arrives after the screen was reset: nothing opens, nothing is shown", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    h.s().reset();
    gate.resolve(READY);
    await buying;
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().state).toBeNull();
    expect(h.s().error).toBeNull();
    expect(h.s().waiting).toBeNull();
    expect(h.s().busy).toBeNull();
  });

  it("drops a FAILURE that arrives after the reset too: the next account is not shown the last one's error", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    h.s().reset();
    gate.reject(new BillingError(409, "billing_plan_exists", "has one"));
    await buying;
    expect(h.s().error).toBeNull();
  });

  it("a stale read does not overwrite what the next account sees", async () => {
    const h = await loaded();
    const gate = deferred<BillingState>();
    h.api.refresh.mockReturnValueOnce(gate.promise);
    const reading = h.s().refresh({ force: true });
    h.s().reset();
    h.api.state.mockResolvedValue(STATE_NEW);
    await h.s().load();
    gate.resolve(STATE_SUBSCRIBED);
    await reading;
    expect(h.s().state).toEqual(STATE_NEW);
  });

  it("a stale load does not fill the screen after a reset", async () => {
    const h = harness();
    const gate = deferred<typeof PLANS>();
    h.api.plans.mockReturnValueOnce(gate.promise);
    const loading = h.s().load();
    h.s().reset();
    gate.resolve(PLANS);
    await loading;
    expect(h.s().plans).toBeNull();
    expect(h.s().state).toBeNull();
    expect(h.api.refresh).not.toHaveBeenCalled();
  });

  it("an action in flight does not lock the next account's buttons when it finishes late", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    h.s().reset();
    h.api.state.mockResolvedValue(STATE_NEW);
    await h.s().load();
    const second = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(second.promise);
    const next = h.s().buyPlan("max");
    expect(h.s().busy).toBe("plan:max");
    gate.resolve(READY);
    await buying;
    expect(h.s().busy).toBe("plan:max"); // the old finish did not clear the new action
    second.resolve(READY);
    await next;
    expect(h.s().busy).toBeNull();
  });

  it("resets everything the screen shows", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    h.s().reset();
    expect(h.s()).toMatchObject({
      plans: null,
      state: null,
      error: null,
      notice: null,
      busy: null,
      waiting: null,
      preview: null,
      loading: false,
    });
  });
});

describe("reporting", () => {
  it("reports a reply the app cannot read (the contract has drifted) but not a decision the server made", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(new BillingParseError("state.mode is wrong"));
    await h.s().buyPlan("pro");
    expect(mocks.captureError).toHaveBeenCalledTimes(1);
    expect(h.s().error).toMatch(/update the app/i);

    h.api.createCheckout.mockRejectedValueOnce(
      new BillingError(409, "billing_plan_exists", "has one"),
    );
    await h.s().buyPlan("pro");
    expect(mocks.captureError).toHaveBeenCalledTimes(1);
  });

  it("shows something kind for a failure nobody planned for", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValueOnce(new Error("kaboom"));
    await h.s().buyPlan("pro");
    expect(h.s().error).toBe("Something went wrong. Please try again.");
    expect(mocks.captureError).toHaveBeenCalledTimes(1);
  });
});

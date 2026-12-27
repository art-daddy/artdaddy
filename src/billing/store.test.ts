// The billing store: every rule that touches money, driven through a fake server built from the
// payloads the real service produced. What is asserted is what was SENT (which request id, how many
// times, under which grant) and what the person is left looking at, not how the store arranges its own variables.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../observability/sentry", () => ({ captureError: mocks.captureError }));

import {
  PAID,
  PLANS,
  PREVIEW_DOWNGRADE,
  READY,
  STATE_NEW,
  STATE_SUBSCRIBED,
  TOPUP_READY,
  UPGRADE,
  changeOf,
  deferred,
  endBilling,
  grantBilling,
  harness,
  loaded,
  previewOf,
  samples,
  stateOf,
} from "../test/billingKit";
import { BillingError } from "./errors";
import { __resetIntents } from "./intents";
import { BillingParseError } from "./parse";
import { downgradeQuestion } from "./planChange";
import { checkoutEnded, signatureOf } from "./store";
import type { BillingState, CheckoutView } from "./types";

beforeEach(() => __resetIntents());
afterEach(() => {
  mocks.captureError.mockReset();
  endBilling();
  __resetIntents();
});

const HOUR = 60 * 60 * 1000;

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

  it("every request goes under the grant billing was opened with", async () => {
    const h = harness();
    await h.s().load();
    await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalled());
    for (const call of [
      ...h.api.plans.mock.calls,
      ...h.api.state.mock.calls,
      ...h.api.refresh.mock.calls,
    ])
      expect(call[0]).toBe(h.grant);
  });
});

describe("with billing closed, the store does nothing at all", () => {
  it("no read, no purchase, no payment page, and nothing written", async () => {
    const h = harness();
    endBilling();
    await h.s().load();
    await h.s().readState();
    await h.s().refresh({ force: true });
    await h.s().buyPlan("pro");
    await h.s().buyTopup(20);
    await h.s().previewChange("max");
    await h.s().keepPlan();
    await h.s().openPortal();
    await h.s().continueUpgrade();
    for (const call of Object.values(h.api)) expect(call).not.toHaveBeenCalled();
    expect(h.openLink).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(h.s()).toMatchObject({ plans: null, state: null, busy: null, error: null });
  });

  it("a grant that ends empties the screen at once, and an answer still out is dropped", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    const gate = deferred<BillingState>();
    h.api.refresh.mockReturnValueOnce(gate.promise);
    const reading = h.s().refresh({ force: true });
    endBilling();
    expect(h.s()).toMatchObject({ plans: null, state: null, busy: null });
    gate.resolve(STATE_NEW);
    await reading;
    expect(h.s().state).toBeNull();
    expect(h.onChanged).not.toHaveBeenCalled();
  });

  it("work from before a new grant never commits under it (the old grant does not come back)", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    grantBilling(); // billing closed and opened again: a new grant
    gate.resolve(READY);
    await buying;
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().waiting).toBeNull();
  });
});

describe("buying a plan", () => {
  it("opens Dodo's payment page and then waits for the ACCOUNT to change, not for the link", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    expect(h.api.createCheckout).toHaveBeenCalledWith(
      h.grant,
      expect.objectContaining({ kind: "plan", plan: "pro" }),
    );
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url, h.grant);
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

  it("time alone never replaces an id: a retry hours (or a clock set back) later re-sends it", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValue(new BillingError(0, "network", "down"));
    await h.s().buyPlan("pro");
    h.advance(11 * 60 * 1000);
    await h.s().buyPlan("pro");
    h.advance(30 * 24 * HOUR);
    await h.s().buyPlan("pro");
    h.advance(-60 * 24 * HOUR);
    await h.s().buyPlan("pro");
    expect(new Set(h.idsSent()).size).toBe(1);
  });

  it("opening the payment page does not end the purchase: buying it again re-sends its id", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    h.s().stopWaiting();
    await h.s().buyPlan("pro");
    const [first, second] = h.idsSent();
    expect(second).toBe(first);
  });

  it("each account keeps its own ids: another account never sends this one's", async () => {
    const h = await loaded();
    h.api.createCheckout.mockRejectedValue(new BillingError(0, "network", "down"));
    await h.s().buyPlan("pro");
    h.signInAs("someone_else");
    await h.s().buyPlan("pro");
    h.signInAs("user_test");
    await h.s().buyPlan("pro");
    const [mine, theirs, mineAgain] = h.idsSent();
    expect(theirs).not.toBe(mine);
    expect(mineAgain).toBe(mine);
  });

  it("buys nothing while the account is not known yet, and says so", async () => {
    const h = await loaded();
    h.signInAs(null);
    await h.s().buyPlan("pro");
    expect(h.api.createCheckout).not.toHaveBeenCalled();
    expect(h.s().error).toMatch(/couldn't confirm your account/);
    expect(localStorage.length).toBe(0);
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

  it("a page that finishes opening after the screen was reset writes nothing and keeps the id", async () => {
    const h = await loaded();
    const opening = deferred<boolean>();
    h.openLink.mockReturnValueOnce(opening.promise);
    const buying = h.s().buyPlan("pro");
    await vi.waitFor(() => expect(h.openLink).toHaveBeenCalled());
    const kept = JSON.stringify({ ...localStorage });
    h.s().reset();
    opening.resolve(true);
    await buying;
    expect(h.s()).toMatchObject({ waiting: null, error: null, notice: null, busy: null });
    expect(JSON.stringify({ ...localStorage })).toBe(kept);
    // and a page that failed to open after the reset says nothing either
    const h2 = await loaded();
    const failing = deferred<boolean>();
    h2.openLink.mockReturnValueOnce(failing.promise);
    const again = h2.s().buyPlan("pro");
    await vi.waitFor(() => expect(h2.openLink).toHaveBeenCalled());
    endBilling();
    failing.resolve(false);
    await again;
    expect(h2.s().error).toBeNull();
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

  it("a payment that failed without taking money ends that purchase: no dead page opens, the next try is new", async () => {
    for (const status of ["failed", "cancelled"]) {
      const h = await loaded();
      h.api.createCheckout.mockResolvedValueOnce({
        ...READY,
        payment_id: "pay_1",
        payment_status: status,
      });
      await h.s().buyPlan("pro");
      expect(h.openLink, status).not.toHaveBeenCalled();
      expect(h.s().error, status).toMatch(/didn't go through/);
      await h.s().buyPlan("pro");
      const [first, second] = h.idsSent();
      expect(second, status).not.toBe(first);
      __resetIntents();
    }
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

describe("a purchase landing settles its id by asking the server", () => {
  it("once the account changes, the checkout is read by its id; paid, the next purchase is new", async () => {
    const h = await loaded();
    await h.s().buyPlan("pro");
    const [id] = h.idsSent();
    h.api.checkout.mockResolvedValueOnce({ ...PAID, request_id: id });
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().refresh({ force: true });
    expect(h.s().notice).toMatch(/account has been updated/);
    await vi.waitFor(() => expect(h.api.checkout).toHaveBeenCalledWith(h.grant, id));
    await vi.waitFor(() => expect(JSON.stringify({ ...localStorage })).not.toContain(id));
    await h.s().buyPlan("pro");
    expect(h.idsSent()[1]).not.toBe(id);
  });

  it("if the server says it has not ended (or does not answer), the id stays", async () => {
    for (const answer of ["unpaid", "unreachable"] as const) {
      const h = await loaded();
      await h.s().buyPlan("pro");
      const [id] = h.idsSent();
      if (answer === "unpaid") h.api.checkout.mockResolvedValueOnce(READY);
      else h.api.checkout.mockRejectedValueOnce(new BillingError(0, "network", "down"));
      h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
      await h.s().refresh({ force: true });
      await vi.waitFor(() => expect(h.api.checkout).toHaveBeenCalled());
      await h.s().buyPlan("pro");
      expect(h.idsSent()[1], answer).toBe(id);
      __resetIntents();
    }
  });

  it("what counts as ended: paid, refused outright, or failed without money, and nothing else", () => {
    const view = (over: Partial<CheckoutView>): CheckoutView => ({ ...READY, ...over });
    expect(checkoutEnded(view({ payment_status: "succeeded" }))).toBe(true);
    expect(checkoutEnded(view({ payment_status: "failed" }))).toBe(true);
    expect(checkoutEnded(view({ payment_status: "cancelled" }))).toBe(true);
    expect(checkoutEnded(view({ state: "rejected", checkout_url: null }))).toBe(true);
    for (const status of [
      null,
      "processing",
      "requires_payment_method",
      "requires_customer_action",
    ])
      expect(checkoutEnded(view({ payment_status: status })), String(status)).toBe(false);
    for (const state of [
      "pending",
      "preparing",
      "dispatching",
      "retryable",
      "unknown",
      "ready",
    ] as const)
      expect(checkoutEnded(view({ state })), state).toBe(false);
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
    expect(h.api.checkout).toHaveBeenCalledWith(h.grant, id);
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url, h.grant);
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
      await h.s().buyPlan("pro");
      const [first, second] = h.idsSent();
      expect(second, state).toBe(first);
      __resetIntents();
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
      h.grant,
      expect.objectContaining({ kind: "topup", topup_usd: 25 }),
    );
    expect(h.openLink).toHaveBeenCalledWith(TOPUP_READY.checkout_url, h.grant);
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

  const reading = async (h: Awaited<ReturnType<typeof loaded>>, state: BillingState) => {
    h.api.refresh.mockResolvedValue(state);
    await h.s().refresh({ force: true });
  };
  const paid = { waiting: null, notice: "Your account has been updated." };

  it("a payment link that a later read shows for the first time is not the payment (art-daddy/backlog#1141)", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    await h.s().previewChange("max");
    await h.s().confirmChange(); // every read so far is the account from a moment before the change
    await reading(h, {
      ...STATE_SUBSCRIBED,
      can_change_plan: false,
      pending_change: { to_plan: "max", payment_link: UPGRADE.payment_link!, expires_at: null },
    });
    expect(h.s().notice).toBeNull();
    expect(h.s().waiting).not.toBeNull();

    const sub = STATE_SUBSCRIBED.subscription!;
    await reading(h, { ...STATE_SUBSCRIBED, subscription: { ...sub, plan: "max" } });
    expect(h.s()).toMatchObject(paid);
  });

  it("credits spent while a top-up is paid for are not the top-up (art-daddy/backlog#1141)", async () => {
    const held = stateOf("state_scheduled_downgrade"); // 6500 plan and 3500 top-up credits
    const h = await loaded(held);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(10);
    const credits = (plan: number, topup: number) =>
      reading(h, { ...held, wallet: { ...held.wallet!, plan, topup, spendable: plan + topup } });
    await credits(6400, 3500);
    await credits(6400, 2900);
    expect(h.s().notice).toBeNull();
    expect(h.s().waiting).not.toBeNull();

    await credits(6400, 3300); // it landed: more than the read before, still less than when the page opened
    expect(h.s()).toMatchObject(paid);
  });

  const paidFor = (id: string): CheckoutView => ({
    ...TOPUP_READY,
    request_id: id,
    payment_id: "pay_1",
    payment_status: "succeeded",
  });
  const topup = (held: BillingState, credits: number): BillingState => ({
    ...held,
    wallet: { ...held.wallet!, topup: credits },
  });

  it("a paid top-up that was spent before it was read is said to have gone through (art-daddy/backlog#1141)", async () => {
    const held = stateOf("state_scheduled_downgrade"); // 3500 top-up credits
    const h = await loaded(held);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(10);
    const [id] = h.idsSent();
    h.api.checkout.mockResolvedValue(paidFor(id));

    await reading(h, topup(held, 3300)); // 1000 bought and 1200 spent since the page opened
    await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(2)); // read again after the server said it was paid
    expect(h.s().notice).toBe("Your payment went through.");
    await reading(h, topup(held, 3300));
    expect(h.api.checkout.mock.calls).toEqual([[h.grant, id]]); // known paid: not asked again
    await h.s().buyTopup(10);
    expect(h.idsSent()[1]).not.toBe(id); // paid: the next one is a new purchase
  });

  it("a top-up paid a moment before it is booked is announced by the read that follows", async () => {
    const held = stateOf("state_scheduled_downgrade");
    const h = await loaded(held);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(10);
    h.api.checkout.mockResolvedValue(paidFor(h.idsSent()[0]));
    h.api.refresh.mockResolvedValue(topup(held, 4500));
    h.api.refresh.mockResolvedValueOnce(held); // the payment is in, its credits not yet

    await h.s().refresh({ force: true });
    await vi.waitFor(() => expect(h.s()).toMatchObject(paid));
    expect(h.s().state?.wallet?.topup).toBe(4500);
  });

  it("a top-up paid before it is booked is waited for until its credits show (art-daddy/backlog#1141)", async () => {
    const held = stateOf("state_scheduled_downgrade");
    const h = await loaded(held);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(10);
    h.api.checkout.mockResolvedValue(paidFor(h.idsSent()[0]));

    await reading(h, held); // the checkout says paid; the account does not show it, nor on the read after
    await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().notice).toBe("Your payment went through.");

    await reading(h, topup(held, 4500));
    expect(h.s()).toMatchObject(paid);
  });

  it("a top-up's late answer does not end a wait for something else", async () => {
    const held = stateOf("state_pending_upgrade");
    const h = await loaded(held);
    h.api.createCheckout.mockResolvedValueOnce(TOPUP_READY);
    await h.s().buyTopup(10);
    const answer = deferred<CheckoutView>();
    h.api.checkout.mockReturnValueOnce(answer.promise);
    await reading(h, held);
    expect(h.api.checkout).toHaveBeenCalledTimes(1);

    h.s().stopWaiting();
    await h.s().continueUpgrade();
    answer.resolve(paidFor(h.idsSent()[0]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.s().waiting?.buys).toHaveProperty("plan");
    expect(h.s().notice).toBeNull();
  });

  it("a payment link that lapses is not a payment (art-daddy/backlog#1141)", async () => {
    const open = stateOf("state_pending_upgrade");
    const h = await loaded(open);
    await h.s().continueUpgrade();
    const lapsed = { ...open, pending_change: null, can_change_plan: true };
    await reading(h, lapsed);
    expect(h.s().notice).toBeNull();
    expect(h.s().waiting).not.toBeNull();

    await reading(h, { ...lapsed, subscription: { ...open.subscription!, plan: "pro" } });
    expect(h.s()).toMatchObject(paid);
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

  it("never shows a read over one asked for after it: a slow first read still ends the loading, and no more", async () => {
    const h = harness();
    const first = deferred<BillingState>();
    h.api.state.mockReturnValueOnce(first.promise);
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    const opening = h.s().load();
    await h.s().refresh({ force: true }); // the person came back to the window while the screen was opening
    expect(h.s().state).toEqual(STATE_SUBSCRIBED);
    first.resolve(STATE_NEW);
    await opening;
    expect(h.s()).toMatchObject({ plans: PLANS, loading: false, state: STATE_SUBSCRIBED });
  });

  it("never undoes what an action's answer showed with a read asked for while the action was out", async () => {
    const h = await loaded(stateOf("state_scheduled_downgrade"));
    const keeping = deferred<BillingState>();
    h.api.cancelScheduledChange.mockReturnValueOnce(keeping.promise);
    const keep = h.s().keepPlan();
    await vi.waitFor(() => expect(h.api.cancelScheduledChange).toHaveBeenCalled());
    const older = deferred<BillingState>();
    h.api.refresh.mockClear().mockReturnValueOnce(older.promise);
    const reading = h.s().refresh({ force: true });
    expect(h.api.refresh).toHaveBeenCalledTimes(1); // asked for while the keep is out
    keeping.resolve(stateOf("state_after_cancelling_the_change"));
    await keep;
    older.resolve(stateOf("state_scheduled_downgrade"));
    await reading;
    expect(h.s().state).toEqual(stateOf("state_after_cancelling_the_change"));
    expect(h.s().notice).toMatch(/stay as it is/);
  });
});

// The top bar's read of whether the account has a plan (art-daddy/backlog#846, round 4): the fast read alone, with the plans
// screen closed. It shows the account and nothing else: no balance is re-read for it, nothing is said on the screen, and
// it never asks the server to look at Dodo (only the plans screen does that).
describe("the top bar's read of the account", () => {
  it("shows the account, without telling the balance or asking Dodo", async () => {
    const h = harness();
    h.api.state.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().readState();
    expect(h.s().state).toEqual(STATE_SUBSCRIBED);
    expect(h.s()).toMatchObject({ plans: null, loading: false, error: null, busy: null });
    expect(h.api.state).toHaveBeenCalledWith(h.grant);
    expect(h.api.refresh).not.toHaveBeenCalled();
    expect(h.api.plans).not.toHaveBeenCalled();
    expect(h.onChanged).not.toHaveBeenCalled();
  });

  it("a failed read says nothing and keeps what was shown", async () => {
    const h = harness();
    h.api.state.mockResolvedValueOnce(STATE_NEW);
    await h.s().readState();
    h.api.state.mockRejectedValueOnce(new BillingError(0, "network", "down"));
    await h.s().readState();
    expect(h.s().state).toEqual(STATE_NEW);
    expect(h.s().error).toBeNull();
  });

  it("shares a read that is already out", async () => {
    const h = harness();
    const gate = deferred<BillingState>();
    h.api.state.mockReturnValueOnce(gate.promise);
    const a = h.s().readState();
    const b = h.s().readState();
    gate.resolve(STATE_SUBSCRIBED);
    await Promise.all([a, b]);
    expect(h.api.state).toHaveBeenCalledTimes(1);
    expect(h.s().state).toEqual(STATE_SUBSCRIBED);
  });

  it("leaves the account to the plans screen while it is open or opening, and never overwrites what it read", async () => {
    const h = harness();
    h.api.state.mockResolvedValue(STATE_SUBSCRIBED);
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    const gate = deferred<BillingState>();
    h.api.state.mockReturnValueOnce(gate.promise); // the screen's own read
    const opening = h.s().load();
    await h.s().readState(); // while the screen is loading
    gate.resolve(STATE_SUBSCRIBED);
    await opening;
    await h.s().readState(); // while the screen is open
    expect(h.api.state).toHaveBeenCalledTimes(1);

    const late = harness();
    const out = deferred<BillingState>();
    late.api.state.mockReturnValueOnce(out.promise);
    const reading = late.s().readState();
    late.api.state.mockResolvedValue(STATE_SUBSCRIBED);
    late.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await late.s().load(); // the screen opened while the top bar's read was out
    out.resolve(STATE_NEW);
    await reading;
    expect(late.s().state).toEqual(STATE_SUBSCRIBED);
  });

  it("drops an answer that lands after the grant ended or the screen was reset", async () => {
    for (const end of [endBilling, (h: ReturnType<typeof harness>) => h.s().reset()]) {
      const h = harness();
      const gate = deferred<BillingState>();
      h.api.state.mockReturnValueOnce(gate.promise);
      const reading = h.s().readState();
      end(h);
      gate.resolve(STATE_SUBSCRIBED);
      await reading;
      expect(h.s().state).toBeNull();
      expect(mocks.captureError).not.toHaveBeenCalled();
    }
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
    expect(h.api.previewChange).toHaveBeenCalledWith(h.grant, "max");
    expect(h.s().preview).toMatchObject(previewOf("pro", "max"));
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
    expect(h.api.changePlan.mock.calls[0][2]).toEqual({
      from_plan: "pro",
      to_plan: "max",
      kind: "upgrade",
      new_price_cents: 7900,
    });
    expect(h.openLink).toHaveBeenCalledWith(UPGRADE.payment_link, h.grant);
    expect(h.s().waiting).not.toBeNull();
    expect(h.s().preview).toBeNull();
  });

  it("a downgrade needs no payment and says when it takes effect", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue(PREVIEW_DOWNGRADE);
    h.api.refresh.mockResolvedValue(stateOf("state_scheduled_downgrade"));
    await h.s().previewChange("starter");
    await h.s().confirmChange();
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().notice).toMatch(/switch to .* on /);
    expect(h.s().notice).toMatch(/keep your current plan until then/);
  });

  it("a change the server could not confirm keeps its id however long it takes; once made, the next is new", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan
      .mockRejectedValueOnce(new BillingError(409, "billing_change_unresolved", "unknown"))
      .mockRejectedValueOnce(new BillingError(0, "timeout", "timed out"));
    for (let i = 0; i < 3; i++) {
      await h.s().previewChange("max");
      await h.s().confirmChange();
      h.advance(2 * 24 * HOUR);
    }
    await h.s().previewChange("max");
    await h.s().confirmChange();
    const ids = h.api.changePlan.mock.calls.map((c) => c[1]);
    // the server says: read the status, never use a new id (and it keeps no status route of its own for a change)
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[2]); // that one was made: the next change is a new decision
  });

  it("a reply that is not a finished change keeps the id and says to check later", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockImplementationOnce(async (_grant, id, seen) => ({
      ...changeOf(seen, id),
      state: "unknown",
      payment_link: null,
    }));
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().error).toMatch(/check your plan again later/);
    await h.s().previewChange("max");
    await h.s().confirmChange();
    const ids = h.api.changePlan.mock.calls.map((c) => c[1]);
    expect(ids[1]).toBe(ids[0]);
  });

  it("an unresolved change closes the preview, re-reads the account and says to check again later", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockRejectedValueOnce(
      new BillingError(409, "billing_change_unresolved", "unknown"),
    );
    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.s().preview).toBeNull();
    expect(h.s().error).toMatch(/check your plan again later/);
    await vi.waitFor(() => expect(h.api.refresh).toHaveBeenCalled());
  });

  it("a refusal that says nothing of the account keeps the preview open so the person can read it again or cancel", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.changePlan.mockRejectedValueOnce(new BillingError(429, "too_many_requests", "slow down"));
    await h.s().previewChange("max");
    await h.s().confirmChange();
    expect(h.s().preview).not.toBeNull();
    expect(h.s().error).toMatch(/busy/);
  });

  it("keeping the current plan cancels the scheduled switch and shows the account as it now is", async () => {
    const h = await loaded(stateOf("state_scheduled_downgrade"));
    await h.s().keepPlan();
    const { plan, scheduled_plan, scheduled_at } = stateOf(
      "state_scheduled_downgrade",
    ).subscription!;
    const seen = { plan, scheduled_plan, scheduled_at };
    expect(h.api.cancelScheduledChange.mock.calls).toEqual([[h.grant, seen]]);
    expect(h.s().state).toEqual(stateOf("state_after_cancelling_the_change"));
    expect(h.s().notice).toMatch(/stay as it is/);
  });

  it("continuing a waiting upgrade opens the link the server kept", async () => {
    const h = await loaded(stateOf("state_pending_upgrade"));
    await h.s().continueUpgrade();
    expect(h.openLink).toHaveBeenCalledWith(
      stateOf("state_pending_upgrade").pending_change!.payment_link,
      h.grant,
    );
    expect(h.s().waiting).not.toBeNull();
  });

  it("continuing does nothing when there is no waiting upgrade", async () => {
    const h = await loaded();
    await h.s().continueUpgrade();
    expect(h.openLink).not.toHaveBeenCalled();
  });
});

describe("a move to a lower plan, once the person has confirmed it", () => {
  /** The dialog's question about a move down to Starter, as the screen puts it. */
  const toStarter = (h: Awaited<ReturnType<typeof loaded>>) =>
    downgradeQuestion(h.s().state!, h.s().plans!, "starter")!;

  it("asks the server what the move is and, as it is a downgrade, makes it, once", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue(PREVIEW_DOWNGRADE);
    h.api.refresh.mockResolvedValue(stateOf("state_scheduled_downgrade"));
    await h.s().downgrade(toStarter(h));
    expect(h.api.previewChange).toHaveBeenCalledWith(h.grant, "starter");
    expect(h.api.changePlan).toHaveBeenCalledTimes(1);
    expect(h.api.changePlan.mock.calls[0][2]).toEqual({
      from_plan: "pro",
      to_plan: "starter",
      kind: "downgrade",
      new_price_cents: 1500,
    });
    expect(h.api.previewChange.mock.invocationCallOrder[0]).toBeLessThan(
      h.api.changePlan.mock.invocationCallOrder[0],
    );
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s().preview).toBeNull();
    expect(h.s().notice).toMatch(/switch to Starter on /);
    expect(h.s().busy).toBeNull();
  });

  it("makes no change unless the server calls the move a downgrade to that plan with nothing to pay: it says so, and asks nothing it cannot stand by", async () => {
    const answers = [
      { ...previewOf("starter", "pro"), from_plan: "pro", to_plan: "starter" },
      {
        ...PREVIEW_DOWNGRADE,
        collect: "saved_method" as const,
        total_amount: 500,
        currency: "USD",
      },
      { ...PREVIEW_DOWNGRADE, to_plan: "max" },
      { ...PREVIEW_DOWNGRADE, from_plan: "max" },
      { ...PREVIEW_DOWNGRADE, new_price_cents: 1600 },
    ];
    for (const answer of answers) {
      const h = await loaded(STATE_SUBSCRIBED);
      h.api.previewChange.mockResolvedValue(answer);
      await h.s().downgrade(toStarter(h));
      expect(h.api.changePlan, JSON.stringify(answer)).not.toHaveBeenCalled();
      expect(h.openLink).not.toHaveBeenCalled();
      expect(h.s().preview).toBeNull();
      expect(h.s().error).toMatch(/so nothing was changed/);
      expect(h.api.refresh, "the account is read again, and once later").toHaveBeenCalledTimes(2);
    }
  });

  it("makes no change when the preview fails, and says why", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.previewChange.mockRejectedValueOnce(new BillingError(0, "network", "down"));
    await h.s().downgrade(toStarter(h));
    expect(h.api.changePlan).not.toHaveBeenCalled();
    expect(h.s().error).toMatch(/couldn't reach the server/);
  });

  it("sends no change when billing goes away while the server is answering the preview", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    const answer = deferred<typeof PREVIEW_DOWNGRADE>();
    h.api.previewChange.mockReturnValueOnce(answer.promise);
    const going = h.s().downgrade(toStarter(h));
    endBilling();
    answer.resolve(PREVIEW_DOWNGRADE);
    await going;
    expect(h.api.changePlan).not.toHaveBeenCalled();
    expect(h.s().notice).toBeNull();
  });

  it("is one action at a time: a second press while the first is out sends nothing more", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    const answer = deferred<typeof PREVIEW_DOWNGRADE>();
    h.api.previewChange.mockReturnValueOnce(answer.promise);
    const first = h.s().downgrade(toStarter(h));
    await h.s().downgrade(toStarter(h));
    answer.resolve(PREVIEW_DOWNGRADE);
    await first;
    expect(h.api.previewChange).toHaveBeenCalledTimes(1);
    expect(h.api.changePlan).toHaveBeenCalledTimes(1);
  });

  it("a downgrade the server could not confirm keeps its id, the one a confirmed preview would send", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue(PREVIEW_DOWNGRADE);
    h.api.changePlan.mockRejectedValueOnce(
      new BillingError(409, "billing_change_unresolved", "unknown"),
    );
    await h.s().downgrade(toStarter(h));
    expect(h.s().error).toMatch(/check your plan again later/);
    await h.s().previewChange("starter");
    await h.s().confirmChange();
    await h.s().downgrade(toStarter(h));
    const ids = h.api.changePlan.mock.calls.map((c) => c[1]);
    // the same id can never make a second change: it is only given up once the server made the change
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[1]);
  });
});

describe("the billing portal", () => {
  it("opens the page the server made", async () => {
    const h = await loaded(STATE_SUBSCRIBED);
    await h.s().openPortal();
    expect(h.openLink).toHaveBeenCalledWith(
      (samples.portal as { portal_url: string }).portal_url,
      h.grant,
    );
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

  it("drops an answer that arrives after billing ended (a sign-out, a change of server): nothing opens", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    endBilling();
    gate.resolve({ ...PAID });
    await buying;
    expect(h.openLink).not.toHaveBeenCalled();
    expect(h.s()).toMatchObject({ notice: null, error: null, waiting: null, busy: null });
    expect(h.api.refresh).not.toHaveBeenCalled();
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

  it("never reports or shows an action that billing closing stopped", async () => {
    const h = await loaded();
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    const buying = h.s().buyPlan("pro");
    endBilling();
    gate.reject(new Error("the connection went away with the account"));
    await buying;
    expect(mocks.captureError).not.toHaveBeenCalled();
    expect(h.s().error).toBeNull();
  });
});

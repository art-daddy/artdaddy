// While a payment page is open the Billing page says "Your account has been updated." only when a read shows the
// purchase (art-daddy/backlog#1141). Each scenario is driven as a person would against a fake account that answers the
// billing and usage routes from payloads the real billing service produced (src/billing/fixtures/server.json).
// Nothing reaches a payment provider: the payment page is "opened" by the QA shell.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";

type Body = Record<string, unknown>;
type Plan = "starter" | "pro" | "max";
type PaymentStatus = "succeeded" | "processing" | "failed" | "cancelled" | null;

const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Record<string, Body>;
  }
).samples;

const MONTHLY: Record<Plan, number> = { starter: 3000, pro: 6500, max: 18000 };
const CREDITS_PER_DOLLAR = 175;

interface Checkout {
  requestId: string;
  session: string;
  kind: "plan" | "topup";
  plan: Plan | null;
  status: PaymentStatus;
}

/** The signed-in account as the server would answer for it, changed by the test the way payments and use change it. */
class Account {
  plan: Plan | null = "starter";
  planCredits = 3000;
  topup = 0;
  upgrade: { plan: Plan; link: string; expires: number } | null = null;
  readonly checkouts: Checkout[] = [];
  readsFail = false;
  checkoutReadsFail = false;
  /** Reads after a plan change that still show the account from before it. */
  slowReads = 0;
  private before: Body | null = null;

  constructor(private readonly qa: AgentRig) {
    qa.server.billingAnswer = (method, p, body) => this.answer(method, p, (body ?? {}) as Body);
    this.sync();
  }

  free(): this {
    this.plan = null;
    this.planCredits = 0;
    this.sync();
    return this;
  }

  withUpgradeWaiting(plan: Plan = "pro"): this {
    this.upgrade = {
      plan,
      link: samples.change_upgrade.payment_link as string,
      expires: samples.change_upgrade.expires_at as number,
    };
    this.sync();
    return this;
  }

  spend(credits: number): void {
    this.planCredits -= credits;
    this.sync();
  }

  activate(plan: Plan): void {
    this.plan = plan;
    this.planCredits = MONTHLY[plan];
    this.upgrade = null;
    this.sync();
  }

  lapse(): void {
    this.upgrade = null;
    this.sync();
  }

  book(usd: number): void {
    this.topup += usd * CREDITS_PER_DOLLAR;
    this.sync();
  }

  spendTopup(credits: number): void {
    this.topup -= credits;
    this.sync();
  }

  /** The payment on the n-th payment page opened (1 is the first) has this status at the provider. */
  pay(n: number, status: PaymentStatus = "succeeded"): void {
    this.checkouts[n - 1].status = status;
  }

  private sync(): void {
    const left = this.planCredits + this.topup;
    this.qa.server.usage =
      this.plan === null
        ? { ...samples.usage_free_account }
        : {
            ...samples.usage_subscriber,
            used: 0,
            limit: left,
            remaining: left,
            wallet: { frozen: false, plan: this.planCredits, topup: this.topup, spendable: left },
          };
  }

  private view(): Body {
    const subscribed = samples.state_subscribed.subscription as Body;
    const subscription = this.plan === null ? null : { ...subscribed, plan: this.plan };
    return {
      ...samples.state_new,
      launch_eligible: this.plan === null,
      subscription,
      wallet:
        subscription === null
          ? null
          : {
              frozen: false,
              operator: 0,
              plan: this.planCredits,
              topup: this.topup,
              spendable: this.planCredits + this.topup,
            },
      can_start_plan: subscription === null,
      can_change_plan: subscription !== null && this.upgrade === null,
      can_topup: subscription !== null,
      pending_change:
        this.upgrade === null
          ? null
          : {
              to_plan: this.upgrade.plan,
              payment_link: this.upgrade.link,
              expires_at: this.upgrade.expires,
            },
    };
  }

  private checkoutView(c: Checkout): Body {
    const sample = c.kind === "plan" ? samples.checkout_plan_ready : samples.checkout_topup_ready;
    return {
      ...sample,
      request_id: c.requestId,
      session_id: c.session,
      checkout_url: `https://test.checkout.dodopayments.com/${c.session}`,
      payment_status: c.status,
    };
  }

  private answer(method: string, p: string, body: Body): { status: number; body: unknown } {
    const ok = (payload: unknown) => ({ status: 200, body: payload });
    const refused = (status: number, error: string) => ({
      status,
      body: { detail: { error, reason: "qa" } },
    });
    if (method === "GET" && p === "/billing/plans") return ok(samples.plans);
    if (p === "/billing/state" || p === "/billing/refresh") {
      if (this.readsFail) return refused(503, "billing_storage_unavailable");
      if (this.slowReads > 0 && this.before) {
        this.slowReads -= 1;
        return ok(this.before);
      }
      return ok(this.view());
    }
    if (method === "POST" && p === "/billing/checkouts") return this.startCheckout(body);
    const one = /^\/billing\/checkouts\/([^/]+)$/.exec(p);
    if (method === "GET" && one) {
      if (this.checkoutReadsFail) return refused(503, "billing_storage_unavailable");
      const c = this.checkouts.find((x) => x.requestId === decodeURIComponent(one[1]));
      return c ? ok(this.checkoutView(c)) : refused(404, "billing_checkout_not_found");
    }
    if (method === "POST" && p === "/billing/plan-change/preview") {
      return ok({ ...samples.preview_upgrade, from_plan: this.plan, to_plan: body.plan });
    }
    if (method === "POST" && p === "/billing/plan-change") {
      const from = this.plan;
      this.before = this.view();
      this.withUpgradeWaiting(body.plan as Plan);
      return ok({
        ...samples.change_upgrade,
        from_plan: from,
        to_plan: body.plan,
        request_id: body.request_id,
      });
    }
    return { status: 404, body: { detail: "Not Found" } };
  }

  private startCheckout(body: Body): { status: number; body: unknown } {
    const requestId = body.request_id as string;
    const kind = body.kind as "plan" | "topup";
    let c = this.checkouts.find((x) => x.requestId === requestId);
    if (!c && kind === "plan") {
      // One plan page at a time, as the server has it: the same plan gets the open one back, another is refused.
      const open = this.checkouts.find((x) => x.kind === "plan" && x.status === null);
      if (open && open.plan !== body.plan)
        return { status: 409, body: { detail: { error: "billing_checkout_open", reason: "qa" } } };
      if (open) return { status: 200, body: this.checkoutView(open) };
    }
    if (!c) {
      const plan = kind === "plan" ? (body.plan as Plan) : null;
      c = { requestId, session: `cks_${this.checkouts.length + 1}`, kind, plan, status: null };
      this.checkouts.push(c);
    }
    return { status: 200, body: this.checkoutView(c) };
  }
}

const UPDATED = "Your account has been updated.";
const PAID = "Your payment went through.";
const claim = (page: Page) => page.getByText(UPDATED, { exact: true });
const paidWords = (page: Page) => page.getByText(PAID, { exact: true });
const waitingForPayment = (page: Page) =>
  page.getByText(/Waiting for your payment to go through\./);
const waitingForCredits = (page: Page) => page.getByText(/Waiting for your credits\./);
const rowValue = (page: Page, label: string) =>
  page.getByText(label, { exact: true }).locator("xpath=following-sibling::span[1]");
const upgradeSection = (page: Page) =>
  page.getByRole("heading", { name: "Upgrade waiting for payment" });

const reads = (qa: AgentRig) => qa.server.requests("/billing/refresh").length;
const statusReads = (qa: AgentRig) => qa.server.requests("/billing/checkouts/").length;
const pagesOpened = (qa: AgentRig) =>
  qa.shell.calls.filter((c) => c.cmd === "open_billing_link").length;

/** Check the time since `started` against a budget. */
function checkBudget(label: string, budgetMs: number, started: number): void {
  const ms = Math.round(performance.now() - started);
  console.log(`TIME [${test.info().project.name}] ${label}: ${ms} ms (budget ${budgetMs} ms)`);
  expect(ms, `${label} within ${budgetMs} ms`).toBeLessThanOrEqual(budgetMs);
}

/** Run `action` and check how long it took against its budget. */
async function within(label: string, budgetMs: number, action: () => Promise<unknown>) {
  const started = performance.now();
  await action();
  checkBudget(label, budgetMs, started);
}

async function goToBilling(qa: AgentRig): Promise<void> {
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
  await expect(qa.page.getByRole("heading", { name: "Your credits" })).toBeVisible({
    timeout: 15_000,
  });
}

/** Open the app and the Billing page, and let the page's own first look at the provider finish. */
async function openBilling(qa: AgentRig): Promise<void> {
  await qa.open();
  await goToBilling(qa);
  await expect.poll(() => reads(qa)).toBeGreaterThan(0);
}

/** Click `button`, then check the waiting line within 5 s of the click (not counting Playwright's checks before it). */
async function clickToWaitingLine(
  qa: AgentRig,
  label: string,
  button: Locator,
  alsoExpect?: () => Promise<void>,
): Promise<void> {
  await button.click();
  await within(`${label} to the waiting line`, 5_000, async () => {
    await alsoExpect?.();
    await expect(waitingForPayment(qa.page)).toBeVisible();
  });
}

async function addCredits(qa: AgentRig, usd: number): Promise<void> {
  const opened = pagesOpened(qa);
  await qa.page.getByLabel("Amount (US$)").fill(String(usd));
  const button = qa.page.getByRole("button", { name: "Add credits" });
  await clickToWaitingLine(qa, `Add credits $${usd}`, button, () =>
    expect.poll(() => pagesOpened(qa)).toBe(opened + 1),
  );
}

async function continueUpgrade(qa: AgentRig): Promise<void> {
  const opened = pagesOpened(qa);
  const button = qa.page.getByRole("button", { name: "Continue to payment" });
  await clickToWaitingLine(qa, "Continue to payment", button, () =>
    expect.poll(() => pagesOpened(qa)).toBe(opened + 1),
  );
}

/** Look at the account now, as a person does with "Check now", until `effect` is on screen. The budget runs from the
 *  click itself: Playwright's own checks before a click take over two seconds in WebKit on a loaded PC. */
async function look(qa: AgentRig, label: string, effect: () => Promise<void>): Promise<void> {
  const button = qa.page.getByRole("button", { name: "Check now" });
  let clickedAt: number | undefined;
  await expect(async () => {
    if (await button.isVisible()) {
      await button.click({ timeout: 5_000 });
      clickedAt ??= performance.now();
    }
    await effect();
  }).toPass({ timeout: 30_000, intervals: [500] });
  checkBudget(`${label} after Check now`, 5_000, clickedAt ?? performance.now());
}

/** The wait goes on: the page reads the account again by itself, still says it waits, and claims nothing. */
async function keepsLooking(qa: AgentRig, banner: Locator): Promise<void> {
  const before = reads(qa);
  await expect.poll(() => reads(qa), { timeout: 35_000 }).toBeGreaterThan(before);
  await qa.page.waitForTimeout(500);
  await expect(banner).toBeVisible();
  await expect(claim(qa.page)).toHaveCount(0);
}

/** What the screen says now, kept beside the run: the whole page as text and as a picture. */
async function snap(qa: AgentRig, name: string): Promise<void> {
  const frame = qa.page.getByRole("button", { name: "Go back" }).locator("xpath=..");
  writeFileSync(test.info().outputPath(`${name}.txt`), await frame.innerText(), "utf8");
  await qa.page.screenshot({ path: test.info().outputPath(`${name}.png`) });
}

test.use({ viewport: { width: 1280, height: 1500 } });

test.describe("a payment page is open: the page says it is done only when a read shows the purchase", () => {
  test.setTimeout(120_000);

  test("a read that shows the upgrade's payment link for the first time is not the upgrade", async ({
    qa,
  }) => {
    const account = new Account(qa);
    await openBilling(qa);
    account.slowReads = 1;
    await qa.page.getByRole("button", { name: "Upgrade to Pro" }).click();
    const panel = qa.page.getByRole("group", { name: "Confirm plan change" });
    await clickToWaitingLine(
      qa,
      "Change to Pro",
      panel.getByRole("button", { name: "Continue to payment" }),
    );
    expect(pagesOpened(qa)).toBe(1);
    await snap(qa, "1a-payment-page-open");

    await within("first automatic look shows the link", 10_000, () =>
      expect(upgradeSection(qa.page)).toBeVisible({ timeout: 15_000 }),
    );
    await snap(qa, "1a-link-first-shown");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.activate("pro");
    await look(qa, "the upgrade", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
    await expect(rowValue(qa.page, "Plan")).toHaveText("Pro");
    await snap(qa, "1a-upgraded");
  });

  test("an upgrade started elsewhere, first seen while a top-up page is open, is not the top-up", async ({
    qa,
  }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.withUpgradeWaiting();
    await look(qa, "the other upgrade", () =>
      expect(upgradeSection(qa.page)).toBeVisible({ timeout: 1_000 }),
    );
    await snap(qa, "1a2-other-upgrade-shown");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.pay(1);
    account.book(10);
    await look(qa, "the credits", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750");
  });

  test("credits spent while the upgrade's payment page is open are not the upgrade", async ({
    qa,
  }) => {
    const account = new Account(qa).withUpgradeWaiting();
    await openBilling(qa);
    await continueUpgrade(qa);

    account.spend(250);
    await look(qa, "the spend", () =>
      expect(rowValue(qa.page, "Plan credits")).toHaveText("2750", { timeout: 1_000 }),
    );
    await snap(qa, "1b-spent-during-upgrade");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.activate("pro");
    await look(qa, "the upgrade", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(rowValue(qa.page, "Plan credits")).toHaveText("6500");
  });

  test("credits spent while a top-up page is open are not the top-up", async ({ qa }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.spend(250);
    await look(qa, "the spend", () =>
      expect(rowValue(qa.page, "Plan credits")).toHaveText("2750", { timeout: 1_000 }),
    );
    await snap(qa, "1b-spent-during-topup");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.pay(1);
    account.book(10);
    await look(qa, "the credits", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750");
  });

  test("an upgrade's payment link that lapses is not the upgrade", async ({ qa }) => {
    const account = new Account(qa).withUpgradeWaiting();
    await openBilling(qa);
    await continueUpgrade(qa);

    account.lapse();
    await look(qa, "the lapse", () =>
      expect(upgradeSection(qa.page)).toHaveCount(0, { timeout: 1_000 }),
    );
    await snap(qa, "1c-link-lapsed");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));
  });

  test("a plan bought from Free is confirmed when a read shows the plan, not when it is only paid", async ({
    qa,
  }) => {
    const account = new Account(qa).free();
    await openBilling(qa);
    await clickToWaitingLine(
      qa,
      "Upgrade to Pro",
      qa.page.getByRole("button", { name: "Upgrade to Pro" }),
    );
    await expect.poll(() => pagesOpened(qa)).toBe(1);

    account.pay(1);
    const before = reads(qa);
    await qa.page.getByRole("button", { name: "Check now" }).click();
    await expect.poll(() => reads(qa)).toBeGreaterThan(before);
    await qa.page.waitForTimeout(500);
    await snap(qa, "2-paid-plan-not-shown-yet");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.activate("pro");
    await look(qa, "the plan", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
    await expect(rowValue(qa.page, "Plan")).toHaveText("Pro");
    await expect(rowValue(qa.page, "Available now")).toHaveText("6500");
    await snap(qa, "2-plan-shown");
  });

  test("a top-up paid but not booked says the payment went through and waits for the credits", async ({
    qa,
  }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.pay(1);
    await within("first automatic look says it is paid", 10_000, () =>
      expect(paidWords(qa.page)).toBeVisible({ timeout: 15_000 }),
    );
    await expect(waitingForCredits(qa.page)).toBeVisible();
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
    await expect(qa.page.getByRole("button", { name: "Check now" })).toBeVisible();
    await expect(qa.page.getByRole("button", { name: "Stop waiting" })).toBeVisible();
    await snap(qa, "3a-paid-not-booked");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForCredits(qa.page));
    await expect(paidWords(qa.page)).toBeVisible();

    account.book(10);
    await look(qa, "the booked credits", () =>
      expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }),
    );
    await expect(waitingForCredits(qa.page)).toHaveCount(0);
    await expect(paidWords(qa.page)).toHaveCount(0);
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750");
    await snap(qa, "3a-booked");
  });

  test("credits spent before any read shows them: the payment's words, then the wait ends at 15 minutes", async ({
    qa,
  }) => {
    await qa.page.clock.install();
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.pay(1);
    account.book(10);
    account.spendTopup(1750);
    await expect(paidWords(qa.page)).toBeVisible({ timeout: 15_000 });
    await expect(waitingForCredits(qa.page)).toBeVisible();
    await keepsLooking(qa, waitingForCredits(qa.page));

    await qa.page.clock.fastForward("16:00");
    await expect(waitingForCredits(qa.page)).toHaveCount(0, { timeout: 40_000 });
    await snap(qa, "3b-spent-first-given-up");
    await expect(paidWords(qa.page)).toBeVisible();
    await expect(claim(qa.page)).toHaveCount(0);
    await qa.page.waitForTimeout(1_000);
    const after = reads(qa);
    await qa.page.clock.fastForward("05:00");
    await qa.page.waitForTimeout(1_500);
    expect(reads(qa)).toBe(after);
  });

  test("credits booked very late: the wait has ended, and coming back to the window shows them", async ({
    qa,
  }) => {
    await qa.page.clock.install();
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.pay(1);
    await expect(paidWords(qa.page)).toBeVisible({ timeout: 15_000 });
    await qa.page.clock.fastForward("16:00");
    await expect(waitingForCredits(qa.page)).toHaveCount(0, { timeout: 40_000 });
    await snap(qa, "3c-given-up-not-booked");

    account.book(10);
    // The page ignores a focus read within 5 s of its last one; the give-up read was on the fake clock.
    await qa.page.clock.fastForward("00:30");
    await qa.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750");
    await qa.page.waitForTimeout(500);
    await snap(qa, "3c-booked-late");
    await expect(claim(qa.page)).toHaveCount(0);
  });

  test("a payment page left unpaid: after 15 minutes the page stops looking and claims nothing", async ({
    qa,
  }) => {
    await qa.page.clock.install();
    new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    await qa.page.clock.fastForward("16:00");
    await qa.page.clock.fastForward("00:31");
    await qa.page.waitForTimeout(1_000);
    const stopped = reads(qa);
    await qa.page.clock.fastForward("10:00");
    await qa.page.waitForTimeout(1_500);
    expect(reads(qa)).toBe(stopped);
    await snap(qa, "3d-unpaid-after-15-minutes");
    await expect(waitingForPayment(qa.page)).toBeVisible();
    await expect(claim(qa.page)).toHaveCount(0);

    await qa.page.getByRole("button", { name: "Check now" }).click();
    await expect.poll(() => reads(qa)).toBeGreaterThan(stopped);
    await qa.page.waitForTimeout(500);
    await expect(claim(qa.page)).toHaveCount(0);
    await qa.page.getByRole("button", { name: "Stop waiting" }).click();
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
    await expect(claim(qa.page)).toHaveCount(0);
  });

  test("leaving the Billing page ends the wait, and coming back shows the account as it is", async ({
    qa,
  }) => {
    const account = new Account(qa).free();
    await openBilling(qa);
    await qa.page.getByRole("button", { name: "Upgrade to Pro" }).click();
    await expect(waitingForPayment(qa.page)).toBeVisible();

    await qa.page.getByRole("button", { name: "Go back" }).click();
    await expect(qa.page.getByRole("heading", { name: "Your credits" })).toHaveCount(0);
    const left = reads(qa);
    await qa.page.waitForTimeout(7_000);
    expect(reads(qa)).toBe(left);

    account.pay(1);
    account.activate("pro");
    await goToBilling(qa);
    await expect(rowValue(qa.page, "Plan")).toHaveText("Pro");
    await qa.page.waitForTimeout(500);
    await snap(qa, "4a-came-back");
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
  });

  test("coming back to the window looks at once, and claims only what that read shows", async ({
    qa,
  }) => {
    await qa.page.clock.install();
    const account = new Account(qa).withUpgradeWaiting();
    await openBilling(qa);
    await continueUpgrade(qa);
    const now = await qa.page.evaluate(() => Date.now());
    // Stop the page's clock, so no automatic look can happen: only the window's focus reads.
    await qa.page.clock.pauseAt(now + 1_000);
    await qa.page.clock.setSystemTime(now + 62_000);

    account.spend(250);
    let before = reads(qa);
    await qa.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => reads(qa)).toBe(before + 1);
    await expect(rowValue(qa.page, "Plan credits")).toHaveText("2750");
    await snap(qa, "4b-focus-spent");
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toBeVisible();

    account.activate("pro");
    await qa.page.clock.setSystemTime(now + 124_000);
    before = reads(qa);
    await qa.page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => reads(qa)).toBe(before + 1);
    await expect(claim(qa.page)).toBeVisible();
    await expect(waitingForPayment(qa.page)).toHaveCount(0);
  });

  test("a second plan's page is refused while one is open, and the first wait goes on", async ({
    qa,
  }) => {
    const account = new Account(qa).free();
    await openBilling(qa);
    await qa.page.getByRole("button", { name: "Upgrade to Pro" }).click();
    await expect(waitingForPayment(qa.page)).toBeVisible();

    await qa.page.getByRole("button", { name: "Upgrade to Max" }).click();
    await expect(qa.page.getByRole("alert")).toContainText("You have an unfinished checkout.");
    await snap(qa, "4c-second-plan-refused");
    await expect(waitingForPayment(qa.page)).toBeVisible();
    await expect(claim(qa.page)).toHaveCount(0);
    expect(pagesOpened(qa)).toBe(1);

    account.pay(1);
    account.activate("pro");
    await look(qa, "the plan", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(rowValue(qa.page, "Plan")).toHaveText("Pro");
    await snap(qa, "4c-first-plan-shown");
  });

  test("two top-up pages in a row: the second is the one watched", async ({ qa }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);
    await addCredits(qa, 20);

    account.pay(2);
    await look(qa, "the second payment", () =>
      expect(paidWords(qa.page)).toBeVisible({ timeout: 1_000 }),
    );
    await expect(waitingForCredits(qa.page)).toBeVisible();
    await expect(claim(qa.page)).toHaveCount(0);

    account.book(20);
    await look(qa, "the booked credits", () =>
      expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }),
    );
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("3500");
  });

  test("two top-up pages in a row: what the page says when the first one is paid (observation)", async ({
    qa,
  }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);
    await addCredits(qa, 20);

    account.pay(1);
    account.book(10);
    await look(qa, "the first payment's credits", () =>
      expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750", { timeout: 1_000 }),
    );
    await qa.page.waitForTimeout(500);
    await snap(qa, "4d-first-of-two-paid");
    console.log(
      `OBSERVED [${test.info().project.name}] the first of two top-ups booked: claim ${await claim(qa.page).count()}, waiting ${await waitingForPayment(qa.page).count()}`,
    );
  });

  test("a top-up's page then the upgrade's: the top-up arriving is not the upgrade", async ({
    qa,
  }) => {
    const account = new Account(qa).withUpgradeWaiting();
    await openBilling(qa);
    await addCredits(qa, 10);
    await continueUpgrade(qa);

    account.pay(1);
    account.book(10);
    await look(qa, "the top-up", () =>
      expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750", { timeout: 1_000 }),
    );
    await snap(qa, "4d-topup-arrived-while-upgrade-watched");
    await expect(claim(qa.page)).toHaveCount(0);
    await keepsLooking(qa, waitingForPayment(qa.page));

    account.activate("pro");
    await look(qa, "the upgrade", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(rowValue(qa.page, "Plan")).toHaveText("Pro");
  });

  test("reads the server fails claim nothing; Check now says so", async ({ qa }) => {
    const account = new Account(qa).withUpgradeWaiting();
    await openBilling(qa);
    await continueUpgrade(qa);

    account.readsFail = true;
    let before = reads(qa);
    await expect.poll(() => reads(qa), { timeout: 20_000 }).toBeGreaterThan(before);
    await qa.page.waitForTimeout(500);
    await expect(qa.page.getByRole("alert")).toHaveCount(0);
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toBeVisible();

    account.activate("pro");
    before = reads(qa);
    await qa.page.getByRole("button", { name: "Check now" }).click();
    await expect.poll(() => reads(qa)).toBeGreaterThan(before);
    await expect(qa.page.getByRole("alert")).toContainText(
      "Billing is temporarily unavailable. Please try again in a moment.",
    );
    await snap(qa, "4e-read-failed");
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toBeVisible();

    account.readsFail = false;
    await look(qa, "the upgrade", () => expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }));
    await snap(qa, "4e-read-works-again");
  });

  test("a payment-status read the server fails claims no payment", async ({ qa }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.checkoutReadsFail = true;
    account.pay(1);
    const before = statusReads(qa);
    await expect.poll(() => statusReads(qa), { timeout: 20_000 }).toBeGreaterThan(before);
    await qa.page.waitForTimeout(500);
    await expect(paidWords(qa.page)).toHaveCount(0);
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(qa.page.getByRole("alert")).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toBeVisible();

    account.checkoutReadsFail = false;
    await look(qa, "the payment", () => expect(paidWords(qa.page)).toBeVisible({ timeout: 1_000 }));
    await expect(waitingForCredits(qa.page)).toBeVisible();
  });

  test("a cancelled payment claims nothing, and pressing again says it did not go through", async ({
    qa,
  }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.pay(1, "cancelled");
    const before = statusReads(qa);
    await expect.poll(() => statusReads(qa), { timeout: 20_000 }).toBeGreaterThan(before);
    await qa.page.waitForTimeout(500);
    await expect(paidWords(qa.page)).toHaveCount(0);
    await expect(claim(qa.page)).toHaveCount(0);
    await expect(waitingForPayment(qa.page)).toBeVisible();

    await qa.page.getByRole("button", { name: "Add credits" }).click();
    await expect(qa.page.getByRole("alert")).toContainText(
      "That payment didn't go through. You can start a new one.",
    );
    await snap(qa, "4f-cancelled-pressed-again");
    await expect(claim(qa.page)).toHaveCount(0);
    expect(pagesOpened(qa)).toBe(1);

    await qa.page.getByRole("button", { name: "Add credits" }).click();
    await expect.poll(() => pagesOpened(qa)).toBe(2);
    expect(account.checkouts).toHaveLength(2);
    await expect(waitingForPayment(qa.page)).toBeVisible();
    await expect(qa.page.getByRole("alert")).toHaveCount(0);
  });

  test("a payment still processing says so and waits for its credits", async ({ qa }) => {
    const account = new Account(qa);
    await openBilling(qa);
    await addCredits(qa, 10);

    account.pay(1, "processing");
    await qa.page.getByRole("button", { name: "Add credits" }).click();
    await expect(
      qa.page.getByText("Your payment is being processed. This page updates as soon as it lands.", {
        exact: true,
      }),
    ).toBeVisible();
    await snap(qa, "4g-processing");
    await expect(waitingForPayment(qa.page)).toBeVisible();
    await expect(claim(qa.page)).toHaveCount(0);
    expect(pagesOpened(qa)).toBe(1);

    account.pay(1);
    account.book(10);
    await look(qa, "the booked credits", () =>
      expect(claim(qa.page)).toBeVisible({ timeout: 1_000 }),
    );
    await expect(rowValue(qa.page, "Top-up credits")).toHaveText("1750");
  });
});

// A yes to a question the account has moved past changes nothing, says why, and asks again (art-daddy/backlog#1085).
// The builder's unit tests cover the rules; this is what a person sees in a real browser at the desktop window's size.
// The fake server answers with payloads the real billing service produced (src/billing/fixtures/server.json); nothing
// reaches a payment provider.
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Locator } from "@playwright/test";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";

type Sample = Record<string, unknown>;
const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Record<string, Sample>;
  }
).samples;

const priceOf = (key: unknown) =>
  (samples.plans.plans as Sample[]).find((plan) => plan.key === key)?.price_cents;
const rankOf = (key: unknown) =>
  (samples.plans.plans as Sample[]).find((plan) => plan.key === key)?.rank as number;

/** A subscriber whose plan can move elsewhere (the website, another computer) while a question is open. */
function subscriber(qa: AgentRig, from: string) {
  const sub = samples.state_subscribed;
  let plan = from;
  let scheduled: unknown = null;
  let changesFail = false;
  let plans = samples.plans;
  const state = () => ({
    ...sub,
    subscription: {
      ...(sub.subscription as Sample),
      plan,
      scheduled_plan: scheduled,
      scheduled_at: scheduled === null ? null : samples.change_downgrade.effective_at,
    },
  });
  qa.server.usage = { ...samples.usage_subscriber };
  qa.server.billingAnswer = (method, p, body) => {
    const asked = (body ?? {}) as { plan?: unknown; request_id?: unknown };
    if (method === "GET" && p === "/billing/plans") return { status: 200, body: plans };
    if (p === "/billing/state" || p === "/billing/refresh") return { status: 200, body: state() };
    if (method === "POST" && p === "/billing/plan-change/preview") {
      const preview =
        rankOf(asked.plan) > rankOf(plan)
          ? { ...samples.preview_upgrade, from_plan: plan, to_plan: asked.plan }
          : {
              ...samples.preview_downgrade,
              from_plan: plan,
              to_plan: asked.plan,
              new_price_cents: priceOf(asked.plan),
            };
      return { status: 200, body: preview };
    }
    if (method === "POST" && p === "/billing/plan-change") {
      if (changesFail) return { status: 503, body: { detail: "Service Unavailable" } };
      scheduled = asked.plan;
      const change = {
        ...samples.change_downgrade,
        from_plan: plan,
        to_plan: asked.plan,
        request_id: asked.request_id,
      };
      return { status: 200, body: change };
    }
    return { status: 404, body: { detail: "Not Found" } };
  };
  return {
    moveElsewhere(to: string) {
      plan = to;
    },
    failChanges() {
      changesFail = true;
    },
    /** The plan list no longer has the account's plan, so the screen cannot tell which way a change goes. */
    unlist(key: string) {
      const listed = (samples.plans.plans as Sample[]).filter((p) => p.key !== key);
      plans = { ...samples.plans, plans: listed };
    },
  };
}

const planChanges = (qa: AgentRig) =>
  qa.server.seen
    .filter((s) => s.method === "POST" && s.path === "/billing/plan-change")
    .map((s) => {
      const { plan, seen } = (s.body ?? {}) as { plan?: unknown; seen?: unknown };
      return { plan, seen };
    });

const DESKTOP = { width: 1280, height: 820 };
/** The desktop window's smallest size. */
const NARROW = { width: 900, height: 600 };

/** Opens the plans screen and presses a plan's button, having scrolled no further than a person needs to reach it. */
async function pressPlanButton(qa: AgentRig, name: string, size = DESKTOP) {
  await qa.page.setViewportSize(size);
  await qa.open();
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
  const asker = qa.page.getByRole("button", { name, exact: true });
  await expect(asker).toBeVisible({ timeout: 15_000 });
  // The button is below the window at this size.
  await asker.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await asker.click();
}

/** Wholly in the window, with nothing (such as the message that stays in view) lying over it. */
async function expectPressable(button: Locator) {
  await expect(button).toBeInViewport({ ratio: 1, timeout: 5_000 });
  const covered = await button.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  });
  expect(covered).toBe(false);
}

/** A Max subscriber asks "Downgrade to Starter", the account moves to Pro elsewhere, and they say yes. */
async function yesAfterTheAccountMoved(qa: AgentRig, size = DESKTOP) {
  const account = subscriber(qa, "max");
  await pressPlanButton(qa, "Downgrade to Starter", size);
  const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Starter?" });
  await expect(dialog).toBeVisible();
  account.moveElsewhere("pro");
  await dialog.getByRole("button", { name: "Downgrade", exact: true }).click();
  // Asked again, and it says why.
  const why = qa.page.getByRole("alert").filter({ hasText: "so nothing was changed" });
  await expect(why).toBeVisible({ timeout: 15_000 });
  return { dialog, why };
}

test.describe("a yes to a plan change the account has moved past", () => {
  test.setTimeout(120_000);

  test("changes nothing, says so and asks again in the same dialog; a yes to that changes exactly it", async ({
    qa,
  }) => {
    const { dialog } = await yesAfterTheAccountMoved(qa);
    expect(planChanges(qa)).toEqual([]);
    await expect(dialog).toContainText("Until then you keep Pro and its credits.");
    await expect(dialog).toContainText("unused plan credits don't carry over");

    await dialog.getByRole("button", { name: "Downgrade", exact: true }).click();
    const done = qa.page.getByText(/Your plan will switch to Starter on/);
    await expect(done).toBeVisible({ timeout: 15_000 });
    await expect(done).toBeInViewport();
    await expect(qa.page.getByRole("dialog")).toHaveCount(0);
    expect(planChanges(qa)).toEqual([
      {
        plan: "starter",
        seen: {
          from_plan: "pro",
          to_plan: "starter",
          kind: "downgrade",
          new_price_cents: priceOf("starter"),
        },
      },
    ]);
  });

  test("shows the reason where the person is looking", async ({ qa }) => {
    const { why } = await yesAfterTheAccountMoved(qa);
    await expect(why).toBeInViewport({ timeout: 5_000 });
  });

  test("shows the whole question asked again in the narrowest window", async ({ qa }) => {
    const { dialog, why } = await yesAfterTheAccountMoved(qa, NARROW);
    for (const part of [
      dialog.getByRole("heading"),
      why,
      dialog.getByRole("button", { name: "Downgrade", exact: true }),
      dialog.getByRole("button", { name: "Keep Pro", exact: true }),
    ])
      await expect(part).toBeInViewport({ ratio: 1, timeout: 5_000 });
  });

  for (const [where, size] of [
    ["where the person is looking", DESKTOP],
    ["in the narrowest window", NARROW],
  ] as const) {
    test(`shows that a move down failed ${where}`, async ({ qa }) => {
      subscriber(qa, "max").failChanges();
      await pressPlanButton(qa, "Downgrade to Starter", size);
      const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Starter?" });
      await dialog.getByRole("button", { name: "Downgrade", exact: true }).click();
      const failed = qa.page.getByRole("alert");
      await expect(failed).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toHaveCount(0);
      await expect(failed).toBeInViewport({ ratio: 1, timeout: 5_000 });
      expect(planChanges(qa)).toHaveLength(1);
    });
  }

  test("keeps an upgrade asked again pressable under the message in the narrowest window", async ({
    qa,
  }) => {
    const account = subscriber(qa, "starter");
    await pressPlanButton(qa, "Upgrade to Max", NARROW);
    const question = qa.page.getByRole("group", { name: "Confirm plan change" });
    const yes = question.getByRole("button", { name: "Continue to payment", exact: true });
    await expect(question).toBeVisible({ timeout: 15_000 });
    account.moveElsewhere("pro");
    await yes.click();
    await expect(question).toContainText("to move from Pro to Max", { timeout: 15_000 });
    await expect(qa.page.getByRole("alert")).toBeInViewport({ ratio: 1, timeout: 5_000 });
    await expectPressable(yes);
    await expectPressable(question.getByRole("button", { name: "Cancel", exact: true }));
    expect(planChanges(qa)).toEqual([]);
  });

  test("asks a move down the screen cannot place in the dialog", async ({ qa }) => {
    subscriber(qa, "max").unlist("max");
    await pressPlanButton(qa, "Change to Pro", NARROW);
    const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Pro?" });
    await expect(dialog).toContainText("Until then you keep Max", { timeout: 15_000 });
    await expect(qa.page.getByRole("group", { name: "Confirm plan change" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Downgrade", exact: true }).click();
    await expect(qa.page.getByText(/Your plan will switch to Pro on/)).toBeVisible({
      timeout: 15_000,
    });
    expect(planChanges(qa)).toHaveLength(1);
  });

  test("sends nothing for Escape on the dialog asked again, and one change for a double click", async ({
    qa,
  }) => {
    const account = subscriber(qa, "max");
    await pressPlanButton(qa, "Downgrade to Starter");
    const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Starter?" });
    const yes = dialog.getByRole("button", { name: "Downgrade", exact: true });
    const askedAgainAfterAMoveTo = async (plan: string) => {
      await expect(dialog).toBeVisible();
      account.moveElsewhere(plan);
      await yes.click();
      await expect(dialog.getByRole("alert")).toContainText("so nothing was changed", {
        timeout: 15_000,
      });
    };
    await askedAgainAfterAMoveTo("pro");
    await qa.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(planChanges(qa)).toEqual([]);

    await qa.page.getByRole("button", { name: "Downgrade to Starter", exact: true }).click();
    await askedAgainAfterAMoveTo("max");
    await yes.dblclick();
    await expect(qa.page.getByText(/Your plan will switch to Starter on/)).toBeVisible({
      timeout: 15_000,
    });
    expect(planChanges(qa)).toHaveLength(1);
  });

  test("brings an upgrade's question, asked and asked again, into view with its reason", async ({
    qa,
  }) => {
    const account = subscriber(qa, "starter");
    await pressPlanButton(qa, "Upgrade to Max");
    const question = qa.page.getByRole("group", { name: "Confirm plan change" });
    await expect(question).toBeInViewport({ ratio: 1, timeout: 15_000 });
    account.moveElsewhere("pro");
    await question.getByRole("button", { name: "Continue to payment", exact: true }).click();
    await expect(question).toContainText("to move from Pro to Max", { timeout: 15_000 });
    await expect(question).toBeInViewport({ ratio: 1, timeout: 5_000 });
    await expect(qa.page.getByRole("alert")).toBeInViewport({ timeout: 5_000 });
    expect(planChanges(qa)).toEqual([]);
  });
});

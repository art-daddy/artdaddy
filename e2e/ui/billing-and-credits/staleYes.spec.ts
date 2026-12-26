// A yes to a question the account has moved past changes nothing, says why, and asks again (art-daddy/backlog#1085).
// The builder's unit tests cover the rules; this is what a person sees in a real browser at the desktop window's size.
// The fake server answers with payloads the real billing service produced (src/billing/fixtures/server.json); nothing
// reaches a payment provider.
import { readFileSync } from "node:fs";
import path from "node:path";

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

/** A subscriber whose plan can move elsewhere (the website, another computer) while a question is open. */
function subscriber(qa: AgentRig, from: string) {
  const sub = samples.state_subscribed;
  let plan = from;
  let scheduled: unknown = null;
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
    if (method === "GET" && p === "/billing/plans") return { status: 200, body: samples.plans };
    if (p === "/billing/state" || p === "/billing/refresh") return { status: 200, body: state() };
    if (method === "POST" && p === "/billing/plan-change/preview") {
      const preview = {
        ...samples.preview_downgrade,
        from_plan: plan,
        to_plan: asked.plan,
        new_price_cents: priceOf(asked.plan),
      };
      return { status: 200, body: preview };
    }
    if (method === "POST" && p === "/billing/plan-change") {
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
  };
}

const planChanges = (qa: AgentRig) =>
  qa.server.seen
    .filter((s) => s.method === "POST" && s.path === "/billing/plan-change")
    .map((s) => {
      const { plan, seen } = (s.body ?? {}) as { plan?: unknown; seen?: unknown };
      return { plan, seen };
    });

/** A Max subscriber asks "Downgrade to Starter", the account moves to Pro elsewhere, and they say yes. */
async function yesAfterTheAccountMoved(qa: AgentRig) {
  const account = subscriber(qa, "max");
  await qa.page.setViewportSize({ width: 1280, height: 820 });
  await qa.open();
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
  const asker = qa.page.getByRole("button", { name: "Downgrade to Starter", exact: true });
  await expect(asker).toBeVisible({ timeout: 15_000 });
  // Scrolled no further than a person needs to reach the button, which is below the window at this size.
  await asker.evaluate((el) => el.scrollIntoView({ block: "end" }));
  await asker.click();
  const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Starter?" });
  await expect(dialog).toBeVisible();
  account.moveElsewhere("pro");
  await dialog.getByRole("button", { name: "Downgrade", exact: true }).click();
  const why = qa.page.getByRole("alert").filter({ hasText: "so nothing was changed" });
  await expect(why).toBeVisible({ timeout: 15_000 });
  return why;
}

test.describe("a yes to a plan change the account has moved past", () => {
  test.setTimeout(120_000);

  test("changes nothing, says so and asks the question as it is now; a yes to that changes exactly it", async ({
    qa,
  }) => {
    await yesAfterTheAccountMoved(qa);
    expect(planChanges(qa)).toEqual([]);
    const question = qa.page.getByRole("group", { name: "Confirm plan change" });
    await expect(question).toContainText("switch to Starter");
    await expect(question).toContainText("You keep Pro");

    await question.getByRole("button", { name: "Switch plan", exact: true }).click();
    await expect(qa.page.getByText(/Your plan will switch to Starter on/)).toBeVisible({
      timeout: 15_000,
    });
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
    const why = await yesAfterTheAccountMoved(qa);
    // Messages sit at the top of the page, above the plan buttons the person scrolled down to (as before this change).
    // Marked after the setup, so only this last check is expected to fail.
    test.fail(true, "Billing: the reason a plan change was not made is above the visible window");
    await expect(why).toBeInViewport({ timeout: 5_000 });
  });
});

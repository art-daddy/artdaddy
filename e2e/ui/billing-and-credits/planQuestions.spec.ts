// A billing question is answered only on purpose (the #243 review's F1, 20 Dec 2026). The reviewer's replay, kept: at
// 900x600 a Max subscriber's "Downgrade to Pro" can sit, once the page is scrolled, exactly where the question's
// Downgrade appears, so one double-click asked the question with its first click and answered it with its second, and
// the app asked the server to move the plan to Pro with nobody agreeing to it. The point is found by script, not written
// in, so the replay follows the layout wherever it moves. The fake server answers with payloads the real billing service
// produced (src/billing/fixtures/server.json); nothing reaches a payment provider.
import { readFileSync } from "node:fs";
import path from "node:path";

import type { Locator } from "@playwright/test";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { nextControlKey } from "../../lib/keys";
import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";

type Sample = Record<string, unknown>;
const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Record<string, Sample>;
  }
).samples;

/** The monthly price of a plan on the server's list. */
const priceOf = (key: unknown) =>
  (samples.plans.plans as Sample[]).find((plan) => plan.key === key)?.price_cents;

/** The change the question about a move from Max to Pro names. The app sends it with the request, and the server makes
 *  that change or none (art-daddy/backlog#1085). */
const MAX_TO_PRO = {
  plan: "pro",
  seen: { from_plan: "max", to_plan: "pro", kind: "downgrade", new_price_cents: priceOf("pro") },
};

/** A Max subscriber whose server answers a move down as the real one does (nothing to pay, at the next renewal, at the
 *  lower plan's price), makes it when asked and from then on reports it as scheduled. */
function maxSubscriber(qa: AgentRig): void {
  const sub = samples.state_subscribed;
  let scheduled: unknown = null;
  const state = () => ({
    ...sub,
    subscription: {
      ...(sub.subscription as Sample),
      plan: "max",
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
        from_plan: "max",
        to_plan: asked.plan,
        new_price_cents: priceOf(asked.plan),
      };
      return { status: 200, body: preview };
    }
    if (method === "POST" && p === "/billing/plan-change") {
      scheduled = asked.plan;
      const change = {
        ...samples.change_downgrade,
        from_plan: "max",
        to_plan: asked.plan,
        request_id: asked.request_id,
      };
      return { status: 200, body: change };
    }
    return { status: 404, body: { detail: "Not Found" } };
  };
}

/** Every change of plan sent to the server, in order: the plan asked for, and what the person had seen of the change. */
const planChanges = (qa: AgentRig) =>
  qa.server.seen
    .filter((s) => s.method === "POST" && s.path === "/billing/plan-change")
    .map((s) => {
      const { plan, seen } = (s.body ?? {}) as { plan?: unknown; seen?: unknown };
      return { plan, seen };
    });

/** Whether a pointer at this point lands on the element. */
const under = (el: Locator, x: number, y: number) =>
  el.evaluate((node, [px, py]) => node.contains(document.elementFromPoint(px, py)), [x, y]);

test.describe("a billing question is answered only on purpose", () => {
  test.setTimeout(120_000);

  test("a double-click on Downgrade to Pro, where the question's Downgrade appears, changes nothing; one press after it does, once", async ({
    qa,
  }) => {
    maxSubscriber(qa);
    await qa.page.setViewportSize({ width: 900, height: 600 });
    await qa.open();
    await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
    await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
    await expect(qa.page.getByRole("heading", { name: "Change plan", exact: true })).toBeVisible({
      timeout: 15_000,
    });
    const asker = qa.page.getByRole("button", { name: "Downgrade to Pro", exact: true });
    const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Pro?" });
    const answer = dialog.getByRole("button", { name: "Downgrade", exact: true });

    // Where the question's Downgrade appears: ask once, read its box, and close the question with Escape.
    await asker.click();
    await expect(answer).toBeVisible();
    const target = (await answer.boundingBox())!;
    await qa.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(planChanges(qa)).toEqual([]);

    // Scroll the page until the asker's middle is level with the answer's, and keep the pointer where both are.
    const y = target.y + target.height / 2;
    const placed = await asker.evaluate((el, level) => {
      let box: HTMLElement | null = el.parentElement;
      while (
        box !== null &&
        !(
          box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY)
        )
      )
        box = box.parentElement;
      const scroller = box ?? (document.scrollingElement as HTMLElement);
      const before = el.getBoundingClientRect();
      scroller.scrollTop += before.top + before.height / 2 - level;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, middle: r.top + r.height / 2 };
    }, y);
    const left = Math.max(placed.left, target.x);
    const right = Math.min(placed.right, target.x + target.width);
    expect(right - left, "the asker and the answer share no column at 900x600").toBeGreaterThan(4);
    expect(
      Math.abs(placed.middle - y),
      "the page cannot scroll the asker level with the answer",
    ).toBeLessThan(2);
    const x = (left + right) / 2;
    expect(await under(asker, x, y)).toBe(true);

    await qa.page.mouse.dblclick(x, y, { delay: 120 });
    // Long enough for a change the double-click set going to reach the server.
    await qa.page.waitForTimeout(1_500);
    expect(planChanges(qa), "the double-click changed the plan").toEqual([]);
    await expect(dialog).toBeVisible();
    expect(await under(answer, x, y), "the double-click's second press landed on the answer").toBe(
      true,
    );
    await expect(qa.page.getByText(/Your plan (will switch|switches) to Pro/)).toHaveCount(0);

    // A press made on purpose, once the question is up: the plan changes, once.
    await answer.click();
    await expect(qa.page.getByText(/Your plan will switch to Pro on/)).toBeVisible({
      timeout: 15_000,
    });
    expect(planChanges(qa)).toEqual([MAX_TO_PRO]);
  });

  test("a key held from asking lands on Keep; Enter on Downgrade, once the question is up, changes the plan once", async ({
    qa,
    browserName,
  }) => {
    maxSubscriber(qa);
    await qa.open();
    await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
    await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
    const asker = qa.page.getByRole("button", { name: "Downgrade to Pro", exact: true });
    const dialog = qa.page.getByRole("dialog", { name: "Downgrade to Pro?" });
    const answer = dialog.getByRole("button", { name: "Downgrade", exact: true });
    const keep = dialog.getByRole("button", { name: "Keep Max", exact: true });
    await expect(asker).toBeVisible({ timeout: 15_000 });

    // The same key again, as a held key repeats: the question starts on Keep, so it keeps the plan.
    await asker.focus();
    await qa.page.keyboard.press("Enter");
    await expect(keep).toBeFocused();
    await qa.page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    expect(planChanges(qa)).toEqual([]);

    // The browser's own key click on the answer, once it is ready, answers.
    await asker.focus();
    await qa.page.keyboard.press("Enter");
    await expect(keep).toBeFocused();
    await expect(answer).toBeEnabled();
    await qa.page.keyboard.press(nextControlKey(browserName, { back: true }));
    await expect(answer).toBeFocused();
    await qa.page.keyboard.press("Enter");
    await expect(qa.page.getByText(/Your plan will switch to Pro on/)).toBeVisible({
      timeout: 15_000,
    });
    expect(planChanges(qa)).toEqual([MAX_TO_PRO]);
  });
});

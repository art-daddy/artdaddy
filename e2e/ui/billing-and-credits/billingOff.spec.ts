// Billing in the browser lane, the way a person meets it. Until the server says paid plans are open, the app sells
// nothing and looks and behaves as it always did: the way out at zero is the Discord, no billing request goes out and no
// request carries anything that identifies the computer, however the server says billing is off. The controls at the end
// show the same lane DOES see billing (and the computer's hash) once a server turns them on, from payloads the real
// billing service produced, with the payment page opened by the desktop side only. Nothing reaches a payment provider.
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { QA_DEVICE_HASH } from "../agent-and-models/lib/qaShell";
import { PLANS_SCREEN } from "../../../src/lib/outOfCredits";

const OVER = {
  metered: true,
  used: 500,
  limit: 500,
  remaining: 0,
  over: true,
  pause_scope: "user",
};

/** Every way a server can say billing is off, beside saying nothing at all (today's server). */
const SAYS_OFF: Record<string, Record<string, unknown>> = {
  "says nothing": {},
  "billing null": { billing: null },
  "billing off": { billing: "off" },
  "billing in capitals": { billing: "LIVE" },
  "paid credits and a reason for no free credits, but no billing": {
    wallet: { plan: 6500, topup: 3500, operator: 0, spendable: 10000, frozen: false },
    free_grant: { state: "pending", reason: "device_claimed" },
  },
  "a device answer that is not exactly send": { device_hash: "SEND" },
};

type Samples = Record<string, unknown>;
const samples = (
  JSON.parse(readFileSync(path.resolve("src/billing/fixtures/server.json"), "utf8")) as {
    samples: Samples;
  }
).samples;

const readout = (qa: AgentRig) => qa.page.getByTestId("status-bar");

async function openMenu(qa: AgentRig): Promise<void> {
  await qa.page.locator('button[aria-haspopup="menu"]', { hasText: "QA" }).click();
  await expect(qa.page.getByRole("menuitem", { name: "Profile" })).toBeVisible();
}

/** Nothing on screen offers to sell credits, or leads to the billing screen by its name. */
async function nothingForSale(qa: AgentRig): Promise<void> {
  const forSale = /\b(buy|upgrade|top.?up|subscribe|checkout|pricing|plans?|get more credits)\b/i;
  for (const role of ["button", "menuitem", "link"] as const) {
    await expect(qa.page.getByRole(role, { name: forSale })).toHaveCount(0);
    await expect(qa.page.getByRole(role, { name: PLANS_SCREEN, exact: true })).toHaveCount(0);
  }
}

/** No billing request went out, no request carried the computer's hash, and the desktop was asked for neither a
 *  payment page nor the hash. */
function nothingSentForBilling(qa: AgentRig): void {
  expect(qa.server.seen.filter((s) => s.path.startsWith("/billing")).map((s) => s.path)).toEqual(
    [],
  );
  const carried = qa.server.seen.filter((s) => s.headers?.includes("x-artdaddy-device"));
  expect(carried.map((s) => `${s.method} ${s.path}`)).toEqual([]);
  const asked = qa.shell.calls.map((c) => c.cmd);
  expect(asked).not.toContain("device_hash");
  expect(asked).not.toContain("open_billing_link");
}

test.describe("billing off", () => {
  test.setTimeout(240_000);

  test("however the server says billing is off, the app at zero is what it always was: the Discord, nothing for sale, nothing sent", async ({
    qa,
  }) => {
    for (const [how, extra] of Object.entries(SAYS_OFF)) {
      await test.step(how, async () => {
        qa.server.usage = { ...OVER, ...extra };
        await qa.open();
        const discord = readout(qa).getByRole("button", {
          name: "0 cr — Join our Discord to get more",
        });
        await expect(discord).toBeVisible({ timeout: 15_000 });
        await expect(discord).toHaveAttribute("title", "500 / 500 credits used");

        await openMenu(qa);
        await expect(qa.page.getByRole("menuitem")).toHaveText(["Profile", "Sign out"]);
        await qa.page.getByRole("menuitem", { name: "Profile" }).click();
        await expect(qa.page.getByRole("heading", { name: "Credits" })).toBeVisible();
        await expect(qa.page.getByText("Out of credits.")).toBeVisible();
        await expect(qa.page.getByText(/For more credits,/)).toBeVisible();
        await expect(
          qa.page.getByRole("button", { name: "Join our Discord", exact: true }),
        ).toBeVisible();
        await expect(qa.page.getByText(/free credits/i)).toHaveCount(0);
        await nothingForSale(qa);

        // The billing screen's own address shows nothing of billing either: there is no such screen.
        await qa.page.goto("/billing");
        await expect(qa.page.getByRole("button", { name: "File", exact: true })).toBeVisible({
          timeout: 90_000,
        });
        await expect(qa.page.getByRole("heading", { name: PLANS_SCREEN, exact: true })).toHaveCount(
          0,
        );
        await nothingForSale(qa);
        nothingSentForBilling(qa);
      });
    }
  });
});

test.describe("billing on (controls: the lane sees billing when a server opens it)", () => {
  test.setTimeout(120_000);

  test("the way in appears, the plans come from the server, and Upgrade hands the payment page to the desktop side", async ({
    qa,
  }) => {
    qa.server.usage = { ...OVER, billing: "test" };
    qa.server.billingAnswer = (method, p) => {
      if (method === "GET" && p === "/billing/plans") return { status: 200, body: samples.plans };
      if (p === "/billing/state" || p === "/billing/refresh")
        return { status: 200, body: samples.state_new };
      if (method === "POST" && p === "/billing/checkouts")
        return { status: 200, body: samples.checkout_plan_ready };
      return { status: 404, body: { detail: "Not Found" } };
    };
    await qa.open();
    const way = readout(qa).getByRole("button", { name: "0 cr — Get more credits" });
    await expect(way).toBeVisible({ timeout: 15_000 });
    await expect(readout(qa).getByRole("button", { name: /discord/i })).toHaveCount(0);

    await openMenu(qa);
    await qa.page.getByRole("menuitem", { name: PLANS_SCREEN, exact: true }).click();
    await expect(qa.page.getByRole("heading", { name: PLANS_SCREEN, exact: true })).toBeVisible();
    await expect(qa.page.getByText("Test mode")).toBeVisible();
    await expect(qa.page.getByRole("heading", { name: "Choose a plan" })).toBeVisible({
      timeout: 15_000,
    });
    for (const label of ["Starter", "Pro", "Max"]) {
      await expect(qa.page.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(qa.page.getByText(/do not include tax/)).toBeVisible();

    await qa.page.getByRole("button", { name: "Upgrade to Starter" }).click();
    await expect(qa.page.getByText(/Waiting for your payment/)).toBeVisible({ timeout: 15_000 });
    const opened = qa.shell.calls.filter((c) => c.cmd === "open_billing_link");
    expect(opened).toHaveLength(1);
    const checkouts = qa.server.requests("/billing/checkouts");
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0].body).toMatchObject({ kind: "plan", plan: "starter" });
    // Billing being open does not send the computer's hash: that is a switch of its own.
    expect(qa.server.seen.filter((s) => s.headers?.includes("x-artdaddy-device"))).toEqual([]);
  });

  test("the computer's hash goes only once the server asks for it, and then only to that server", async ({
    qa,
  }) => {
    qa.server.usage = { ...OVER, device_hash: "send" };
    await qa.open();
    await expect(readout(qa).getByRole("button", { name: /Join our Discord/ })).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() => qa.server.seen.filter((s) => s.headers?.includes("x-artdaddy-device")).length)
      .toBeGreaterThan(0);
    expect(qa.shell.calls.map((c) => c.cmd)).toContain("device_hash");
    // The first reply that asked for it was answered without it.
    const usage = qa.server.requests("/usage");
    expect(usage[0].headers).not.toContain("x-artdaddy-device");
    expect(QA_DEVICE_HASH).toMatch(/^[0-9a-f]{64}$/);
  });
});

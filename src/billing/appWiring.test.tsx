// How the app wires billing in: nothing of it is mounted until the server says paid plans are open, a request to show
// the billing screen (the way back from a payment page, the offer at zero) is made and acted on only while billing is
// open, and a person on the billing screen when billing closes is taken off it, to a screen that is not billing.
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));
vi.mock("../components/AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import App from "../App";
import { setClerkTokenProvider } from "../api/auth";
import { setApiBase } from "../api/config";
import { clearUsage, refreshUsage } from "../api/usage";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import fixtures from "./fixtures/server.json";
import { __resetBillingRequests, billingRequestVersion, requestBillingScreen } from "./returnLink";
import { useBilling } from "./store";

const samples = fixtures.samples as unknown as Record<string, unknown>;

let usageReply: Record<string, unknown> = samples.usage_billing_off as Record<string, unknown>;
const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  usageReply = samples.usage_billing_off as Record<string, unknown>;
  setClerkTokenProvider(async () => "jwt");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url.pathname);
      const body =
        url.pathname === "/usage"
          ? usageReply
          : url.pathname === "/billing/plans"
            ? samples.plans
            : url.pathname === "/billing/state" || url.pathname === "/billing/refresh"
              ? samples.state_new
              : null;
      return body === null
        ? new Response("{}", { status: 404 })
        : new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
    }),
  );
});
afterEach(() => {
  setClerkTokenProvider(null);
  clearUsage();
  setApiBase(null);
  __resetBillingRequests();
  useBilling.getState().reset();
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

async function serve(reply: Record<string, unknown>): Promise<void> {
  usageReply = reply;
  await act(async () => {
    await refreshUsage();
  });
  await settle();
}

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}
const where = () => screen.getByTestId("where").textContent;

function showApp(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

describe("billing in the app", () => {
  it("a request to show billing while billing is off does nothing, now or later, and asks the billing service nothing for it", async () => {
    await serve(samples.usage_billing_off as Record<string, unknown>);
    showApp();
    act(() => void requestBillingScreen("return"));
    await settle();
    expect(screen.getByText("shell:none")).toBeInTheDocument();
    expect(billingRequestVersion()).toBe(0);
    expect(asked.filter((p) => p.startsWith("/billing"))).toEqual([]);
    await serve(samples.usage_free_account as Record<string, unknown>);
    expect(where()).toBe("/");
    expect(screen.queryByRole("heading", { name: PLANS_SCREEN })).toBeNull();
    // Once billing opened, the top bar asked what the account is (whether it has a plan), and nothing else was asked.
    expect(asked.filter((p) => p.startsWith("/billing"))).toEqual(["/billing/state"]);
  });

  it("once billing is open, a request brings the billing screen forward, once", async () => {
    await serve(samples.usage_free_account as Record<string, unknown>);
    showApp();
    act(() => void requestBillingScreen("return"));
    expect(await screen.findByRole("heading", { name: PLANS_SCREEN })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    expect(where()).toBe("/billing");
    expect(asked).toContain("/billing/plans");
  });

  it("a person on the billing screen when billing closes is taken to a screen that is not billing", async () => {
    await serve(samples.usage_free_account as Record<string, unknown>);
    showApp("/billing");
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    await serve(samples.usage_billing_off as Record<string, unknown>);
    expect(where()).toBe("/");
    expect(screen.getByText("shell:none")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: PLANS_SCREEN })).toBeNull();
  });

  it("the same when the server changes under it, before the new one has answered", async () => {
    await serve(samples.usage_free_account as Record<string, unknown>);
    showApp("/billing");
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    act(() => setApiBase("https://another.server.test"));
    await settle();
    expect(where()).toBe("/");
    expect(screen.queryByRole("heading", { name: PLANS_SCREEN })).toBeNull();
  });

  it("the billing screen's address shows nothing while billing has never been open, and nobody is moved", async () => {
    await serve(samples.usage_billing_off as Record<string, unknown>);
    const { container } = showApp("/billing");
    await settle();
    expect(container.textContent).not.toMatch(/Plans|credits aren't available/);
    expect(where()).toBe("/billing");
    expect(asked.filter((p) => p.startsWith("/billing"))).toEqual([]);
  });
});

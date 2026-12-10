// How the app wires billing in: nothing of it is mounted until the server says paid plans are open, a request to show
// the billing screen (the way back from a payment page, the offer at zero) waits until then and is acted on once, and a
// person on the billing screen when billing closes is told so rather than left on an empty page.
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));
vi.mock("../components/AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import App from "../App";
import { setClerkTokenProvider } from "../api/auth";
import { clearUsage, refreshUsage } from "../api/usage";
import fixtures from "./fixtures/server.json";
import { __resetBillingRequests, getBillingRequest, requestBillingScreen } from "./returnLink";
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

function showApp(path = "/") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

describe("billing in the app", () => {
  it("a request to show billing waits while billing is off, and nothing is asked of the billing service", async () => {
    await serve(samples.usage_billing_off as Record<string, unknown>);
    showApp();
    act(() => requestBillingScreen("return"));
    await settle();
    expect(screen.getByText("shell:none")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Plans & credits" })).toBeNull();
    expect(asked.filter((p) => p.startsWith("/billing"))).toEqual([]);
    expect(getBillingRequest().version).toBe(1);
  });

  it("once billing opens, the waiting request brings the billing screen forward, once", async () => {
    await serve(samples.usage_billing_off as Record<string, unknown>);
    showApp();
    act(() => requestBillingScreen("return"));
    await settle();
    await serve(samples.usage_free_account as Record<string, unknown>);
    expect(await screen.findByRole("heading", { name: "Plans & credits" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    expect(asked).toContain("/billing/plans");
  });

  it("a person on the billing screen when billing closes is told so, not left on an empty page", async () => {
    await serve(samples.usage_free_account as Record<string, unknown>);
    showApp("/billing");
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    await serve(samples.usage_billing_off as Record<string, unknown>);
    expect(
      await screen.findByText(/Plans and credits aren't available right now/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Choose a plan" })).toBeNull();
  });

  it("the billing screen's address shows nothing while billing has never been open", async () => {
    await serve(samples.usage_billing_off as Record<string, unknown>);
    const { container } = showApp("/billing");
    await settle();
    expect(container.textContent).not.toMatch(/Plans|credits aren't available/);
    expect(asked.filter((p) => p.startsWith("/billing"))).toEqual([]);
  });
});

// The Settings page as the person reaches it (art-daddy/backlog#910, the owner's decisions of 19 Dec 2026): the profile's "Settings" button
// opens it while paid plans are open, and it holds the watermark and end card switches, which the export window no longer has. A paid
// account turns them off there; a free account sees both on and locked, with "See plans", which opens Plans & credits. With billing off
// the profile has no Settings button and nothing of the switches is asked. The whole app is drawn (App.tsx: its routes and its billing
// wiring); only the server's replies are faked.
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));
vi.mock("./AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import App from "../App";
import { setClerkTokenProvider } from "../api/auth";
import { setApiBase } from "../api/config";
import { clearUsage, refreshUsage } from "../api/usage";
import fixtures from "../billing/fixtures/server.json";
import { __resetBillingRequests } from "../billing/returnLink";
import { useBilling } from "../billing/store";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
import { brandingSwitchesFor, useBrandingSwitches } from "../store/brandingSwitches";

const samples = fixtures.samples as unknown as Record<string, Record<string, unknown>>;
const PAID = {
  user_id: "user_a",
  watermark: true,
  end_card: true,
  watermark_scale: 0.5,
  watermark_optional: true,
  end_card_optional: true,
};
const FREE = { ...PAID, watermark_scale: 1, watermark_optional: false, end_card_optional: false };

let usageReply = samples.usage_billing_off;
let policyReply: Record<string, unknown> = PAID;
const asked: string[] = [];
const signedOut = { status: useAuth.getState().status, profile: useAuth.getState().profile };

beforeEach(() => {
  asked.length = 0;
  usageReply = samples.usage_billing_off;
  policyReply = PAID;
  localStorage.clear();
  useBrandingSwitches.setState({ saved: {} });
  useAuth.setState({
    status: "unlocked",
    profile: {
      user_id: "user_a",
      email: "a@example.com",
      display_name: "Ada",
      image_url: "",
      metered: true,
    },
  });
  setClerkTokenProvider(async () => "jwt");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url.pathname);
      const body =
        url.pathname === "/usage"
          ? usageReply
          : url.pathname === "/exports/policy"
            ? policyReply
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
  useAuth.setState(signedOut);
  vi.unstubAllGlobals();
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

function showApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
      <Where />
    </MemoryRouter>,
  );
}

/** Each switch on the page: its name, whether it is ticked, and whether the person can change it. */
const switches = (page: HTMLElement) =>
  (within(page).getAllByRole("checkbox") as HTMLInputElement[]).map((box) => [
    box.closest("label")?.textContent,
    box.checked,
    !box.disabled,
  ]);

describe("the Settings page", () => {
  it("is opened by the profile's Settings button; a paid account turns the watermark off there, and Back returns to the profile", async () => {
    await serve(samples.usage_subscriber);
    const user = userEvent.setup();
    showApp("/profile");
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(where()).toBe("/settings");
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    const page = await screen.findByRole("region", { name: "Export branding" });
    expect(switches(page)).toEqual([
      ["Watermark", true, true],
      ["End card", true, true],
    ]);
    await user.click(within(page).getByRole("checkbox", { name: "Watermark" }));
    expect(switches(page)).toEqual([
      ["Watermark", false, true],
      ["End card", true, true],
    ]);
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: false, endCard: true });
    await user.click(screen.getByRole("button", { name: "Go back" }));
    expect(where()).toBe("/profile");
    expect(screen.queryByRole("region", { name: "Export branding" })).toBeNull();
  });

  it("shows a free account both switches on and locked, and See plans opens Plans & credits", async () => {
    await serve(samples.usage_free_account);
    policyReply = FREE;
    const user = userEvent.setup();
    showApp("/profile");
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const page = await screen.findByRole("region", { name: "Export branding" });
    expect(switches(page)).toEqual([
      ["Watermark", true, false],
      ["End card", true, false],
    ]);
    expect(within(page).getByText("Paid plans can turn these off.")).toBeInTheDocument();
    await user.click(within(page).getByRole("button", { name: "See plans" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: PLANS_SCREEN }),
    ).toBeInTheDocument();
    expect(where()).toBe("/billing");
    expect(brandingSwitchesFor("user_a")).toEqual({ watermark: true, endCard: true });
  });

  it("is not offered while paid plans are closed, and nothing of the switches is asked", async () => {
    await serve(samples.usage_billing_off);
    showApp("/profile");
    await settle();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(asked).not.toContain("/exports/policy");
  });
});

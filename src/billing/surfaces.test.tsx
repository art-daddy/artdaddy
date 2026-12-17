// The places an existing screen points at billing: the out-of-credits offer, the status bar, the
// account menu and the profile page. Each must show the billing way in ONLY for an account the server
// says can buy, and must leave the old behaviour (Discord) exactly as it was for every other account
// (billingOff.test.tsx proves that half whole, against everything the screens show and do).
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageState } from "../api/usage";

const mocks = vi.hoisted(() => ({
  usage: null as unknown as UsageState,
  listeners: new Set<() => void>(),
  openDiscord: vi.fn(),
  signOutDesktop: vi.fn(async () => {}),
}));

vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => mocks.usage,
  subscribeUsage: (fn: () => void) => {
    mocks.listeners.add(fn);
    return () => {
      mocks.listeners.delete(fn);
    };
  },
  refreshUsage: async () => {},
}));
vi.mock("../api/desktopAuth", () => ({ signOutDesktop: mocks.signOutDesktop }));
vi.mock("../lib/community", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/community")>()),
  openDiscord: mocks.openDiscord,
}));
vi.mock("../store/auth", () => {
  const state = () => ({
    status: "unlocked",
    markLocked: vi.fn(),
    verify: vi.fn(),
    profile: {
      user_id: "user_abc",
      email: "alice@example.com",
      display_name: "Alice Example",
      image_url: "",
      metered: true,
    },
  });
  return {
    useAuth: Object.assign(
      (selector: (s: ReturnType<typeof state>) => unknown) => selector(state()),
      {
        getState: state,
      },
    ),
  };
});

import AccountMenu from "../components/AccountMenu";
import DiscordCreditsCta from "../components/DiscordCreditsCta";
import ProfilePage from "../components/ProfilePage";
import StatusBar from "../components/StatusBar";
import { endBilling, grantBilling } from "../test/billingKit";
import serverFixtures from "./fixtures/server.json";
import { __resetBillingRequests, billingRequestVersion, takeBillingRequest } from "./returnLink";

const usageWith = (extra: Partial<UsageState> = {}): UsageState => ({
  metered: true,
  used: 40,
  limit: 100,
  remaining: 60,
  over: false,
  ...extra,
});

function setUsage(next: UsageState) {
  mocks.usage = next;
  act(() => {
    for (const fn of [...mocks.listeners]) fn();
  });
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

// The screens here read the usage stand-in above; a request to show billing is made under the grant (src/billing/
// session.ts), held throughout so that only what each screen does decides whether one is made.
beforeEach(() => {
  mocks.usage = usageWith();
  mocks.openDiscord.mockReset();
  grantBilling();
});
afterEach(() => {
  mocks.listeners.clear();
  __resetBillingRequests();
  endBilling();
});

describe("the out-of-credits offer", () => {
  it("is Discord for an account that cannot buy, exactly as before", () => {
    render(<DiscordCreditsCta />);
    fireEvent.click(screen.getByRole("button", { name: "Join our Discord" }));
    expect(mocks.openDiscord).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
    expect(billingRequestVersion()).toBe(0);
  });

  it("is the plans screen for an account the server says can buy, and not Discord", () => {
    mocks.usage = usageWith({ billing: "live" });
    render(<DiscordCreditsCta />);
    expect(screen.queryByRole("button", { name: "Join our Discord" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(mocks.openDiscord).not.toHaveBeenCalled();
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });

  it("changes with the account, live (billing opening for it, or going away on sign-out)", () => {
    render(<DiscordCreditsCta />);
    expect(screen.getByRole("button", { name: "Join our Discord" })).toBeInTheDocument();
    setUsage(usageWith({ billing: "test" }));
    expect(screen.getByRole("button", { name: "Get more credits" })).toBeInTheDocument();
    setUsage(usageWith());
    expect(screen.getByRole("button", { name: "Join our Discord" })).toBeInTheDocument();
  });

  it("works where there is no router (it files a request instead of navigating)", () => {
    mocks.usage = usageWith({ billing: "live" });
    expect(() => render(<DiscordCreditsCta className="block" />)).not.toThrow();
  });

  // Free AI is paused for everyone, but a paid plan keeps working (the owner's choice of 16 Dec, art-daddy/backlog#612):
  // the way to the plans stays.
  it("is still the plans screen while free AI is paused for everyone and billing is open", () => {
    mocks.usage = usageWith({ billing: "live", over: true, globalPaused: true });
    render(<DiscordCreditsCta />);
    expect(screen.queryByRole("button", { name: "Join our Discord" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(mocks.openDiscord).not.toHaveBeenCalled();
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });
});

describe("the status bar at zero", () => {
  const OVER = { over: true, used: 100, limit: 100, remaining: 0 } as const;

  it("is the Discord for an account that cannot buy, exactly as before", () => {
    mocks.usage = usageWith(OVER);
    render(<StatusBar />);
    fireEvent.click(screen.getByRole("button", { name: "0 cr — Join our Discord to get more" }));
    expect(mocks.openDiscord).toHaveBeenCalledTimes(1);
    expect(billingRequestVersion()).toBe(0);
  });

  it("is the plans screen for an account the server says can buy, and keeps the numbers on hover", () => {
    mocks.usage = usageWith({ ...OVER, billing: "test" });
    render(<StatusBar />);
    expect(screen.queryByRole("button", { name: /discord/i })).toBeNull();
    const button = screen.getByRole("button", { name: "0 cr — Get more credits" });
    expect(button).toHaveAttribute("title", "100 / 100 credits used");
    fireEvent.click(button);
    expect(mocks.openDiscord).not.toHaveBeenCalled();
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });

  it("still says AI is paused for everyone, and offers nothing, while billing is off", () => {
    mocks.usage = usageWith({ over: true, globalPaused: true, remaining: 40 });
    render(<StatusBar />);
    expect(screen.getByText("AI paused - 40 cr left")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says free AI is paused, and offers the plans, which keep working, where billing is open", () => {
    mocks.usage = usageWith({ over: true, globalPaused: true, remaining: 40, billing: "live" });
    render(<StatusBar />);
    expect(screen.getByText("Free AI paused - 40 cr left")).toHaveAttribute(
      "title",
      "Free AI is paused for everyone right now.",
    );
    expect(screen.queryByText(/^AI paused/)).toBeNull();
    expect(screen.queryByRole("button", { name: /discord/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(mocks.openDiscord).not.toHaveBeenCalled();
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });
});

describe("the account menu", () => {
  const openMenu = () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <AccountMenu />
        <Where />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: /Alice Example/ }));
  };

  it("has no plans entry for an account that cannot buy", () => {
    openMenu();
    expect(screen.getByRole("menuitem", { name: "Profile" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /plans/i })).toBeNull();
  });

  it("has one for an account that can, and it opens the billing screen", () => {
    mocks.usage = usageWith({ billing: "live" });
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Plans & credits" }));
    expect(screen.getByTestId("where").textContent).toBe("/billing");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("the profile page", () => {
  const show = () =>
    render(
      <MemoryRouter initialEntries={["/profile"]}>
        <ProfilePage />
        <Where />
      </MemoryRouter>,
    );

  it("has no billing way in for an account that cannot buy, and says nothing about free credits it holds", () => {
    show();
    expect(screen.queryByRole("button", { name: "Plans & credits" })).toBeNull();
    expect(screen.queryByText(/free credits/i)).toBeNull();
  });

  it("opens the billing screen for an account that can buy", () => {
    mocks.usage = usageWith({ billing: "test" });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Plans & credits" }));
    expect(screen.getByTestId("where").textContent).toBe("/billing");
  });

  it("says why free credits are missing, and does not promise a purchase it cannot vouch for here", () => {
    mocks.usage = usageWith({
      billing: "test",
      freeGrant: { state: "pending", reason: "device_claimed", resumes_at: null },
    });
    show();
    expect(screen.getByText(/already received its free credits/)).toBeInTheDocument();
    expect(screen.queryByText(/You can still buy a plan/)).toBeNull();
  });

  it("says nothing about free credits while billing is off, even with a reason in hand", () => {
    mocks.usage = usageWith({
      freeGrant: { state: "pending", reason: "device_claimed", resumes_at: null },
    });
    show();
    expect(screen.queryByText(/free credits/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Plans & credits" })).toBeNull();
  });

  it("says the credit limit is reached, with its offer, where billing is open", () => {
    mocks.usage = usageWith({ over: true, remaining: 0, billing: "live" });
    show();
    expect(screen.getByText(/Credit limit reached\./)).toBeInTheDocument();
    expect(screen.queryByText(/Out of credits/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });

  it("says free AI is paused for everyone, with the way to the plans, where billing is open", () => {
    mocks.usage = usageWith({ over: true, globalPaused: true, remaining: 40, billing: "live" });
    show();
    expect(screen.getByText(/Free AI is paused for everyone right now\./)).toBeInTheDocument();
    expect(screen.queryByText(/Credit limit|Out of credits|AI generation is paused/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
  });

  // An account the server gives no free credits never had any to spend (art-daddy/backlog#800): it is out of credits and
  // the server's reason says why, never that it reached a limit. From the balance the real server reports for it.
  it.each(["device_claimed", "grants_paused", "no_device", "unavailable"])(
    "never tells an account with no free credits (%s) that it reached its credit limit",
    (reason) => {
      const samples = serverFixtures.samples as unknown as Record<string, Record<string, unknown>>;
      const sample = samples[`usage_no_free_credits_${reason}`];
      mocks.usage = usageWith({
        used: Number(sample.used),
        limit: Number(sample.limit),
        remaining: Number(sample.remaining),
        over: sample.over === true,
        billing: "test",
        freeGrant: sample.free_grant as UsageState["freeGrant"],
      });
      show();
      expect(screen.queryByText(/Credit limit|reached/)).toBeNull();
      expect(screen.getByText(/Out of credits\./)).toBeInTheDocument();
      expect(screen.getByText(/free credits/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
      expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "open" });
    },
  );

  it("still says the credit limit for a subscriber with no free credits who spent what they bought", () => {
    mocks.usage = usageWith({
      used: 6500,
      limit: 6500,
      remaining: 0,
      over: true,
      billing: "live",
      freeGrant: { state: "pending", reason: "device_claimed", resumes_at: null },
    });
    show();
    expect(screen.getByText(/Credit limit reached\./)).toBeInTheDocument();
    expect(screen.queryByText(/Out of credits/)).toBeNull();
  });

  // review-225 (art-daddy/backlog#800): the balance today's servers report carries no reason, and none is needed: refused for
  // its own credits at a limit of 0 with no paid credits on record is an account with no free credits (metering.NO_GRANT).
  it("says out of credits for an account with no free credits whose balance gives no reason", () => {
    mocks.usage = usageWith({ used: 0, limit: 0, remaining: 0, over: true, billing: "live" });
    show();
    expect(screen.getByText(/Out of credits\./)).toBeInTheDocument();
    expect(screen.queryByText(/Credit limit|reached/)).toBeNull();
  });

  // A plan in good standing whose credits are spent reads a limit of 0 too (the server counts only live paid credit), with
  // no free grant: it had credits and used them, so it is at its credit limit.
  it("says the credit limit for a subscriber with no free credits whose paid credits are spent", () => {
    mocks.usage = usageWith({
      used: 0,
      limit: 0,
      remaining: 0,
      over: true,
      billing: "live",
      wallet: { plan: 0, topup: 0, spendable: 0, frozen: false },
      freeGrant: { state: "pending", reason: "device_claimed", resumes_at: null },
    });
    show();
    expect(screen.getByText(/Credit limit reached\./)).toBeInTheDocument();
    expect(screen.queryByText(/Out of credits/)).toBeNull();
  });
});

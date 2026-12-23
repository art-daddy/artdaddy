import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageState } from "../api/usage";

const mocks = vi.hoisted(() => {
  const usage: UsageState = { metered: true, used: 40, limit: 100, remaining: 60, over: false };
  return {
    signOutDesktop: vi.fn(async () => {}),
    markLocked: vi.fn(),
    verify: vi.fn(),
    refreshUsage: vi.fn(),
    fetchExportPolicy: vi.fn(async (): Promise<unknown> => null),
    usage,
    auth: {
      status: "unlocked" as "unlocked" | "offline",
      profile: {
        user_id: "user_abc",
        email: "alice@example.com",
        display_name: "Alice Example",
        image_url: "",
        metered: true,
      } as null | Record<string, unknown>,
    },
  };
});

vi.mock("../api/desktopAuth", () => ({ signOutDesktop: mocks.signOutDesktop }));
vi.mock("../api/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/auth")>()),
  fetchExportPolicy: mocks.fetchExportPolicy,
}));
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => mocks.usage,
  subscribeUsage: () => () => {},
  refreshUsage: mocks.refreshUsage,
}));
vi.mock("../store/auth", () => ({
  useAuth: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sel: any) => sel({ ...mocks.auth, markLocked: mocks.markLocked, verify: mocks.verify }),
    { getState: () => ({ ...mocks.auth, markLocked: mocks.markLocked, verify: mocks.verify }) },
  ),
}));

import ProfilePage from "./ProfilePage";

const renderPage = () =>
  render(
    <MemoryRouter>
      <ProfilePage />
    </MemoryRouter>,
  );

afterEach(() => {
  mocks.auth.status = "unlocked";
  mocks.usage = { metered: true, used: 40, limit: 100, remaining: 60, over: false };
  vi.clearAllMocks();
  mocks.fetchExportPolicy.mockResolvedValue(null);
});

describe("ProfilePage", () => {
  // The watermark and end card switches moved to the Settings page, which this page's Settings button opens while paid plans are open
  // (art-daddy/backlog#910, the owner's decisions of 19 Dec 2026). The page itself draws and asks nothing of them.
  it("opens the Settings page from its Settings button while paid plans are open, and has no branding switches of its own", async () => {
    mocks.usage = { ...mocks.usage, billing: "live" };
    mocks.fetchExportPolicy.mockResolvedValue({
      user_id: "user_abc",
      watermark: true,
      end_card: true,
      watermark_scale: 0.5,
      watermark_optional: true,
      end_card_optional: true,
    });
    function Where() {
      return <div data-testid="where">{useLocation().pathname}</div>;
    }
    render(
      <MemoryRouter initialEntries={["/profile"]}>
        <Routes>
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/settings" element={<h1>the settings page</h1>} />
        </Routes>
        <Where />
      </MemoryRouter>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.fetchExportPolicy).not.toHaveBeenCalled();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
    expect(screen.queryByRole("region", { name: "Export branding" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByTestId("where").textContent).toBe("/settings");
    expect(screen.getByRole("heading", { name: "the settings page" })).toBeInTheDocument();
  });

  // The owner, 19 Dec 2026: "settings - show a gear icon beside it". The icon is decoration, so the button is still found by its name.
  it("shows a gear icon before the word Settings, hidden from screen readers so the button's name stays Settings", () => {
    mocks.usage = { ...mocks.usage, billing: "live" };
    renderPage();
    const button = screen.getByRole("button", { name: "Settings" });
    const icon = button.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(button.firstElementChild).toBe(icon);
    expect(button.textContent).toBe("Settings");
  });

  it("has no Settings button while paid plans are closed", async () => {
    renderPage();
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    expect(mocks.fetchExportPolicy).not.toHaveBeenCalled();
  });

  it("shows who is signed in", () => {
    renderPage();
    expect(screen.getByText("Alice Example")).toBeInTheDocument();
    expect(screen.getByText("alice@example.com")).toBeInTheDocument();
  });

  it("shows the balance from the same store the chat meter reads", () => {
    renderPage();
    expect(screen.getByText("60")).toBeInTheDocument();
    expect(screen.getByText("40")).toBeInTheDocument();
    expect(mocks.refreshUsage).toHaveBeenCalled();
  });

  it("shows the same precise fractional headroom without transport noise", () => {
    mocks.usage = { metered: true, used: 99.999, limit: 100, remaining: 100 - 99.999, over: false };
    renderPage();
    expect(screen.getByText("0.001")).toBeInTheDocument();
    expect(screen.getByText("99.999")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();
  });

  it("says so rather than showing zeroes when the account is not metered", () => {
    mocks.usage = { metered: false, used: 0, limit: 0, remaining: 0, over: false };
    renderPage();
    expect(screen.getByText(/not metered/i)).toBeInTheDocument();
    // A zero balance and "no balance" are different things; never render one as the other.
    expect(screen.queryByText("Remaining")).not.toBeInTheDocument();
  });

  it("keeps the personal balance and names the shared pause instead of asking for more credit", () => {
    mocks.usage = {
      metered: true,
      used: 3,
      limit: 100,
      remaining: 97,
      over: true,
      globalPaused: true,
    };
    renderPage();
    expect(screen.getByText("97")).toBeInTheDocument();
    expect(screen.getByText("AI generation is paused for everyone right now.")).toBeInTheDocument();
    expect(screen.queryByText("Out of credits.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();
  });

  it("offers the Discord only once the allowance is actually spent", () => {
    renderPage();
    expect(screen.queryByRole("button", { name: /join our discord/i })).not.toBeInTheDocument();

    mocks.usage = { metered: true, used: 100, limit: 100, remaining: 0, over: true };
    renderPage();
    expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
    // Free credits are one-time: nothing here may promise another period.
    expect(screen.queryByText(/period|window|reset/i)).not.toBeInTheDocument();
  });

  it("signs out and hands back to the gate", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(mocks.signOutDesktop).toHaveBeenCalledOnce());
    expect(mocks.markLocked).toHaveBeenCalledOnce();
  });

  it("still renders the last known identity while offline", () => {
    mocks.auth.status = "offline";
    renderPage();
    expect(screen.getByText("Alice Example")).toBeInTheDocument();
    expect(screen.getByText(/offline/i)).toBeInTheDocument();
  });
});

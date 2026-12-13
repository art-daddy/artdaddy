import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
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
  it("offers a paid plan's two branding switches, both on, and none to a free account", async () => {
    mocks.usage = { ...mocks.usage, billing: "live" };
    const policy = { user_id: "user_abc", watermark: true, end_card: true };
    mocks.fetchExportPolicy.mockResolvedValue({
      ...policy,
      watermark_scale: 0.5,
      watermark_optional: true,
      end_card_optional: true,
    });
    const paid = renderPage();
    const section = await screen.findByRole("region", { name: "Export branding" });
    expect(mocks.fetchExportPolicy).toHaveBeenCalledWith("user_abc");
    expect(
      within(section)
        .getAllByRole("checkbox")
        .map((box) => [box.closest("label")?.textContent, (box as HTMLInputElement).checked]),
    ).toEqual([
      ["Watermark", true],
      ["End card", true],
    ]);
    paid.unmount();
    mocks.fetchExportPolicy.mockResolvedValue({
      ...policy,
      watermark_scale: 1,
      watermark_optional: false,
      end_card_optional: false,
    });
    renderPage();
    await waitFor(() => expect(mocks.fetchExportPolicy).toHaveBeenCalledTimes(2));
    await act(async () => {
      await mocks.fetchExportPolicy.mock.results[1]?.value;
    });
    expect(screen.queryByRole("region", { name: "Export branding" })).toBeNull();
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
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

// The deep link must NEVER reach the sign-in handler: `completeDeepLinkCallback` drops a pending
// sign-in before it looks at what the link is, so a stray billing link would cancel a sign-in the
// person is in the middle of (and be counted as a failed one). These tests drive the real
// AuthProvider and the real link filter. Whether the billing screen then opens is the server's call
// (src/billing/BillingNavigator.tsx is mounted only while billing is open).
import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleDeepLinkCallback: vi.fn(async () => ({ ok: false }) as { ok: boolean }),
  onOpenUrlCb: null as ((urls: string[]) => void) | null,
  startUrls: null as string[] | null,
  verify: vi.fn(),
}));

vi.mock("../platform", () => ({ platform: { name: "tauri" } }));
vi.mock("../store/auth", async () => {
  const actual = await vi.importActual<typeof import("../store/auth")>("../store/auth");
  const state = () => ({
    verify: mocks.verify,
    markLocked: vi.fn(),
    markOffline: vi.fn(),
    setStoredSession: vi.fn(),
    status: "unlocked",
    hasStoredSession: true,
    profile: null,
  });
  const useAuth = (selector?: (s: ReturnType<typeof state>) => unknown) =>
    selector ? selector(state()) : state();
  useAuth.getState = state;
  return { useAuth, isSignedOutGate: actual.isSignedOutGate, authBypassed: () => false };
});
vi.mock("../api/auth", () => ({
  setClerkTokenProvider: () => () => undefined,
  setSessionRenewer: () => () => undefined,
  onAuthFailure: () => () => undefined,
}));
vi.mock("../api/desktopAuth", () => ({
  getUserId: () => null,
  getUserEmail: () => null,
  refreshDesktopSession: async () => ({ status: "refreshed", hasStoredSession: true }),
  handleDeepLinkCallback: mocks.handleDeepLinkCallback,
  storedSessionKnown: () => true,
  ensureFreshAccessToken: async () => null,
  renewAfterRejection: async () => false,
}));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => mocks.startUrls,
  onOpenUrl: async (cb: (urls: string[]) => void) => {
    mocks.onOpenUrlCb = cb;
    return () => undefined;
  },
}));
vi.mock("../observability/sentry", () => ({ identifyUser: vi.fn() }));
vi.mock("../api/appEvents", () => ({ reportLaunchOnce: vi.fn() }));

import { __resetBillingRequests, getBillingRequest } from "../billing/returnLink";
import AuthProvider from "./AuthProvider";

afterEach(() => {
  __resetBillingRequests();
  mocks.onOpenUrlCb = null;
  mocks.startUrls = null;
  mocks.handleDeepLinkCallback.mockReset().mockResolvedValue({ ok: false });
});

async function mount() {
  const view = render(
    <AuthProvider>
      <span>app</span>
    </AuthProvider>,
  );
  await waitFor(() => expect(mocks.onOpenUrlCb).not.toBeNull());
  return view;
}

describe("a link that arrives while the app is running", () => {
  it("is a billing return: it files a request and does not touch the sign-in handler", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    expect(mocks.handleDeepLinkCallback).not.toHaveBeenCalled();
    expect(getBillingRequest()).toEqual({ version: 1, kind: "return" });
  });

  it("is a sign-in callback: it still reaches the sign-in handler, and files no billing request", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://auth/callback?code=x&state=y"]);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith(
      "artdaddy://auth/callback?code=x&state=y",
    );
    expect(getBillingRequest().version).toBe(0);
  });

  it("is both, in one batch: each goes where it belongs, once", async () => {
    await mount();
    await mocks.onOpenUrlCb!([
      "artdaddy://billing/return?x=1",
      "artdaddy://auth/callback?code=x&state=y",
      "artdaddy://billing/return",
    ]);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith(
      "artdaddy://auth/callback?code=x&state=y",
    );
    expect(getBillingRequest().version).toBe(2);
  });

  it("does not claim a link that only looks like the billing return", async () => {
    await mount();
    for (const url of [
      "artdaddy://billing/return/extra",
      "artdaddy://billing",
      "artdaddy://billing.evil/return",
    ]) {
      await mocks.onOpenUrlCb!([url]);
    }
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(3);
    expect(getBillingRequest().version).toBe(0);
  });

  it("acts on the way back after every payment, though the link is the same each time", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    expect(getBillingRequest()).toEqual({ version: 2, kind: "return" });
    expect(mocks.handleDeepLinkCallback).not.toHaveBeenCalled();
  });

  it("still hands a repeated sign-in link to the sign-in handler only once", async () => {
    await mount();
    const link = "artdaddy://auth/callback?code=x&state=y";
    await mocks.onOpenUrlCb!([link]);
    await mocks.onOpenUrlCb!([link]);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
  });
});

describe("a link that started the app", () => {
  it("is handled the same way (this is the common case on Windows)", async () => {
    mocks.startUrls = ["artdaddy://billing/return"];
    await mount();
    await waitFor(() => expect(getBillingRequest().version).toBe(1));
    expect(mocks.handleDeepLinkCallback).not.toHaveBeenCalled();
  });
});

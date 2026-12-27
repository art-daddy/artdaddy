// The way back from a payment page, `artdaddy://billing/return`, while billing is open for the account on this server:
// it is a nudge to show the billing screen and never reaches the sign-in handler (which drops a sign-in in progress
// before it looks at what the link is, and counts a failed one), and it is acted on after every payment. While billing
// is off (every server today) it is not claimed at all: it goes exactly where it went before billing existed, the
// sign-in handler with its de-duplication, so the app behaves as it always did (src/billing/billingOff.test.tsx
// proves that against the code before billing). These tests drive the real AuthProvider and the real link filter.
import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  return {
    useAuth,
    isSignedOutGate: actual.isSignedOutGate,
    holdSignInCheck: () => () => undefined,
    authBypassed: () => false,
  };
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

import { endBilling, grantBilling } from "../test/billingKit";
import {
  __resetBillingRequests,
  billingRequestVersion,
  takeBillingRequest,
} from "../billing/returnLink";
import AuthProvider from "./AuthProvider";

afterEach(() => {
  __resetBillingRequests();
  endBilling();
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

describe("while billing is open, a link that arrives while the app is running", () => {
  beforeEach(() => {
    grantBilling();
  });

  it("is a billing return: it files a request and does not touch the sign-in handler", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    expect(mocks.handleDeepLinkCallback).not.toHaveBeenCalled();
    expect(takeBillingRequest()).toMatchObject({ version: 1, kind: "return" });
  });

  it("is a sign-in callback: it still reaches the sign-in handler, and files no billing request", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://auth/callback?code=x&state=y"]);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith(
      "artdaddy://auth/callback?code=x&state=y",
    );
    expect(billingRequestVersion()).toBe(0);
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
    expect(billingRequestVersion()).toBe(2);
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
    expect(billingRequestVersion()).toBe(0);
  });

  it("acts on the way back after every payment, though the link is the same each time", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    expect(takeBillingRequest()).toMatchObject({ version: 2, kind: "return" });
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

describe("while billing is off (every server today), the return link goes where it always went", () => {
  it("to the sign-in handler, de-duplicated like any other link, and nothing of billing is kept", async () => {
    await mount();
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    await mocks.onOpenUrlCb!(["artdaddy://billing/return"]);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith("artdaddy://billing/return");
    expect(billingRequestVersion()).toBe(0);
    grantBilling(); // opening billing later does not bring back a link that arrived before
    expect(takeBillingRequest()).toBeNull();
  });

  it("the same for one that started the app before any server had said anything", async () => {
    mocks.startUrls = ["artdaddy://billing/return"];
    await mount();
    await waitFor(() =>
      expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith("artdaddy://billing/return"),
    );
    expect(billingRequestVersion()).toBe(0);
  });
});

describe("a link that started the app while billing was open", () => {
  it("is handled the same way as one that arrives while it runs", async () => {
    grantBilling();
    mocks.startUrls = ["artdaddy://billing/return"];
    await mount();
    await waitFor(() => expect(billingRequestVersion()).toBe(1));
    expect(mocks.handleDeepLinkCallback).not.toHaveBeenCalled();
  });
});

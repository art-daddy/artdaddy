import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopSessionRefresh } from "../api/desktopAuth";
import { SIGN_IN_PROBLEMS } from "../api/signInProblems";
import { useSignInNotice } from "../store/signInNotice";
import type { UpdateInfo } from "../update/updater";

const mocks = vi.hoisted(() => {
  const removeTokenProvider = vi.fn();
  return {
    verify: vi.fn(),
    markLocked: vi.fn(),
    markOffline: vi.fn(),
    removeTokenProvider,
    setClerkTokenProvider: vi.fn((_provide: () => Promise<string | null>) => removeTokenProvider),
    ensureFreshAccessToken: vi.fn(async () => null as string | null),
    bypassed: null as boolean | null,
    setSessionRenewer: vi.fn(() => () => undefined),
    storedSessionKnown: vi.fn(() => null as boolean | null),
    identifyUser: vi.fn(),
    reportLaunchOnce: vi.fn(),
    authStatus: "checking",
    authFailureCb: null as (() => void) | null,
    offAuth: vi.fn(),
    userId: null as string | null,
    userEmail: null as string | null,
    refreshDesktopSession: vi.fn(async (): Promise<DesktopSessionRefresh> => ({
      status: "refreshed",
      hasStoredSession: true,
    })),
    handleDeepLinkCallback: vi.fn(async () => ({ ok: true }) as { ok: boolean }),
    getAccessToken: vi.fn(() => null as string | null),
    getUserId: vi.fn(() => mocks.userId),
    getUserEmail: vi.fn(() => mocks.userEmail),
    setStoredSession: vi.fn(),
    hasStoredSession: false,
    startDesktopSignIn: vi.fn(async () => ({ ok: true }) as { ok: boolean }),
    reportAuthStep: vi.fn(),
    signedInBefore: false,
    onOpenUrlCb: null as ((urls: string[]) => void) | null,
    offOpenUrl: vi.fn(),
    startUrls: null as string[] | null,
    platformName: "tauri" as "tauri" | "web",
    hostOs: "windows" as "windows" | "macos" | "linux",
    checkForUpdate: vi.fn(async () => null as UpdateInfo | null),
  };
});

vi.mock("../platform", () => ({
  get platform() {
    return { name: mocks.platformName };
  },
}));

vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  hostInfo: () => ({ os: mocks.hostOs, arch: "" }),
}));

vi.mock("../store/auth", async () => {
  // The gate predicate comes from the REAL module: a copy here could agree with a broken
  // implementation, which is the drift this shared helper exists to prevent.
  const actual = await vi.importActual<typeof import("../store/auth")>("../store/auth");
  const state = () => ({
    verify: mocks.verify,
    markLocked: mocks.markLocked,
    markOffline: mocks.markOffline,
    setStoredSession: mocks.setStoredSession,
    status: mocks.authStatus,
    hasStoredSession: mocks.hasStoredSession,
    profile: null,
  });
  // The gate reads this as a HOOK (useAuth(selector)), not only via getState().
  const useAuth = (selector?: (s: ReturnType<typeof state>) => unknown) =>
    selector ? selector(state()) : state();
  useAuth.getState = state;
  return {
    useAuth,
    isSignedOutGate: actual.isSignedOutGate,
    holdSignInCheck: () => () => undefined,
    authBypassed: () => mocks.bypassed ?? actual.authBypassed(),
  };
});

vi.mock("../api/auth", () => ({
  setClerkTokenProvider: mocks.setClerkTokenProvider,
  setSessionRenewer: mocks.setSessionRenewer,
  onAuthFailure: (cb: () => void) => {
    mocks.authFailureCb = cb;
    return mocks.offAuth;
  },
}));

vi.mock("../api/desktopAuth", () => ({
  getAccessToken: mocks.getAccessToken,
  getUserId: mocks.getUserId,
  getUserEmail: mocks.getUserEmail,
  refreshDesktopSession: mocks.refreshDesktopSession,
  handleDeepLinkCallback: mocks.handleDeepLinkCallback,
  startDesktopSignIn: mocks.startDesktopSignIn,
  storedSessionKnown: mocks.storedSessionKnown,
  ensureFreshAccessToken: mocks.ensureFreshAccessToken,
}));

vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => mocks.startUrls,
  onOpenUrl: async (cb: (urls: string[]) => void) => {
    mocks.onOpenUrlCb = cb;
    return mocks.offOpenUrl;
  },
}));

vi.mock("../observability/sentry", () => ({ identifyUser: mocks.identifyUser }));
vi.mock("../api/appEvents", () => ({ reportLaunchOnce: mocks.reportLaunchOnce }));
// The update bar asks the native updater; a spy, so these tests make no network call of their own.
vi.mock("../update/updater", () => ({
  checkForUpdate: mocks.checkForUpdate,
  downloadUpdate: vi.fn(),
}));
// The sign-in screen reports that it was shown. A spy here, so these tests make no network call of their own.
vi.mock("../api/authEvents", () => ({
  reportAuthStep: mocks.reportAuthStep,
  hasSignedInBefore: () => mocks.signedInBefore,
}));
// Whether a screen that waits on the person calls them; what the call does is lib/attention.ts's own test.
const attention = vi.hoisted(() => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => attention);

import AuthProvider from "./AuthProvider";
import { __testing as launchClock } from "./waking";

const setLaunchedAt = launchClock.setLaunchedAt;

afterEach(() => {
  vi.useRealTimers();
  mocks.authFailureCb = null;
  mocks.authStatus = "checking";
  mocks.hasStoredSession = false;
  mocks.userId = null;
  mocks.onOpenUrlCb = null;
  mocks.startUrls = null;
  mocks.platformName = "tauri";
  mocks.hostOs = "windows";
  mocks.signedInBefore = false;
  mocks.refreshDesktopSession.mockReset().mockResolvedValue({
    status: "refreshed",
    hasStoredSession: true,
  });
  mocks.handleDeepLinkCallback.mockReset().mockResolvedValue({ ok: true });
  mocks.getAccessToken.mockReset().mockReturnValue(null);
  mocks.storedSessionKnown.mockReset().mockReturnValue(null);
  mocks.ensureFreshAccessToken.mockReset().mockResolvedValue(null);
  mocks.bypassed = null;
  vi.clearAllMocks();
});

// A real build refuses a request whose session could not be renewed; it never sends one with no
// token. The local/e2e bypass is the one place no door may block, so there it sends none.
describe("AuthProvider, the token every request carries", () => {
  const unreachable = Object.assign(new Error("unreachable"), {
    name: "SessionRenewalUnavailableError",
  });
  function provider() {
    mocks.ensureFreshAccessToken.mockRejectedValue(unreachable);
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    const call = mocks.setClerkTokenProvider.mock.calls.at(-1);
    if (!call) throw new Error("no token provider was installed");
    return call[0];
  }

  it("refuses the request when the renewal cannot reach the server", async () => {
    mocks.bypassed = false;
    await expect(provider()()).rejects.toBe(unreachable);
  });

  it("under the local/e2e bypass, sends it with no token instead", async () => {
    mocks.bypassed = true;
    await expect(provider()()).resolves.toBeNull();
  });
});

// UJ-010: at launch the server is often asleep (min replicas 0) and takes up to ~45 s to wake. The
// renewal now waits that out, so the app must not wait on its splash for it: it opens offline at
// the moment it always did, and comes online by itself when the renewal lands.
describe("AuthProvider, while the server wakes", () => {
  function slowRenewal() {
    let land!: (r: DesktopSessionRefresh) => void;
    mocks.refreshDesktopSession.mockImplementation(
      () =>
        new Promise<DesktopSessionRefresh>((resolve) => {
          land = resolve;
        }),
    );
    return (r: DesktopSessionRefresh) => land(r);
  }
  const flush = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

  it("opens offline for a stored session, then unlocks when the renewal lands", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const land = slowRenewal();
    mocks.storedSessionKnown.mockReturnValue(true);
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_000);
    });
    expect(mocks.markOffline, "not before the moment it always opened").not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.setStoredSession).toHaveBeenCalledWith(true);
    expect(mocks.markOffline).toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();

    land({ status: "refreshed", hasStoredSession: true });
    await flush();
    expect(mocks.verify).toHaveBeenCalledOnce();
  });

  it("still locks if the late answer is that the session is gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const land = slowRenewal();
    mocks.storedSessionKnown.mockReturnValue(true);
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    land({ status: "invalid", hasStoredSession: false });
    await flush();
    expect(mocks.markLocked).toHaveBeenCalled();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  // Unknown is not "has a session": opening offline then would show the sign-in screen instead.
  it("keeps waiting while even the keychain has not answered", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    slowRenewal();
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(mocks.markOffline).not.toHaveBeenCalled();
    expect(mocks.markLocked).not.toHaveBeenCalled();
  });
});

describe("AuthProvider", () => {
  it("verifies the token on mount and shows the app once unlocked", async () => {
    mocks.authStatus = "unlocked";
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(mocks.setClerkTokenProvider).toHaveBeenCalledOnce();
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
    expect(screen.getByText("editor")).toBeInTheDocument();
  });

  it("hides the app behind the sign-in screen when locked", () => {
    mocks.authStatus = "locked";
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(screen.queryByText("editor")).not.toBeInTheDocument();
    expect(screen.getByText(/sign in to continue/i)).toBeInTheDocument();
  });

  it("shows a visible startup state rather than a black screen while checking", () => {
    mocks.authStatus = "checking";
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(screen.queryByText("editor")).not.toBeInTheDocument();
    expect(screen.queryByText(/sign in to continue/i)).not.toBeInTheDocument();
    expect(screen.getByText(/starting artdaddy/i)).toBeInTheDocument();
    expect(screen.getByText(/restoring your saved session/i)).toBeInTheDocument();
  });

  it("offers a retry when the OS keychain cannot be read", async () => {
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "unavailable",
      hasStoredSession: null,
    });
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );

    expect(await screen.findByText(/couldn't read your saved session/i)).toBeInTheDocument();
    screen.getByRole("button", { name: "Retry" }).click();
    await waitFor(() => expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(2));
    expect(mocks.markLocked).not.toHaveBeenCalled();
    screen.getByRole("button", { name: /sign in again/i }).click();
    expect(mocks.markLocked).toHaveBeenCalledOnce();
  });

  it("offers recovery controls even when the OS keychain call never settles", async () => {
    vi.useFakeTimers();
    mocks.refreshDesktopSession.mockReturnValue(new Promise<never>(() => undefined));
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeInTheDocument();
  });

  it("keeps the editor usable offline when this device already holds a session", () => {
    // Timeline, preview and export are entirely local. An unreachable server — or an
    // Azure cold start — must not lock someone out of work that never needed the network.
    mocks.authStatus = "offline";
    mocks.hasStoredSession = true;
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(screen.getByText("editor")).toBeInTheDocument();
  });

  it("locks when offline with NO stored session, because it cannot tell who this is", () => {
    mocks.authStatus = "offline";
    mocks.hasStoredSession = false;
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(screen.queryByText("editor")).not.toBeInTheDocument();
    expect(screen.getByText(/can't reach the server/i)).toBeInTheDocument();
  });

  // The top of the sign-in funnel (T-20): the only place someone who installed the app and never signed in
  // can be seen at all.
  describe("reports that the sign-in screen was shown, and why", () => {
    const shown = () => mocks.reportAuthStep.mock.calls.filter(([step]) => step === "screen");

    it("as new when this machine has never had a session", () => {
      mocks.authStatus = "locked";
      mocks.signedInBefore = false;
      render(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      expect(shown()).toEqual([["screen", { reason: "new" }]]);
    });

    it("as returning when it has had one and lost it", () => {
      mocks.authStatus = "locked";
      mocks.signedInBefore = true;
      render(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      expect(shown()).toEqual([["screen", { reason: "returning" }]]);
    });

    it("as offline when the server could not be reached and nothing is saved", () => {
      mocks.authStatus = "offline";
      mocks.hasStoredSession = false;
      mocks.signedInBefore = true;
      render(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      expect(shown()).toEqual([["screen", { reason: "offline" }]]);
    });

    it("once for one screen, however often the provider draws it again", () => {
      mocks.authStatus = "locked";
      const view = render(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      view.rerender(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      expect(shown()).toHaveLength(1);
    });

    // One provider per case: three mounted back to back start three dynamic imports of the mocked deep-link
    // module at once, and the test runner hands two of them the real module (two unhandled rejections that
    // fail the whole run).
    it.each([
      ["the app is open", "unlocked", false],
      ["the session is being restored", "checking", false],
      ["the editor opens offline on a saved session", "offline", true],
    ] as const)("never when %s", (_case, status, stored) => {
      mocks.authStatus = status;
      mocks.hasStoredSession = stored;
      render(
        <AuthProvider>
          <span>editor</span>
        </AuthProvider>,
      );
      expect(shown()).toEqual([]);
    });
  });

  it("identifies the Sentry user once a stored desktop-auth session restores", async () => {
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "refreshed",
      hasStoredSession: true,
    });
    mocks.userId = "user_abc123";
    mocks.userEmail = "tester@example.com";
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    // The email is the point: an id alone cannot be traced back to the person who filed a
    // report, which is what made the first real crash take three days to attribute.
    await waitFor(() =>
      expect(mocks.identifyUser).toHaveBeenLastCalledWith("user_abc123", "tester@example.com"),
    );
  });

  it("identifies with null when nothing is stored (no lingering identity from a prior run)", async () => {
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "missing",
      hasStoredSession: false,
    });
    mocks.userId = null;
    mocks.userEmail = null;
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.identifyUser).toHaveBeenLastCalledWith(null, null));
  });

  it("refreshes before re-verifying when the network returns while NOT unlocked", async () => {
    mocks.authStatus = "offline";
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.refreshDesktopSession).toHaveBeenCalled());
    mocks.verify.mockClear();
    mocks.refreshDesktopSession.mockClear();
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "refreshed",
      hasStoredSession: true,
    });
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(mocks.refreshDesktopSession).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
  });

  it("does NOT refresh or re-verify on 'online' when already unlocked", async () => {
    mocks.authStatus = "unlocked";
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.refreshDesktopSession).toHaveBeenCalled());
    mocks.verify.mockClear();
    mocks.refreshDesktopSession.mockClear();
    window.dispatchEvent(new Event("online"));
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.refreshDesktopSession).not.toHaveBeenCalled();
  });

  it("re-verifies the moment a deep-link callback completes sign-in (no reload needed)", async () => {
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.onOpenUrlCb).not.toBeNull());
    mocks.verify.mockClear();
    mocks.handleDeepLinkCallback.mockResolvedValue({ ok: true });
    await mocks.onOpenUrlCb!(["artdaddy://auth/callback?code=x&state=y"]);
    expect(mocks.verify).toHaveBeenCalledOnce();
    expect(mocks.setStoredSession).toHaveBeenCalledWith(true);
  });

  it("does NOT re-verify when the deep-link callback fails (bad state, expired code, etc.)", async () => {
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.onOpenUrlCb).not.toBeNull());
    mocks.verify.mockClear();
    mocks.handleDeepLinkCallback.mockResolvedValue({ ok: false });
    await mocks.onOpenUrlCb!(["artdaddy://auth/callback?code=bad&state=y"]);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("skips the desktop-auth restore/deep-link plumbing entirely off the desktop shell", async () => {
    mocks.platformName = "web";
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
    expect(mocks.refreshDesktopSession).not.toHaveBeenCalled();
  });

  it("locks the AI on a live auth failure ONLY once a silent refresh also fails, and removes every listener on unmount", async () => {
    const { unmount } = render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.verify).toHaveBeenCalled()); // let the boot-time restore settle first
    mocks.refreshDesktopSession.mockClear();
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "invalid",
      hasStoredSession: false,
    });
    mocks.markLocked.mockClear();
    mocks.authFailureCb?.();
    await waitFor(() => expect(mocks.markLocked).toHaveBeenCalledOnce());
    expect(mocks.refreshDesktopSession).toHaveBeenCalledOnce();
    unmount();
    expect(mocks.offAuth).toHaveBeenCalledOnce();
    expect(mocks.removeTokenProvider).toHaveBeenCalledOnce();
    mocks.verify.mockClear();
    window.dispatchEvent(new Event("online")); // the online listener was removed -> no re-verify
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("silently refreshes instead of locking when a live 401 hits but the 60-day refresh token is still good", async () => {
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.verify).toHaveBeenCalled()); // let the boot-time restore settle first
    mocks.verify.mockClear();
    mocks.markLocked.mockClear();
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "refreshed",
      hasStoredSession: true,
    });
    mocks.authFailureCb?.();
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledOnce());
    expect(mocks.markLocked).not.toHaveBeenCalled();
  });

  it("keeps local editing open when refresh infrastructure fails transiently", async () => {
    mocks.authStatus = "unlocked";
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.verify).toHaveBeenCalled());
    mocks.markLocked.mockClear();
    mocks.markOffline.mockClear();
    mocks.refreshDesktopSession.mockClear();
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "unavailable",
      hasStoredSession: true,
    });

    mocks.authFailureCb?.();

    await waitFor(() => expect(mocks.markOffline).toHaveBeenCalledOnce());
    expect(mocks.markLocked).not.toHaveBeenCalled();
    expect(screen.getByText("editor")).toBeInTheDocument();
  });

  it("ignores a refresh result superseded by a newer sign-in or explicit sign-out", async () => {
    mocks.authStatus = "unlocked";
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await waitFor(() => expect(mocks.verify).toHaveBeenCalled());
    mocks.markLocked.mockClear();
    mocks.markOffline.mockClear();
    mocks.setStoredSession.mockClear();
    mocks.refreshDesktopSession.mockClear();
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "superseded",
      hasStoredSession: null,
    });

    mocks.authFailureCb?.();

    await waitFor(() => expect(mocks.refreshDesktopSession).toHaveBeenCalledOnce());
    expect(mocks.markLocked).not.toHaveBeenCalled();
    expect(mocks.markOffline).not.toHaveBeenCalled();
    expect(mocks.setStoredSession).not.toHaveBeenCalled();
  });

  it("locks immediately off the desktop shell, without attempting a refresh that has nowhere to read a token from", () => {
    mocks.platformName = "web";
    render(
      <AuthProvider>
        <span>x</span>
      </AuthProvider>,
    );
    mocks.authFailureCb?.();
    expect(mocks.markLocked).toHaveBeenCalledOnce();
    expect(mocks.refreshDesktopSession).not.toHaveBeenCalled();
  });
});

// After an update macOS keeps the saved-session read behind a permission dialog. The restore stops
// waiting after a few seconds, but the dialog is still open: whoever answers it must land in the app
// without finding a button, and must never be asked twice for the same thing.
describe("AuthProvider, a keychain waiting for a person", () => {
  const unanswered: DesktopSessionRefresh = { status: "unavailable", hasStoredSession: null };
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const clock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  it("asks again by itself and finishes the restore once the person has answered, with no click", async () => {
    clock();
    mocks.refreshDesktopSession
      .mockResolvedValueOnce(unanswered)
      .mockResolvedValueOnce(unanswered)
      .mockResolvedValue({ status: "refreshed", hasStoredSession: true });
    mount();
    await pass(0);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(mocks.verify).not.toHaveBeenCalled();

    await pass(3_000);
    await pass(3_000);

    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(3);
    expect(mocks.verify).toHaveBeenCalledOnce();
    expect(mocks.markLocked).not.toHaveBeenCalled();
  });

  it("stops asking once the restore has succeeded", async () => {
    clock();
    mocks.refreshDesktopSession
      .mockResolvedValueOnce(unanswered)
      .mockResolvedValue({ status: "refreshed", hasStoredSession: true });
    mount();
    await pass(0);
    await pass(3_000);
    expect(mocks.verify).toHaveBeenCalledOnce();

    await pass(60_000);
    window.dispatchEvent(new Event("focus"));

    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(2);
  });

  it("asks again the moment the window regains focus, without waiting for the timer", async () => {
    clock();
    mocks.refreshDesktopSession.mockResolvedValue(unanswered);
    mount();
    await pass(0);
    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(2);
  });

  it("keeps the explanation and both buttons on screen while an automatic retry is waiting", async () => {
    clock();
    mocks.refreshDesktopSession
      .mockResolvedValueOnce(unanswered)
      .mockReturnValue(new Promise<never>(() => undefined));
    mount();
    await pass(0);
    await pass(3_000);

    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(screen.queryByText(/restoring your saved session/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeInTheDocument();
  });

  it("still shows the plain restoring message when the person presses Retry themselves", async () => {
    clock();
    mocks.refreshDesktopSession
      .mockResolvedValueOnce(unanswered)
      .mockReturnValue(new Promise<never>(() => undefined));
    mount();
    await pass(0);
    await pass(3_000); // an automatic retry has already run
    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(2);

    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click();
    });

    expect(screen.getByText(/restoring your saved session/i)).toBeInTheDocument();
  });

  it("stops asking once the person chooses Sign in again", async () => {
    clock();
    mocks.refreshDesktopSession.mockResolvedValue(unanswered);
    const view = mount();
    await pass(0);
    await act(async () => {
      screen.getByRole("button", { name: /sign in again/i }).click();
    });
    expect(mocks.markLocked).toHaveBeenCalledOnce();
    mocks.authStatus = "locked"; // what the real store does when markLocked runs
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    mocks.refreshDesktopSession.mockClear();

    await pass(30_000);
    window.dispatchEvent(new Event("focus"));

    expect(mocks.refreshDesktopSession).not.toHaveBeenCalled();
  });

  it("stops asking when the screen goes away", async () => {
    clock();
    mocks.refreshDesktopSession.mockResolvedValue(unanswered);
    const view = mount();
    await pass(0);
    view.unmount();
    mocks.refreshDesktopSession.mockClear();

    await pass(30_000);
    window.dispatchEvent(new Event("focus"));

    expect(mocks.refreshDesktopSession).not.toHaveBeenCalled();
  });

  it("does not ask again after the person said no: nothing saved reads as signed out", async () => {
    clock();
    mocks.refreshDesktopSession.mockResolvedValue({ status: "missing", hasStoredSession: false });
    mount();
    await pass(0);
    expect(mocks.markLocked).toHaveBeenCalledOnce();

    await pass(30_000);
    window.dispatchEvent(new Event("focus"));

    expect(mocks.refreshDesktopSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["macos", true],
    ["windows", false],
    ["linux", false],
  ] as const)("on %s, tells the person what to click: %s", async (os, told) => {
    clock();
    mocks.hostOs = os;
    mocks.refreshDesktopSession.mockResolvedValue(unanswered);
    mount();
    await pass(0);

    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    if (told) expect(screen.getByText(/click Always Allow/i)).toBeInTheDocument();
    else expect(screen.queryByText(/Always Allow/i)).not.toBeInTheDocument();
  });
});

// The browser step finished and the app could not complete sign-in. The failure was thrown away, so the screen
// stayed as it was and the person had nothing to do. Now it is said in plain words, once, where they are looking.
describe("AuthProvider, a sign-in callback that did not finish", () => {
  const LINK = "artdaddy://auth/callback?code=one-time-code&state=the-state";
  const failure = (reason: string, message = "developer message (status 401)") =>
    ({ ok: false, message, reason }) as unknown as { ok: boolean };
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
  /** Deliver a callback the way the operating system does. Each delivery is its own link (a repeat of one link is
   *  dropped, see "a link that arrives more than once"). */
  let delivered = 0;
  const deliver = async (outcome: { ok: boolean }) => {
    await waitFor(() => expect(mocks.onOpenUrlCb).not.toBeNull());
    mocks.handleDeepLinkCallback.mockResolvedValue(outcome);
    await act(async () => {
      await mocks.onOpenUrlCb!([`${LINK}&n=${++delivered}`]);
    });
  };

  afterEach(() => {
    useSignInNotice.getState().clear();
  });

  it("says so on the sign-in screen, in plain words", async () => {
    mocks.authStatus = "locked";
    mount();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await deliver(failure("state_mismatch"));
    expect(screen.getByRole("status")).toHaveTextContent(SIGN_IN_PROBLEMS.state_mismatch!);
  });

  it("says something different for each thing that can go wrong", async () => {
    mocks.authStatus = "locked";
    mount();
    await deliver(failure("exchange_network"));
    expect(screen.getByRole("status")).toHaveTextContent(/couldn't reach the server/);
    await deliver(failure("exchange_rejected"));
    expect(screen.getByRole("status")).toHaveTextContent(/expired or was already used/);
  });

  it("never shows the developer's message, an address or a status number", async () => {
    mocks.authStatus = "locked";
    mount();
    await deliver(
      failure(
        "exchange_rejected",
        "the server rejected the sign-in code (401) at https://api.example.com",
      ),
    );
    expect(document.body.textContent).not.toMatch(
      /401|rejected the sign-in code|api\.example|https?:/,
    );
  });

  it.each(["unrecognized", "cancelled"])("says nothing for %s", async (reason) => {
    mocks.authStatus = "locked";
    mount();
    await deliver(failure(reason));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says nothing when the failure came with no reason, and leaves an earlier sentence alone", async () => {
    mocks.authStatus = "locked";
    mount();
    await deliver({ ok: false });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await deliver(failure("exchange_server"));
    await deliver({ ok: false });
    await deliver(failure("cancelled"));
    expect(screen.getByRole("status")).toHaveTextContent(SIGN_IN_PROBLEMS.exchange_server!);
  });

  it("is replaced when the person presses the button to try again", async () => {
    mocks.authStatus = "locked";
    mount();
    await deliver(failure("state_mismatch"));
    expect(screen.getByRole("status")).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: /log in or sign up/i }).click();
    });
    expect(mocks.startDesktopSignIn).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("is forgotten when a sign-in then succeeds", async () => {
    mocks.authStatus = "locked";
    mount();
    await deliver(failure("state_mismatch"));
    expect(useSignInNotice.getState().text).not.toBeNull();
    await deliver({ ok: true });
    expect(useSignInNotice.getState().text).toBeNull();
  });

  it("is not shown once it is about an attempt the person left long ago", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
    mocks.authStatus = "locked";
    const view = mount();
    await deliver(failure("exchange_rejected"));
    expect(screen.getByRole("status")).toBeInTheDocument();
    vi.setSystemTime(new Date("2026-11-02T10:10:01Z"));
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    // Drawn again by something else (the screen's own state changes), the stale sentence is not shown.
    await act(async () => {
      useSignInNotice.setState({ at: useSignInNotice.getState().at });
    });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("is kept when the callback that failed is the one that started the app, before the session was restored", async () => {
    // On Windows the link launches the app, so the callback arrives while the saved session is still being
    // looked for. The screen appears a moment later and must still say it.
    mocks.authStatus = "checking";
    const view = mount();
    await deliver(failure("exchange_network"));
    mocks.authStatus = "locked";
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(SIGN_IN_PROBLEMS.exchange_network!);
  });

  it("is not kept when the app already has a session, where there is no sign-in screen for it to belong to", async () => {
    mocks.authStatus = "unlocked";
    mount();
    await deliver(failure("no_attempt"));
    expect(useSignInNotice.getState().text).toBeNull();
    expect(screen.getByText("editor")).toBeInTheDocument();
  });

  it("is forgotten the moment the session is restored, however it came about", async () => {
    mocks.authStatus = "checking";
    const view = mount();
    await deliver(failure("exchange_network"));
    expect(useSignInNotice.getState().text).not.toBeNull();
    mocks.authStatus = "unlocked";
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(useSignInNotice.getState().text).toBeNull();
  });
});

// On Windows and Linux the link arrives at a RUNNING app as a second launch, and the same link is then delivered
// more than once: the single-instance plugin forwards it, so does the shell's own callback (observed live: two
// events a millisecond apart for one link), and the plugin hands the last link again to anything that asks for
// the current ones. The link's code is single-use, so the second try can only fail: it was counted as a failed
// sign-in and said on the screen right beside the one that worked.
describe("AuthProvider, a link that arrives more than once", () => {
  const LINK = "artdaddy://auth/callback?code=once-only&state=the-state";
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
  const ready = () => waitFor(() => expect(mocks.onOpenUrlCb).not.toBeNull());

  afterEach(() => {
    useSignInNotice.getState().clear();
  });

  it("is handled once however many times it is delivered, even at the same moment", async () => {
    mocks.authStatus = "locked";
    mount();
    await ready();
    await act(async () => {
      mocks.onOpenUrlCb!([LINK]);
      mocks.onOpenUrlCb!([LINK]);
      mocks.onOpenUrlCb!([LINK, LINK]);
    });
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledWith(LINK);
  });

  it("never reports its own repeat as a failed sign-in beside the one that worked", async () => {
    mocks.authStatus = "locked";
    // What the real handler does: the first delivery has the attempt and works, the repeat finds none.
    mocks.handleDeepLinkCallback
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: false, reason: "no_attempt" } as unknown as { ok: boolean });
    mount();
    await ready();
    // (the restore on mount calls these too: count only what the delivery adds)
    const [stored, verified] = [
      mocks.setStoredSession.mock.calls.length,
      mocks.verify.mock.calls.length,
    ];
    await act(async () => {
      mocks.onOpenUrlCb!([LINK]);
      mocks.onOpenUrlCb!([LINK]);
    });
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
    expect(mocks.setStoredSession.mock.calls.length - stored).toBe(1);
    expect(mocks.verify.mock.calls.length - verified).toBe(1);
    expect(useSignInNotice.getState().text).toBeNull();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("is not tried again when it started the app and is then delivered to the listener too", async () => {
    mocks.authStatus = "checking";
    mocks.startUrls = [LINK];
    mount();
    await ready();
    await act(async () => {
      mocks.onOpenUrlCb!([LINK]); // the plugin replays the current link to a new listener
    });
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
  });

  it("does not count a repeat of a link that failed a second time", async () => {
    mocks.authStatus = "locked";
    mocks.handleDeepLinkCallback.mockResolvedValue({
      ok: false,
      reason: "state_mismatch",
    } as unknown as { ok: boolean });
    mount();
    await ready();
    await act(async () => {
      mocks.onOpenUrlCb!([LINK]);
      mocks.onOpenUrlCb!([LINK]);
    });
    expect(mocks.handleDeepLinkCallback).toHaveBeenCalledTimes(1);
  });

  // The other direction: a person who presses the button again gets a NEW link (a new state and code), and it
  // must still be handled. Dropping everything after the first would break sign-in on a retry.
  it("handles a different link, in order, every time", async () => {
    mocks.authStatus = "locked";
    mount();
    await ready();
    const links = [1, 2, 3].map((n) => `${LINK}&try=${n}`);
    await act(async () => {
      for (const link of links) mocks.onOpenUrlCb!([link]);
    });
    expect(
      (mocks.handleDeepLinkCallback.mock.calls as unknown as [string][]).map(([url]) => url),
    ).toEqual(links);
  });
});

// UJ-001 family: an old build whose sign-in is what is broken could never be offered the update that fixes it, because the
// update bar was part of the signed-in app only.
describe("AuthProvider, an update offered before anyone is signed in", () => {
  const AVAILABLE: UpdateInfo = {
    version: "9.9.9",
    current_version: "0.0.1",
    notes: "",
    date: "",
  };
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );

  it("is offered on the sign-in screen, which is still there to be used", async () => {
    mocks.authStatus = "locked";
    mocks.checkForUpdate.mockResolvedValue(AVAILABLE);
    mount();
    expect(await screen.findByText(/version 9\.9\.9 is available/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /restart & update/i })).toBeInTheDocument();
    expect(screen.getByText(/sign in to continue/i)).toBeInTheDocument();
    expect(screen.queryByText("editor")).not.toBeInTheDocument();
  });

  it("is offered when this device is offline with no saved session, the sign-in screen's other form", async () => {
    mocks.authStatus = "offline";
    mocks.hasStoredSession = false;
    mocks.checkForUpdate.mockResolvedValue(AVAILABLE);
    mount();
    expect(await screen.findByText(/version 9\.9\.9 is available/i)).toBeInTheDocument();
  });

  it("is offered when the saved session cannot be read, beside the Retry that may not work", async () => {
    mocks.refreshDesktopSession.mockResolvedValue({
      status: "unavailable",
      hasStoredSession: null,
    });
    mocks.checkForUpdate.mockResolvedValue(AVAILABLE);
    mount();
    expect(await screen.findByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(await screen.findByText(/version 9\.9\.9 is available/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("is not asked about while the saved session is still being restored, so a normal start never flashes it", () => {
    mocks.authStatus = "checking";
    mocks.checkForUpdate.mockResolvedValue(AVAILABLE);
    mount();
    expect(screen.getByText(/restoring your saved session/i)).toBeInTheDocument();
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
    expect(screen.queryByText(/is available/i)).not.toBeInTheDocument();
  });

  it("leaves the signed-in app's own update bar alone: nothing here, nothing doubled", () => {
    mocks.authStatus = "unlocked";
    mocks.checkForUpdate.mockResolvedValue(AVAILABLE);
    mount();
    expect(screen.getByText("editor")).toBeInTheDocument();
    expect(mocks.checkForUpdate).not.toHaveBeenCalled();
  });

  it("says nothing when there is no update, or the check could not be made (which answers null, never throws)", async () => {
    mocks.authStatus = "locked";
    mocks.checkForUpdate.mockResolvedValue(null);
    mount();
    await waitFor(() => expect(mocks.checkForUpdate).toHaveBeenCalledOnce());
    expect(screen.getByText(/sign in to continue/i)).toBeInTheDocument();
    expect(screen.queryByText(/is available/i)).not.toBeInTheDocument();
  });
});

// UJ-082. The keychain answered and a session is stored, so what the launch screen waits on is a server that is slow to start (up to 30 s after a quiet spell).
// It used to say nothing about that and, from 10 s in, said the saved session could not be read and offered "Sign in again".
describe("AuthProvider, a server that is slow to start", () => {
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const waking = () => screen.queryByText(/waking the server/i);

  beforeEach(() => {
    vi.useFakeTimers();
    setLaunchedAt(Date.now());
    mocks.storedSessionKnown.mockReturnValue(true); // the keychain has answered: a session is stored
    mocks.refreshDesktopSession.mockReturnValue(new Promise<never>(() => undefined)); // the server has not
  });

  it("says the server is waking from 3 s on, with the launch clock and the reason, and says nothing before", async () => {
    mount();
    await pass(2_900);
    expect(waking()).not.toBeInTheDocument();
    await pass(200);
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
    expect(screen.getByText("0:03")).toBeInTheDocument();
    expect(screen.getByText(/nothing is wrong/i)).toBeInTheDocument();
    expect(screen.getByText(/restoring your saved session/i)).toBeInTheDocument();
  });

  it("never says the saved session could not be read, nor offers to sign in again, while the server is the slow part", async () => {
    mount();
    await pass(10_500);
    expect(screen.queryByText(/couldn't read your saved session/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sign in again/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
    expect(screen.getByText("0:10")).toBeInTheDocument();
  });

  it("is gone the moment the screen leaves, and a warm start never shows it at all", async () => {
    const view = mount();
    await pass(200); // a warm server answered
    mocks.authStatus = "unlocked";
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await pass(10_000);
    expect(waking()).not.toBeInTheDocument();
    expect(screen.getByText("editor")).toBeInTheDocument();

    // The other order: the line was up, then the answer landed.
    mocks.authStatus = "checking";
    setLaunchedAt(Date.now() - 20_000);
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    await pass(1_000);
    expect(waking()).toBeInTheDocument();
    mocks.authStatus = "unlocked";
    view.rerender(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
    expect(waking()).not.toBeInTheDocument();
  });

  it("keeps the keychain's own explanation, buttons and all, when the keychain has NOT answered, and then claims nothing about the server", async () => {
    mocks.storedSessionKnown.mockReturnValue(null);
    mount();
    await pass(10_500);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeInTheDocument();
    expect(waking()).not.toBeInTheDocument();
  });

  it("claims nothing about the server in the first seconds while the keychain has not answered, which is the macOS dialog's window", async () => {
    mocks.storedSessionKnown.mockReturnValue(null);
    mount();
    await pass(5_000);
    expect(waking()).not.toBeInTheDocument();
    expect(screen.getByText(/restoring your saved session/i)).toBeInTheDocument();
  });

  it("goes back to the plain restoring screen, with the line, once a late keychain answer lets the renewal go out", async () => {
    // The keychain timed out first (the macOS dialog was open), so the screen explained that.
    mocks.storedSessionKnown.mockReturnValue(null);
    mocks.refreshDesktopSession
      .mockResolvedValueOnce({ status: "unavailable", hasStoredSession: null })
      .mockReturnValue(new Promise<never>(() => undefined));
    mount();
    await pass(0);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    // The person answered it: the retry (by itself, 3 s later) finds the session, and the renewal is out to a server that is slow.
    mocks.storedSessionKnown.mockReturnValue(true);
    await pass(4_000);
    expect(screen.queryByText(/couldn't read your saved session/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /sign in again/i })).not.toBeInTheDocument();
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
  });

  it("keeps the controls when no attempt is left to wait on, even though the keychain once answered (a restore overtaken twice)", async () => {
    mocks.refreshDesktopSession.mockResolvedValue({ status: "superseded", hasStoredSession: null });
    mount();
    await pass(4_000);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeInTheDocument();
    expect(waking()).not.toBeInTheDocument();
  });

  it("brings the controls back after 45 s of waiting whatever the cause, so nothing can hold the screen for good, and Retry starts a new wait", async () => {
    mount();
    await pass(44_000);
    expect(screen.queryByRole("button", { name: /sign in again/i })).not.toBeInTheDocument();
    await pass(1_500);
    expect(screen.getByText(/couldn't read your saved session/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /sign in again/i })).toBeInTheDocument();

    await act(async () => {
      screen.getByRole("button", { name: "Retry" }).click();
    });
    await pass(1_000);
    expect(screen.queryByRole("button", { name: /sign in again/i })).not.toBeInTheDocument();
    expect(screen.getByRole("status").textContent).toBe("Waking the server…");
  });
});

// art-daddy/backlog#333: a screen nothing in the app can get past until the person acts calls them to it, as an approval
// does, for it can come up while they are in another window (a slow launch they turned away from, a session that ended).
describe("AuthProvider, calling the person to a screen that waits on them", () => {
  const mount = () =>
    render(
      <AuthProvider>
        <span>editor</span>
      </AuthProvider>,
    );
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("calls them once the launch screen offers Retry and Sign in again, and not while it is only restoring", async () => {
    vi.useFakeTimers();
    setLaunchedAt(Date.now());
    mocks.storedSessionKnown.mockReturnValue(true);
    mocks.refreshDesktopSession.mockReturnValue(new Promise<never>(() => undefined));
    mount();
    await pass(44_000);
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(attention.askForAttention).not.toHaveBeenCalled();
    await pass(1_500);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(attention.askForAttention).toHaveBeenCalledTimes(1);
  });

  it("calls them to the sign-in screen", () => {
    mocks.authStatus = "locked";
    mount();
    expect(screen.getByText(/sign in to continue/i)).toBeInTheDocument();
    expect(attention.askForAttention).toHaveBeenCalledTimes(1);
  });
});

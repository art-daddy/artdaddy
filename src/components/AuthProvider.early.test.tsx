// A process that opened the editor before its saved sign-in was confirmed (art-daddy/backlog#224) keeps that editor for
// its whole life: the check settling does not build it again, a sign-in screen that has to come back takes its place
// while it waits underneath, hidden and as it was, and nothing the person does reaches it meanwhile.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchProfile, verifyAccess } from "../api/auth";
import { apiBase } from "../api/config";
import type { DesktopSessionRefresh } from "../api/desktopAuth";
import { SessionRenewalUnavailableError } from "../api/http";
import { identityChanged, identityEpoch } from "../api/identity";
import {
  __testing as gate,
  holdUntilVerified,
  sessionConfirmed,
  whenSessionVerified,
} from "../api/sessionGate";
import { readSignInHint } from "../api/signInHint";
import { useAuth, whenAccountKnown } from "../store/auth";

const mocks = vi.hoisted(() => ({
  userId: null as string | null,
  openedFor: "user_a" as string | null,
  storedSessionKnown: vi.fn(() => null as boolean | null),
  startDesktopSignIn: vi.fn(async () => ({ ok: true })),
  refresh: vi.fn((): Promise<DesktopSessionRefresh> => new Promise(() => undefined)),
  /** What the app does with a link that reaches it while it runs, and whom that link signs in. */
  link: null as ((urls: string[]) => void) | null,
  signsIn: () => {},
}));

vi.mock("../platform", () => ({ platform: { name: "tauri" } }));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  hostInfo: () => ({ os: "windows", arch: "" }),
}));
vi.mock("../api/auth", () => ({
  setClerkTokenProvider: () => () => undefined,
  setSessionRenewer: () => () => undefined,
  onAuthFailure: () => () => undefined,
  verifyAccess: vi.fn(async () => true),
  fetchProfile: vi.fn(async () => null),
}));
// The renewal is out for the whole of each test, and what it came to is set on the store by the test, unless the test
// says what the renewal answers (mocks.refresh).
vi.mock("../api/desktopAuth", () => ({
  refreshDesktopSession: () => mocks.refresh(),
  getUserId: () => mocks.userId,
  getUserEmail: () => null,
  storedSessionKnown: mocks.storedSessionKnown,
  ensureFreshAccessToken: async () => null,
  renewAfterRejection: async () => false,
  handleDeepLinkCallback: async () => {
    mocks.signsIn();
    return { ok: true };
  },
  startDesktopSignIn: mocks.startDesktopSignIn,
}));
vi.mock("../api/earlyStart", () => ({ earlyAccount: () => mocks.openedFor }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => null,
  onOpenUrl: async (heard: (urls: string[]) => void) => {
    mocks.link = heard;
    return () => undefined;
  },
}));
vi.mock("../observability/sentry", () => ({ identifyUser: vi.fn() }));
vi.mock("../api/appEvents", () => ({ reportLaunchOnce: vi.fn() }));
vi.mock("../update/updater", () => ({
  checkForUpdate: vi.fn(async () => null),
  downloadUpdate: vi.fn(),
}));
vi.mock("../api/authEvents", () => ({ reportAuthStep: vi.fn(), hasSignedInBefore: () => true }));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));

import AuthProvider from "./AuthProvider";
import KeptUnderSignIn from "./KeptUnderSignIn";

const heard = { editorKey: vi.fn(), editorClick: vi.fn(), shortcut: vi.fn(), answer: vi.fn() };
let mounts = 0;

/** Stands in for the editor: what was typed in it is its own state, lost only if it is built again. */
function Editor() {
  const [title, setTitle] = useState("");
  useEffect(() => {
    mounts += 1;
  }, []);
  return (
    <div>
      <input
        aria-label="Title"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={heard.editorKey}
      />
      <button type="button" onClick={heard.editorClick}>
        Split
      </button>
    </div>
  );
}

/** The app as App.tsx builds it: the editor kept under the sign-in screen, an export's question outside it. */
function app() {
  return render(
    <AuthProvider>
      <KeptUnderSignIn>
        <Editor />
      </KeptUnderSignIn>
      <div data-export-question>
        <button type="button" onClick={heard.answer}>
          Keep exporting
        </button>
      </div>
    </AuthProvider>,
  );
}

const confirmed = (account: string) =>
  act(() => {
    mocks.userId = account;
    useAuth.setState({ status: "unlocked", hasStoredSession: true });
  });
const refused = () => act(() => useAuth.getState().markLocked());
const title = () => screen.getByLabelText<HTMLInputElement>("Title");

beforeEach(() => {
  localStorage.clear();
  mounts = 0;
  mocks.userId = null;
  mocks.openedFor = "user_a";
  mocks.storedSessionKnown.mockReturnValue(null);
  mocks.refresh.mockReset();
  window.addEventListener("keydown", heard.shortcut);
  useAuth.setState({
    status: "checking",
    early: true,
    account: null,
    profile: null,
    profileFor: null,
    hasStoredSession: false,
    checksPending: 0,
  });
});
afterEach(() => {
  window.removeEventListener("keydown", heard.shortcut);
  gate.reset();
  vi.useRealTimers();
  vi.clearAllMocks();
  mocks.signsIn = () => {};
  useAuth.setState({ early: false });
});

describe("AuthProvider, an editor opened before the sign-in was confirmed", () => {
  it("opens the editor at once and keeps it as it is when the sign-in is confirmed behind it", async () => {
    app();
    expect(screen.queryByText("Starting ArtDaddy…")).toBeNull();
    fireEvent.change(title(), { target: { value: "My cut" } });
    await confirmed("user_a");
    expect(title()).toBeVisible();
    expect(title().value).toBe("My cut");
    expect(mounts).toBe(1);
  });

  it("puts the sign-in screen in its place when the session is refused, and gives it back as it was", async () => {
    app();
    fireEvent.change(title(), { target: { value: "My cut" } });
    await refused();
    expect(screen.getByRole("button", { name: "Log in or sign up" })).toBeVisible();
    expect(screen.getByLabelText("Title", { selector: "input" })).not.toBeVisible();
    expect(screen.getByRole("button", { name: "Keep exporting" })).toBeVisible();
    await confirmed("user_a");
    expect(screen.queryByRole("button", { name: "Log in or sign up" })).toBeNull();
    expect(title()).toBeVisible();
    expect(title().value).toBe("My cut");
    expect(mounts).toBe(1);
  });

  it("lets nothing reach the hidden editor while the sign-in screen and the questions over it still answer", async () => {
    app();
    await refused();
    expect(
      screen.getByRole("button", { name: "Log in or sign up" }).closest("[data-sign-in-gate]"),
    ).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(title(), { key: "a" });
    fireEvent.keyDown(document.body, { key: " " });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: " " });
    fireEvent.click(screen.getByRole("button", { name: "Split", hidden: true }));
    expect(heard.editorKey).not.toHaveBeenCalled();
    expect(heard.shortcut).not.toHaveBeenCalled();
    expect(heard.editorClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep exporting" }));
    expect(heard.answer).toHaveBeenCalledOnce();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Log in or sign up" }));
    });
    expect(mocks.startDesktopSignIn).toHaveBeenCalledOnce();

    await confirmed("user_a");
    fireEvent.keyDown(title(), { key: "a" });
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(heard.editorKey).toHaveBeenCalledOnce();
    expect(heard.shortcut).toHaveBeenCalledOnce();
    expect(heard.editorClick).toHaveBeenCalledOnce();
  });

  it("builds the editor afresh for another account, so nothing of the first one stays", async () => {
    app();
    fireEvent.change(title(), { target: { value: "My cut" } });
    await refused();
    await confirmed("user_b");
    expect(title()).toBeVisible();
    expect(title().value).toBe("");
    expect(mounts).toBe(2);
  });

  it("says over the editor when the saved session cannot be read, with Retry and Sign in again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    app();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "ArtDaddy couldn't read your saved session. Editing works; AI starts once it is read.",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(title()).toBeVisible();
    expect(screen.queryByText("Starting ArtDaddy…")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    });
    expect(screen.getByRole("button", { name: "Log in or sign up" })).toBeVisible();
    expect(screen.getByLabelText("Title", { selector: "input" })).not.toBeVisible();
  });

  it("keeps the editor through a sleep during the check, and sends nothing until the network is back and confirms it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mocks.storedSessionKnown.mockReturnValue(true);
    let wake!: (result: DesktopSessionRefresh) => void;
    const asleep = new Promise<DesktopSessionRefresh>((resolve) => (wake = resolve));
    mocks.refresh
      .mockImplementationOnce(() => asleep)
      .mockImplementationOnce(async () => ({ status: "refreshed", hasStoredSession: true }));
    holdUntilVerified();
    app();
    fireEvent.change(title(), { target: { value: "My cut" } });
    const askedBefore = expect(whenSessionVerified()).rejects.toBeInstanceOf(
      SessionRenewalUnavailableError,
    );

    // The PC sleeps an hour with the renewal out. On waking, every bound that came due fires in its order, and then the
    // renewal gives up on a network that is not back yet.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      wake({ status: "unavailable", hasStoredSession: true });
      await vi.advanceTimersByTimeAsync(0);
    });
    await askedBefore;
    expect(useAuth.getState().status).toBe("offline");
    expect(screen.queryByRole("button", { name: "Log in or sign up" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(title()).toBeVisible();
    expect(title().value).toBe("My cut");
    expect(vi.mocked(verifyAccess)).not.toHaveBeenCalled();

    // A server that could not be reached confirmed nothing: what is asked now has it asked again, and fails with it.
    vi.mocked(verifyAccess).mockRejectedValueOnce(new SessionRenewalUnavailableError());
    await act(async () => {
      await expect(whenSessionVerified()).rejects.toBeInstanceOf(SessionRenewalUnavailableError);
    });
    expect(useAuth.getState().status).toBe("offline");

    // The network is back and the session is renewed at once; the server takes 5 s over the check of it.
    let answer!: (ok: boolean) => void;
    vi.mocked(verifyAccess).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mocks.userId = "user_a";
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    });
    let askedAfter: "waiting" | "sent" | "failed" = "waiting";
    void whenSessionVerified().then(
      () => (askedAfter = "sent"),
      () => (askedAfter = "failed"),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(askedAfter).toBe("waiting");
    await act(async () => {
      answer(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(askedAfter).toBe("sent");
    expect(useAuth.getState().status).toBe("unlocked");
    expect(title()).toBeVisible();
    expect(title().value).toBe("My cut");
    expect(mounts).toBe(1);
  });
});

// Whose editor this is follows the server's check, not /me, which only puts a name to them and can fail.
describe("AuthProvider, a sign-in link of another account over an open editor", () => {
  /** The next check says yes to whoever's session is held by then, as the app's own does (src/api/auth.ts). */
  const nextCheckConfirms = () =>
    vi.mocked(verifyAccess).mockImplementationOnce(async () => {
      sessionConfirmed({ server: apiBase(), epoch: identityEpoch(), account: mocks.userId });
      return true;
    });

  it.each([
    ["an editor that opened early", true],
    ["a start that waited", false],
  ])("gives them an editor of their own in %s, also when /me does not answer", async (_, early) => {
    mocks.openedFor = early ? "user_a" : null;
    useAuth.setState({ early });
    holdUntilVerified();
    mocks.userId = "user_a";
    mocks.refresh.mockResolvedValueOnce({ status: "refreshed", hasStoredSession: true });
    nextCheckConfirms();
    vi.mocked(fetchProfile).mockResolvedValueOnce({
      user_id: "user_a",
      email: "user_a@example.com",
      display_name: "user_a",
      image_url: "",
      metered: true,
    });
    app();
    await vi.waitFor(() => expect(useAuth.getState().profile?.user_id).toBe("user_a"));
    fireEvent.change(title(), { target: { value: "My cut" } });

    mocks.signsIn = () => {
      identityChanged();
      mocks.userId = "user_b";
    };
    nextCheckConfirms();
    await act(async () => {
      mocks.link!(["artdaddy://auth/callback?code=c&state=s"]);
      await vi.waitFor(() => expect(verifyAccess).toHaveBeenCalledTimes(2));
    });
    expect(useAuth.getState()).toMatchObject({ status: "unlocked", profile: null });
    expect(title()).toBeVisible();
    expect(title().value).toBe("");
    expect(mounts).toBe(2);
  });
});

describe("AuthProvider, a start whose session is renewed at once while the server is slow to check it", () => {
  it.each([
    ["an editor that opened early", true],
    ["a start that waited", false],
  ])(
    "goes on offline after 15 s in %s, and is signed in by itself when the answer comes",
    async (_, early) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      useAuth.setState({ early });
      mocks.storedSessionKnown.mockReturnValue(true);
      mocks.userId = "user_a";
      mocks.refresh.mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ status: "refreshed", hasStoredSession: true }), 1_000),
          ),
      );
      let answer!: (ok: boolean) => void;
      vi.mocked(verifyAccess).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      app();
      const pass = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });

      await pass(14_999);
      expect(useAuth.getState().status).toBe("checking");
      await pass(1);
      expect(useAuth.getState().status).toBe("offline");
      expect(title()).toBeVisible();
      await pass(45_000);
      expect(screen.queryByText(/couldn't read your saved session/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
      answer(true);
      await pass(0);
      expect(useAuth.getState().status).toBe("unlocked");
      expect(title()).toBeVisible();
      expect(mounts).toBe(1);
    },
  );
});

describe("AuthProvider, what the next start goes on", () => {
  it("keeps who was signed in once the server says yes, and forgets it once it says no", async () => {
    useAuth.setState({ early: false });
    app();
    expect(readSignInHint()).toBeNull();
    await confirmed("user_a");
    expect(readSignInHint()).toEqual({ account: "user_a" });
    await refused();
    expect(readSignInHint()).toBeNull();
  });
});

// An export asked for meanwhile takes its branding from the plan, so it must not go on without one while the sign-in is still being
// checked, however long the renewal is out and whatever the status says by then (art-daddy/backlog#1143).
describe("AuthProvider, an export that waits for the sign-in to be checked", () => {
  /** The renewal out now is answered when the test says. */
  function holdRenewal() {
    let answer: (result: DesktopSessionRefresh) => void = () => undefined;
    mocks.refresh.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    return (result: DesktopSessionRefresh) => answer(result);
  }
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const waiting = () => {
    const over = vi.fn();
    void whenAccountKnown(10_000).then(over);
    return over;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("goes on waiting while the start's renewal is out, after the app has shown Offline", async () => {
    mocks.storedSessionKnown.mockReturnValue(true);
    const renewed = holdRenewal();
    app();
    await pass(15_000);
    expect(useAuth.getState().status).toBe("offline");
    const over = waiting();
    await pass(60_000);
    expect(over).not.toHaveBeenCalled();
    renewed({ status: "refreshed", hasStoredSession: true });
    await pass(0);
    expect(useAuth.getState().status).toBe("unlocked");
    expect(over).toHaveBeenCalled();
  });

  it("waits for a renewal asked once the network is back, and goes on when it fails", async () => {
    mocks.refresh.mockResolvedValueOnce({ status: "unavailable", hasStoredSession: true });
    app();
    await pass(0);
    expect(useAuth.getState().status).toBe("offline");
    const renewed = holdRenewal();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    const over = waiting();
    await pass(60_000);
    expect(over).not.toHaveBeenCalled();
    renewed({ status: "unavailable", hasStoredSession: true });
    await pass(0);
    expect(over).toHaveBeenCalled();
  });
});

// The moment after a sign-in, with everything the app decides it with being the real thing: the session check
// (src/store/auth.ts), the build check (src/update/compatibility.ts), the sign-in screen and the build's own screen. The
// server is played by the test, one answer at a time, so every order of the two answers can be tried.
//
// The build is asked about while the session is still being checked. That may only save time: the editor opens after a yes
// to both, exactly as when the second question was asked after the first had been answered.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  /** The app was opened with a saved session (false: it starts at the sign-in screen). */
  savedSession: false,
  openUrl: null as ((urls: string[]) => void) | null,
}));

vi.mock("../platform", () => ({ platform: { name: "tauri" } }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => null,
  onOpenUrl: async (cb: (urls: string[]) => void) => {
    mocks.openUrl = cb;
    return () => undefined;
  },
}));
// The code exchange itself is desktopAuth's own test. Here every link is a sign-in that completed, and like the real one
// it moves the identity on before it answers.
vi.mock("../api/desktopAuth", async () => {
  const { identityChanged } = await import("../api/identity");
  return {
    getUserId: () => null,
    getUserEmail: () => null,
    storedSessionKnown: () => mocks.savedSession,
    refreshDesktopSession: async () => ({
      status: mocks.savedSession ? "refreshed" : "missing",
      hasStoredSession: mocks.savedSession,
    }),
    ensureFreshAccessToken: async () => "the-session-token",
    renewAfterRejection: async () => false,
    startDesktopSignIn: async () => ({ ok: true }),
    handleDeepLinkCallback: async () => {
      identityChanged();
      return { ok: true };
    },
  };
});
vi.mock("../observability/sentry", () => ({ identifyUser: () => undefined }));
vi.mock("../api/appEvents", () => ({
  reportLaunchOnce: () => undefined,
  reportCreditsExhausted: () => undefined,
  resetCreditsExhausted: () => undefined,
}));
vi.mock("../api/authEvents", () => ({
  reportAuthStep: () => undefined,
  hasSignedInBefore: () => false,
}));
vi.mock("../update/updater", () => ({
  checkForUpdate: async () => null,
  downloadUpdate: async () => undefined,
}));
vi.mock("../lib/attention", () => ({ askForAttention: async () => undefined }));

import { setApiBase } from "../api/config";
import { catalogIdentity } from "../contract";
import { useAuth } from "../store/auth";
import { compatibilityAllowsWork, useCompatibility } from "../update/compatibility";
import AuthProvider from "./AuthProvider";
import CompatibilityGate from "./CompatibilityGate";

const SESSION = "/auth/verify";
const BUILD = "/client/compatibility";

let serverNumber = 0;
/** Every request the app has sent, oldest first, each answered when the test says so. */
let requests: Array<{ path: string; answered: boolean; reply: (response: Response) => void }> = [];

beforeEach(() => {
  // The app's own clock stands still: a busy PC makes a test slower, it never makes one of the app's deadlines pass.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  requests = [];
  localStorage.clear();
  mocks.savedSession = false;
  mocks.openUrl = null;
  setApiBase(`https://after-sign-in-${++serverNumber}.example`); // no earlier test's verdict is about this server
  useAuth.setState({
    status: "checking",
    profile: null,
    profileFor: null,
    hasStoredSession: false,
  });
  useCompatibility.setState({ status: "checking", error: null });
  vi.stubGlobal(
    "fetch",
    (url: string) =>
      new Promise<Response>((reply) =>
        requests.push({ path: new URL(url).pathname, answered: false, reply }),
      ),
  );
});
afterEach(() => {
  cleanup(); // first: a mounted app would take the change of server below for a refused session
  setApiBase(null);
  vi.useRealTimers();
});

const sent = (path: string) => requests.filter((request) => request.path === path).length;
/** Let everything already set off run to its end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn++)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
}

/** The server answers the oldest question it still owes `path` an answer to. */
async function answer(path: string, response: Response): Promise<void> {
  const owed = requests.find((request) => request.path === path && !request.answered);
  if (!owed) throw new Error(`the app has asked nothing at ${path}`);
  owed.answered = true;
  owed.reply(response);
  await settle();
}

const sessionIsGood = () => new Response(JSON.stringify({ ok: true }));
const sessionIsRefused = () => new Response("signed out", { status: 401 });
const build = (supported: boolean) =>
  new Response(
    JSON.stringify({ catalog_id: catalogIdentity(), supported, required_update: !supported }),
  );

async function openTheApp(): Promise<void> {
  render(
    <AuthProvider>
      <CompatibilityGate>
        <span>the editor</span>
      </CompatibilityGate>
    </AuthProvider>,
  );
  while (mocks.openUrl === null) await settle(); // the app loads the plugin for links on first use
  await settle();
  if (!mocks.savedSession) expect(signInButton()).toBeInTheDocument();
}

let links = 0;
/** The person comes back from the browser, signed in. */
async function comeBackSignedIn(): Promise<void> {
  mocks.openUrl?.([`artdaddy://auth/callback?code=code-${++links}&state=state-${links}`]);
  await settle();
}

const editor = () => screen.queryByText("the editor");
const signInButton = () => screen.queryByRole("button", { name: /log in or sign up/i });

describe("right after a sign-in", () => {
  it("a refused session keeps the sign-in screen and allows no work, though the build was approved first", async () => {
    await openTheApp();
    await comeBackSignedIn();
    await answer(BUILD, build(true));
    expect(compatibilityAllowsWork(), "the build's yes alone allowed work").toBe(false);
    expect(editor()).not.toBeInTheDocument();
    await answer(SESSION, sessionIsRefused());
    expect(signInButton()).toBeInTheDocument();
    expect(compatibilityAllowsWork()).toBe(false);
    expect(editor()).not.toBeInTheDocument();
  });

  it("the approval heard beside a refused sign-in does not count for the next one", async () => {
    await openTheApp();
    await comeBackSignedIn();
    await answer(BUILD, build(true));
    await answer(SESSION, sessionIsRefused());
    await comeBackSignedIn();
    await answer(SESSION, sessionIsGood());
    expect(compatibilityAllowsWork()).toBe(false);
    expect(editor()).not.toBeInTheDocument();
    await answer(BUILD, build(false));
    expect(screen.getByText("ArtDaddy update required")).toBeInTheDocument();
    expect(editor()).not.toBeInTheDocument();
  });

  const orders: Array<[string, boolean]> = [
    ["the build's answer first", true],
    ["the session's answer first", false],
  ];
  /** Both answers, in the order the case names. Between them nothing may open. */
  async function answerBoth(buildFirst: boolean, supported: boolean): Promise<void> {
    const aboutTheBuild = () => answer(BUILD, build(supported));
    const aboutTheSession = () => answer(SESSION, sessionIsGood());
    await (buildFirst ? aboutTheBuild() : aboutTheSession());
    expect(editor(), "one answer is not enough").not.toBeInTheDocument();
    expect(compatibilityAllowsWork()).toBe(false);
    await (buildFirst ? aboutTheSession() : aboutTheBuild());
  }

  it.each(orders)("a build that must be updated is stopped, %s", async (_case, buildFirst) => {
    await openTheApp();
    await comeBackSignedIn();
    await answerBoth(buildFirst, false);
    expect(screen.getByText("ArtDaddy update required")).toBeInTheDocument();
    expect(editor()).not.toBeInTheDocument();
    expect(compatibilityAllowsWork()).toBe(false);
  });

  it.each(orders)(
    "both questions leave at once and the editor opens on the second yes, %s",
    async (_case, buildFirst) => {
      await openTheApp();
      await comeBackSignedIn();
      expect([sent(SESSION), sent(BUILD)]).toEqual([1, 1]);
      await answerBoth(buildFirst, true);
      expect(editor()).toBeInTheDocument();
      expect(compatibilityAllowsWork()).toBe(true);
      expect([sent(SESSION), sent(BUILD)], "nothing is asked twice").toEqual([1, 1]);
    },
  );

  it("a build question that got no usable answer is asked again once the session is good", async () => {
    await openTheApp();
    await comeBackSignedIn();
    await answer(BUILD, new Response("busy", { status: 503 }));
    await answer(SESSION, sessionIsGood());
    expect(editor()).not.toBeInTheDocument();
    expect(sent(BUILD)).toBe(2);
    await answer(BUILD, build(true));
    expect(editor()).toBeInTheDocument();
  });

  it("opens after a stalled early check if the service can answer a fresh request", async () => {
    await openTheApp();
    let sessionAnswered = false;
    vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
      const path = new URL(url).pathname;
      if (path === SESSION)
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            sessionAnswered = true;
            resolve(sessionIsGood());
          }, 250);
        });
      if (path !== BUILD) return Promise.resolve(new Response(null, { status: 404 }));
      return new Promise<Response>((resolve, reject) => {
        // Only the request already out stalls. A new one reaches the service and takes a second.
        const reply = sessionAnswered ? setTimeout(() => resolve(build(true)), 1_000) : undefined;
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(reply);
            reject(new DOMException("request aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    await comeBackSignedIn();
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(useAuth.getState().status).toBe("unlocked");
    await act(() => vi.advanceTimersByTimeAsync(17_000));
    expect(
      editor(),
      screen.queryByRole("alert")?.textContent ?? "the editor did not open",
    ).toBeInTheDocument();
  });

  it("an app that is already open asks nothing about its build when another sign-in completes", async () => {
    mocks.savedSession = true;
    await openTheApp();
    await answer(SESSION, sessionIsGood());
    await answer(BUILD, build(true));
    expect(editor()).toBeInTheDocument();
    await comeBackSignedIn();
    await answer(SESSION, sessionIsGood());
    expect(sent(BUILD)).toBe(1);
    expect(editor()).toBeInTheDocument();
  });
});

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
  /** The token the app holds, which names whose session it is. */
  token: "",
  /** How often a refused token had the app try to renew the session. */
  renewals: 0,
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
    ensureFreshAccessToken: async () => mocks.token,
    renewAfterRejection: async () => {
      mocks.renewals += 1;
      return false;
    },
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
import { __testing, holdUntilVerified } from "../api/sessionGate";
import { catalogIdentity } from "../contract";
import { useAuth } from "../store/auth";
import { nameOn, tokenFor } from "../test/signInKit";
import { compatibilityAllowsWork, useCompatibility } from "../update/compatibility";
import AuthProvider from "./AuthProvider";
import CompatibilityGate from "./CompatibilityGate";

const SESSION = "/auth/verify";
const BUILD = "/client/compatibility";

let serverNumber = 0;
/** Every request the app has sent, oldest first, each answered when the test says so. */
let requests: Array<{
  path: string;
  init?: RequestInit;
  answered: boolean;
  reply: (response: Response) => void;
}> = [];

beforeEach(() => {
  // The app's own clock stands still: a busy PC makes a test slower, it never makes one of the app's deadlines pass.
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  requests = [];
  localStorage.clear();
  mocks.savedSession = false;
  mocks.openUrl = null;
  mocks.token = "the-session-token";
  mocks.renewals = 0;
  setApiBase(`https://after-sign-in-${++serverNumber}.example`); // no earlier test's verdict is about this server
  useAuth.setState({
    status: "checking",
    account: null,
    profile: null,
    profileFor: null,
    hasStoredSession: false,
  });
  useCompatibility.setState({ status: "checking", error: null });
  vi.stubGlobal(
    "fetch",
    (url: string, init?: RequestInit) =>
      new Promise<Response>((reply) =>
        requests.push({ path: new URL(url).pathname, init, answered: false, reply }),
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

// The desktop app holds everything of an account until the server has said yes to its session (src/api/sessionGate.ts).
// The question about the build is the one that does not wait for that yes, and it changes nothing else.
describe("right after a sign-in, with everything held until the server says yes", () => {
  const A = "user_a";
  const B = "user_b";

  beforeEach(() => {
    holdUntilVerified();
    mocks.token = tokenFor(A);
  });
  afterEach(() => {
    cleanup(); // before the hold ends, so nothing still mounted goes on without it
    __testing.reset();
  });

  it.each([
    ["at once", 0],
    ["after 600 ms", 600],
  ])(
    "the build is asked about before the session's check has answered (answers %s), so one answer's wait is all",
    async (_case, delay) => {
      await openTheApp();
      const events: string[] = [];
      vi.stubGlobal("fetch", (url: string) => {
        const path = new URL(url).pathname;
        events.push(`sent ${path}`);
        return new Promise<Response>((reply) =>
          setTimeout(() => {
            events.push(`answered ${path}`);
            if (path === SESSION) reply(sessionIsGood());
            else if (path === BUILD) reply(build(true));
            else reply(new Response(null, { status: 404 }));
          }, delay),
        );
      });
      await comeBackSignedIn();
      await act(() => vi.advanceTimersByTimeAsync(delay + 10));
      await settle();
      expect(editor()).toBeInTheDocument();
      expect(events.slice(0, 2)).toEqual([`sent ${SESSION}`, `sent ${BUILD}`]);
      expect(events.filter((event) => event === `sent ${BUILD}`)).toHaveLength(1);
    },
  );

  it("a session refused after the build's yes keeps the sign-in screen, and nothing more is sent", async () => {
    await openTheApp();
    await comeBackSignedIn();
    expect(sent(BUILD), "the build's question waited for the session's check").toBe(1);
    await answer(BUILD, build(true));
    expect(editor()).not.toBeInTheDocument();
    await answer(SESSION, sessionIsRefused());
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(signInButton()).toBeInTheDocument();
    expect(editor()).not.toBeInTheDocument();
    expect(compatibilityAllowsWork()).toBe(false);
    expect(requests.map((request) => request.path)).toEqual([SESSION, BUILD]);
  });

  it("a 401 on the build's question before the session's check has answered signs nobody out", async () => {
    await openTheApp();
    await comeBackSignedIn();
    expect(sent(BUILD)).toBe(1);
    await answer(BUILD, sessionIsRefused());
    expect([mocks.renewals, sent(SESSION), sent(BUILD)]).toEqual([0, 1, 1]);
    await answer(SESSION, sessionIsGood());
    expect(useAuth.getState().status).toBe("unlocked");
    await answer(BUILD, build(true));
    expect(editor()).toBeInTheDocument();
  });

  it("an account that signs in while the first one's build answer is out never gets that answer", async () => {
    await openTheApp();
    await comeBackSignedIn();
    expect(sent(BUILD)).toBe(1);
    await answer(SESSION, sessionIsGood()); // the first account is in; its build answer is still out
    mocks.token = tokenFor(B);
    await comeBackSignedIn();
    await answer(BUILD, build(false)); // the first account's, while the second one is still being checked
    expect(screen.queryByText("ArtDaddy update required")).not.toBeInTheDocument();
    expect(sent(BUILD), "nothing more goes before the second yes").toBe(1);
    await answer(SESSION, sessionIsGood());
    const asked = requests.filter((request) => request.path === BUILD);
    expect(asked.map((request) => nameOn(request.init))).toEqual([A, B]);
    await answer(BUILD, build(true));
    expect(editor()).toBeInTheDocument();
  });

  it("a session check that got no answer opens nothing on the build's yes", async () => {
    await openTheApp();
    await comeBackSignedIn();
    expect(sent(BUILD)).toBe(1);
    await answer(BUILD, build(true));
    await answer(SESSION, new Response("busy", { status: 503 }));
    expect(useAuth.getState().status).toBe("offline");
    expect(compatibilityAllowsWork(), "work was allowed on an unchecked session").toBe(false);
    expect(editor()).not.toBeInTheDocument();
  });
});

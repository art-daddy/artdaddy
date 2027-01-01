import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HANG_TIMEOUT_MS } from "../test/busyPc";

// The PKCE/loopback exchange this app needs since Clerk's own SDK cannot run inside the Tauri
// webview at all (its origin is neither the verified web domain nor a browser Clerk trusts):
// the system browser completes a normal Clerk login on the real artdaddy.app/auth origin, then hands
// a short-lived one-time code back to this module via a deep link, which trades it for this
// app's OWN access/refresh tokens. See docs/PROJECT_DOCUMENT_ARCHITECTURE.md-adjacent reasoning
// in api/auth.ts for why the token PROVIDER shape stays generic.
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));
vi.mock("./config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config")>()),
  apiBase: () => "https://api.example.com",
}));

const fetchMock = vi.hoisted(() => vi.fn());
// The reporter is replaced by a spy here: its real sender posts through the same mocked fetch, and these tests
// count fetch calls to prove what the sign-in itself sends. The ids stay real. What is reported, and that it
// really leaves the app as intended, is tested below and in authEvents.test.ts.
const reportAuthStep = vi.hoisted(() => vi.fn());
vi.mock("./authEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./authEvents")>()),
  reportAuthStep,
}));

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function importFresh() {
  vi.resetModules();
  return import("./desktopAuth");
}

beforeEach(() => {
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  invoke.mockReset();
  fetchMock.mockReset();
  reportAuthStep.mockReset();
  platformMock.name = "tauri";
  // The pending attempt OUTLIVES the module now, so resetModules alone no longer isolates a
  // test from the one before it.
  localStorage.clear();
});

describe("PKCE pair generation", () => {
  it("derives the challenge as base64url(sha256(verifier)), not a copy of the verifier", async () => {
    const { generatePkcePair } = await importFresh();
    const { verifier, challenge } = await generatePkcePair();
    const expected = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(challenge).toBe(expected);
    expect(challenge).not.toBe(verifier);
  });

  it("never reuses a verifier across two calls", async () => {
    const { generatePkcePair } = await importFresh();
    const a = await generatePkcePair();
    const b = await generatePkcePair();
    expect(a.verifier).not.toBe(b.verifier);
  });

  it("generates a fresh, non-empty state each call", async () => {
    const { generateState } = await importFresh();
    const a = generateState();
    const b = generateState();
    expect(a.length).toBeGreaterThan(16);
    expect(a).not.toBe(b);
  });
});

describe("startDesktopSignIn", () => {
  it("refuses cleanly off the desktop shell, without touching invoke", async () => {
    platformMock.name = "web";
    const { startDesktopSignIn } = await importFresh();
    const result = await startDesktopSignIn();
    expect(result.ok).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("opens the desktop-auth URL with a challenge and state, and derives it from THIS attempt's verifier", async () => {
    invoke.mockResolvedValue(undefined);
    const { startDesktopSignIn } = await importFresh();
    const result = await startDesktopSignIn();
    expect(result.ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "open_desktop_auth",
      expect.objectContaining({
        url: expect.stringContaining("https://artdaddy.app/auth?"),
      }),
    );
    const openedUrl = new URL(invoke.mock.calls[0][1].url);
    expect(openedUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(openedUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(openedUrl.searchParams.get("state")).toBeTruthy();
  });

  it("surfaces a failure when the OS refuses to open the browser, without leaving a pending attempt", async () => {
    invoke.mockRejectedValueOnce(new Error("os refused"));
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    const started = await startDesktopSignIn();
    expect(started.ok).toBe(false);

    // A callback arriving after a failed open must not be treated as belonging to this
    // (never-actually-started) attempt.
    const stray = await handleDeepLinkCallback("artdaddy://auth/callback?code=x&state=y");
    expect(stray.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// The shell tells the page whether it is a test build before the page runs (src-tauri/src/build_profile.rs). A test
// build signs in through a route of its own and never touches the installed app's (art-daddy/backlog#465): its own
// sign-in page, its own link (`artdaddy-dev://`, which only test builds register) and its own saved attempt. On macOS
// 11 to 13 a debug bundle could share the installed app's web view store, so the installed app's attempt sits in the
// same storage here, under its key, saved the way the app saves it.
describe("a test build signs in through its own route, never the installed app's", () => {
  const SHIPPED_KEY = "artdaddy.desktop_auth_pending";
  const DEV_KEY = "artdaddy-dev.desktop_auth_pending";
  const DEV_PAGE = "http://127.0.0.1:8790/auth";
  const theirs = () =>
    JSON.stringify({
      verifier: "the-installed-apps-verifier",
      state: "their-state",
      at: Date.now(),
    });
  const theirLink = "artdaddy://auth/callback?code=their-code&state=their-state";
  const base64url = (bytes: ArrayBuffer) =>
    Buffer.from(bytes)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");

  beforeEach(() => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
  });
  afterEach(() => vi.unstubAllEnvs());

  const testBuild = async (page: string = DEV_PAGE) => {
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: false });
    vi.stubEnv("VITE_DEV_SIGN_IN_URL", page);
    return importFresh();
  };

  it("opens its own sign-in page, and its attempt is kept apart from the installed app's", async () => {
    const saved = theirs();
    localStorage.setItem(SHIPPED_KEY, saved);
    const { startDesktopSignIn } = await testBuild();
    expect(await startDesktopSignIn()).toEqual({ ok: true });
    const opened = new URL(invoke.mock.calls[0][1].url);
    expect(`${opened.origin}${opened.pathname}`).toBe(DEV_PAGE);
    const mine = JSON.parse(localStorage.getItem(DEV_KEY)!);
    expect(opened.searchParams.get("state")).toBe(mine.state);
    // The page is sent the challenge of the verifier this build keeps, and of no other.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(mine.verifier));
    expect(opened.searchParams.get("code_challenge")).toBe(base64url(digest));
    expect(localStorage.getItem(SHIPPED_KEY), "the installed app's attempt changed").toBe(saved);
  });

  it("completes its own attempt through its own link, and only that one", async () => {
    const saved = theirs();
    localStorage.setItem(SHIPPED_KEY, saved);
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await testBuild();
    await startDesktopSignIn();
    const { verifier, state } = JSON.parse(localStorage.getItem(DEV_KEY)!);
    const result = await handleDeepLinkCallback(
      `artdaddy-dev://auth/callback?code=dev-code&state=${state}`,
    );
    expect(result).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.example.com/auth/desktop/token");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      code: "dev-code",
      code_verifier: verifier,
    });
    expect(invoke).toHaveBeenCalledWith("store_refresh_token", { token: "rt1" });
    expect(getAccessToken()).toBe("at1");
    expect(localStorage.getItem(DEV_KEY), "a used attempt stays").toBeNull();
    expect(localStorage.getItem(SHIPPED_KEY), "the installed app's attempt changed").toBe(saved);
  });

  it("handed the installed app's link, reads, uses up and sends nothing, even with a matching state", async () => {
    const saved = theirs();
    localStorage.setItem(SHIPPED_KEY, saved);
    const mine = JSON.stringify({ verifier: "my-verifier", state: "their-state", at: Date.now() });
    localStorage.setItem(DEV_KEY, mine);
    const { handleDeepLinkCallback, getAccessToken } = await testBuild();
    const result = await handleDeepLinkCallback(theirLink);
    expect(result.ok).toBe(false);
    expect(fetchMock, "a code or a verifier went somewhere").not.toHaveBeenCalled();
    expect(invoke, "a saved sign-in was written").not.toHaveBeenCalled();
    expect(localStorage.getItem(SHIPPED_KEY), "the installed app's attempt was used up").toBe(
      saved,
    );
    expect(localStorage.getItem(DEV_KEY), "its own attempt was used up by a link not its own").toBe(
      mine,
    );
    expect(getAccessToken()).toBeNull();
  });

  it.each(["", "not an address"])(
    "built with no sign-in page of its own (%j), opens nothing, saves nothing and says what is missing",
    async (page) => {
      const { startDesktopSignIn } = await testBuild(page);
      const result = await startDesktopSignIn();
      expect(result.ok).toBe(false);
      expect("message" in result && result.message).toContain("VITE_DEV_SIGN_IN_URL");
      expect(invoke).not.toHaveBeenCalled();
      expect(localStorage.getItem(DEV_KEY)).toBeNull();
      expect(localStorage.getItem(SHIPPED_KEY)).toBeNull();
    },
  );

  it("signing out clears its own attempt and leaves the installed app's", async () => {
    const saved = theirs();
    localStorage.setItem(SHIPPED_KEY, saved);
    const { startDesktopSignIn, signOutDesktop } = await testBuild();
    await startDesktopSignIn();
    invoke.mockResolvedValue(null);
    await signOutDesktop();
    expect(localStorage.getItem(DEV_KEY)).toBeNull();
    expect(localStorage.getItem(SHIPPED_KEY)).toBe(saved);
  });

  // The testers' app is a test build with a link and a saved attempt of its own, beside both of the others'.
  it("the testers' app signs in on the page its build names and comes back by its own link only", async () => {
    const TESTER_KEY = "artdaddy-test.desktop_auth_pending";
    const TESTER_PAGE = "https://testers.example.com/";
    const [saved, devs] = [theirs(), theirs()];
    localStorage.setItem(SHIPPED_KEY, saved);
    localStorage.setItem(DEV_KEY, devs);
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: false, tester: true });
    vi.stubEnv("VITE_DEV_SIGN_IN_URL", TESTER_PAGE);
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await importFresh();
    expect(await startDesktopSignIn()).toEqual({ ok: true });
    const opened = new URL(invoke.mock.calls[0][1].url);
    expect(`${opened.origin}${opened.pathname}`).toBe(TESTER_PAGE);
    const { verifier, state } = JSON.parse(localStorage.getItem(TESTER_KEY)!);
    expect(opened.searchParams.get("state")).toBe(state);
    // Another build's link completes nothing here, even with this attempt's own state.
    for (const scheme of ["artdaddy", "artdaddy-dev"]) {
      const stray = await handleDeepLinkCallback(`${scheme}://auth/callback?code=x&state=${state}`);
      expect(stray.ok, scheme).toBe(false);
    }
    expect(fetchMock, "a code or a verifier went somewhere").not.toHaveBeenCalled();
    const result = await handleDeepLinkCallback(
      `artdaddy-test://auth/callback?code=tester-code&state=${state}`,
    );
    expect(result).toEqual({ ok: true });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      code: "tester-code",
      code_verifier: verifier,
    });
    expect(getAccessToken()).toBe("at1");
    expect(localStorage.getItem(TESTER_KEY), "a used attempt stays").toBeNull();
    expect(localStorage.getItem(SHIPPED_KEY), "the installed app's attempt changed").toBe(saved);
    expect(localStorage.getItem(DEV_KEY), "the dev build's attempt changed").toBe(devs);
  });

  it.each([
    ["the shipped app", { production: true }],
    ["a shell that says nothing", undefined],
  ])("%s keeps its own route, whatever a build sets for test builds", async (_, shell) => {
    vi.stubGlobal("__ARTDADDY_BUILD__", shell);
    vi.stubEnv("VITE_DEV_SIGN_IN_URL", DEV_PAGE);
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await importFresh();
    await startDesktopSignIn();
    expect(invoke.mock.calls[0][1].url).toMatch(/^https:\/\/artdaddy\.app\/auth\?/);
    expect(localStorage.getItem(DEV_KEY)).toBeNull();
    // A dev link never completes the shipped app's sign-in.
    const { state } = JSON.parse(localStorage.getItem(SHIPPED_KEY)!);
    const stray = await handleDeepLinkCallback(
      `artdaddy-dev://auth/callback?code=x&state=${state}`,
    );
    expect(stray.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    // Its own link completes its own attempt, as before.
    localStorage.setItem(SHIPPED_KEY, theirs());
    const result = await handleDeepLinkCallback(theirLink);
    expect(result.ok).toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      code: "their-code",
      code_verifier: "the-installed-apps-verifier",
    });
    expect(getAccessToken()).toBe("at1");
    expect(localStorage.getItem(SHIPPED_KEY)).toBeNull();
  });
});

describe("handleDeepLinkCallback — negative cases", () => {
  it("reports an unreachable backend instead of rejecting, since nothing catches a rejection here", async () => {
    // The OS event handler calls this fire-and-forget, so a thrown fetch is reported nowhere:
    // the user gets no message and the button never changes. It must RESOLVE with a failure.
    invoke.mockResolvedValue(undefined);
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    const result = await handleDeepLinkCallback(`artdaddy://auth/callback?code=abc&state=${state}`);
    expect(result.ok).toBe(false);
    expect("message" in result && result.message).toBeTruthy();
  });

  it("completes a callback that COLD-STARTED the app, in a process that never ran startDesktopSignIn", async () => {
    // On Windows the deep link launches the app when it is not already running, so the callback
    // routinely lands in a brand-new process. Every other test here starts and finishes the
    // attempt in ONE module instance, which is why an in-memory-only attempt passed them all
    // while desktop sign-in could never complete for a real user.
    invoke.mockResolvedValue(undefined);
    const starter = await importFresh();
    await starter.startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;

    // A DIFFERENT module instance = the cold-started process. It shares nothing but storage.
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-cold", refresh_token: "rt-cold", expires_in: 900 }),
    );
    const coldStarted = await importFresh();
    const result = await coldStarted.handleDeepLinkCallback(
      `artdaddy://auth/callback?code=code-from-browser&state=${state}`,
    );

    expect(result.ok, `cold-start callback was refused: ${JSON.stringify(result)}`).toBe(true);
    expect(coldStarted.getAccessToken()).toBe("at-cold");
  });

  it("a cold-started process still refuses a callback whose state does not match", async () => {
    invoke.mockResolvedValue(undefined);
    const starter = await importFresh();
    await starter.startDesktopSignIn();

    const coldStarted = await importFresh();
    const result = await coldStarted.handleDeepLinkCallback(
      "artdaddy://auth/callback?code=x&state=not-the-persisted-state",
    );
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a callback when no sign-in attempt is pending", async () => {
    const { handleDeepLinkCallback } = await importFresh();
    const result = await handleDeepLinkCallback("artdaddy://auth/callback?code=abc&state=xyz");
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a callback whose state does not match the pending attempt (CSRF/fixation defense)", async () => {
    invoke.mockResolvedValue(undefined);
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const result = await handleDeepLinkCallback(
      "artdaddy://auth/callback?code=abc&state=not-the-real-state",
    );
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("only accepts the state from the MOST RECENT startDesktopSignIn call — an older attempt cannot complete a newer one", async () => {
    invoke.mockResolvedValue(undefined);
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const firstUrl = new URL(invoke.mock.calls[0][1].url);
    const firstState = firstUrl.searchParams.get("state")!;

    await startDesktopSignIn(); // user clicked "sign in" again before finishing the first attempt

    const result = await handleDeepLinkCallback(
      `artdaddy://auth/callback?code=abc&state=${firstState}`,
    );
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects and does not call the backend when the callback URL carries neither code nor state", async () => {
    invoke.mockResolvedValue(undefined);
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const result = await handleDeepLinkCallback("artdaddy://auth/callback");
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces a failure (not a thrown exception) when the backend rejects the code, and clears the pending attempt", async () => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(jsonResponse(400, { error: "invalid or expired code" }));
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    const result = await handleDeepLinkCallback(`artdaddy://auth/callback?code=bad&state=${state}`);
    expect(result.ok).toBe(false);
    expect(getAccessToken()).toBeNull();

    // The failed attempt must not still be "pending" — replaying the same callback again
    // must not re-hit the backend a second time for an attempt that already failed.
    fetchMock.mockClear();
    const replay = await handleDeepLinkCallback(`artdaddy://auth/callback?code=bad&state=${state}`);
    expect(replay.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cannot be redeemed twice client-side even if the backend's own single-use check were bypassed", async () => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    const first = await handleDeepLinkCallback(`artdaddy://auth/callback?code=good&state=${state}`);
    expect(first.ok).toBe(true);

    fetchMock.mockClear();
    const second = await handleDeepLinkCallback(
      `artdaddy://auth/callback?code=good&state=${state}`,
    );
    expect(second.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("on success, stores the refresh token via the OS keychain command and exposes the access token", async () => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    const result = await handleDeepLinkCallback(
      `artdaddy://auth/callback?code=good&state=${state}`,
    );
    expect(result.ok).toBe(true);
    expect(getAccessToken()).toBe("at1");
    expect(invoke).toHaveBeenCalledWith("store_refresh_token", { token: "rt1" });
  });

  it("never exposes an access token unless the refresh token was actually persisted first (ordering)", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "store_refresh_token") throw new Error("keychain write failed");
      return undefined;
    });
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
    const { startDesktopSignIn, handleDeepLinkCallback, getAccessToken } = await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    const result = await handleDeepLinkCallback(
      `artdaddy://auth/callback?code=good&state=${state}`,
    );
    // A rotated pair the app couldn't durably store must never look like a live session --
    // the next launch would have no refresh token to fall back on anyway.
    expect(result.ok).toBe(false);
    expect(getAccessToken()).toBeNull();
  });

  it("sends the code_verifier that matches the challenge from THIS attempt, never a stale one", async () => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
    const { startDesktopSignIn, handleDeepLinkCallback } = await importFresh();
    await startDesktopSignIn();
    const url = new URL(invoke.mock.calls[0][1].url);
    const challengeSent = url.searchParams.get("code_challenge")!;
    const state = url.searchParams.get("state")!;
    await handleDeepLinkCallback(`artdaddy://auth/callback?code=good&state=${state}`);

    const [, opts] = fetchMock.mock.calls[0];
    const body = JSON.parse(opts.body as string);
    const rederivedChallenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.code_verifier)),
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(rederivedChallenge).toBe(challengeSent);
  });
});

describe("refreshDesktopSession", () => {
  it("reports no session and never calls the backend when nothing is stored in the keychain", async () => {
    invoke.mockResolvedValue(null); // load_refresh_token: nothing stored
    const { refreshDesktopSession } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "missing", hasStoredSession: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("clears the stored refresh token (does not retry forever) when the backend rejects it as revoked/expired", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "stale-rt" : undefined,
    );
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "revoked" }));
    const { refreshDesktopSession } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "invalid", hasStoredSession: false });
    expect(invoke).toHaveBeenCalledWith("clear_refresh_token", undefined);
  });

  it("rotates the refresh token on success (old one is replaced, not reused)", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "old-rt" : undefined,
    );
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at2", refresh_token: "new-rt", expires_in: 900 }),
    );
    const { refreshDesktopSession, getAccessToken } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "refreshed", hasStoredSession: true });
    expect(getAccessToken()).toBe("at2");
    expect(invoke).toHaveBeenCalledWith("store_refresh_token", { token: "new-rt" });
  });

  it("joins concurrent refreshes so a rotating token is submitted and stored exactly once", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "one-time-rt" : undefined,
    );
    let answer!: (value: ReturnType<typeof jsonResponse>) => void;
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { refreshDesktopSession } = await importFresh();

    const first = refreshDesktopSession();
    const second = refreshDesktopSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    answer(jsonResponse(200, { access_token: "at2", refresh_token: "new-rt" }));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { status: "refreshed", hasStoredSession: true },
      { status: "refreshed", hasStoredSession: true },
    ]);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "load_refresh_token")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "store_refresh_token")).toHaveLength(1);
  });

  it("does not clear a new deep-link session when an older refresh later returns 401", async () => {
    let stored: string | null = "stale-rt";
    invoke.mockImplementation(async (cmd: string, args?: { token?: string }) => {
      if (cmd === "load_refresh_token") return stored;
      if (cmd === "store_refresh_token") stored = args?.token ?? null;
      if (cmd === "clear_refresh_token") stored = null;
      if (cmd === "open_desktop_auth") return undefined;
      return undefined;
    });
    let answerRefresh!: (value: ReturnType<typeof jsonResponse>) => void;
    fetchMock
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerRefresh = resolve;
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { access_token: "signed-in-at", refresh_token: "signed-in-rt" }),
      );
    const { refreshDesktopSession, startDesktopSignIn, handleDeepLinkCallback, getAccessToken } =
      await importFresh();

    const refreshing = refreshDesktopSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    await startDesktopSignIn();
    const state = new URL(
      invoke.mock.calls.find(([cmd]) => cmd === "open_desktop_auth")![1].url,
    ).searchParams.get("state")!;
    await expect(
      handleDeepLinkCallback(`artdaddy://auth/callback?code=fresh&state=${state}`),
    ).resolves.toEqual({ ok: true });
    answerRefresh(jsonResponse(401, { error: "stale" }));

    await expect(refreshing).resolves.toEqual({
      status: "superseded",
      hasStoredSession: null,
    });
    expect(stored).toBe("signed-in-rt");
    expect(getAccessToken()).toBe("signed-in-at");
  });

  it("does not clear a refresh token changed by another writer before a 401 arrives", async () => {
    let stored: string | null = "submitted-rt";
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_refresh_token") return stored;
      if (cmd === "clear_refresh_token") stored = null;
      return undefined;
    });
    let answer!: (value: ReturnType<typeof jsonResponse>) => void;
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { refreshDesktopSession } = await importFresh();

    const refreshing = refreshDesktopSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    stored = "other-writer-rt";
    answer(jsonResponse(401, { error: "submitted token was stale" }));

    await expect(refreshing).resolves.toEqual({
      status: "unavailable",
      hasStoredSession: true,
    });
    expect(stored).toBe("other-writer-rt");
    expect(invoke).not.toHaveBeenCalledWith("clear_refresh_token", undefined);
  });

  it("does NOT clear the refresh token on a transient backend outage (503) -- only a definitive 401 justifies that", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "good-rt" : undefined,
    );
    fetchMock.mockResolvedValue(jsonResponse(503, { error: "unavailable" }));
    const { refreshDesktopSession, getAccessToken } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "unavailable", hasStoredSession: true });
    expect(getAccessToken()).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("clear_refresh_token", undefined);
  });

  it("does NOT clear the refresh token when the request itself fails (offline) -- a network blip is not a revoked token", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "good-rt" : undefined,
    );
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const { refreshDesktopSession } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "unavailable", hasStoredSession: true });
    expect(invoke).not.toHaveBeenCalledWith("clear_refresh_token", undefined);
  });

  it("never commits the new access token if persisting the rotated refresh token fails (ordering)", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_refresh_token") return "old-rt";
      if (cmd === "store_refresh_token") throw new Error("keychain write failed");
      return undefined;
    });
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at2", refresh_token: "new-rt", expires_in: 900 }),
    );
    const { refreshDesktopSession, getAccessToken } = await importFresh();
    const result = await refreshDesktopSession();
    expect(result).toEqual({ status: "unavailable", hasStoredSession: true });
    expect(getAccessToken()).toBeNull();
  });
});

// An editor that opened before its saved session was confirmed opened for the account this PC was signed in with last
// time (art-daddy/backlog#224, src/api/earlyStart.ts). The renewal must bring back that account's session or none: what
// was asked for one account must never go out under another's. And a start after any session trouble waits for the
// check again, so the hint that lets it open early goes with the trouble.
describe("a renewal for an editor opened for one account", () => {
  const HINT = "artdaddy.signin-hint:https://api.example.com";
  /** A token as the server mints it for `sub`. Unsigned: nothing here verifies it. */
  const tokenFor = (sub: string) =>
    `h.${Buffer.from(JSON.stringify({ sub, iat: 1, exp: 4_000_000_000 })).toString("base64url")}.s`;
  const renewedAs = (sub: string, refresh = `rt-${sub}-2`) =>
    jsonResponse(200, { access_token: tokenFor(sub), refresh_token: refresh, expires_in: 900 });

  function keychain(saved: string | null) {
    const kc = { saved, writeFails: false, writing: Promise.resolve() };
    invoke.mockImplementation(async (cmd: string, args?: { token?: string }) => {
      if (cmd === "load_refresh_token") return kc.saved;
      if (cmd === "store_refresh_token") {
        await kc.writing;
        if (kc.writeFails) throw new Error("keychain write failed");
        kc.saved = args?.token ?? null;
      }
      if (cmd === "clear_refresh_token") kc.saved = null;
      return undefined;
    });
    return kc;
  }

  it("does not take another account's session: nothing of it is kept, and the sign-in screen comes up", async () => {
    const kc = keychain("rt-a");
    localStorage.setItem(HINT, JSON.stringify({ account: "user_a" }));
    fetchMock.mockResolvedValue(renewedAs("user_b"));
    const { expectSessionOf, refreshDesktopSession, getAccessToken, getUserId } =
      await importFresh();
    expectSessionOf("user_a");
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "invalid",
      hasStoredSession: false,
    });
    expect(getAccessToken()).toBeNull();
    expect(getUserId()).toBeNull();
    expect(kc.saved).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("store_refresh_token", expect.anything());
    expect(localStorage.getItem(HINT)).toBeNull();
  });

  it("takes the session of the account it opened for", async () => {
    const kc = keychain("rt-a");
    fetchMock.mockResolvedValue(renewedAs("user_a"));
    const { expectSessionOf, refreshDesktopSession, getUserId } = await importFresh();
    expectSessionOf("user_a");
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "refreshed",
      hasStoredSession: true,
    });
    expect(getUserId()).toBe("user_a");
    expect(kc.saved).toBe("rt-user_a-2");
  });

  it("takes any account once a session has been current, as a start that did not open early does", async () => {
    keychain("rt-a");
    fetchMock.mockResolvedValueOnce(renewedAs("user_a"));
    const { expectSessionOf, refreshDesktopSession, getUserId } = await importFresh();
    expectSessionOf("user_a");
    await refreshDesktopSession();
    fetchMock.mockResolvedValueOnce(renewedAs("user_b"));
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "refreshed",
      hasStoredSession: true,
    });
    expect(getUserId()).toBe("user_b");
  });

  // Until the new token is saved the app still holds the one before, so what is asked for meanwhile is that account's
  // and must not go out with the new token.
  it("tells what was asked for while a sign-in was being saved from what the new account asks for", async () => {
    const kc = keychain("rt-a");
    const { refreshDesktopSession, startDesktopSignIn, handleDeepLinkCallback, getUserId } =
      await importFresh();
    const { identityEpoch } = await import("./identity");
    fetchMock.mockResolvedValueOnce(renewedAs("user_a"));
    await refreshDesktopSession();
    const asked = identityEpoch();
    fetchMock.mockResolvedValueOnce(renewedAs("user_a", "rt-a-3"));
    await refreshDesktopSession();
    expect(identityEpoch()).toBe(asked); // a renewal: still the same person

    await startDesktopSignIn();
    const opened = invoke.mock.calls.find(([cmd]) => cmd === "open_desktop_auth")![1].url;
    const state = new URL(opened).searchParams.get("state")!;
    let saved!: () => void;
    kc.writing = new Promise<void>((resolve) => (saved = resolve));
    fetchMock.mockResolvedValueOnce(renewedAs("user_b"));
    const signingIn = handleDeepLinkCallback(`artdaddy://auth/callback?code=c&state=${state}`);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("store_refresh_token", { token: "rt-user_b-2" }),
    );
    expect(getUserId()).toBe("user_a");
    const askedMeanwhile = identityEpoch();
    saved();
    await expect(signingIn).resolves.toEqual({ ok: true });
    expect(getUserId()).toBe("user_b");
    expect(identityEpoch()).not.toBe(askedMeanwhile);
  });

  // A refused renewal forgets the token, and the keychain can then hold a session that another process saved.
  it("counts another account's saved session as a new sign-in, also once its own token was forgotten", async () => {
    const kc = keychain("rt-a");
    fetchMock.mockResolvedValueOnce(renewedAs("user_a"));
    const { refreshDesktopSession, getAccessToken, getUserId } = await importFresh();
    const { identityEpoch } = await import("./identity");
    await refreshDesktopSession();
    const asked = identityEpoch();

    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: "revoked" }));
    await refreshDesktopSession();
    expect(getAccessToken()).toBeNull();
    kc.saved = "rt-b";
    fetchMock.mockResolvedValueOnce(renewedAs("user_b"));
    await expect(refreshDesktopSession()).resolves.toMatchObject({ status: "refreshed" });
    expect(getUserId()).toBe("user_b");
    expect(identityEpoch()).not.toBe(asked);
  });

  it("leaves a token another writer saved meanwhile in the keychain", async () => {
    const kc = keychain("rt-a");
    let answer!: (value: ReturnType<typeof jsonResponse>) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { expectSessionOf, refreshDesktopSession } = await importFresh();
    expectSessionOf("user_a");
    const refreshing = refreshDesktopSession();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    kc.saved = "rt-of-another-writer";
    answer(renewedAs("user_b"));
    await expect(refreshing).resolves.toEqual({ status: "invalid", hasStoredSession: false });
    expect(kc.saved).toBe("rt-of-another-writer");
  });

  it("forgets the hint when the saved session is refused", async () => {
    keychain("rt-a");
    localStorage.setItem(HINT, JSON.stringify({ account: "user_a" }));
    fetchMock.mockResolvedValue(jsonResponse(401, { error: "revoked" }));
    const { refreshDesktopSession } = await importFresh();
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "invalid",
      hasStoredSession: false,
    });
    expect(localStorage.getItem(HINT)).toBeNull();
  });

  // The server's yes was given on the token that goes with the refusal, so it goes too (./sessionGate.ts): what is on its
  // way with that token stays here, and so does what would go without any.
  it("lets nothing more of the account leave once its saved session is refused", async () => {
    keychain("rt-a");
    fetchMock.mockResolvedValueOnce(renewedAs("user_a"));
    const { refreshDesktopSession } = await importFresh();
    const gate = await import("./sessionGate");
    const { identityEpoch } = await import("./identity");
    await refreshDesktopSession();
    gate.holdUntilVerified();
    gate.sessionConfirmed({
      server: "https://api.example.com",
      epoch: identityEpoch(),
      account: "user_a",
    });
    const asked = gate.workNow();

    fetchMock.mockResolvedValueOnce(jsonResponse(401, { error: "revoked" }));
    await expect(refreshDesktopSession()).resolves.toMatchObject({ status: "invalid" });
    fetchMock.mockClear();
    const outcomes = await Promise.allSettled(
      [{ Authorization: `Bearer ${tokenFor("user_a")}` }, undefined].map((headers) =>
        gate.accountFetch(
          "https://api.example.com/inference",
          gate.owned(asked, { method: "POST", headers, body: "the prompt" }),
        ),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
    expect(gate.isConfirmedAccount("user_a")).toBe(false);
  });

  it("forgets the hint when the renewed session could not be saved, since the saved token was spent", async () => {
    const kc = keychain("rt-a");
    kc.writeFails = true;
    localStorage.setItem(HINT, JSON.stringify({ account: "user_a" }));
    fetchMock.mockResolvedValue(renewedAs("user_a"));
    const { refreshDesktopSession } = await importFresh();
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "unavailable",
      hasStoredSession: true,
    });
    expect(localStorage.getItem(HINT)).toBeNull();
  });

  it("forgets the hint at a sign-out and when a sign-in starts", async () => {
    keychain("rt-a");
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    const { signOutDesktop, startDesktopSignIn } = await importFresh();
    localStorage.setItem(HINT, JSON.stringify({ account: "user_a" }));
    await signOutDesktop();
    expect(localStorage.getItem(HINT)).toBeNull();
    localStorage.setItem(HINT, JSON.stringify({ account: "user_a" }));
    await startDesktopSignIn();
    expect(localStorage.getItem(HINT)).toBeNull();
  });
});
// After an update macOS holds the native keychain read behind a permission dialog until a person
// answers it, and the app (a different build, so a different code identity) is asked every time. The
// restore stops waiting after a few seconds, but the native call cannot be cancelled: a second read
// is a SECOND dialog, and "Allow" without "Always Allow" answers only the request it was shown for.
describe("a keychain read that waits for a person", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Every read puts its own dialog on screen and stays open until THAT dialog is answered. */
  function keychainThatAsksAPerson() {
    const dialogs: Array<(token: string | null) => void> = [];
    invoke.mockImplementation((cmd: string) =>
      cmd === "load_refresh_token"
        ? new Promise<string | null>((resolve) => dialogs.push(resolve))
        : Promise.resolve(undefined),
    );
    return {
      dialogsShown: () => dialogs.length,
      answerFirstDialog: (token: string | null) => dialogs[0]?.(token),
    };
  }

  /** One restore attempt, left to run until it stops waiting for the keychain. */
  async function attempt(refresh: () => Promise<unknown>) {
    const outcome = refresh();
    await vi.advanceTimersByTimeAsync(8_000);
    return outcome;
  }

  const unanswered = { status: "unavailable", hasStoredSession: null };

  it("puts one dialog on screen however often the restore is retried while nobody answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    const { refreshDesktopSession } = await importFresh();

    for (let tries = 0; tries < 3; tries++) {
      await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);
    }

    expect(keychain.dialogsShown()).toBe(1);
  });

  it("finishes the restore from the answer of a read it had stopped waiting for", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-rotated", expires_in: 900 }),
    );
    const { refreshDesktopSession, getAccessToken } = await importFresh();
    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);

    keychain.answerFirstDialog("rt-allowed-once"); // the person clicks Allow, after the app gave up
    await vi.advanceTimersByTimeAsync(1);

    await expect(attempt(refreshDesktopSession)).resolves.toEqual({
      status: "refreshed",
      hasStoredSession: true,
    });
    expect(getAccessToken()).toBe("at-2");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      refresh_token: "rt-allowed-once",
    });
    expect(keychain.dialogsShown(), "the answer was used, not asked for again").toBe(1);
  });

  it("uses an answer once: a later restore asks for the rotated token, never replays the spent one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-rotated", expires_in: 900 }),
    );
    const { refreshDesktopSession } = await importFresh();
    await attempt(refreshDesktopSession);
    keychain.answerFirstDialog("rt-allowed-once");
    await vi.advanceTimersByTimeAsync(1);
    await attempt(refreshDesktopSession); // consumes the answer; the server rotates the token

    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);

    expect(keychain.dialogsShown(), "the second restore had to ask the keychain itself").toBe(2);
    expect(fetchMock, "the spent token was submitted again").toHaveBeenCalledTimes(1);
  });

  it("does not keep an answer it handed over in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-rotated", expires_in: 900 }),
    );
    const { refreshDesktopSession } = await importFresh();

    const first = refreshDesktopSession();
    await vi.advanceTimersByTimeAsync(1_000); // still inside the wait
    keychain.answerFirstDialog("rt-1");
    await expect(first).resolves.toEqual({ status: "refreshed", hasStoredSession: true });

    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);

    expect(keychain.dialogsShown(), "a second restore replayed the first answer").toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not keep an answer a retried restore received while it was waiting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-rotated", expires_in: 900 }),
    );
    const { refreshDesktopSession } = await importFresh();
    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered); // gave up

    const retry = refreshDesktopSession(); // joins the dialog that is still open
    await vi.advanceTimersByTimeAsync(1_000);
    keychain.answerFirstDialog("rt-1"); // answered while the retry is waiting
    await expect(retry).resolves.toEqual({ status: "refreshed", hasStoredSession: true });

    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);

    expect(keychain.dialogsShown(), "the answer was kept and replayed").toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks again after a read that failed outright, instead of joining the failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    invoke.mockImplementation((cmd: string) => {
      if (cmd !== "load_refresh_token") return Promise.resolve(undefined);
      reads += 1;
      return reads === 1
        ? Promise.reject(new Error("keychain unavailable"))
        : Promise.resolve("rt-ok");
    });
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-rotated", expires_in: 900 }),
    );
    const { refreshDesktopSession } = await importFresh();

    await expect(refreshDesktopSession()).resolves.toEqual(unanswered);
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "refreshed",
      hasStoredSession: true,
    });

    expect(reads).toBe(2);
  });

  it("reads a denied dialog as no saved session instead of asking again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    const { refreshDesktopSession } = await importFresh();
    await expect(attempt(refreshDesktopSession)).resolves.toEqual(unanswered);

    keychain.answerFirstDialog(null); // Deny: the app is told there is nothing it may read
    await vi.advanceTimersByTimeAsync(1);

    await expect(attempt(refreshDesktopSession)).resolves.toEqual({
      status: "missing",
      hasStoredSession: false,
    });
    expect(keychain.dialogsShown()).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A new sign-in replaces the session: an answer given for the old one must not restore it.
  it("drops an answer given for a session that a new sign-in has since replaced", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const keychain = keychainThatAsksAPerson();
    const { refreshDesktopSession, startDesktopSignIn, handleDeepLinkCallback } =
      await importFresh();
    await attempt(refreshDesktopSession);
    keychain.answerFirstDialog("rt-old-session");
    await vi.advanceTimersByTimeAsync(1);

    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-new", refresh_token: "rt-new", expires_in: 900 }),
    );
    await startDesktopSignIn();
    const opened = invoke.mock.calls.find(([cmd]) => cmd === "open_desktop_auth");
    const state = new URL(opened![1].url).searchParams.get("state")!;
    await expect(
      handleDeepLinkCallback(`artdaddy://auth/callback?code=good&state=${state}`),
    ).resolves.toEqual({ ok: true });
    fetchMock.mockClear();

    await attempt(refreshDesktopSession);

    const submitted = fetchMock.mock.calls.map(([, init]) => init.body as string);
    expect(submitted.join(" ")).not.toContain("rt-old-session");
    expect(keychain.dialogsShown(), "the restore had to ask the keychain for the new session").toBe(
      2,
    );
  });
});

describe("signOutDesktop", () => {
  it("drops the in-memory access token and clears the OS keychain entry", async () => {
    invoke.mockResolvedValue(undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at1", refresh_token: "rt1", expires_in: 900 }),
    );
    const { startDesktopSignIn, handleDeepLinkCallback, signOutDesktop, getAccessToken } =
      await importFresh();
    await startDesktopSignIn();
    const state = new URL(invoke.mock.calls[0][1].url).searchParams.get("state")!;
    await handleDeepLinkCallback(`artdaddy://auth/callback?code=good&state=${state}`);
    expect(getAccessToken()).toBe("at1");

    await signOutDesktop();
    expect(getAccessToken()).toBeNull();
    expect(invoke).toHaveBeenCalledWith("clear_refresh_token", undefined);
  });

  it("wins over a refresh whose keychain write was already in flight", async () => {
    let releaseStore!: () => void;
    const storeBlocked = new Promise<void>((resolve) => {
      releaseStore = resolve;
    });
    let stored: string | null = "old-rt";
    invoke.mockImplementation(async (cmd: string, args?: { token?: string }) => {
      if (cmd === "load_refresh_token") return stored;
      if (cmd === "store_refresh_token") {
        await storeBlocked;
        stored = args?.token ?? null;
      }
      if (cmd === "clear_refresh_token") stored = null;
      return undefined;
    });
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at2", refresh_token: "new-rt" }),
    );
    const { refreshDesktopSession, signOutDesktop, getAccessToken } = await importFresh();

    const refreshing = refreshDesktopSession();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.some(([cmd]) => cmd === "store_refresh_token")).toBe(true),
    );
    const signingOut = signOutDesktop();
    releaseStore();

    await expect(refreshing).resolves.toEqual({ status: "superseded", hasStoredSession: null });
    await signingOut;
    expect(getAccessToken()).toBeNull();
    expect(stored).toBeNull();
  });

  it("blocks a new refresh that starts after sign-out begins", async () => {
    let releaseClear!: () => void;
    const clearBlocked = new Promise<void>((resolve) => {
      releaseClear = resolve;
    });
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_refresh_token") return "old-rt";
      if (cmd === "clear_refresh_token") await clearBlocked;
      return undefined;
    });
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    const { refreshDesktopSession, signOutDesktop } = await importFresh();

    const signingOut = signOutDesktop();
    await vi.waitFor(() =>
      expect(invoke.mock.calls.some(([cmd]) => cmd === "clear_refresh_token")).toBe(true),
    );
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "missing",
      hasStoredSession: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    releaseClear();
    await signingOut;
  });

  it("keeps refresh blocked when the OS refuses to open a new sign-in attempt", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "load_refresh_token") return "old-rt";
      if (cmd === "open_desktop_auth") throw new Error("browser unavailable");
      return undefined;
    });
    fetchMock.mockResolvedValue(jsonResponse(200, {}));
    const { signOutDesktop, startDesktopSignIn, refreshDesktopSession } = await importFresh();

    await signOutDesktop();
    await expect(startDesktopSignIn()).resolves.toMatchObject({ ok: false });
    await expect(refreshDesktopSession()).resolves.toEqual({
      status: "missing",
      hasStoredSession: false,
    });
  });
});

// The access token lives ~30 minutes and nothing used to renew it until a live call came back
// 401. That made the FIRST prompt after any idle spell fail for everyone, every time: the 401
// triggered the refresh, the refresh worked, and the request that paid for it was thrown away.
// A real user reported it as "it errored, then the same prompt worked".
//
// Built from what the server really sends (desktop_auth.py): `iat`/`exp` on the SERVER's clock and
// `expires_in`. This PC's two clocks are driven separately, because UJ-010 was exactly a PC whose
// wall clock disagreed with the server's: two hours slow, it kept a 30-minute token for 2.5 hours.
describe("ensureFreshAccessToken", () => {
  const SERVER_NOW = 1_800_000_000; // seconds, the server's clock
  const TTL = 1800; // ACCESS_TOKEN_TTL_SECONDS
  const MIN = 60_000;
  let wall = 0; // this PC's Date.now(), ms
  let mono = 0; // this PC's performance.now(), ms
  let spies: Array<{ mockRestore(): void }> = [];
  let rotation = 0;

  beforeEach(() => {
    wall = SERVER_NOW * 1000;
    mono = 5_000;
    spies = [
      vi.spyOn(Date, "now").mockImplementation(() => wall),
      vi.spyOn(performance, "now").mockImplementation(() => mono),
    ];
  });
  afterEach(() => {
    for (const s of spies) s.mockRestore();
    vi.useRealTimers();
  });

  /** A token as the server mints it at `serverSec` on ITS clock. Unsigned: nothing here verifies it. */
  function minted(serverSec = SERVER_NOW): string {
    const payload = Buffer.from(
      JSON.stringify({ sub: "user_1", iat: serverSec, exp: serverSec + TTL }),
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    return `h.${payload}.s`;
  }
  const reply = (token: string, extra: Record<string, unknown> = { expires_in: TTL }) =>
    jsonResponse(200, { access_token: token, refresh_token: `rt-${++rotation}`, ...extra });
  /** Time passing on this PC: the wall clock and the monotonic clock, separately. */
  const pass = (wallMs: number, monoMs = wallMs) => {
    wall += wallMs;
    mono += monoMs;
  };

  /** Sign in so the module holds `token`, then forget how we got there. */
  async function withToken(token: string, extra?: Record<string, unknown>) {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-0" : undefined,
    );
    fetchMock.mockResolvedValue(reply(token, extra));
    const mod = await importFresh();
    await mod.refreshDesktopSession();
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(reply(minted(SERVER_NOW + 1500)));
    return mod;
  }

  it("renews a token in its last minute BEFORE handing it to a request", async () => {
    const mod = await withToken(minted());
    pass(29.5 * MIN);

    const token = await mod.ensureFreshAccessToken();

    expect(fetchMock, "a spent token must be renewed, not sent").toHaveBeenCalledTimes(1);
    expect(token).toBe(mod.getAccessToken());
    expect(token).not.toBe(minted());
  });

  it("does not refresh a healthy token, so every request does not stampede the endpoint", async () => {
    const mod = await withToken(minted());
    pass(10 * MIN);

    const token = await mod.ensureFreshAccessToken();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(token).toBe(minted());
  });

  // What a look that must not itself cause a renewal asks (api/exportFlags.ts, keepExportFlagsFresh): the very condition
  // under which ensureFreshAccessToken hands the token over as it is, so the two cannot disagree.
  it("says a token is fresh exactly while it needs no renewal, and asking never renews", async () => {
    const bare = await importFresh();
    expect(bare.hasFreshAccessToken()).toBe(false); // nobody signed in

    const mod = await withToken(minted());
    expect(mod.hasFreshAccessToken()).toBe(true);
    pass(10 * MIN);
    expect(mod.hasFreshAccessToken()).toBe(true);
    pass(19.5 * MIN); // its last minute: ensureFreshAccessToken would renew it now
    expect(mod.hasFreshAccessToken()).toBe(false);
    expect(fetchMock, "asking whether a token is fresh must never renew it").not.toHaveBeenCalled();

    await mod.ensureFreshAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mod.hasFreshAccessToken()).toBe(true); // the renewed token
  });

  // UJ-010, the Tunisian PC: two hours slow. Read against its wall clock, `exp` was 2.5 h away when
  // the token had seconds left, so nothing renewed it and the turn ended "session expired".
  it("a PC two hours SLOW still renews before the token dies", async () => {
    wall = (SERVER_NOW - 2 * 3600) * 1000;
    const mod = await withToken(minted());
    pass(29.5 * MIN);

    await mod.ensureFreshAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The opposite clock error: `exp` reads as long past, so every request renewed and rotated.
  it("a PC two hours FAST does not renew on every request", async () => {
    wall = (SERVER_NOW + 2 * 3600) * 1000;
    const mod = await withToken(minted());
    pass(1 * MIN);

    await mod.ensureFreshAccessToken();
    await mod.ensureFreshAccessToken();

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A sleeping machine's monotonic clock can stand still (macOS), so the wall clock must count too.
  it("a machine that slept through the token's life renews on waking", async () => {
    const mod = await withToken(minted());
    pass(31 * MIN, 0);

    await mod.ensureFreshAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ...and the wall clock can be set back while a token is held, so the monotonic clock counts too.
  it("a clock set back while the token is held still renews when its life is up", async () => {
    const mod = await withToken(minted());
    pass(-2 * 3600 * 1000 + 31 * MIN, 31 * MIN);

    await mod.ensureFreshAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a token that arrives without expires_in is timed by its own iat and exp", async () => {
    wall = (SERVER_NOW - 2 * 3600) * 1000;
    const mod = await withToken(minted(), {});
    pass(29.5 * MIN);

    await mod.ensureFreshAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ...and not renewed early on that account either: its life is exp - iat, not zero.
  for (const [label, extra] of [
    ["no expires_in", {}],
    ["expires_in 0", { expires_in: 0 }],
    ["a negative expires_in", { expires_in: -5 }],
    ["an unreadable expires_in", { expires_in: "soon" }],
  ] as const) {
    it(`with ${label}, a token's own iat and exp keep it until near its end`, async () => {
      const mod = await withToken(minted(), extra);
      pass(28 * MIN);

      await mod.ensureFreshAccessToken();

      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it("renews from exactly one minute before the end", async () => {
    const mod = await withToken(minted());
    pass(29 * MIN - 1);
    await mod.ensureFreshAccessToken();
    expect(fetchMock).not.toHaveBeenCalled();

    pass(1);
    await mod.ensureFreshAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The payload is base64url: '-' and '_' stand where base64 has '+' and '/'.
  it("reads a payload whose base64url uses '-' and '_'", async () => {
    const claims = { sub: "user_>>>???", iat: SERVER_NOW, exp: SERVER_NOW + TTL, pad: "ûï¿" };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    expect(payload, "the fixture must exercise both substitutions").toMatch(/-/);
    expect(payload).toMatch(/_/);
    const mod = await withToken(`ad_h.${payload}.s`, {});
    pass(28 * MIN);

    await mod.ensureFreshAccessToken();

    expect(mod.getUserId()).toBe("user_>>>???");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("off the desktop shell, never reaches for the keychain or the refresh endpoint", async () => {
    platformMock.name = "web";
    const mod = await importFresh();

    await expect(mod.ensureFreshAccessToken()).resolves.toBeNull();
    await expect(mod.renewAfterRejection(null)).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  // Unreadable is not evidence of valid: a token whose life nothing states counts as spent.
  it("treats a token whose lifetime cannot be established as spent", async () => {
    const mod = await withToken("not-a-jwt", {});

    await mod.ensureFreshAccessToken();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ...but the token a renewal has just returned is the newest the server issued. Holding it back
  // sent the request with no token at all, which the server reads as signed out.
  it("sends the token a renewal just returned, even one whose life it cannot read", async () => {
    const mod = await withToken(minted());
    pass(31 * MIN);
    fetchMock.mockResolvedValue(reply("ad_at_opaque", {}));

    await expect(mod.ensureFreshAccessToken()).resolves.toBe("ad_at_opaque");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // What the server says a token lives is enough on its own: the payload need not be readable.
  it("keeps a token it cannot read for as long as the server said it lives", async () => {
    const mod = await withToken("ad_at_opaque", { expires_in: TTL });
    pass(28 * MIN);

    await expect(mod.ensureFreshAccessToken()).resolves.toBe("ad_at_opaque");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Only NUMERIC claims date a token. Anything else - a claim missing, written as text, null - must
  // read as "unknown, renew before use", never as a lifetime. `iat` without `exp` would compute NaN,
  // and NaN compares false with everything: that token would never have expired.
  it(
    "dates a token by its own claims only when both are numbers",
    async () => {
      const near = fc.integer({ min: SERVER_NOW - 4000, max: SERVER_NOW + 4000 });
      const claim = fc.oneof(
        near,
        near.map(String),
        fc.constant(null),
        fc.boolean(),
        fc.constant(undefined),
      );
      const end = SERVER_NOW + TTL;
      await fc.assert(
        fc.asyncProperty(claim, claim, async (iat, exp) => {
          const payload = Buffer.from(JSON.stringify({ sub: "u", iat, exp })).toString("base64url");
          const mod = await withToken(`h.${payload}.s`, {});

          await mod.ensureFreshAccessToken();

          const dated = typeof iat === "number" && typeof exp === "number";
          const keeps = dated && (exp - iat) * 1000 > MIN;
          expect(fetchMock.mock.calls.length, `iat ${iat}, exp ${exp}`).toBe(keeps ? 0 : 1);
        }),
        {
          numRuns: 150,
          examples: [
            [SERVER_NOW, end],
            [SERVER_NOW, undefined],
            [String(SERVER_NOW), end],
            [SERVER_NOW, String(end)],
            [String(SERVER_NOW), String(end)],
            [null, end],
          ],
        },
      );
      // A fresh load of the module in every run: it ran past 30 s in the 0.32.0 release lane on a busy PC,
      // and its last run then spent the next test's token (busyPc.ts).
    },
    HANG_TIMEOUT_MS,
  );

  // The stored refresh token is one-time and rotates. Two simultaneous requests finding a spent
  // token must not both spend it: one rotation wins and the other would 401 a valid session.
  it("joins concurrent callers into a single refresh", async () => {
    const mod = await withToken(minted());
    pass(29.9 * MIN);

    const [a, b] = await Promise.all([mod.ensureFreshAccessToken(), mod.ensureFreshAccessToken()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  // UJ-010, the Mac: its token ran out while it slept and so did the server (min replicas 0). The
  // renewal gave up after 15 s, every cold start that week took 18-43 s, so the app sent the token
  // it knew had expired. The renewal must outlast the wake-up.
  it("renews through a server that takes 45 s to wake", async () => {
    const mod = await withToken(minted());
    pass(31 * MIN);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const renewed = minted(SERVER_NOW + 1900);
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(reply(renewed)), 45_000);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    const token = mod.ensureFreshAccessToken();
    for (let i = 0; i < 100 && fetchMock.mock.calls.length === 0; i++)
      await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(45_000);

    await expect(token).resolves.toBe(renewed);
  });

  it("never hands over a token it knows is spent when the server cannot be reached", async () => {
    const mod = await withToken(minted());
    pass(31 * MIN);
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(mod.ensureFreshAccessToken()).rejects.toMatchObject({
      name: "SessionRenewalUnavailableError",
    });
  });

  // A request with NO token reads to the server as signed out (401 -> the sign-in screen), which is
  // the wrong verdict for a stored session the server merely could not be asked about.
  it("does not send an unauthenticated request for a stored session it could not renew", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-0" : undefined,
    );
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const mod = await importFresh();

    await expect(mod.ensureFreshAccessToken()).rejects.toMatchObject({
      name: "SessionRenewalUnavailableError",
    });
  });

  // Still inside its life, a token beats none: the server accepts it for the seconds it has left.
  it("hands over a token in its last minute when the renewal fails, without throwing", async () => {
    const mod = await withToken(minted());
    pass(29.5 * MIN);
    fetchMock.mockRejectedValue(new TypeError("offline"));

    await expect(mod.ensureFreshAccessToken()).resolves.toBe(minted());
  });

  it("answers null, not an error, when there is no session at all", async () => {
    invoke.mockResolvedValue(null);
    const mod = await importFresh();

    await expect(mod.ensureFreshAccessToken()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Launch opens offline for a stored session while its renewal waits on a waking server, so whether
// the keychain holds one must be known as soon as anything has read or changed it.
describe("storedSessionKnown", () => {
  it("is unknown before the keychain was asked, then says what it holds", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-0" : undefined,
    );
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const mod = await importFresh();
    expect(mod.storedSessionKnown()).toBeNull();

    await mod.refreshDesktopSession();

    expect(mod.storedSessionKnown(), "known even though the server never answered").toBe(true);
  });

  it("is false when the keychain is empty", async () => {
    invoke.mockResolvedValue(null);
    const mod = await importFresh();
    await mod.refreshDesktopSession();
    expect(mod.storedSessionKnown()).toBe(false);
  });

  it("is false once the server rejects the stored token, and after sign-out", async () => {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-0" : undefined,
    );
    fetchMock.mockResolvedValue(jsonResponse(401, { detail: "invalid refresh token" }));
    const rejected = await importFresh();
    await rejected.refreshDesktopSession();
    expect(rejected.storedSessionKnown()).toBe(false);

    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at", refresh_token: "rt-1", expires_in: 1800 }),
    );
    const signedOut = await importFresh();
    await signedOut.refreshDesktopSession();
    expect(signedOut.storedSessionKnown()).toBe(true);
    await signedOut.signOutDesktop();
    expect(signedOut.storedSessionKnown()).toBe(false);
  });
});

// The server checks a token before it does anything, so a 401 means nothing ran: renew and send
// the request again. A token can be refused while this PC still believes in it (revoked, or a
// clock set back further than the monotonic clock can see), so the local verdict does not decide.
describe("renewAfterRejection", () => {
  async function signedIn() {
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-0" : undefined,
    );
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 1800 }),
    );
    const mod = await importFresh();
    await mod.refreshDesktopSession();
    fetchMock.mockClear();
    return mod;
  }

  it("renews a refused token even though this PC still believes in it", async () => {
    const mod = await signedIn();
    fetchMock.mockResolvedValue(
      jsonResponse(200, { access_token: "at-2", refresh_token: "rt-2", expires_in: 1800 }),
    );

    await expect(mod.renewAfterRejection("at-1")).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mod.getAccessToken()).toBe("at-2");
  });

  it("does not rotate again when a newer token already replaced the refused one", async () => {
    const mod = await signedIn();

    await expect(mod.renewAfterRejection("at-0")).resolves.toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says no when the session itself is gone", async () => {
    const mod = await signedIn();
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "load_refresh_token" ? "rt-1" : undefined,
    );
    fetchMock.mockResolvedValue(jsonResponse(401, { detail: "invalid refresh token" }));

    await expect(mod.renewAfterRejection("at-1")).resolves.toBe(false);
  });

  it("says no when the server cannot be reached", async () => {
    const mod = await signedIn();
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    await expect(mod.renewAfterRejection("at-1")).resolves.toBe(false);
  });
});

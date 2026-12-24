// The one place a request of an account leaves the PC (./sessionGate.ts), told by what the server receives: before the
// saved sign-in is confirmed (art-daddy/backlog#224), and once someone else signs in while a request is on its way.
import { afterEach, describe, expect, it, vi } from "vitest";

import { __testing as mcp, mcpInstructions } from "../mcp/instructions";
import { useAuth } from "../store/auth";
import { useCompatibility } from "../update/compatibility";
import { authedFetch, setClerkTokenProvider, setSessionRenewer, verifyAccess } from "./auth";
import { apiBase } from "./config";
import { __testing as earlyStart, decideEarlyStart } from "./earlyStart";
import { fetchWithRetry, SessionExpiredError, SessionRenewalUnavailableError } from "./http";
import { identityChanged } from "./identity";
import { __testing, holdUntilVerified, sessionSettled, VERIFY_WAIT_MS } from "./sessionGate";

const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));

const A = "user_a";
const B = "user_b";
const INFERENCE = `${apiBase()}/inference`;
const USAGE = `${apiBase()}/usage`;

/** A token as the server mints it for `account`; `nth` tells a renewed one from the first. Unsigned: nothing here
 *  verifies it. */
const tokenFor = (account: string, nth = 1) =>
  `h.${Buffer.from(JSON.stringify({ sub: account, iat: nth, exp: 4_000_000_000 })).toString("base64url")}.s`;

const yes = () => new Response('{"ok":true}', { status: 200 });
const refused = () => new Response("{}", { status: 401 });

/** Long enough for anything that was going to be sent to have been. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The held session of `account`, and a server that answers yes to everything until a test says otherwise. */
function signedInAs(account: string) {
  const session = { token: tokenFor(account) };
  setClerkTokenProvider(async () => session.token);
  const server = vi.fn(async (_url: string, _init?: RequestInit) => yes());
  vi.stubGlobal("fetch", server);
  return { session, server };
}

/** What the server received, in order: the path, and whom the token on it names. */
function received(server: ReturnType<typeof signedInAs>["server"]): string[] {
  return server.mock.calls.map(([url, init]) => {
    const token = new Headers(init?.headers).get("Authorization")?.slice("Bearer ".length);
    if (!token) return `${new URL(url).pathname} nobody`;
    const { sub, iat } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return `${new URL(url).pathname} ${sub}${iat > 1 ? ` (token ${iat})` : ""}`;
  });
}

/** The server's check of the session held now, as the start asks for it, with the server's yes. */
async function confirm(): Promise<void> {
  await verifyAccess();
  sessionSettled("verified");
}

/** What a sign-in as `account` does while the app runs: the identity moves on, and its token is the one held. */
function signIn(session: { token: string }, account: string): void {
  identityChanged();
  session.token = tokenFor(account);
}

afterEach(() => {
  __testing.reset();
  earlyStart.reset();
  mcp.reset();
  setClerkTokenProvider(null);
  setSessionRenewer(null);
  useAuth.setState({
    status: "checking",
    profile: null,
    profileFor: null,
    profileAsked: null,
    early: false,
  });
  useCompatibility.setState({ status: "checking", error: null });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("while the saved session is being checked", () => {
  it("sends nothing that carries the account, then sends it with the token the check confirmed", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    const prompt = authedFetch(INFERENCE, {
      method: "POST",
      body: '{"prompt":"cut the silences"}',
    });
    await settle();
    expect(received(server)).toEqual([]);
    session.token = tokenFor(A, 2); // the start renews the session before it asks
    await confirm();
    expect((await prompt).status).toBe(200);
    expect(received(server)).toEqual([
      "/auth/verify user_a (token 2)",
      "/inference user_a (token 2)",
    ]);
  });

  it("lets the check itself go out at once", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    const answer = await Promise.race([verifyAccess(), settle().then(() => "still waiting")]);
    expect(answer).toBe(true);
    expect(received(server)).toEqual(["/auth/verify user_a"]);
  });

  it("holds an agent app's request for the shared prompt too, on a start that did not open the editor early", async () => {
    localStorage.clear(); // nothing is known about the last start, as after the update that brings this
    const { server } = signedInAs(A);
    expect(decideEarlyStart()).toBe(false);
    const instructions = mcpInstructions();
    await settle();
    expect(received(server)).toEqual([]);
    await confirm();
    await instructions;
    expect(received(server)).toEqual(["/auth/verify user_a", "/contract/instructions user_a"]);
  });

  it.each([
    ["a gateway's 404", () => new Response("no such app", { status: 404 })],
    ["a network's own sign-in page", () => new Response("<html>Welcome to our Wi-Fi</html>")],
  ])("sends nothing else when the check is answered by %s", async (_, answer) => {
    const { server } = signedInAs(A);
    server.mockImplementation(async (url) => (url.endsWith("/auth/verify") ? answer() : yes()));
    holdUntilVerified();
    const prompt = authedFetch(INFERENCE, { method: "POST" }).catch((e: unknown) => e);
    await useAuth.getState().verify();
    await settle();
    expect(received(server)).toEqual(["/auth/verify user_a"]);
    expect(await prompt).toBeInstanceOf(SessionRenewalUnavailableError);
    expect(useAuth.getState().status).toBe("offline");
  });

  it("fails the waiting requests unsent when the server refuses the session", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    const upload = authedFetch(`${apiBase()}/uploads`, { method: "POST" });
    sessionSettled("refused");
    await expect(upload).rejects.toBeInstanceOf(SessionExpiredError);
    await settle();
    expect(received(server)).toEqual([]);
  });

  it("fails them unsent when the server cannot be reached for the check", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    const prompt = authedFetch(INFERENCE, { method: "POST" });
    sessionSettled("unreachable");
    await expect(prompt).rejects.toBeInstanceOf(SessionRenewalUnavailableError);
    await settle();
    expect(received(server)).toEqual([]);
  });

  it("fails them unsent when the person signs in as someone else while they wait", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    const prompt = authedFetch(INFERENCE, { method: "POST" }).catch((e: unknown) => e);
    signIn(session, B);
    await confirm();
    await settle();
    expect(received(server)).toEqual(["/auth/verify user_b"]);
    expect(await prompt).toBeInstanceOf(SessionExpiredError);
  });

  it("keeps a request that comes after a refusal waiting for the next check, then sends it", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    sessionSettled("refused");
    const later = authedFetch(USAGE);
    await settle();
    expect(received(server)).toEqual([]);
    session.token = tokenFor(A, 2);
    await confirm();
    expect((await later).status).toBe(200);
    expect(received(server)).toEqual(["/auth/verify user_a (token 2)", "/usage user_a (token 2)"]);
  });

  it("waits for the answer about a new sign-in while its screen is still up, then sends", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    useAuth.getState().markLocked();
    signIn(session, A);
    let answer = (_: Response) => {};
    server.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    void useAuth.getState().verify();
    const policy = authedFetch(`${apiBase()}/exports/policy`).catch((e: unknown) => e);
    await settle();
    expect(received(server)).toEqual(["/auth/verify user_a"]);
    answer(yes());
    expect(await policy).toMatchObject({ status: 200 });
  });

  it("gives up unsent after VERIFY_WAIT_MS", async () => {
    vi.useFakeTimers();
    const { server } = signedInAs(A);
    holdUntilVerified();
    const prompt = authedFetch(INFERENCE, { method: "POST" });
    const failed = expect(prompt).rejects.toBeInstanceOf(SessionRenewalUnavailableError);
    await vi.advanceTimersByTimeAsync(VERIFY_WAIT_MS);
    await failed;
    await confirm();
    await vi.advanceTimersByTimeAsync(100);
    expect(received(server)).toEqual(["/auth/verify user_a"]);
  });

  it("drops a request cancelled while it waits, and never sends it", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    const stop = new AbortController();
    const prompt = authedFetch(INFERENCE, { method: "POST", signal: stop.signal });
    stop.abort();
    await expect(prompt).rejects.toMatchObject({ name: "AbortError" });
    await confirm();
    await settle();
    expect(received(server)).toEqual(["/auth/verify user_a"]);
  });
});

describe("once the session is confirmed", () => {
  it("holds nothing back for an outage: it signs nobody out", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    sessionSettled("unreachable");
    const answer = await Promise.race([
      authedFetch(USAGE).then((res) => res.status),
      settle().then(() => "still waiting"),
    ]);
    expect(answer).toBe(200);
    expect(received(server)).toEqual(["/auth/verify user_a", "/usage user_a"]);
  });

  it("sends a refused request once more with the renewed token when it is still the same account", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    server.mockImplementationOnce(async () => refused());
    setSessionRenewer(async () => {
      session.token = tokenFor(A, 2);
      return true;
    });
    expect((await authedFetch(INFERENCE, { method: "POST" })).status).toBe(200);
    expect(received(server)).toEqual([
      "/auth/verify user_a",
      "/inference user_a",
      "/inference user_a (token 2)",
    ]);
  });

  it("sends nothing more after the server refuses the session", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    server.mockImplementation(async () => refused());
    await useAuth.getState().verify();
    const later = await authedFetch(USAGE).catch((e: unknown) => e);
    expect(received(server)).toEqual(["/auth/verify user_a", "/auth/verify user_a"]);
    expect(later).toBeInstanceOf(SessionExpiredError);
    expect(useAuth.getState().status).toBe("locked");
  });

  it("holds the next account's requests until the server has confirmed that one too", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    signIn(session, B);
    const prompt = authedFetch(INFERENCE, { method: "POST" });
    await settle();
    expect(received(server)).toEqual(["/auth/verify user_a"]);
    await confirm();
    expect((await prompt).status).toBe(200);
    expect(received(server)).toEqual([
      "/auth/verify user_a",
      "/auth/verify user_b",
      "/inference user_b",
    ]);
  });

  it.each([
    ["the server refuses it", "refusal 1", ["/inference user_a"]],
    ["the refused session is renewed", "renewal", ["/inference user_a"]],
    [
      "the server refuses it a second time",
      "refusal 2",
      ["/inference user_a", "/inference user_a (token 2)"],
    ],
  ])(
    "neither sends a request again as the account that signs in while %s, nor lays the refusal on them",
    async (_, during, sent) => {
      const { session, server } = signedInAs(A);
      holdUntilVerified();
      await confirm();
      let refusals = 0;
      server.mockImplementation(async () => {
        if (during === `refusal ${++refusals}`) signIn(session, B);
        return refused();
      });
      setSessionRenewer(async (token) => {
        if (during === "renewal") signIn(session, B);
        else if (session.token === token) session.token = tokenFor(A, 2);
        return session.token !== token;
      });
      const prompt = await authedFetch(INFERENCE, { method: "POST" }).catch((e: unknown) => e);
      expect(received(server)).toEqual(["/auth/verify user_a", ...sent]);
      expect(prompt).toBeInstanceOf(SessionExpiredError);
    },
  );

  it("does not repeat a request that was waiting out a busy server once someone else is signed in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    useCompatibility.setState({ status: "allowed", error: null });
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    server.mockImplementation(async (url) =>
      url.endsWith("/auth/verify") ? yes() : new Response("{}", { status: 429 }),
    );
    const prompt = authedFetch(INFERENCE, { method: "POST" }, fetchWithRetry).catch(
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(0);
    signIn(session, B);
    await confirm();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(received(server)).toEqual([
      "/auth/verify user_a",
      "/inference user_a",
      "/auth/verify user_b",
    ]);
    expect(await prompt).toBeInstanceOf(SessionExpiredError);
  });

  it("takes the account's token to no other server than the app's own", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    const stray = await authedFetch("https://earlier.example.com/usage").catch((e: unknown) => e);
    expect(received(server)).toEqual(["/auth/verify user_a"]);
    expect(stray).toBeInstanceOf(SessionExpiredError);
  });
});

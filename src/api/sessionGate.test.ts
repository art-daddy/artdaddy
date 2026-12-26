// The one place a request of an account leaves the PC (./sessionGate.ts), told by what the server receives: before the
// saved sign-in is confirmed (art-daddy/backlog#224), and once someone else signs in while a request is on its way.
import { afterEach, describe, expect, it, vi } from "vitest";

import { __testing as mcp, mcpInstructions } from "../mcp/instructions";
import { useAuth } from "../store/auth";
import { nameOn, tokenFor } from "../test/signInKit";
import { useCompatibility } from "../update/compatibility";
import {
  authedFetch,
  type Profile,
  setClerkTokenProvider,
  setSessionRenewer,
  verifyAccess,
} from "./auth";
import { apiBase } from "./config";
import { __testing as earlyStart, decideEarlyStart } from "./earlyStart";
import { fetchWithRetry, SessionExpiredError, SessionRenewalUnavailableError } from "./http";
import { identityChanged } from "./identity";
import {
  __testing,
  buildCheckFetch,
  checkingSession,
  holdUntilVerified,
  owned,
  resumedWork,
  sessionSettled,
  transferFetch,
  VERIFY_WAIT_MS,
  workNow,
} from "./sessionGate";

const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));

const A = "user_a";
const B = "user_b";
const INFERENCE = `${apiBase()}/inference`;
const USAGE = `${apiBase()}/usage`;
/** A file of the account, at an address the server signed for it. */
const SIGNED = "https://storage.test/bucket/clip?signature=1";

const yes = () => new Response('{"ok":true}', { status: 200 });
const refused = () => new Response("{}", { status: 401 });

/** Long enough for anything that was going to be sent to have been. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The session the app holds: its token, or none. */
type Session = { token: string | null };

/** The held session of `account`, and a server that answers yes to everything until a test says otherwise. */
function signedInAs(account: string) {
  const session: Session = { token: tokenFor(account) };
  setClerkTokenProvider(async () => session.token);
  const server = vi.fn(async (_url: string, _init?: RequestInit) => yes());
  vi.stubGlobal("fetch", server);
  return { session, server };
}

/** What the server received, in order: the path, and whom the token on it names. */
function received(server: ReturnType<typeof signedInAs>["server"]): string[] {
  return server.mock.calls.map(([url, init]) => `${new URL(url).pathname} ${nameOn(init)}`);
}

/** The server's check of the session held now, as the start asks for it, with the server's yes. */
async function confirm(): Promise<void> {
  await verifyAccess();
  sessionSettled("verified");
}

/** What a sign-in as `account` does while the app runs: the identity moves on, and its token is the one held. */
function signIn(session: Session, account: string, nth = 1): void {
  identityChanged();
  session.token = tokenFor(account, nth);
}

afterEach(() => {
  __testing.reset();
  earlyStart.reset();
  mcp.reset();
  setClerkTokenProvider(null);
  setSessionRenewer(null);
  useAuth.setState({
    status: "checking",
    account: null,
    profile: null,
    profileFor: null,
    profileAsked: null,
    early: false,
  });
  useCompatibility.setState({ status: "checking", error: null });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the build question beside a sign-in, the one that may go before the server's yes", () => {
  it("goes only while the check of its own sign-in is out, to that path of the app's server, with a token", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    const build = `${apiBase()}/client/compatibility`;
    const headers = { Authorization: `Bearer ${tokenFor(A)}` };
    const mine = () => owned(workNow(), { method: "POST", headers });
    const held = SessionRenewalUnavailableError;
    let answer!: (res: Response) => void;
    const verdict = new Promise<Response>((resolve) => (answer = resolve));
    server.mockImplementation(async (url) => (url.endsWith("/auth/verify") ? verdict : yes()));
    await expect(buildCheckFetch(build, mine())).rejects.toThrow(held); // nothing is being checked
    const check = verifyAccess();
    await vi.waitFor(() => expect(received(server)).toEqual(["/auth/verify user_a"]));
    await expect(buildCheckFetch(INFERENCE, mine())).rejects.toThrow(held);
    await expect(
      buildCheckFetch("https://elsewhere.test/client/compatibility", mine()),
    ).rejects.toThrow(SessionExpiredError);
    await expect(buildCheckFetch(build, owned(workNow(), { method: "POST" }))).rejects.toThrow(
      SessionExpiredError,
    );
    await buildCheckFetch(build, mine());
    answer(new Response("{}", { status: 503 }));
    await expect(check).rejects.toThrow("verify 503");
    await expect(buildCheckFetch(build, mine())).rejects.toThrow(held); // it ended without a yes
    const done = checkingSession(workNow()!);
    const older = mine();
    identityChanged(); // someone else signs in: the check out is not theirs, and the older question is nobody's
    await expect(buildCheckFetch(build, mine())).rejects.toThrow(held);
    await expect(buildCheckFetch(build, older)).rejects.toThrow(SessionExpiredError);
    done();
    expect(received(server)).toEqual(["/auth/verify user_a", "/client/compatibility user_a"]);
  });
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

  // A renewal the server refused leaves the app without a token before anything else has heard of it.
  it("sends nothing of the account once its token is gone, not even without a name on it", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    session.token = null;
    const prompt = await authedFetch(INFERENCE, {
      method: "POST",
      body: '{"prompt":"cut the silences"}',
    }).catch((e: unknown) => e);
    expect(received(server)).toEqual(["/auth/verify user_a"]);
    expect(prompt).toBeInstanceOf(SessionExpiredError);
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

  // The check that confirms another account clears the last one's name and balance off the screen (store/auth.ts).
  it("keeps that confirmation when the check clears the last account's name and balance", async () => {
    const { session, server } = signedInAs(A);
    server.mockImplementation(async (url) =>
      url.endsWith("/me") ? new Response(JSON.stringify({ user_id: B })) : yes(),
    );
    holdUntilVerified();
    await confirm();
    useAuth.setState({ status: "unlocked", account: A, profile: { user_id: A } as Profile });
    signIn(session, B);
    void useAuth.getState().verify();
    const prompt = authedFetch(INFERENCE, { method: "POST" }).catch((e: unknown) => e);
    expect(await prompt).toMatchObject({ status: 200 });
    await vi.waitFor(() => expect(useAuth.getState().profile?.user_id).toBe(B));
    expect(received(server).filter((sent) => sent.startsWith("/auth/verify"))).toEqual([
      "/auth/verify user_a",
      "/auth/verify user_b",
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

describe("work that waited for its person before it goes on (an approval, Try again)", () => {
  /** What the server receives when work A asked for is taken up again after `meanwhile`; null when it is not. */
  async function takenUpAfter(meanwhile: (session: Session) => Promise<void> | void) {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    const work = workNow();
    await meanwhile(session);
    server.mockClear();
    const mine = resumedWork(work);
    if (mine === null) return null;
    await authedFetch(INFERENCE, owned(mine, { method: "POST" }));
    return received(server);
  }

  it.each<[string, (session: Session) => Promise<void> | void, string[] | null]>([
    ["goes on while the sign-in it was asked under lasts", () => {}, ["/inference user_a"]],
    [
      "goes on, with the token of now, when the same account signed in again",
      (session) => {
        signIn(session, A, 2);
        return confirm();
      },
      ["/inference user_a (token 2)"],
    ],
    [
      "is over when another account signed in",
      (session) => {
        signIn(session, B);
        return confirm();
      },
      null,
    ],
  ])("%s", async (_, meanwhile, sent) => {
    expect(await takenUpAfter(meanwhile)).toEqual(sent);
  });

  it("taken up while the next sign-in is still being checked, it never goes out as the other account", async () => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    const work = workNow();
    signIn(session, B);
    const mine = resumedWork(work);
    if (mine === null) throw new Error("its own account may still be the one signing in");
    const prompt = authedFetch(INFERENCE, owned(mine, { method: "POST" })).catch((e: unknown) => e);
    await settle();
    await confirm();
    expect(await prompt).toBeInstanceOf(SessionExpiredError);
    expect(received(server)).toEqual(["/auth/verify user_a", "/auth/verify user_b"]);
  });

  it("is over after any new sign-in when no check ever said whose it was", async () => {
    const { session } = signedInAs(A);
    holdUntilVerified();
    const work = workNow();
    signIn(session, A);
    await confirm();
    expect(resumedWork(work)).toBeNull();
  });
});

describe("a file at an address the server signed for its account", () => {
  it("travels for the account that is confirmed, and its token never goes with it", async () => {
    const { server } = signedInAs(A);
    holdUntilVerified();
    await confirm();
    const sent = await transferFetch(SIGNED, owned(workNow(), { method: "PUT", body: "clip" }));
    expect(sent.status).toBe(200);
    expect(received(server)).toEqual(["/auth/verify user_a", "/bucket/clip nobody"]);
  });

  it.each<[string, (session: Session) => Promise<RequestInit> | RequestInit]>([
    ["its account is not confirmed yet", () => owned(workNow(), {})],
    [
      "another account signed in since it was asked for",
      async (session) => {
        await confirm();
        const init = owned(workNow(), {});
        signIn(session, B);
        await confirm();
        return init;
      },
    ],
    ["nothing says whose it is", () => confirm().then(() => ({}))],
    [
      "the account's token is on it",
      () =>
        confirm().then(() =>
          owned(workNow(), { headers: { Authorization: `Bearer ${tokenFor(A)}` } }),
        ),
    ],
  ])("stays here when %s", async (_, asked) => {
    const { session, server } = signedInAs(A);
    holdUntilVerified();
    const init = await asked(session);
    await expect(transferFetch(SIGNED, init)).rejects.toThrow();
    expect(received(server).filter((sent) => sent.startsWith("/bucket"))).toEqual([]);
  });
});

// An editor opened before its saved sign-in was confirmed (art-daddy/backlog#224): what the server receives while the
// check is out, told through authedFetch, the one way a request carries the session's token.
import { afterEach, describe, expect, it, vi } from "vitest";

import { authedFetch, setClerkTokenProvider, verifyAccess } from "./auth";
import { SessionExpiredError, SessionRenewalUnavailableError } from "./http";
import { identityChanged } from "./identity";
import { __testing, holdUntilVerified, sessionSettled, VERIFY_WAIT_MS } from "./sessionGate";

const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));

const ok = () => new Response("{}", { status: 200 });
const sentAuth = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.map(
    (c) =>
      (((c as unknown[])[1] as RequestInit).headers as Record<string, string | undefined>)
        .Authorization,
  );
/** Long enough for anything that was going to be sent to have been. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  __testing.reset();
  setClerkTokenProvider(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function signedInAs(first: string) {
  const session = { token: first };
  setClerkTokenProvider(async () => session.token);
  const server = vi.fn(async () => ok());
  vi.stubGlobal("fetch", server);
  return { session, server };
}

describe("while the saved session is being checked", () => {
  it("sends nothing that carries the account, then sends it with the token the check confirmed", async () => {
    const { session, server } = signedInAs("token-read-at-launch");
    holdUntilVerified();
    const prompt = authedFetch("https://api.example.com/inference", {
      method: "POST",
      body: '{"prompt":"cut the silences"}',
    });
    await settle();
    expect(server).not.toHaveBeenCalled();
    session.token = "token-after-renewal";
    sessionSettled("verified");
    expect((await prompt).status).toBe(200);
    expect(sentAuth(server)).toEqual(["Bearer token-after-renewal"]);
  });

  it("lets the check itself go out at once", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    const answer = await Promise.race([verifyAccess(), settle().then(() => "still waiting")]);
    expect(answer).toBe(true);
    expect(server.mock.calls.map((c) => String((c as unknown[])[0]))).toEqual([
      expect.stringMatching(/\/auth\/verify$/),
    ]);
  });

  it("fails the waiting requests unsent when the server refuses the session", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    const upload = authedFetch("https://api.example.com/uploads", { method: "POST" });
    sessionSettled("refused");
    await expect(upload).rejects.toBeInstanceOf(SessionExpiredError);
    await settle();
    expect(server).not.toHaveBeenCalled();
  });

  it("fails them unsent when the server cannot be reached for the check", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    const prompt = authedFetch("https://api.example.com/inference", { method: "POST" });
    sessionSettled("unreachable");
    await expect(prompt).rejects.toBeInstanceOf(SessionRenewalUnavailableError);
    await settle();
    expect(server).not.toHaveBeenCalled();
  });

  it("fails them unsent when the person signs out (or in as someone else) while they wait", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    const prompt = authedFetch("https://api.example.com/inference", { method: "POST" });
    identityChanged();
    await expect(prompt).rejects.toBeInstanceOf(SessionExpiredError);
    sessionSettled("verified");
    await settle();
    expect(server).not.toHaveBeenCalled();
  });

  it("keeps a request that comes after a refusal waiting for the next check, then sends it", async () => {
    const { session, server } = signedInAs("token-of-the-refused-session");
    holdUntilVerified();
    sessionSettled("refused");
    const later = authedFetch("https://api.example.com/usage");
    await settle();
    expect(server).not.toHaveBeenCalled();
    session.token = "token-of-the-new-sign-in";
    sessionSettled("verified");
    expect((await later).status).toBe(200);
    expect(sentAuth(server)).toEqual(["Bearer token-of-the-new-sign-in"]);
  });

  it("gives up unsent after VERIFY_WAIT_MS", async () => {
    vi.useFakeTimers();
    const { server } = signedInAs("token");
    holdUntilVerified();
    const prompt = authedFetch("https://api.example.com/inference", { method: "POST" });
    const failed = expect(prompt).rejects.toBeInstanceOf(SessionRenewalUnavailableError);
    await vi.advanceTimersByTimeAsync(VERIFY_WAIT_MS);
    await failed;
    sessionSettled("verified");
    await vi.advanceTimersByTimeAsync(100);
    expect(server).not.toHaveBeenCalled();
  });

  it("drops a request cancelled while it waits, and never sends it", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    const stop = new AbortController();
    const prompt = authedFetch("https://api.example.com/inference", {
      method: "POST",
      signal: stop.signal,
    });
    stop.abort();
    await expect(prompt).rejects.toMatchObject({ name: "AbortError" });
    sessionSettled("verified");
    await settle();
    expect(server).not.toHaveBeenCalled();
  });

  it("is an ordinary signed-in process once the session is confirmed", async () => {
    const { server } = signedInAs("token");
    holdUntilVerified();
    sessionSettled("verified");
    sessionSettled("refused"); // a later lock is the 401 path's business, not this gate's
    const answer = await Promise.race([
      authedFetch("https://api.example.com/usage").then((res) => res.status),
      settle().then(() => "still waiting"),
    ]);
    expect(answer).toBe(200);
    expect(server).toHaveBeenCalledTimes(1);
  });
});

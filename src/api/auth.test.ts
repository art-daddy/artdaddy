import { afterEach, describe, expect, it, vi } from "vitest";

import {
  authedFetch,
  fetchExportPolicy,
  getAccessToken,
  hasSession,
  notifyAuthFailure,
  onAuthFailure,
  setClerkTokenProvider,
  setSessionRenewer,
  verifyAccess,
} from "./auth";
import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";

const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));

function resp(status: number, data: unknown = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  platformMock.name = "tauri";
  setClerkTokenProvider(null);
  setSessionRenewer(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("fresh export policy", () => {
  it("reads additions and removals on the next request, without caching", async () => {
    setClerkTokenProvider(async () => "token-a");
    let watermark = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        resp(200, {
          user_id: "user_a",
          watermark,
          end_card: true,
        }),
      ),
    );
    expect(await fetchExportPolicy("user_a")).toEqual({
      user_id: "user_a",
      watermark: false,
      end_card: true,
    });
    watermark = true;
    expect(await fetchExportPolicy("user_a")).toEqual({
      user_id: "user_a",
      watermark: true,
      end_card: true,
    });
  });

  it.each(["false", 0, null, undefined])(
    "does not infer an exemption from invalid policy %s",
    async (flag) => {
      setClerkTokenProvider(async () => "token-a");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => resp(200, { user_id: "user_a", watermark: flag, end_card: true })),
      );
      expect(await fetchExportPolicy("user_a")).toBeNull();
    },
  );

  it("does not accept a policy that would also remove the end card", async () => {
    setClerkTokenProvider(async () => "token-a");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(200, { user_id: "user_a", watermark: false, end_card: false })),
    );
    expect(await fetchExportPolicy("user_a")).toBeNull();
  });

  // A paid plan's additions (art-daddy/backlog#12). A field the app does not understand is left out, which is the full branding: an
  // export never loses part of its branding to a value it cannot read, and the rest of the policy (an exemption) still holds.
  it("reads a paid plan's mark size and switches, and leaves out any it cannot read", async () => {
    setClerkTokenProvider(async () => "token-a");
    let extra: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        resp(200, { user_id: "user_a", watermark: false, end_card: true, ...extra }),
      ),
    );
    for (const sent of [
      { watermark_scale: 0.5, watermark_optional: true, end_card_optional: true },
      { watermark_scale: 1, watermark_optional: false, end_card_optional: false },
    ]) {
      extra = sent;
      expect(await fetchExportPolicy("user_a")).toStrictEqual({
        user_id: "user_a",
        watermark: false,
        end_card: true,
        ...sent,
      });
    }
    for (const sent of [
      { watermark_scale: "0.5" },
      { watermark_scale: null },
      { watermark_scale: [0.5] },
      { watermark_optional: "true" },
      { watermark_optional: 1 },
      { end_card_optional: "yes" },
      { end_card_optional: null },
    ]) {
      extra = sent;
      expect(await fetchExportPolicy("user_a"), JSON.stringify(sent)).toStrictEqual({
        user_id: "user_a",
        watermark: false,
        end_card: true,
      });
    }
  });

  it("rejects another account's policy even when it is exempt", async () => {
    setClerkTokenProvider(async () => "token-b");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(200, { user_id: "user_a", watermark: false, end_card: true })),
    );
    expect(await fetchExportPolicy("user_b")).toBeNull();
  });

  it("rejects an ignored-cancellation reply after the session token changes", async () => {
    let token = "token-a";
    setClerkTokenProvider(async () => token);
    let answer!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            answer = resolve;
          }),
      ),
    );
    const pending = fetchExportPolicy("user_a");
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    token = "token-b";
    answer(resp(200, { user_id: "user_a", watermark: false, end_card: true }));
    expect(await pending).toBeNull();
  });

  it("bounds an unavailable policy and does not retain a later exemption", async () => {
    vi.useFakeTimers();
    setClerkTokenProvider(async () => "token-a");
    let answer!: (response: Response) => void;
    const send = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    vi.stubGlobal("fetch", send);
    const pending = fetchExportPolicy("user_a");
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toBeNull();
    answer(resp(200, { user_id: "user_a", watermark: false, end_card: true }));
    send.mockResolvedValue(resp(503));
    expect(await fetchExportPolicy("user_a")).toBeNull();
  });
});

/** The Authorization header of each request `f` was asked to send. */
const sentAuth = (f: ReturnType<typeof vi.fn>) =>
  f.mock.calls.map(
    (c) =>
      (((c as unknown[])[1] as RequestInit).headers as Record<string, string | undefined>)
        .Authorization,
  );

describe("Clerk token provider", () => {
  it("sends no auth header until Clerk has a session", async () => {
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);
    await authedFetch("https://api.example.com/x");
    expect(sentAuth(f)).toEqual([undefined]);
    expect(await getAccessToken()).toBeNull();
    expect(await hasSession()).toBe(false);
  });

  it("gets a fresh Clerk token for every request", async () => {
    let generation = 0;
    setClerkTokenProvider(async () => `jwt-${++generation}`);
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x");
    await authedFetch("https://api.example.com/x");

    expect(sentAuth(f)).toEqual(["Bearer jwt-1", "Bearer jwt-2"]);
  });

  it("trims the token and treats a blank one as no session", async () => {
    setClerkTokenProvider(async () => "  jwt  ");
    expect(await getAccessToken()).toBe("jwt");

    setClerkTokenProvider(async () => "   ");
    expect(await getAccessToken()).toBeNull();
    expect(await hasSession()).toBe(false);
  });

  it("does not let an old effect cleanup remove a newer provider", async () => {
    const removeOld = setClerkTokenProvider(async () => "old");
    setClerkTokenProvider(async () => "new");

    removeOld();

    expect(await getAccessToken()).toBe("new");
  });
});

// The server checks the token before it does any work, so a 401 means nothing ran and sending
// the request again cannot do anything twice. UJ-010: the round a stale token lost was the one
// the user was waiting on, and it was simply dropped.
describe("authedFetch", () => {
  function session(first: string) {
    let token = first;
    setClerkTokenProvider(async () => token);
    const renewer = vi.fn(async (refused: string | null) => {
      token = `${refused}-renewed`;
      return true;
    });
    setSessionRenewer(renewer);
    return renewer;
  }

  it("renews a refused session and sends the request once more, with the new token", async () => {
    const renewer = session("t1");
    const f = vi
      .fn()
      .mockResolvedValueOnce(resp(401))
      .mockResolvedValueOnce(resp(200, { ok: 1 }));
    vi.stubGlobal("fetch", f);

    const res = await authedFetch("https://api.example.com/inference", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"round":1}',
    });

    expect(res.status).toBe(200);
    expect(renewer).toHaveBeenCalledWith("t1");
    expect(sentAuth(f)).toEqual(["Bearer t1", "Bearer t1-renewed"]);
    // The same request, not a different one: method, body and the caller's own headers.
    const [a, b] = f.mock.calls.map((c) => (c as unknown[])[1] as RequestInit);
    expect([b.method, b.body]).toEqual([a.method, a.body]);
    expect((b.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("sends it at most twice: a second 401 is the answer", async () => {
    session("t1");
    const f = vi.fn(async () => resp(401));
    vi.stubGlobal("fetch", f);

    expect((await authedFetch("https://api.example.com/x")).status).toBe(401);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("does not send again when the session could not be renewed", async () => {
    session("t1").mockResolvedValue(false);
    const f = vi.fn(async () => resp(401));
    vi.stubGlobal("fetch", f);

    expect((await authedFetch("https://api.example.com/x")).status).toBe(401);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("leaves every other answer alone", async () => {
    const renewer = session("t1");
    for (const status of [200, 402, 403, 429, 500]) {
      const f = vi.fn(async () => resp(status));
      vi.stubGlobal("fetch", f);
      expect((await authedFetch("https://api.example.com/x")).status).toBe(status);
      expect(f).toHaveBeenCalledTimes(1);
    }
    expect(renewer).not.toHaveBeenCalled();
  });

  it("sends through the caller's own fetcher both times (a 429-retrying one)", async () => {
    session("t1");
    const send = vi.fn().mockResolvedValueOnce(resp(401)).mockResolvedValueOnce(resp(200));
    vi.stubGlobal("fetch", vi.fn());

    await authedFetch("https://api.example.com/x", {}, send);

    expect(sentAuth(send)).toEqual(["Bearer t1", "Bearer t1-renewed"]);
  });

  it("does not send again when the renewal itself fails", async () => {
    setClerkTokenProvider(async () => "t1");
    setSessionRenewer(async () => {
      throw new Error("keychain locked");
    });
    const f = vi.fn(async () => resp(401));
    vi.stubGlobal("fetch", f);

    expect((await authedFetch("https://api.example.com/x")).status).toBe(401);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("re-sends after a 401 that carried no body", async () => {
    session("t1");
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(resp(200));
    vi.stubGlobal("fetch", f);

    expect((await authedFetch("https://api.example.com/x")).status).toBe(200);
  });

  it("does not let an old effect cleanup remove a newer renewer", async () => {
    setClerkTokenProvider(async () => "t1");
    const old = vi.fn(async () => true);
    const newer = vi.fn(async () => false);
    const removeOld = setSessionRenewer(old);
    const removeNewer = setSessionRenewer(newer);
    removeOld();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(401)),
    );

    await authedFetch("https://api.example.com/x");
    expect(newer).toHaveBeenCalledTimes(1);

    removeNewer();
    await authedFetch("https://api.example.com/x");
    expect(newer).toHaveBeenCalledTimes(1);
    expect(old).not.toHaveBeenCalled();
  });

  it("sends nothing when a spent session cannot be renewed", async () => {
    setClerkTokenProvider(async () => {
      throw new Error("renewal unavailable");
    });
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await expect(authedFetch("https://api.example.com/x")).rejects.toThrow(/renewal unavailable/);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("verifyAccess", () => {
  it("returns true on 200 and sends the current Clerk token as a bearer token", async () => {
    setClerkTokenProvider(async () => "abc");
    const f = vi.fn(async () => resp(200, { ok: true }));
    vi.stubGlobal("fetch", f);
    expect(await verifyAccess()).toBe(true);
    const call = f.mock.calls[0] as unknown[];
    expect(String(call[0])).toContain("/auth/verify");
    expect(((call[1] as RequestInit).headers as Record<string, string>).Authorization).toBe(
      "Bearer abc",
    );
  });

  it("returns false on 401 (no/invalid session -> prompt sign-in)", async () => {
    setClerkTokenProvider(async () => "bad");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(401, { detail: "nope" })),
    );
    expect(await verifyAccess()).toBe(false);
  });

  it("treats 404 (ungated server) as open", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(404)),
    );
    expect(await verifyAccess()).toBe(true);
  });

  // Distinguishes "can't currently tell" (server-side ClerkUnavailable, or any other
  // non-401 failure) from "invalid session" — the caller (store/auth.ts) maps this to
  // "offline", not "locked", so a transient outage doesn't bounce a signed-in user.
  it("throws on a network/other error (server unreachable, or Clerk verification unavailable)", async () => {
    setClerkTokenProvider(async () => "x");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => resp(503)),
    );
    await expect(verifyAccess()).rejects.toThrow(/503/);
  });

  it("omits the auth header when Clerk has no session", async () => {
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);
    await verifyAccess();
    expect(sentAuth(f)).toEqual([undefined]);
  });

  it("renews a refused token before answering 'locked'", async () => {
    let token = "stale";
    setClerkTokenProvider(async () => token);
    setSessionRenewer(async () => {
      token = "renewed";
      return true;
    });
    const f = vi.fn().mockResolvedValueOnce(resp(401)).mockResolvedValueOnce(resp(200));
    vi.stubGlobal("fetch", f);

    expect(await verifyAccess()).toBe(true);
  });
});

// The server tags its error reports with the app's version (server/observability.py), so a failure there reads per
// release of the app. Every request goes through authedFetch, so this is the one place that has to say it.
describe("the app's version on every request", () => {
  const versionSent = (f: ReturnType<typeof vi.fn>) =>
    f.mock.calls.map(
      (c) =>
        (((c as unknown[])[1] as RequestInit).headers as Record<string, string | undefined>)[
          "X-Client-Version"
        ],
    );

  const headersOf = (f: ReturnType<typeof vi.fn>, call = 0) =>
    ((f.mock.calls[call] as unknown[])[1] as RequestInit).headers as Record<string, string>;

  it("is sent with a session and without one", async () => {
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x");
    setClerkTokenProvider(async () => "t1");
    await authedFetch("https://api.example.com/x");

    expect(versionSent(f)).toEqual([__ARTDADDY_RELEASE__, __ARTDADDY_RELEASE__]);
  });

  // WebKit, with nothing listening, reports a failed preflight as an uncaught error, which failed the browser boot
  // test in that engine on all four CI platforms. What the web build sends is what the browser acts on.
  it("is not sent from the web build: a signed-out request there has no header that makes a browser ask first", async () => {
    platformMock.name = "web";
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x");

    expect(Object.keys(headersOf(f))).toEqual([]);
  });

  it("is not sent from the web build with a session either: the token is the only header it adds", async () => {
    platformMock.name = "web";
    setClerkTokenProvider(async () => "t1");
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x");

    expect(Object.keys(headersOf(f))).toEqual(["Authorization"]);
  });

  it("rides on the request sent again after the session is renewed", async () => {
    setClerkTokenProvider(async () => "t1");
    setSessionRenewer(async () => true);
    const f = vi.fn().mockResolvedValueOnce(resp(401)).mockResolvedValueOnce(resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x");

    expect(f).toHaveBeenCalledTimes(2);
    expect(versionSent(f)).toEqual([__ARTDADDY_RELEASE__, __ARTDADDY_RELEASE__]);
  });

  it("keeps the caller's own headers, and a caller cannot change which version is reported", async () => {
    const f = vi.fn(async () => resp(200));
    vi.stubGlobal("fetch", f);

    await authedFetch("https://api.example.com/x", {
      headers: { "Content-Type": "application/json", "X-Client-Version": "artdaddy@9.9.9" },
    });

    const headers = ((f.mock.calls[0] as unknown[])[1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Client-Version"]).toBe(__ARTDADDY_RELEASE__);
  });
});

// One door: a request that carries a token anywhere else skips the renewal and the second try.
describe("the authenticated door", () => {
  it(
    "is the only place a request gets an Authorization header",
    async () => {
      const { readdirSync, statSync } = await import("node:fs");
      const { join } = await import("node:path");
      const src = join(__dirname, "..");
      const walk = (dir: string, out: string[] = []): string[] => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p, out);
          else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(name)) out.push(p);
        }
        return out;
      };
      const carriesToken = /\bAuthorization\b\s*:|Bearer \$\{|authHeaders\(/;
      const files = walk(src);
      const read = await readAhead(files);
      const offenders = files
        .map((f) => f.slice(src.length + 1).replace(/\\/g, "/"))
        .filter((rel) => rel !== "api/auth.ts")
        .filter((rel) => carriesToken.test(read(join(src, rel))));
      expect(offenders).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );

  it(
    "is also the only place the app's version is added",
    async () => {
      const { readdirSync, statSync } = await import("node:fs");
      const { join } = await import("node:path");
      const src = join(__dirname, "..");
      const walk = (dir: string, out: string[] = []): string[] => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p, out);
          else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(name)) out.push(p);
        }
        return out;
      };
      const files = walk(src);
      const read = await readAhead(files);
      const offenders = files
        .map((f) => f.slice(src.length + 1).replace(/\\/g, "/"))
        .filter((rel) => rel !== "api/auth.ts")
        .filter((rel) => /x-client-version/i.test(read(join(src, rel))));
      expect(offenders).toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );
});

describe("auth failure listeners", () => {
  it("notifies subscribers and stops after unsubscribe", () => {
    const hit = vi.fn();
    const off = onAuthFailure(hit);
    notifyAuthFailure();
    expect(hit).toHaveBeenCalledTimes(1);
    off();
    notifyAuthFailure();
    expect(hit).toHaveBeenCalledTimes(1);
  });
});

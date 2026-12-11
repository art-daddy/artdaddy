// The computer's hash and the rules about when and where it may go. It is OFF until the server asks for it: today's
// server never does, so no request carries it and the desktop is never asked for it. Once a server asks, it goes only to
// that server, only with a signed-in session, and never in place of a hash the computer cannot give. And it belongs to
// the account and server that asked: any change drops the permission AND the hash read for it, so the next account or
// server gets a fresh read, and a read still out at the change is not handed on.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: { name: "tauri" as "tauri" | "web" },
  invoke: vi.fn(),
}));

vi.mock("../platform", () => ({ platform: mocks.platform }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { apiBase, setApiBase } from "./config";
import { authedFetch, setClerkTokenProvider, setSessionRenewer } from "./auth";
import {
  DEVICE_HEADER,
  __resetDeviceHash,
  deviceHash,
  deviceHashWanted,
  devicePermit,
  isOurApi,
  noteDeviceHashAnswer,
  type DevicePermit,
} from "./device";
import { identityChanged, identityEpoch } from "./identity";
import { clearUsage, refreshUsage } from "./usage";

const HASH = "a".repeat(32) + "0123456789abcdef".repeat(2);

beforeEach(() => {
  mocks.platform.name = "tauri";
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue(HASH);
  __resetDeviceHash();
});
afterEach(() => {
  setClerkTokenProvider(null);
  setSessionRenewer(null);
  setApiBase(null);
  __resetDeviceHash();
});

const ok = () => new Response("{}", { status: 200 });
type SendMock = ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
const sent = (send: SendMock, call = 0) =>
  send.mock.calls[call][1].headers as Record<string, string>;
const sender = () => vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => ok());

/** The server in use asks for the hash, for the account signed in now (what a /usage reply saying send does). */
const ask = (send = true) => noteDeviceHashAnswer(send, apiBase(), identityEpoch());
/** Asked, and the permission a request to that server now goes under. */
const permitNow = (): DevicePermit => {
  ask();
  return devicePermit(`${apiBase()}/x`)!;
};

describe("deviceHash", () => {
  it("is null in a browser, and never asks the desktop", async () => {
    mocks.platform.name = "web";
    expect(await deviceHash(permitNow())).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("is the 64 hex characters the desktop answers with", async () => {
    expect(await deviceHash(permitNow())).toBe(HASH);
    expect(mocks.invoke).toHaveBeenCalledWith("device_hash");
  });

  it("is read once per permission, even when several requests ask together", async () => {
    const permit = permitNow();
    const answers = await Promise.all([deviceHash(permit), deviceHash(permit), deviceHash(permit)]);
    expect(answers).toEqual([HASH, HASH, HASH]);
    expect(await deviceHash(permit)).toBe(HASH);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("is read afresh under a new permission: another account, or another server", async () => {
    expect(await deviceHash(permitNow())).toBe(HASH);
    identityChanged(); // a sign-out, a sign-in
    expect(await deviceHash(permitNow())).toBe(HASH);
    setApiBase("https://other.example.com");
    expect(await deviceHash(permitNow())).toBe(HASH);
    expect(mocks.invoke).toHaveBeenCalledTimes(3);
  });

  it("a read still out when the permission ends is not handed to the next one", async () => {
    let release!: (value: string) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    const old = deviceHash(permitNow());
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    identityChanged();
    const next = permitNow();
    const fresh = deviceHash(next);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(2));
    release(HASH);
    expect(await old).toBe(HASH); // its own caller checks its permission before using it
    expect(await fresh).toBe(HASH);
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(devicePermit(`${apiBase()}/x`)).toBe(next);
  });

  it.each([
    ["the account signs out or in", () => identityChanged()],
    ["the session is found gone", () => clearUsage()],
    ["the app is pointed at another server", () => setApiBase("https://other.example.com")],
    [
      "the server's newest reply stops asking",
      () => noteDeviceHashAnswer(false, apiBase(), identityEpoch()),
    ],
  ])(
    "asks the desktop nothing at all when the permission ends before the call goes out: %s",
    async (_when, end) => {
      const reading = deviceHash(permitNow());
      end();
      const hash = await reading;
      expect(mocks.invoke).not.toHaveBeenCalled();
      expect(hash).toBeNull();
    },
  );

  it("is null for anything that is not exactly a lowercase 64-digit hash (nothing odd is sent)", async () => {
    for (const bad of [
      null,
      undefined,
      "",
      "abc",
      HASH.slice(1),
      `${HASH}0`,
      HASH.toUpperCase(),
      `${HASH.slice(0, 63)}g`,
      ` ${HASH}`,
      `${HASH}\n`,
      42,
      {},
      [HASH],
    ]) {
      __resetDeviceHash();
      mocks.invoke.mockResolvedValue(bad);
      expect(await deviceHash(permitNow()), JSON.stringify(bad)).toBeNull();
    }
  });

  it("remembers, while the permission lasts, that this computer has no usable ID (no hammering the desktop)", async () => {
    mocks.invoke.mockResolvedValue(null);
    const permit = permitNow();
    expect(await deviceHash(permit)).toBeNull();
    expect(await deviceHash(permit)).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("asks again after a failed call, because the app may still have been starting", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("not ready")).mockResolvedValue(HASH);
    const permit = permitNow();
    expect(await deviceHash(permit)).toBeNull();
    expect(await deviceHash(permit)).toBe(HASH);
  });
});

describe("isOurApi", () => {
  const base = "https://api.example.com";

  it("accepts the API's own origin, whatever path follows", () => {
    expect(isOurApi("https://api.example.com/billing/state", base)).toBe(true);
    expect(isOurApi("https://api.example.com", base)).toBe(true);
    expect(isOurApi("https://api.example.com/x", "https://api.example.com/v1")).toBe(true);
  });

  it("refuses every lookalike a prefix test would accept", () => {
    for (const url of [
      "https://api.example.com.evil.net/billing",
      "https://api.example.com@example.org/billing",
      "https://api.example.com:8443/billing",
      "http://api.example.com/billing",
      "https://evil.net/https://api.example.com/",
      "https://xapi.example.com/billing",
      "//api.example.com.evil.net/billing",
      "/billing/state",
      "",
    ]) {
      expect(isOurApi(url, base), url).toBe(false);
    }
  });

  it("refuses when there is no usable API address to compare with", () => {
    for (const bad of ["", "not a url", "data:text/plain,hi", "file:///c:/x", "http://["]) {
      expect(isOurApi("https://api.example.com/x", bad), bad).toBe(false);
    }
  });

  it("never takes two addresses with no origin of their own for the same server", () => {
    expect(isOurApi("file:///c:/y", "file:///c:/x")).toBe(false);
    expect(isOurApi("data:text/plain,a", "data:text/plain,b")).toBe(false);
    expect(isOurApi("http://[", "https://api.example.com")).toBe(false);
  });

  it("only ever accepts a URL whose parsed origin is ours (property)", () => {
    fc.assert(
      fc.property(fc.webUrl(), (url) => {
        expect(isOurApi(url, base)).toBe(new URL(url).origin === "https://api.example.com");
      }),
      { numRuns: 300 },
    );
  });

  // A dev proxy can set VITE_API_BASE_URL=/api, so the "API origin" is the page's own.
  it("follows a relative API address (a dev proxy) to the page's own origin", () => {
    expect(isOurApi("/api/usage", "/api")).toBe(true);
    expect(isOurApi(`${location.origin}/api/usage`, "/api")).toBe(true);
  });

  it("with a relative API address, still refuses every other origin", () => {
    for (const url of [
      "//evil.net/api/usage",
      "https://evil.net/api/usage",
      "http://localhost.evil.net:3000/api/usage",
      "http://localhost:1/api/usage",
      "\\\\evil.net\\api\\usage",
    ]) {
      expect(isOurApi(url, "/api"), url).toBe(false);
    }
  });

  it("a relative URL is never a real server's, however the server is written", () => {
    for (const server of [
      "https://api.example.com",
      "https://api.example.com/v1",
      "http://127.0.0.1:8000",
    ]) {
      for (const url of ["/billing/state", "billing/state", "?x=1", "#x", ""]) {
        expect(isOurApi(url, server), `${server} ${JSON.stringify(url)}`).toBe(false);
      }
    }
  });
});

describe("the switch: off until the server asks", () => {
  it("is off from the start: a signed-in call to our own server carries no hash, and the desktop is never asked", async () => {
    setClerkTokenProvider(async () => "jwt-1");
    const send = sender();
    await authedFetch(`${apiBase()}/usage`, {}, send);
    expect(Object.keys(sent(send)).sort()).toEqual(["Authorization", "X-Client-Version"]);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(deviceHashWanted(`${apiBase()}/usage`)).toBe(false);
  });

  it("turns on only when asked, for the server that asked, and says when it turned on", () => {
    expect(ask(false)).toBe(false);
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);
    expect(ask(true)).toBe(true);
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(true);
    expect(ask(true)).toBe(false); // already on: not a new turn-on
    expect(ask(false)).toBe(false);
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);
  });

  it("goes off when the account signs out or in, and when the app is pointed at another server, even back again", () => {
    ask();
    identityChanged();
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);

    ask();
    clearUsage();
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);

    ask();
    setApiBase("https://other.example.com");
    expect(deviceHashWanted("https://other.example.com/x")).toBe(false);
    setApiBase(null);
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);
  });

  it("ignores an answer from a server the app no longer talks to (a reply still on its way when the server changed)", () => {
    const first = apiBase();
    const before = identityEpoch();
    setApiBase("https://other.example.com");
    expect(noteDeviceHashAnswer(true, first, before)).toBe(false);
    expect(deviceHashWanted("https://other.example.com/x")).toBe(false);
    expect(deviceHashWanted(`${first}/x`)).toBe(false);
    // The server the app now talks to is heard, and only for itself.
    expect(noteDeviceHashAnswer(true, "https://other.example.com", identityEpoch())).toBe(true);
    expect(deviceHashWanted("https://other.example.com/x")).toBe(true);
    expect(deviceHashWanted(`${first}/x`)).toBe(false);
  });

  it("ignores an answer sent for an account that has since signed out, even from the same server", () => {
    const before = identityEpoch();
    identityChanged();
    expect(noteDeviceHashAnswer(true, apiBase(), before)).toBe(false);
    expect(deviceHashWanted(`${apiBase()}/x`)).toBe(false);
  });
});

describe("the header on a request, once a server asked", () => {
  beforeEach(() => {
    ask();
  });

  it("rides along with a signed-in call to that server, next to the session, under the name the server reads", async () => {
    setClerkTokenProvider(async () => "jwt-1");
    const send = sender();
    await authedFetch(`${apiBase()}/usage`, { headers: { Accept: "application/json" } }, send);
    expect(sent(send)).toEqual({
      Accept: "application/json",
      Authorization: "Bearer jwt-1",
      "X-Client-Version": "artdaddy@test",
      "X-ArtDaddy-Device": HASH,
    });
  });

  it("is absent on a call with no session (nothing identifies an anonymous caller)", async () => {
    const send = sender();
    await authedFetch(`${apiBase()}/usage`, {}, send);
    expect(sent(send)[DEVICE_HEADER]).toBeUndefined();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("is absent on a call to any other host, signed in or not", async () => {
    setClerkTokenProvider(async () => "jwt-1");
    for (const url of [
      "https://example.com/x",
      `${apiBase()}.evil.net/x`,
      "https://checkout.dodopayments.com/x",
    ]) {
      const send = sender();
      await authedFetch(url, {}, send);
      expect(sent(send)[DEVICE_HEADER], url).toBeUndefined();
    }
  });

  it("is absent when this computer has no usable ID: nothing takes its place", async () => {
    mocks.invoke.mockResolvedValue(null);
    setClerkTokenProvider(async () => "jwt-1");
    const send = sender();
    await authedFetch(`${apiBase()}/usage`, {}, send);
    expect(Object.keys(sent(send)).sort()).toEqual(["Authorization", "X-Client-Version"]);
  });

  it("is absent in a browser", async () => {
    mocks.platform.name = "web";
    setClerkTokenProvider(async () => "jwt-1");
    const send = sender();
    await authedFetch(`${apiBase()}/usage`, {}, send);
    expect(sent(send)[DEVICE_HEADER]).toBeUndefined();
  });

  it("stays home when the account signs out while the hash is being read", async () => {
    setClerkTokenProvider(async () => "jwt-1");
    let release!: (value: string) => void;
    mocks.invoke.mockImplementation(() => new Promise<string>((resolve) => (release = resolve)));
    const send = sender();
    const request = authedFetch(`${apiBase()}/usage`, {}, send);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled());
    clearUsage();
    release(HASH);
    await request;
    expect(sent(send)[DEVICE_HEADER]).toBeUndefined();
  });

  it("is on the retry after a refused session too, because the retry is the call that counts", async () => {
    let n = 0;
    setClerkTokenProvider(async () => `jwt-${++n}`);
    setSessionRenewer(async () => true);
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(ok());
    const res = await authedFetch(`${apiBase()}/usage`, {}, send);
    expect(res.status).toBe(200);
    expect(sent(send, 0)[DEVICE_HEADER]).toBe(HASH);
    expect(sent(send, 1)[DEVICE_HEADER]).toBe(HASH);
    expect(sent(send, 1).Authorization).toBe("Bearer jwt-2");
  });
});

describe("the switch, as /usage sets it", () => {
  const usageReply = (extra: Record<string, unknown>) =>
    new Response(
      JSON.stringify({ metered: true, used: 1, limit: 100, remaining: 99, over: false, ...extra }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  /** Serve /usage with `extra`, read it the way the app does, and return the headers of every request made. */
  async function readUsage(...extras: Record<string, unknown>[]) {
    const seen: Headers[] = [];
    let i = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return usageReply(extras[Math.min(i++, extras.length - 1)]);
      }),
    );
    setClerkTokenProvider(async () => "jwt-1");
    await refreshUsage();
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    // Let a read the reply asked for go out too.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return seen;
  }

  it("stays off for today's server, which says nothing: no request carries the hash, the desktop is never asked", async () => {
    const seen = await readUsage({});
    const after = await readUsage({});
    for (const headers of [...seen, ...after]) expect(headers.has(DEVICE_HEADER)).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("stays off for every answer that is not exactly send (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.jsonValue().filter((value) => value !== "send"),
        async (answer) => {
          __resetDeviceHash();
          mocks.invoke.mockClear();
          const seen = await readUsage({ device_hash: answer }, { device_hash: answer });
          const again = await readUsage({ device_hash: answer });
          for (const headers of [...seen, ...again]) expect(headers.has(DEVICE_HEADER)).toBe(false);
          expect(mocks.invoke).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 60 },
    );
  });

  it("turns on when the server says send, reads once more with it, and goes off when a later reply stops asking", async () => {
    const seen = await readUsage({ device_hash: "send" }, { device_hash: "send" });
    // The reply that asked was sent without the hash; the read it triggers carries it.
    expect(seen[0].has(DEVICE_HEADER)).toBe(false);
    expect(seen).toHaveLength(2);
    expect(seen[1].get(DEVICE_HEADER)).toBe(HASH);
    const later = await readUsage({}, {});
    expect(later[0].get(DEVICE_HEADER)).toBe(HASH); // sent before the reply that stopped asking
    const after = await readUsage({});
    expect(after.every((headers) => !headers.has(DEVICE_HEADER))).toBe(true);
  });

  it("an unmetered account's reply asks for nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ metered: false }), { status: 200 })),
    );
    setClerkTokenProvider(async () => "jwt-1");
    ask();
    await refreshUsage();
    expect(deviceHashWanted(`${apiBase()}/usage`)).toBe(false);
  });
});

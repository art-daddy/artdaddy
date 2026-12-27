// The editor opens before the saved sign-in is confirmed (art-daddy/backlog#224) only when this PC was signed in on this
// server last time and this build was found supported there last time. Either way nothing that carries the account goes
// out before the check, and the renewal may bring back only the account the editor was opened for.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogIdentity } from "../contract";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const platformMock = vi.hoisted(() => ({ name: "tauri" as "tauri" | "web" }));
vi.mock("../platform", () => ({ platform: platformMock }));
const server = vi.hoisted(() => ({ base: "https://api.example.com" }));
vi.mock("./config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config")>()),
  apiBase: () => server.base,
}));
// The build check of the start before goes straight to the stand-in server; the gate in authedFetch is tested on its own.
vi.mock("./auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth")>()),
  authedFetch: (url: string, init: RequestInit) => fetch(url, init),
}));

/** What the stand-in server answers. */
const answers = { supported: true, renewedFor: "user_a" };
/** A token as the server mints it for `sub`. Unsigned: nothing here verifies it. */
const tokenFor = (sub: string) =>
  `h.${Buffer.from(JSON.stringify({ sub, iat: 1, exp: 4_000_000_000 })).toString("base64url")}.s`;

beforeEach(() => {
  localStorage.clear();
  platformMock.name = "tauri";
  server.base = "https://api.example.com";
  answers.supported = true;
  answers.renewedFor = "user_a";
  let saved: string | null = "rt-saved";
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args?: { token?: string }) => {
    if (cmd === "load_refresh_token") return saved;
    if (cmd === "store_refresh_token") saved = args?.token ?? null;
    if (cmd === "clear_refresh_token") saved = null;
    return undefined;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body = url.endsWith("/client/compatibility")
        ? {
            catalog_id: catalogIdentity(),
            supported: answers.supported,
            required_update: !answers.supported,
          }
        : url.endsWith("/auth/desktop/refresh")
          ? {
              access_token: tokenFor(answers.renewedFor),
              refresh_token: `rt-${answers.renewedFor}`,
              expires_in: 900,
            }
          : {};
      return new Response(JSON.stringify(body));
    }),
  );
});

let release: (() => void) | null = null;
afterEach(() => {
  release?.();
  release = null;
  vi.unstubAllGlobals();
});

/** The start before this one: what it left behind, as the app leaves it. */
async function before(left: { supported?: boolean; signedIn?: string }) {
  vi.resetModules();
  if (left.supported !== undefined) {
    answers.supported = left.supported;
    const { useCompatibility } = await import("../update/compatibility");
    await useCompatibility.getState().check();
    answers.supported = true;
  }
  if (left.signedIn) (await import("./signInHint")).writeSignInHint(left.signedIn);
}

/** This start, up to its decision, as src/main.tsx makes it before the first render. */
async function start() {
  vi.resetModules();
  const early = await import("./earlyStart");
  const gate = await import("./sessionGate");
  release = () => gate.__testing.reset();
  const app = {
    early,
    gate,
    desktop: await import("./desktopAuth"),
    auth: (await import("../store/auth")).useAuth,
    compatibility: (await import("../update/compatibility")).useCompatibility,
  };
  return { ...app, opened: early.decideEarlyStart() };
}

/** Whether a request that carries the account would go out now. */
async function wouldSend(gate: typeof import("./sessionGate")): Promise<boolean> {
  let sent = false;
  void gate.whenSessionVerified().then(
    () => (sent = true),
    () => undefined,
  );
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return sent;
}

describe("decideEarlyStart", () => {
  it("opens the editor at once for the account signed in last time, and holds the account's requests", async () => {
    await before({ supported: true, signedIn: "user_a" });
    const app = await start();
    expect(app.opened).toBe(true);
    expect(app.auth.getState().early).toBe(true);
    expect(app.compatibility.getState().status).toBe("allowed");
    expect(app.early.earlyAccount()).toBe("user_a");
    expect(await wouldSend(app.gate)).toBe(false);
  });

  it("does not take another account's session from the renewal", async () => {
    await before({ supported: true, signedIn: "user_a" });
    const app = await start();
    answers.renewedFor = "user_b";
    await expect(app.desktop.refreshDesktopSession()).resolves.toMatchObject({
      status: "invalid",
    });
    expect(app.desktop.getUserId()).toBeNull();
  });

  it("takes the session of the account it opened for", async () => {
    await before({ supported: true, signedIn: "user_a" });
    const app = await start();
    await expect(app.desktop.refreshDesktopSession()).resolves.toMatchObject({
      status: "refreshed",
    });
    expect(app.desktop.getUserId()).toBe("user_a");
  });

  it.each([
    ["nobody was signed in last time", { supported: true }, "tauri"],
    ["this build was never checked on this server", { signedIn: "user_a" }, "tauri"],
    ["this build was refused last time", { supported: false, signedIn: "user_a" }, "tauri"],
    ["it runs in the browser", { supported: true, signedIn: "user_a" }, "web"],
  ] as const)("waits for the check as before when %s", async (_, left, platformName) => {
    await before(left);
    platformMock.name = platformName;
    const app = await start();
    expect(app.opened).toBe(false);
    expect(app.auth.getState().early).toBe(false);
    expect(app.compatibility.getState().status).toBe("checking");
    // The app holds an account's requests until the server's yes on every start, early or not; the browser never does.
    expect(await wouldSend(app.gate)).toBe(platformName === "web");
  });

  it("does not open on the sign-in another server had", async () => {
    server.base = "https://other.example.com";
    await before({ supported: true, signedIn: "user_a" });
    server.base = "https://api.example.com";
    await before({ supported: true });
    const app = await start();
    expect(app.opened).toBe(false);
    expect(app.auth.getState().early).toBe(false);
  });

  it("decides once: a sign-in later in a start that waited does not open the editor early", async () => {
    await before({ supported: true });
    const app = await start();
    expect(app.opened).toBe(false);
    (await import("./signInHint")).writeSignInHint("user_a");
    expect(app.early.decideEarlyStart()).toBe(false);
    expect(app.auth.getState().early).toBe(false);
  });
});

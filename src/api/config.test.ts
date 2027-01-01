// The invariant: every request goes to the CURRENTLY configured server, read at
// call time. A stale snapshot is the whole failure mode here — the app would keep
// talking to the old backend while the UI showed the new one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("api base configuration", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  async function load() {
    return import("./config");
  }

  it("falls back to the build default with nothing stored", async () => {
    const { apiBase, defaultApiBase, isApiBaseOverridden } = await load();
    expect(apiBase()).toBe(defaultApiBase());
    expect(isApiBaseOverridden()).toBe(false);
    expect(apiBase().endsWith("/")).toBe(false);
  });

  it("a stored override survives a restart", async () => {
    localStorage.setItem("artdaddy.api_base", "https://alpha.example.com");
    const { apiBase, isApiBaseOverridden } = await load();
    expect(apiBase()).toBe("https://alpha.example.com");
    expect(isApiBaseOverridden()).toBe(true);
  });

  it("takes effect immediately, without a reload", async () => {
    const { apiBase, setApiBase } = await load();
    const before = apiBase();
    setApiBase("https://new.example.com");
    expect(apiBase()).toBe("https://new.example.com");
    expect(apiBase()).not.toBe(before);
  });

  it("strips trailing slashes so paths can't double up", async () => {
    const { apiBase, setApiBase } = await load();
    setApiBase("https://alpha.example.com///");
    expect(apiBase()).toBe("https://alpha.example.com");
    expect(`${apiBase()}/health`).toBe("https://alpha.example.com/health");
  });

  it("reset returns to the build default and forgets the override", async () => {
    const { apiBase, defaultApiBase, isApiBaseOverridden, setApiBase } = await load();
    setApiBase("https://alpha.example.com");
    setApiBase(null);
    expect(apiBase()).toBe(defaultApiBase());
    expect(isApiBaseOverridden()).toBe(false);
    expect(localStorage.getItem("artdaddy.api_base")).toBeNull();
  });

  it.each([
    ["", "empty"],
    ["   ", "whitespace"],
    ["alpha.example.com", "no scheme"],
    ["ftp://alpha.example.com", "wrong scheme"],
    ["javascript:alert(1)", "script url"],
    ["not a url at all", "garbage"],
  ])("rejects %s (%s) instead of storing it", async (bad) => {
    const { apiBase, setApiBase } = await load();
    const before = apiBase();
    expect(() => setApiBase(bad)).toThrow();
    expect(apiBase()).toBe(before); // a rejected value must not be applied
  });

  it("notifies subscribers only when the server actually changes", async () => {
    const { setApiBase, onApiBaseChange } = await load();
    const seen: string[] = [];
    onApiBaseChange((b) => seen.push(b));
    setApiBase("https://alpha.example.com");
    setApiBase("https://alpha.example.com/"); // normalises to the same origin
    expect(seen).toEqual(["https://alpha.example.com"]);
  });
});

// Which server a build talks to when nothing is stored (art-daddy/backlog#442): the production server only in the shipped
// app, a production-mode page in a shell that says it is the shipped app's production build (src-tauri/src/
// build_profile.rs tells the page before it runs). A test build's shell (`tauri dev`, `tauri build --debug`, a lane's
// build, a release build under a QA identifier), a page with no shell, the dev server's pages and every other mode talk
// to the local one. VITE_API_BASE_URL still wins, so the lanes and the release workflows that set it keep the server
// they name.
describe("the server a build talks to by default", () => {
  // Our own name for the production server, not the hosting provider's, which earlier apps call (src/api/config.ts).
  const PRODUCTION = "https://api.artdaddy.app";
  const LOCAL = "http://127.0.0.1:8000";
  /** What the shell tells the page (build_profile.rs `page_script`), or no shell at all. */
  const SHELLS = [{ production: true }, { production: false }, undefined] as const;

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A page built in `mode`, with VITE_API_BASE_URL set to `configured` (or not set), in the shell `shell` says. */
  async function pageBuilt(
    mode: string,
    configured: string | undefined,
    shell: (typeof SHELLS)[number],
  ) {
    vi.resetModules();
    vi.stubEnv("MODE", mode);
    vi.stubEnv("VITE_API_BASE_URL", configured);
    vi.stubGlobal("__ARTDADDY_BUILD__", shell);
    const { apiBase, defaultApiBase } = await import("./config");
    return { first: apiBase(), shipped: defaultApiBase() };
  }

  it("is the production server, by our own name, in the shipped app", async () => {
    // Written out: the release workflows set the same address (brand.drift.test.ts), and only a new app moves an
    // installed app's server.
    expect(await pageBuilt("production", undefined, { production: true })).toEqual({
      first: PRODUCTION,
      shipped: PRODUCTION,
    });
  });

  it("sends the shipped app's requests to our own name, and never tries a failed one again under another", async () => {
    // The outcome, not the setting: the address a real request leaves with.
    vi.stubEnv("MODE", "production");
    vi.stubEnv("VITE_API_BASE_URL", undefined);
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: true });
    const { api } = await import("./client");
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        sent.push(url);
        return new Response('{"ok":true}', { status: 200 });
      }),
    );
    await api.health();
    expect(sent).toEqual([`${PRODUCTION}/health`]);

    // Our name not answering (no record yet, a bad certificate, an outage) is no reason to try the hosting provider's:
    // once the server moves, that name reaches the old one.
    sent.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        sent.push(url);
        throw new TypeError("Failed to fetch");
      }),
    );
    await expect(api.health()).rejects.toThrow("Failed to fetch");
    expect(sent).toEqual([`${PRODUCTION}/health`]);
  });

  it("is the local server for the shipped app's page in a test build's shell (a release build under a QA identifier, `tauri build --debug`)", async () => {
    expect(await pageBuilt("production", undefined, { production: false })).toEqual({
      first: LOCAL,
      shipped: LOCAL,
    });
  });

  it("is the local server for a production-mode page with no shell to say it is the shipped app", async () => {
    expect(await pageBuilt("production", undefined, undefined)).toEqual({
      first: LOCAL,
      shipped: LOCAL,
    });
  });

  it.each(["development", "e2e", "test", "staging", ""])(
    "is the local server for a bundle built in mode %j, never production, whatever the shell says",
    async (mode) => {
      for (const shell of SHELLS)
        expect(await pageBuilt(mode, undefined, shell), JSON.stringify(shell)).toEqual({
          first: LOCAL,
          shipped: LOCAL,
        });
    },
  );

  it("is whatever VITE_API_BASE_URL names, in every mode and every shell", async () => {
    for (const mode of ["production", "development", "e2e"]) {
      for (const shell of SHELLS) {
        for (const configured of [
          "http://127.0.0.1:8790",
          `${PRODUCTION}/`,
          "https://alpha.example.com",
        ]) {
          const named = configured.replace(/\/+$/, "");
          expect(
            await pageBuilt(mode, configured, shell),
            `${mode} ${JSON.stringify(shell)} ${configured}`,
          ).toEqual({ first: named, shipped: named });
        }
      }
    }
  });
});

// The testers' app talks to the one server its build names: nothing typed, stored or left out of its build sends a request
// to the production server, under either of its names.
describe("the testers' app keeps to its own server", () => {
  const THEIRS = "https://testers.example.com";
  const PRODUCTION = ["https://api.artdaddy.app", "https://API.artdaddy.app:443/"];
  const EARLIER = "https://akaru-server.ambitioustree-4d826744.centralindia.azurecontainerapps.io";

  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
    vi.stubEnv("MODE", "production");
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: false, tester: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    localStorage.clear();
  });

  /** Where a real request of a tester build that names `configured` goes. */
  async function requestGoesTo(configured: string | undefined): Promise<string> {
    vi.resetModules();
    vi.stubEnv("VITE_API_BASE_URL", configured);
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        sent.push(url);
        return new Response('{"ok":true}', { status: 200 });
      }),
    );
    const { api } = await import("./client");
    await api.health();
    expect(sent).toHaveLength(1);
    return sent[0];
  }

  it("asks the server its build names, whatever address the page has stored", async () => {
    for (const stored of [...PRODUCTION, EARLIER, "https://elsewhere.example.com"]) {
      localStorage.setItem("artdaddy.api_base", stored);
      expect(await requestGoesTo(THEIRS), stored).toBe(`${THEIRS}/health`);
    }
  });

  it("takes no other address while it runs, and says so", async () => {
    vi.stubEnv("VITE_API_BASE_URL", THEIRS);
    const { apiBase, isApiBaseOverridden, serverIsFixed, setApiBase } = await import("./config");
    expect(serverIsFixed()).toBe(true);
    for (const typed of [...PRODUCTION, EARLIER, "https://elsewhere.example.com"]) {
      expect(() => setApiBase(typed), typed).toThrow(/test build/);
      expect(apiBase()).toBe(THEIRS);
    }
    setApiBase(null);
    expect(apiBase()).toBe(THEIRS);
    expect(isApiBaseOverridden()).toBe(false);
    expect(localStorage.getItem("artdaddy.api_base")).toBeNull();
  });

  it("reaches no server when its build names production by mistake, and the local one when it names none", async () => {
    for (const configured of [...PRODUCTION, `${EARLIER}/`]) {
      // No computer can have a name that ends in `.invalid`.
      expect(new URL(await requestGoesTo(configured)).hostname, configured).toMatch(/\.invalid$/);
    }
    expect(await requestGoesTo(undefined)).toBe("http://127.0.0.1:8000/health");
  });

  it("is the testers' app alone that keeps to one server", async () => {
    for (const shell of [{ production: true }, { production: false }, undefined]) {
      vi.resetModules();
      localStorage.clear();
      vi.stubGlobal("__ARTDADDY_BUILD__", shell);
      vi.stubEnv("VITE_API_BASE_URL", THEIRS);
      const { apiBase, serverIsFixed, setApiBase } = await import("./config");
      expect(serverIsFixed()).toBe(false);
      setApiBase("https://elsewhere.example.com");
      expect(apiBase(), JSON.stringify(shell)).toBe("https://elsewhere.example.com");
    }
  });
});

// The production server answers to two names until it moves (src/api/config.ts), and what an earlier app recorded against
// the earlier one is the same server's.
describe("which addresses are one server", () => {
  const OURS = "https://api.artdaddy.app";
  const EARLIER = "https://akaru-server.ambitioustree-4d826744.centralindia.azurecontainerapps.io";

  it("counts the production server once under either name, and no other server as it", async () => {
    const { sameServer } = await import("./config");
    expect(sameServer(EARLIER, OURS)).toBe(true);
    expect(sameServer(OURS, `${EARLIER}/`)).toBe(true);
    for (const other of [
      "http://127.0.0.1:8000",
      "https://alpha.example.com",
      "https://artdaddy.app",
    ]) {
      expect(sameServer(other, OURS), other).toBe(false);
      expect(sameServer(other, EARLIER), other).toBe(false);
      expect(sameServer(other, `${other}/`), other).toBe(true);
    }
  });
});

describe("requests follow the configured server", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("a server change redirects the NEXT request", async () => {
    const { setApiBase } = await import("./config");
    const { api } = await import("./client");
    const fetchMock = vi.fn(async (_url: string) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    setApiBase("https://one.example.com");
    await api.health();
    setApiBase("https://two.example.com");
    await api.health();

    expect(fetchMock.mock.calls[0][0]).toBe("https://one.example.com/health");
    expect(fetchMock.mock.calls[1][0]).toBe("https://two.example.com/health");
    vi.unstubAllGlobals();
  });

  it("api.base and platform.apiBaseUrl are live, not import-time snapshots", async () => {
    const { setApiBase } = await import("./config");
    const { api } = await import("./client");
    const { platform } = await import("../platform");

    setApiBase("https://moved.example.com");
    expect(api.base).toBe("https://moved.example.com");
    expect(platform.apiBaseUrl).toBe("https://moved.example.com");
  });

  it("re-locks (notifies an auth failure) when the server changes", async () => {
    const { setApiBase } = await import("./config");
    const auth = await import("./auth");
    auth.setClerkTokenProvider(async () => "clerk-jwt");
    expect(await auth.hasSession()).toBe(true);

    const hit = vi.fn();
    const off = auth.onAuthFailure(hit);
    setApiBase("https://two.example.com");
    off();

    // A token minted for one server means nothing on another — the app must
    // re-verify against the new server rather than silently appearing signed in.
    expect(hit).toHaveBeenCalledOnce();
  });
});

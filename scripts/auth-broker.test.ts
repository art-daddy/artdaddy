import { existsSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APPROVED_API =
  "https://akaru-server.ambitioustree-4d826744.centralindia.azurecontainerapps.io";
const html = readFileSync(resolve(process.cwd(), "auth-broker/index.html"), "utf8");
const source = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];

if (!source) throw new Error("auth broker inline script is missing");

type Mount = {
  kind: "sign-in" | "sign-up";
  options: Record<string, string>;
};

type Server = "ok" | "503" | "401" | "network" | "unreadable";
interface Browser {
  /** What the authorize call does. */
  authorize?: Server;
  /** The signed-in session cannot produce a token. */
  tokenFails?: boolean;
  doNotTrack?: boolean;
  /** `sendBeacon` is refused (returns false) or throws. */
  beacon?: "works" | "refused" | "throws";
  /** The code the server hands out. */
  code?: string;
  /** Clerk's scripts fail to load. */
  scripts?: "fail";
  /** The page is inside another page's frame. */
  framed?: boolean;
  /** The tab is not the one in front. */
  unfocused?: boolean;
  /** What the tab (sessionStorage) and the browser (localStorage) keep, carried from one load to the next. */
  tab?: Map<string, string>;
  kept?: Map<string, string>;
  /** The browser refuses its storage. */
  storage?: "blocked";
  /** The address Clerk knows the person by. */
  email?: string;
  /** The clock at the load, in ms after the first one. */
  startsAt?: number;
  /** The server's answer to each authorize call in turn; then `authorize`. */
  authorizeInTurn?: Server[];
  /** How long the server takes to answer it, on the page's clock. */
  authorizeTakes?: number;
}

async function runBroker(href: string, signedIn = false, browser: Browser = {}) {
  const { authorize = "ok", tokenFails = false, doNotTrack = false, beacon = "works" } = browser;
  const mounts: Mount[] = [];
  const fetches: Array<{ url: string; init: RequestInit }> = [];
  const beacons: Array<{ url: string; body: Record<string, unknown>; type: string }> = [];
  const classes = new Set<string>();
  const message = {
    hidden: false,
    textContent: "",
    classList: {
      toggle(name: string, on: boolean) {
        if (on) classes.add(name);
        else classes.delete(name);
      },
    },
  };
  const listeners: Record<string, () => void> = {};
  const open = {
    hidden: false,
    href: "",
    addEventListener(type: string, fn: () => void) {
      listeners[type] = fn;
    },
    removeAttribute(name: string) {
      if (name === "href") this.href = "";
    },
  };
  const handoff = { hidden: true };
  const consent = { hidden: true };
  let pressed: Array<() => void> = [];
  const button = {
    textContent: "",
    addEventListener(_type: "click", fn: () => void) {
      pressed.push(fn);
    },
  };
  type FormEvent = {
    isTrusted: boolean;
    key?: string;
    target?: { closest(selector: string): object | null };
  };
  const formListeners: Array<{ type: string; fn: (event: FormEvent) => void }> = [];
  const form = {
    hidden: false,
    textContent: "",
    classList: { toggle() {} },
    addEventListener(type: string, fn: (event: FormEvent) => void) {
      formListeners.push({ type, fn });
    },
  };
  const elements = new Map<string, unknown>([
    ["message", message],
    ["sign-in", form],
    ["consent", consent],
    ["continue", button],
    ["handoff", handoff],
    ["open", open],
  ]);

  const newSession = (account = "person") => ({
    id: account,
    getToken: async () => {
      if (tokenFails) throw new Error("no token");
      return account === "person" ? "clerk-token" : `token-of-${account}`;
    },
  });
  const sessionListeners: Array<(state: { session: unknown }) => void> = [];
  const clerk = {
    session: signedIn ? newSession() : null,
    user: { primaryEmailAddress: { emailAddress: browser.email ?? "person@example.com" } },
    load: async () => {},
    mountSignIn: (_element: unknown, options: Record<string, string>) => {
      mounts.push({ kind: "sign-in", options });
    },
    mountSignUp: (_element: unknown, options: Record<string, string>) => {
      mounts.push({ kind: "sign-up", options });
    },
    addListener: (fn: (state: { session: unknown }) => void) => {
      sessionListeners.push(fn);
    },
  };
  const switchAccount = (account: string) => {
    clerk.session = newSession(account);
    clerk.user = { primaryEmailAddress: { emailAddress: `${account}@example.com` } };
  };
  const location = { href, search: new URL(href).search };
  const document = {
    title: "Sign in — ArtDaddy",
    getElementById: (id: string) => elements.get(id),
    hasFocus: () => !browser.unfocused,
    createElement: () => ({
      async: false,
      crossOrigin: "",
      src: "",
      onload: undefined as (() => void) | undefined,
      onerror: undefined as (() => void) | undefined,
      setAttribute() {},
    }),
    head: {
      appendChild(script: { onload?: () => void; onerror?: () => void }) {
        queueMicrotask(() => (browser.scripts === "fail" ? script.onerror?.() : script.onload?.()));
      },
    },
  };
  const storage = (items: Map<string, string>) => {
    const reach = () => {
      if (browser.storage === "blocked") throw new Error("SecurityError");
    };
    return {
      getItem: (key: string) => (reach(), items.get(key) ?? null),
      setItem: (key: string, value: string) => (reach(), void items.set(key, String(value))),
      removeItem: (key: string) => (reach(), void items.delete(key)),
    };
  };
  const tab = browser.tab ?? new Map<string, string>();
  const kept = browser.kept ?? new Map<string, string>();

  // Time the page waits on is the test's to move: nothing fires until `advance` says so.
  let now = browser.startsAt ?? 0;
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let timerIds = 0;
  const advance = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = due.at;
      due.fn();
      await settle();
    }
    now = target;
  };

  class FakeBlob {
    constructor(
      readonly parts: string[],
      readonly options: { type: string },
    ) {}
  }
  const navigator = {
    doNotTrack: doNotTrack ? "1" : null,
    sendBeacon: (url: string, blob: FakeBlob) => {
      if (beacon === "throws") throw new Error("beacon blew up");
      if (beacon === "refused") return false;
      beacons.push({ url, body: JSON.parse(blob.parts.join("")), type: blob.options.type });
      return true;
    },
  };

  const answers = [...(browser.authorizeInTurn ?? [])];
  let codes = 0;
  const replyForAuthorize = async () => {
    const answer = answers.shift() ?? authorize;
    if (answer === "network") throw new TypeError("Failed to fetch");
    if (answer === "unreadable") {
      return { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("bad")) };
    }
    if (answer === "ok") {
      codes += 1;
      const code = browser.code ?? (codes > 1 ? `desktop-code-${codes}` : "desktop-code");
      return { ok: true, status: 200, json: async () => ({ code }) };
    }
    return { ok: false, status: Number(answer), json: async () => ({}) };
  };

  const pagehide: Array<() => void> = [];
  const win: Record<string, unknown> = {
    Clerk: clerk,
    __internal_ClerkUICtor: {},
    location,
    doNotTrack: undefined,
    addEventListener: (type: string, fn: () => void) => {
      if (type === "pagehide") pagehide.push(fn);
    },
  };
  win.self = win;
  win.top = browser.framed ? {} : win;

  const context = {
    window: win,
    document,
    navigator,
    sessionStorage: storage(tab),
    localStorage: storage(kept),
    crypto: { randomUUID: () => crypto.randomUUID() },
    Date: { now: () => 1_800_000_000_000 + now },
    Blob: FakeBlob,
    URL,
    URLSearchParams,
    atob,
    queueMicrotask,
    setTimeout: (fn: () => void, ms = 0) => {
      timerIds += 1;
      timers.push({ id: timerIds, at: now + ms, fn });
      return timerIds;
    },
    clearTimeout: (id: number) => {
      const at = timers.findIndex((timer) => timer.id === id);
      if (at >= 0) timers.splice(at, 1);
    },
    fetch: async (url: string, init: RequestInit) => {
      fetches.push({ url, init });
      if (url.endsWith("/e")) return { ok: true, status: 204, json: async () => ({}) };
      if (browser.authorizeTakes) {
        await new Promise<void>((done) => context.setTimeout(done, browser.authorizeTakes));
      }
      return replyForAuthorize();
    },
  };
  // The page's own step table, read from the page itself: `PAGE_STEPS` is a top-level constant of that script.
  const steps = vm.runInNewContext(`${source}\n;PAGE_STEPS`, context) as Record<string, string[]>;

  async function settle() {
    for (let turn = 0; turn < 25; turn += 1)
      await new Promise((resolveWait) => setTimeout(resolveWait, 0));
  }
  await settle();
  return {
    mounts,
    fetches,
    beacons,
    location,
    message,
    classes,
    open,
    handoff,
    consent,
    button,
    tab,
    kept,
    steps,
    advance,
    press: () => listeners.click?.(),
    /** A press of the button that names the account. */
    agree: async () => {
      const now = pressed;
      pressed = [];
      now.forEach((fn) => fn());
      await settle();
    },
    /** Something done on the sign-in form: sent by default, or a click, a key, a touch of it. */
    useForm: (
      type: "submit" | "click" | "keydown" | "pointerdown" = "submit",
      { isTrusted = true, key = "Enter", on = "button" } = {},
    ) => {
      const target = { closest: (selector: string) => (selector === on ? {} : null) };
      formListeners
        .filter((one) => one.type === type)
        .forEach((one) => one.fn({ isTrusted, key, target }));
    },
    /** The browser is signed in to another account than before. */
    switchAccount,
    /** Clerk has a session while the form is on screen: signed in here, or in another tab. */
    sessionArrives: async (account?: string) => {
      if (account) switchAccount(account);
      else clerk.session = newSession();
      sessionListeners.forEach((fn) => fn({ session: clerk.session }));
      await settle();
    },
    /** The browser leaves the page. */
    leave: () => pagehide.forEach((fn) => fn()),
    title: document.title,
  };
}

describe("production desktop auth broker", () => {
  it("keeps sign-up on the broker and preserves the desktop PKCE request", async () => {
    const result = await runBroker(
      "https://artdaddy.app/auth?code_challenge=challenge_123&code_challenge_method=S256&state=state_456&mode=sign-up#/verify-email",
    );

    expect(result.mounts).toHaveLength(1);
    expect(result.mounts[0].kind).toBe("sign-up");
    expect(result.title).toBe("Sign up — ArtDaddy");

    const options = result.mounts[0].options;
    expect(options.routing).toBe("hash");
    expect(options.forceRedirectUrl).toBe(
      "https://artdaddy.app/auth?code_challenge=challenge_123&code_challenge_method=S256&state=state_456",
    );
    expect(options.fallbackRedirectUrl).toBe(options.forceRedirectUrl);

    const signInUrl = new URL(options.signInUrl);
    expect(signInUrl.origin + signInUrl.pathname).toBe("https://artdaddy.app/auth");
    expect(Object.fromEntries(signInUrl.searchParams)).toEqual({
      code_challenge: "challenge_123",
      code_challenge_method: "S256",
      state: "state_456",
      mode: "sign-in",
    });
    expect(signInUrl.hash).toBe("");
  });

  it("mounts sign-in with a symmetric broker-local sign-up route", async () => {
    const result = await runBroker(
      "https://artdaddy.app/auth?code_challenge=challenge_123&code_challenge_method=S256&state=state_456",
    );

    expect(result.mounts).toHaveLength(1);
    expect(result.mounts[0].kind).toBe("sign-in");
    const options = result.mounts[0].options;
    expect(options.fallbackRedirectUrl).toBe(options.forceRedirectUrl);

    const signUpUrl = new URL(options.signUpUrl);
    expect(signUpUrl.origin + signUpUrl.pathname).toBe("https://artdaddy.app/auth");
    expect(Object.fromEntries(signUpUrl.searchParams)).toEqual({
      code_challenge: "challenge_123",
      code_challenge_method: "S256",
      state: "state_456",
      mode: "sign-up",
    });
  });

  it("authorizes an existing session only through the approved production API", async () => {
    const result = await runBroker(
      "https://artdaddy.app/auth?code_challenge=challenge_123&code_challenge_method=S256&state=state_456",
      true,
    );

    expect(result.fetches).toHaveLength(1);
    expect(result.fetches[0].url).toBe(`${APPROVED_API}/auth/desktop/authorize`);
    expect(new URL(result.fetches[0].url).origin).toBe(APPROVED_API);
    expect(result.fetches[0].url).not.toContain("trycloudflare");
    expect(result.location.href).toBe("artdaddy://auth/callback?code=desktop-code&state=state_456");
  });
});

// The page cannot know whether the browser handed the link to the app. It used to say "You can close this window"
// 1.5 s later whatever happened, which left 18% of finished sign-ins (from the access log) looking done while the
// app never learned of them. It must never claim what it cannot know, and it must give the person a way forward.
const BASE =
  "https://artdaddy.app/auth?code_challenge=challenge_123&code_challenge_method=S256&state=state_456";
const ATTEMPT = "a1B2c3D4e5F6";
const LINK = "artdaddy://auth/callback?code=desktop-code&state=state_456";

describe("the hand-off to the app", () => {
  it("never tells the person they can close the window, which it cannot know", async () => {
    const page = await runBroker(BASE, true);
    await page.advance(1500);
    expect(page.message.textContent).not.toMatch(/close this window/i);
    await page.advance(60_000);
    expect(page.message.textContent).not.toMatch(/close this window/i);
  });

  it("opens the app by itself at once, and says nothing about trouble until the link has had time", async () => {
    const page = await runBroker(BASE, true);
    expect(page.location.href).toBe(LINK);
    expect(page.message.textContent).toMatch(/returning you to ArtDaddy/);
    expect(page.handoff.hidden).toBe(true);
    await page.advance(1499);
    expect(page.handoff.hidden).toBe(true);
  });

  it("then offers a button that carries the same link, and says what to do", async () => {
    const page = await runBroker(BASE, true);
    await page.advance(1500);
    expect(page.handoff.hidden).toBe(false);
    expect(page.open.href).toBe(LINK);
    expect(page.message.textContent).toMatch(/If it didn't, press the button/);
    expect(page.classes.has("error")).toBe(false);
  });

  it("takes the offer back when the server's one-time code would no longer be honoured", async () => {
    const page = await runBroker(BASE, true);
    await page.advance(1500);
    await page.advance(100_000); // t = 101.5 s: inside the server's 120 s
    expect(page.handoff.hidden).toBe(false);
    await page.advance(10_000); // t = 111.5 s: past the window the page offers
    expect(page.handoff.hidden).toBe(true);
    expect(page.open.href).toBe("");
    expect(page.message.textContent).toMatch(/expired/);
    expect(page.message.textContent).toMatch(/Log in or sign up/);
    expect(page.classes.has("error")).toBe(true);
  });

  it("offers the code for a little less time than the server honours it", async () => {
    // The server's AUTH_CODE_TTL_SECONDS is the truth. A button offered the moment the code stopped working is
    // worse than none, so the page stops sooner; but stopping long before it throws away time the person has.
    // Both numbers are read from their sources, so neither can drift away from the other unseen.
    const serverFile = resolve(process.cwd(), "../Akaru/src/akaru/server/desktop_auth.py");
    if (!existsSync(serverFile)) return; // the server checkout is not beside this one (CI)
    const ttl = Number(
      readFileSync(serverFile, "utf8").match(/^AUTH_CODE_TTL_SECONDS\s*=\s*(\d+)/m)?.[1],
    );
    const offered = Number(source!.match(/const CODE_WINDOW_MS = (\d+);/)?.[1]);
    expect(
      Number.isFinite(ttl) && Number.isFinite(offered),
      "a constant moved or was renamed",
    ).toBe(true);
    expect(offered / 1000).toBeLessThan(ttl);
    expect(offered / 1000).toBeGreaterThanOrEqual(ttl - 30);
    const page = await runBroker(BASE, true);
    await page.advance(1500);
    await page.advance(offered - 1500 - 1);
    expect(page.handoff.hidden, "taken back too early").toBe(false);
    await page.advance(1);
    expect(page.handoff.hidden, "not taken back at the window").toBe(true);
  });

  it("is pressed as a real click: it is a link, so the browser treats it as the person's own action", async () => {
    const page = await runBroker(BASE, true);
    await page.advance(1500);
    page.press();
    expect(page.beacons.map(({ body }) => body.step)).toContain("reopen");
    // Nothing in the page navigates on the press; the link's own default action does, which is what a browser
    // that refused the script's navigation will accept.
    expect(page.location.href).toBe(LINK);
  });

  it("passes the try's name back in the link when the app gave one, and only then", async () => {
    const named = await runBroker(`${BASE}&attempt=${ATTEMPT}`, true);
    expect(named.location.href).toBe(`${LINK}&attempt=${ATTEMPT}`);
    await named.advance(1500);
    expect(named.open.href).toBe(`${LINK}&attempt=${ATTEMPT}`);
    for (const bad of [
      "short",
      "x".repeat(13),
      "state_456state_456",
      "<script>alert(1)</script>",
    ]) {
      const page = await runBroker(`${BASE}&attempt=${encodeURIComponent(bad)}`, true);
      expect(page.location.href, bad).toBe(LINK);
    }
  });

  it("does nothing to the app's link when the address carries no name, exactly as before", async () => {
    const page = await runBroker(BASE, true);
    expect(page.location.href).toBe("artdaddy://auth/callback?code=desktop-code&state=state_456");
  });
});

describe("what the sign-in page reports", () => {
  const steps = (page: Awaited<ReturnType<typeof runBroker>>) =>
    page.beacons.map(({ body }) => [body.step, body.ok, body.reason, body.mode]);

  it("reports a finished sign-in as the funnel it is, in order, to the public beacon, under the try's name", async () => {
    const page = await runBroker(`${BASE}&attempt=${ATTEMPT}`, true);
    expect(steps(page)).toEqual([
      ["page", true, undefined, "sign_in"],
      ["authorize", true, undefined, undefined],
      ["handoff", undefined, undefined, undefined],
    ]);
    for (const beacon of page.beacons) {
      expect(beacon.url).toBe(`${APPROVED_API}/e`);
      expect(beacon.type).toBe("text/plain;charset=UTF-8");
      expect(beacon.body).toMatchObject({ event: "auth", source: "page", attempt: ATTEMPT });
    }
  });

  it("says whether it was sign-up or sign-in the person was shown", async () => {
    const page = await runBroker(`${BASE}&mode=sign-up`);
    expect(steps(page)).toEqual([["page", true, undefined, "sign_up"]]);
  });

  it("names no try when the address has none, rather than inventing one", async () => {
    const page = await runBroker(BASE, true);
    for (const { body } of page.beacons) expect(body).not.toHaveProperty("attempt");
  });

  it.each([
    ["503", "unavailable", /temporarily unavailable/],
    ["401", "rejected", /could not be completed/],
    ["network", "network", /Couldn't reach the server/],
  ] as const)(
    "reports a refused or failed authorize (%s) with its reason, and keeps its message",
    async (server, reason, text) => {
      const page = await runBroker(BASE, true, { authorize: server });
      expect(steps(page)).toEqual([
        ["page", true, undefined, "sign_in"],
        ["authorize", false, reason, undefined],
      ]);
      expect(page.message.textContent).toMatch(text);
      expect(page.classes.has("error")).toBe(true);
      expect(page.location.href).toBe(BASE);
      expect(page.handoff.hidden).toBe(true);
    },
  );

  it("reports a session that cannot produce a token, and keeps its message", async () => {
    const page = await runBroker(BASE, true, { tokenFails: true });
    expect(steps(page)).toEqual([
      ["page", true, undefined, "sign_in"],
      ["authorize", false, "token", undefined],
    ]);
    expect(page.message.textContent).toMatch(/could not be completed/);
  });

  it("reports a link with no challenge or state, and keeps its message", async () => {
    const page = await runBroker("https://artdaddy.app/auth?state=only");
    expect(steps(page)).toEqual([["page", false, "bad_link", undefined]]);
    expect(page.message.textContent).toMatch(/missing required information/);
  });

  it("reports the sign-in page failing to load, and keeps its message", async () => {
    const page = await runBroker(BASE, false, { scripts: "fail" });
    expect(steps(page)).toEqual([
      ["page", true, undefined, "sign_in"],
      ["clerk", false, "load_failed", undefined],
    ]);
    expect(page.message.textContent).toMatch(/Something went wrong loading sign-in/);
  });

  it("sends nothing at all when the browser says Do Not Track, and the sign-in is unchanged", async () => {
    const page = await runBroker(BASE, true, { doNotTrack: true });
    expect(page.beacons).toEqual([]);
    expect(page.fetches.map(({ url }) => url)).toEqual([`${APPROVED_API}/auth/desktop/authorize`]);
    expect(page.location.href).toBe(LINK);
  });

  it.each(["refused", "throws"] as const)(
    "hands off to the app all the same when the beacon is %s",
    async (beacon) => {
      const page = await runBroker(BASE, true, { beacon });
      expect(page.location.href).toBe(LINK);
      await page.advance(1500);
      expect(page.handoff.hidden).toBe(false);
      expect(page.open.href).toBe(LINK);
    },
  );

  it("falls back to a plain POST when the beacon is refused, and still sends only the same steps", async () => {
    const page = await runBroker(`${BASE}&attempt=${ATTEMPT}`, true, { beacon: "refused" });
    const posted = page.fetches.filter(({ url }) => url.endsWith("/e"));
    expect(posted.map(({ init }) => JSON.parse(init.body as string).step)).toEqual([
      "page",
      "authorize",
      "handoff",
    ]);
    for (const { init } of posted)
      expect(init).toMatchObject({ method: "POST", mode: "no-cors", keepalive: true });
  });

  it("reports only steps and reasons from its own table, and every one it can send is in it", async () => {
    const seen: Array<[string, unknown]> = [];
    for (const [server, scripts] of [
      ["ok", undefined],
      ["503", undefined],
      ["401", undefined],
      ["network", undefined],
      ["ok", "fail"],
    ] as const) {
      const page = await runBroker(BASE, true, { authorize: server, scripts });
      for (const { body } of page.beacons) seen.push([String(body.step), body.reason]);
      await page.advance(2000);
      page.press();
      for (const { body } of page.beacons) seen.push([String(body.step), body.reason]);
    }
    const page = await runBroker("https://artdaddy.app/auth");
    for (const { body } of page.beacons) seen.push([String(body.step), body.reason]);
    const { steps: table } = page;
    expect(Object.keys(table).sort()).toEqual(["authorize", "clerk", "handoff", "page", "reopen"]);
    for (const [step, reason] of seen) {
      expect(Object.keys(table), step).toContain(step);
      if (reason !== undefined) expect(table[step], `${step}/${reason}`).toContain(reason);
    }
  });

  it("never puts the code, the state, the challenge or a token in anything it reports", async () => {
    const secrets = {
      code: "SECRET-CODE-0123456789abcdef",
      state: "SECRETSTATE0123456789abcdefghijklmnop",
      challenge: "SECRETCHALLENGE0123456789abcdefghijklmnopqrstuv",
    };
    const href =
      `https://artdaddy.app/auth?code_challenge=${secrets.challenge}&code_challenge_method=S256` +
      `&state=${secrets.state}&attempt=${ATTEMPT}`;
    for (const beacon of ["works", "refused"] as const) {
      const page = await runBroker(href, true, { code: secrets.code, beacon });
      await page.advance(2000);
      page.press();
      const wire = JSON.stringify([
        page.beacons,
        page.fetches.filter(({ url }) => url.endsWith("/e")),
      ]);
      for (const [name, secret] of Object.entries(secrets))
        expect(wire, `${name} leaked`).not.toContain(secret);
      expect(wire).not.toContain("clerk-token");
      // The one thing that does carry the code is the link to the app, and that is not a report.
      expect(page.location.href).toContain(secrets.code);
    }
  });
});

// The app's own door on this computer (src-tauri/src/sign_in_return.rs). The page goes there instead of to the app's
// link, and a sign-in the browser already had goes there only on a press: the address could be one somebody made up.
const PORT = 50123;
const DOOR_BASE = `${BASE}&attempt=${ATTEMPT}&return_port=${PORT}`;
const RETURN = `code=desktop-code&state=state_456&attempt=${ATTEMPT}`;
const DOOR = `http://127.0.0.1:${PORT}/auth/callback?${RETURN}`;
const APP_LINK = `artdaddy://auth/callback?${RETURN}`;
const HALF_AN_HOUR = 30 * 60 * 1000;

describe("the way back through the app's own door", () => {
  type Page = Awaited<ReturnType<typeof runBroker>>;
  const authorizeCalls = (page: Page) =>
    page.fetches.filter(({ url }) => url.endsWith("/auth/desktop/authorize"));

  /** A sign-in on this page's own form, from its load to the session. */
  async function signInHere(href = DOOR_BASE, browser: Browser = {}) {
    const page = await runBroker(href, false, browser);
    page.useForm();
    await page.sessionArrives();
    return page;
  }

  it("goes there by itself after a sign-in on this tab's own form", async () => {
    // Sent, a button of it pressed (a social sign-in), or Enter.
    for (const event of ["submit", "click", "keydown"] as const) {
      const page = await runBroker(DOOR_BASE);
      page.useForm(event);
      await page.sessionArrives();
      expect(page.location.href, event).toBe(DOOR);
      expect(page.consent.hidden, event).toBe(true);
    }
  });

  it("takes no touch of the form for a sign-in that was sent from it", async () => {
    const touches = {
      "a key that only moves the focus": ["keydown", { key: "Tab" }],
      "a click into a field": ["click", { on: "input" }],
      "a touch anywhere": ["pointerdown", {}],
    } as const;
    for (const [name, [type, options]] of Object.entries(touches)) {
      const page = await runBroker(DOOR_BASE);
      page.useForm(type, options);
      await page.sessionArrives();
      expect(page.location.href, name).toBe(DOOR_BASE);
      expect(page.consent.hidden, name).toBe(false);
    }
  });

  it("keeps to the app's link when the half hour ends while the server is asked", async () => {
    const tried = await runBroker(DOOR_BASE, true);
    await tried.agree();
    tried.leave();
    const page = await runBroker(DOOR_BASE, true, {
      kept: tried.kept,
      startsAt: HALF_AN_HOUR - 1,
      authorizeTakes: 10,
    });
    await page.advance(10);
    // No button was shown, because the door was at rest. So it stays with the link.
    expect(page.consent.hidden).toBe(true);
    expect(page.location.href).toBe(APP_LINK);
  });

  it("asks again, by its own name, when another account is signed in at the press", async () => {
    for (const wait of [0, 30_001]) {
      const page = await runBroker(DOOR_BASE, true, { email: "asha@example.com" });
      page.switchAccount("ravi");
      await page.advance(wait);
      await page.agree();
      expect(page.location.href, `after ${wait}`).toBe(DOOR_BASE);
      expect(page.consent.hidden, `after ${wait}`).toBe(false);
      expect(page.button.textContent).toBe("Continue as ravi@example.com");
      await page.agree();
      expect(page.location.href, `after ${wait}`).toContain(`${DOOR.split("?")[0]}?`);
      expect(authorizeCalls(page).at(-1)?.init.headers).toMatchObject({
        authorization: "Bearer token-of-ravi",
      });
    }
  });

  it("asks for a press on a retry for another account than the first, button or not before", async () => {
    // Behind, so the first try asks with a button; in front, so it goes on without one. Refused both times.
    for (const unfocused of [true, false]) {
      const browser: Browser = { unfocused, authorizeInTurn: unfocused ? ["503", "503"] : ["503"] };
      const page = await runBroker(DOOR_BASE, false, browser);
      page.useForm("keydown"); // Enter
      await page.sessionArrives();
      if (unfocused) await page.agree();
      browser.unfocused = false;
      await page.sessionArrives("ravi");
      expect(page.location.href, `unfocused ${unfocused}`).toBe(DOOR_BASE);
      expect(page.consent.hidden, `unfocused ${unfocused}`).toBe(false);
      expect(page.button.textContent).toBe("Continue as ravi@example.com");
    }
  });

  it("goes there by itself after the reload at the address it gave Clerk for after the sign-in", async () => {
    const first = await runBroker(DOOR_BASE);
    first.useForm();
    const after = first.mounts[0].options.forceRedirectUrl;
    const page = await runBroker(after, true, { tab: first.tab, kept: first.kept });
    expect(page.location.href).toBe(DOOR);
    expect(page.consent.hidden).toBe(true);
  });

  it("gives sign-in and sign-up one address for after, so the change between them loses nothing", async () => {
    const signIn = await runBroker(DOOR_BASE);
    const signUp = await runBroker(`${DOOR_BASE}&mode=sign-up`, false, { tab: signIn.tab });
    expect(signUp.mounts[0].options.forceRedirectUrl).toBe(
      signIn.mounts[0].options.forceRedirectUrl,
    );
  });

  it("asks for a press before a sign-in the browser already had goes there, and says whose it is", async () => {
    const page = await runBroker(DOOR_BASE, true, { email: "asha@example.com" });
    await page.advance(5000);
    expect(page.location.href).toBe(DOOR_BASE);
    expect(page.consent.hidden).toBe(false);
    expect(page.button.textContent).toBe("Continue as asha@example.com");
    // The code is asked for meanwhile, so that the press waits for nothing.
    expect(authorizeCalls(page)).toHaveLength(1);
    await page.agree();
    expect(page.location.href).toBe(DOOR);
    expect(page.consent.hidden).toBe(true);
    expect(authorizeCalls(page)).toHaveLength(1);
  });

  it("names no address on the button where Clerk knows none", async () => {
    const page = await runBroker(DOOR_BASE, true, { email: "" });
    expect(page.button.textContent).toBe("Continue as the account signed in here");
  });

  it("asks when the session did not come from the person's own use of this tab's form, or the tab is behind", async () => {
    const elsewhere = await runBroker(DOOR_BASE);
    await elsewhere.sessionArrives();
    const scripted = await runBroker(DOOR_BASE);
    scripted.useForm("submit", { isTrusted: false });
    await scripted.sessionArrives();
    const behind = await signInHere(DOOR_BASE, { unfocused: true });
    for (const [name, page] of Object.entries({ elsewhere, scripted, behind })) {
      expect(page.location.href, name).toBe(DOOR_BASE);
      expect(page.consent.hidden, name).toBe(false);
    }
  });

  it("asks after a reload unless the address has the word of a form this tab used", async () => {
    const first = await runBroker(DOOR_BASE);
    first.useForm();
    const after = new URL(first.mounts[0].options.forceRedirectUrl);
    const without = new URL(after);
    without.searchParams.delete("form");
    const madeUp = new URL(after);
    madeUp.searchParams.set("form", "11111111-1111-4111-8111-111111111111");
    const otherSignIn = new URL(after);
    otherSignIn.searchParams.set("state", "state_789");
    for (const [name, address] of Object.entries({ without, madeUp, otherSignIn })) {
      const page = await runBroker(address.toString(), true, { tab: new Map(first.tab) });
      expect(page.consent.hidden, name).toBe(false);
      expect(page.location.href, name).toBe(address.toString());
    }
    // A form that was on screen and never touched: an address that was only opened sends nothing by itself.
    const untouched = await runBroker(DOOR_BASE);
    const reloaded = await runBroker(untouched.mounts[0].options.forceRedirectUrl, true, {
      tab: untouched.tab,
    });
    expect(reloaded.consent.hidden).toBe(false);
  });

  it("asks once and authorizes once, however often Clerk says there is a session", async () => {
    const page = await runBroker(DOOR_BASE);
    await page.sessionArrives();
    await page.sessionArrives();
    expect(authorizeCalls(page)).toHaveLength(1);
    await page.agree();
    expect(page.location.href).toBe(DOOR);
    expect(authorizeCalls(page)).toHaveLength(1);
  });

  it("says beside the button that the server refused, and the press asks again", async () => {
    const page = await runBroker(DOOR_BASE, true, { authorizeInTurn: ["503"] });
    expect(page.message.hidden).toBe(false);
    expect(page.message.textContent).toMatch(/temporarily unavailable/);
    expect(page.consent.hidden).toBe(false);
    await page.agree();
    expect(page.location.href).toBe(DOOR);
    expect(authorizeCalls(page)).toHaveLength(2);
  });

  it("asks for a fresh code when the first one waited long at the button, and offers that one for its whole time", async () => {
    const page = await runBroker(DOOR_BASE, true);
    await page.advance(30_001);
    await page.agree();
    expect(authorizeCalls(page)).toHaveLength(2);
    expect(page.location.href).toContain("?code=desktop-code-2&");
    await page.advance(109_999);
    expect(page.handoff.hidden).toBe(false);
    await page.advance(1);
    expect(page.handoff.hidden).toBe(true);
    expect(page.beacons.map(({ body }) => [body.step, body.ok])).toEqual([
      ["page", true],
      ["authorize", true],
      ["handoff", undefined],
    ]);
  });

  it("uses a code that is still fresh, and offers it only for the time it has left", async () => {
    const page = await runBroker(DOOR_BASE, true);
    await page.advance(29_000);
    await page.agree();
    expect(authorizeCalls(page)).toHaveLength(1);
    await page.advance(110_000 - 29_000 - 1);
    expect(page.handoff.hidden).toBe(false);
    await page.advance(1);
    expect(page.handoff.hidden).toBe(true);
  });

  it("still offers the app's link on a button, for when the door did not bring it", async () => {
    const page = await signInHere();
    await page.advance(1500);
    expect(page.handoff.hidden).toBe(false);
    expect(page.open.href).toBe(APP_LINK);
  });

  it("tries the door once: then this tab uses the link, and for half an hour so does every new one", async () => {
    const first = await runBroker(DOOR_BASE, true);
    await first.agree();
    first.leave(); // the browser's own error page: there was no door
    await first.advance(40_000);
    const { tab, kept } = first;
    for (const startsAt of [40_000, 2 * HALF_AN_HOUR]) {
      const sameTab = await runBroker(DOOR_BASE, true, { tab: new Map(tab), startsAt });
      expect(sameTab.location.href, `same tab at ${startsAt}`).toBe(APP_LINK);
    }
    const soon = await runBroker(DOOR_BASE, true, {
      kept: new Map(kept),
      startsAt: HALF_AN_HOUR - 1,
    });
    expect(soon.location.href).toBe(APP_LINK);
    expect(soon.consent.hidden).toBe(true);
    const later = await runBroker(DOOR_BASE, true, { kept, startsAt: HALF_AN_HOUR });
    await later.agree();
    expect(later.location.href).toBe(DOOR);
  });

  it("forgets the try when the page is still there, as it is once the door has answered", async () => {
    const first = await runBroker(DOOR_BASE, true);
    await first.agree();
    await first.advance(25_000);
    const next = await runBroker(DOOR_BASE, true, { kept: first.kept, startsAt: 60_000 });
    await next.agree();
    expect(next.location.href).toBe(DOOR);
  });

  it.each(["80", "49151", "65536", "4915a", "500000", "0xC000", ""])(
    "keeps to the app's link for a door at port %j, and asks for no press",
    async (port) => {
      const page = await runBroker(`${BASE}&return_port=${port}`, true);
      expect(page.location.href).toBe(LINK);
      expect(page.consent.hidden).toBe(true);
    },
  );

  it.each([
    ["in another page's frame", { framed: true }],
    ["where the browser lets nothing be written down", { storage: "blocked" as const }],
  ])("keeps to the app's link %s", async (_, browser) => {
    const here = await signInHere(DOOR_BASE, browser);
    expect(here.location.href).toBe(APP_LINK);
    const before = await runBroker(DOOR_BASE, true, browser);
    expect(before.location.href).toBe(APP_LINK);
    expect(before.consent.hidden).toBe(true);
  });

  it("takes exactly the ports the app's door can have, and goes to the path it answers", async () => {
    const door = readFileSync(resolve(process.cwd(), "src-tauri/src/sign_in_return.rs"), "utf8");
    const first = Number(door.match(/^const FIRST_PORT: u16 = (0x[0-9A-F]+);/m)?.[1]);
    const path = door.match(/strip_prefix\("GET (\/[^?"]+)\?"\)/)?.[1];
    expect(Number.isFinite(first) && path, "a constant moved or was renamed").toBeTruthy();
    for (const port of [first, 65535]) {
      const page = await signInHere(`${BASE}&return_port=${port}`);
      expect(page.location.href).toBe(
        `http://127.0.0.1:${port}${path}?code=desktop-code&state=state_456`,
      );
    }
    const below = await signInHere(`${BASE}&return_port=${first - 1}`);
    expect(below.location.href).toBe(LINK);
  });
});

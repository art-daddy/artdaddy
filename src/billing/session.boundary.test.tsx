// Billing work happens only while the CURRENT server, for the CURRENT signed-in account, says billing is open: no billing
// request, no write of the billing screen's state or of a purchase's request id, no payment page opened, no focus or
// timer that reads billing, and no billing navigation. Every change of server and every sign-out ends it at once, and
// an answer or a completion from before the change commits nothing after it.
//
// Driven from the outside only, the way the app meets these things: what the servers answer (/usage, /billing/...),
// what the desktop answers, a window focus, a clock, a change of server, a sign-out. Asserted is what went out (the
// requests and their request ids, the desktop commands), what was kept (storage) and what the person sees. Two fake
// servers stand for "the server" before and after a change; nothing reaches a real one.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: {
    name: "web" as "tauri" | "web",
    capabilities: { localTools: false, fileSystem: false },
    apiBaseUrl: "",
  },
  invoked: [] as { cmd: string; args: unknown }[],
  answer: null as null | ((cmd: string, args: unknown) => unknown),
}));

vi.mock("../platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform")>()),
  platform: mocks.platform,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: async (cmd: string, args?: unknown) => {
    mocks.invoked.push({ cmd, args });
    return mocks.answer ? mocks.answer(cmd, args) : null;
  },
}));
vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/sentry")>()),
  captureError: vi.fn(),
  identifyUser: vi.fn(),
}));
// As in App.test.tsx: the editor and the sign-in gate are not what this is about.
vi.mock("../components/Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));
vi.mock("../components/AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import App from "../App";
import { authedFetch, setClerkTokenProvider } from "../api/auth";
import { apiBase, setApiBase } from "../api/config";
import { signOutDesktop } from "../api/desktopAuth";
import { __resetDeviceHash } from "../api/device";
import { identityChanged, identityEpoch } from "../api/identity";
import { clearUsage, getUsage, refreshUsage } from "../api/usage";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
import BillingNavigator from "./BillingNavigator";
import BillingPage from "./BillingPage";
import fixtures from "./fixtures/server.json";
import { openBillingLink } from "./openLink";
import { __resetBillingRequests, requestBillingScreen } from "./returnLink";
import { useBilling } from "./store";

const samples = fixtures.samples as unknown as Record<string, Record<string, unknown>>;

const A = "https://a.billing.test";
const B = "https://b.billing.test";
const HASH = "0123456789abcdef".repeat(4);

interface Seen {
  method: string;
  origin: string;
  path: string;
  body: unknown;
  device: boolean;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One server: what /usage says, the billing payloads the real service produced, and the purchases it has made (by
 *  request id, as the real one keeps them). */
class Server {
  usage: Record<string, unknown> = { ...samples.usage_free_account };
  down = false;
  /** Hold the next /usage reply until the test lets it go. */
  usageGate: ReturnType<typeof deferred<void>> | null = null;
  /** Hold the next checkout reply until the test lets it go. */
  checkoutGate: ReturnType<typeof deferred<void>> | null = null;
  /** The next checkout is made, but its answer is lost on the way back. */
  loseNextCheckoutAnswer = false;
  /** /me answers held, per account, until the test lets them go. */
  readonly meGates = new Map<string, ReturnType<typeof deferred<void>>>();
  readonly purchases = new Map<string, unknown>();

  constructor(readonly origin: string) {}

  /** Hold the next /me answer for `account` (who the token says is asking) until the test lets it go. */
  holdMe(account: string): ReturnType<typeof deferred<void>> {
    const gate = deferred<void>();
    this.meGates.set(account, gate);
    return gate;
  }

  async answer(
    method: string,
    path: string,
    body: unknown,
    account: string | null,
  ): Promise<Response> {
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (path === "/usage") {
      const gate = this.usageGate;
      this.usageGate = null;
      const reply = { ...this.usage };
      if (gate) await gate.promise;
      return json(reply);
    }
    if (path === "/me") {
      // Who is asking, as the real server reads it from the session's token.
      const gate = account === null ? undefined : this.meGates.get(account);
      if (gate) {
        this.meGates.delete(account!);
        await gate.promise;
      }
      return account === null
        ? json({ detail: "Unauthorized" }, 401)
        : json({
            user_id: account,
            email: `${account}@example.com`,
            display_name: account,
            image_url: "",
            metered: true,
          });
    }
    if (path === "/billing/plans") return json(samples.plans);
    if (path === "/billing/state" || path === "/billing/refresh") return json(samples.state_new);
    if (path === "/billing/checkouts" && method === "POST") {
      const id = String((body as { request_id?: unknown }).request_id);
      if (!this.purchases.has(id)) this.purchases.set(id, body);
      const gate = this.checkoutGate;
      this.checkoutGate = null;
      if (gate) await gate.promise;
      if (this.loseNextCheckoutAnswer) {
        this.loseNextCheckoutAnswer = false;
        throw new TypeError("Failed to fetch");
      }
      return json({ ...samples.checkout_plan_ready, request_id: id });
    }
    return json({ detail: "Not Found" }, 404);
  }
}

let servers: Record<string, Server> = {};
let seen: Seen[] = [];

function server(origin: string): Server {
  return servers[origin];
}

const billingRequests = (since = 0) =>
  seen.slice(since).filter((s) => s.path.startsWith("/billing"));
const checkoutIds = () =>
  seen
    .filter((s) => s.method === "POST" && s.path === "/billing/checkouts")
    .map((s) => (s.body as { request_id: string }).request_id);
const commands = (name: string) => mocks.invoked.filter((c) => c.cmd === name);

/** Signed in as `account`, with its /me already read for the server in use and the sign-in in force now (what the app's
 *  own check leaves behind: src/store/auth.ts). */
function signIn(account: string): void {
  setClerkTokenProvider(async () => `token-${account}`);
  useAuth.setState({
    status: "unlocked",
    hasStoredSession: true,
    profile: {
      user_id: account,
      email: `${account}@example.com`,
      display_name: account,
      image_url: "",
      metered: true,
    },
    profileFor: { server: apiBase(), epoch: identityEpoch() },
  });
}

const settle = (ms = 30) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

async function readUsage(): Promise<void> {
  await act(async () => {
    await refreshUsage();
  });
  await settle();
}

beforeEach(() => {
  mocks.platform.name = "web";
  mocks.invoked.length = 0;
  mocks.answer = null;
  servers = { [A]: new Server(A), [B]: new Server(B) };
  seen = [];
  localStorage.clear();
  setApiBase(A);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
      seen.push({
        method: init?.method ?? "GET",
        origin: url.origin,
        path: url.pathname,
        body,
        device: headers.has("X-ArtDaddy-Device"),
      });
      const target = servers[url.origin];
      if (!target || target.down) throw new TypeError("Failed to fetch");
      const token = headers.get("Authorization")?.match(/^Bearer token-(.+)$/);
      return target.answer(init?.method ?? "GET", url.pathname, body, token ? token[1] : null);
    }),
  );
  vi.stubGlobal(
    "open",
    vi.fn(() => null),
  );
  signIn("user_a");
});

afterEach(() => {
  useBilling.getState().reset();
  __resetBillingRequests();
  clearUsage();
  setClerkTokenProvider(null);
  setApiBase(null);
  __resetDeviceHash();
  localStorage.clear();
  useAuth.setState({
    status: "checking",
    profile: null,
    profileFor: null,
    hasStoredSession: false,
  });
});

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

async function showBillingPage(pollDelay?: (attempt: number) => number) {
  const view = render(
    <MemoryRouter initialEntries={["/billing"]}>
      <BillingPage pollDelay={pollDelay} />
    </MemoryRouter>,
  );
  expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
  await settle();
  return view;
}

describe("finding 1: billing switched off while its screen is open", () => {
  it("a window focus afterwards asks the billing service nothing", async () => {
    await readUsage();
    await showBillingPage();
    server(A).usage = { ...samples.usage_billing_off };
    await readUsage();
    const mark = seen.length;
    fireEvent.focus(window);
    await settle(60);
    expect(billingRequests(mark)).toEqual([]);
  });

  it("the screen does not stay up: the app leaves it for a screen that is not billing", async () => {
    await readUsage();
    render(
      <MemoryRouter initialEntries={["/billing"]}>
        <App />
        <Where />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    server(A).usage = { ...samples.usage_billing_off };
    await readUsage();
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    expect(screen.queryByRole("heading", { name: PLANS_SCREEN })).toBeNull();
    expect(screen.queryByText(/aren't available right now/)).toBeNull();
    const mark = seen.length;
    fireEvent.focus(window);
    await settle(60);
    expect(billingRequests(mark)).toEqual([]);
  });

  it("the look a started payment keeps taking stops: no timer reads billing after it closed", async () => {
    await readUsage();
    await showBillingPage(() => 20);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    expect(await screen.findByText(/Waiting for your payment/)).toBeInTheDocument();
    server(A).usage = { ...samples.usage_billing_off };
    await readUsage();
    const mark = seen.length;
    await settle(250);
    expect(billingRequests(mark)).toEqual([]);
  });

  it("a reply that says the account is no longer metered closes it the same way", async () => {
    await readUsage();
    render(
      <MemoryRouter initialEntries={["/billing"]}>
        <App />
        <Where />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { name: "Choose a plan" })).toBeInTheDocument();
    server(A).usage = { metered: false };
    await readUsage();
    await waitFor(() => expect(screen.getByTestId("where").textContent).toBe("/"));
    const mark = seen.length;
    fireEvent.focus(window);
    await settle(60);
    expect(billingRequests(mark)).toEqual([]);
  });

  it("nothing is left listening for a window focus once it closed", async () => {
    await readUsage();
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    await showBillingPage();
    const focusListeners = () =>
      added.mock.calls.filter(([type]) => type === "focus").length -
      removed.mock.calls.filter(([type]) => type === "focus").length;
    expect(focusListeners()).toBe(1);
    server(A).usage = { ...samples.usage_billing_off };
    await readUsage();
    expect(focusListeners()).toBe(0);
  });
});

describe("finding 2: a change of server ends billing at once", () => {
  it("a reply from the old server that lands after the change opens nothing on the new one", async () => {
    server(A).usageGate = deferred<void>();
    const gate = server(A).usageGate!;
    let reading!: Promise<void>;
    act(() => {
      reading = refreshUsage();
    });
    act(() => setApiBase(B));
    gate.resolve();
    await act(async () => {
      await reading;
    });
    expect(getUsage().billing).toBeUndefined();
    // and the billing work that belongs to it has nowhere to go
    await act(async () => {
      await useBilling.getState().refresh({ force: true });
    });
    expect(billingRequests()).toEqual([]);
  });

  it("billing and the paid credits it showed are gone the moment the server changes, even when the new one does not answer", async () => {
    server(A).usage = { ...samples.usage_subscriber };
    await readUsage();
    expect(getUsage().billing).toBe("test");
    server(B).down = true;
    act(() => setApiBase(B));
    expect(getUsage().billing).toBeUndefined();
    expect(getUsage().wallet).toBeUndefined();
    await readUsage();
    expect(getUsage().billing).toBeUndefined();
    await act(async () => {
      await useBilling.getState().refresh({ force: true });
    });
    expect(billingRequests()).toEqual([]);
  });

  it("A, then B, then A again: the old permission does not come back with the old server", async () => {
    await readUsage();
    expect(getUsage().billing).toBe("test");
    act(() => setApiBase(B));
    act(() => setApiBase(A));
    expect(getUsage().billing).toBeUndefined();
    await act(async () => {
      await useBilling.getState().refresh({ force: true });
    });
    expect(billingRequests()).toEqual([]);
    // until A says so again
    await readUsage();
    expect(getUsage().billing).toBe("test");
  });

  it("an open billing screen sends nothing to either server after the change, by focus or by timer", async () => {
    await readUsage();
    await showBillingPage(() => 20);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    expect(await screen.findByText(/Waiting for your payment/)).toBeInTheDocument();
    server(B).down = true;
    const mark = seen.length;
    act(() => setApiBase(B));
    fireEvent.focus(window);
    await settle(250);
    expect(billingRequests(mark)).toEqual([]);
  });

  it("a request already on its way (waiting for its token) is not sent once the server changed", async () => {
    await readUsage();
    const token = deferred<string>();
    setClerkTokenProvider(() => token.promise);
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = useBilling.getState().refresh({ force: true });
    });
    act(() => setApiBase(B));
    token.resolve("token-user_a");
    await act(async () => {
      await refreshing;
    });
    expect(billingRequests()).toEqual([]);
  });
});

describe("finding 3: a payment page that finishes opening after the account went away", () => {
  beforeEach(() => {
    mocks.platform.name = "tauri";
  });

  it("writes nothing: no waiting, no error, and the purchase's request id is left exactly as it was", async () => {
    await readUsage();
    const opening = deferred<null>();
    mocks.answer = (cmd) => (cmd === "open_billing_link" ? opening.promise : null);
    let buying!: Promise<void>;
    act(() => {
      buying = useBilling.getState().buyPlan("pro");
    });
    await waitFor(() => expect(commands("open_billing_link")).toHaveLength(1));
    const kept = { ...localStorage };
    act(() => {
      clearUsage();
      useBilling.getState().reset(); // what the screen does when it goes
    });
    opening.resolve(null);
    await act(async () => {
      await buying;
    });
    await settle();
    expect(useBilling.getState().waiting).toBeNull();
    expect(useBilling.getState().error).toBeNull();
    expect(useBilling.getState().notice).toBeNull();
    expect({ ...localStorage }).toEqual(kept);
  });

  it("the opener itself asks the desktop nothing when billing closed while it was getting ready", async () => {
    await readUsage();
    let opened!: Promise<boolean>;
    act(() => {
      opened = openBillingLink(samples.checkout_plan_ready.checkout_url as string);
      clearUsage();
    });
    await act(async () => {
      await opened;
    });
    expect(commands("open_billing_link")).toEqual([]);
  });

  it("a sign-out while a purchase is on its way: its answer opens no payment page", async () => {
    await readUsage();
    server(A).checkoutGate = deferred<void>();
    const gate = server(A).checkoutGate!;
    mocks.answer = () => null;
    let buying!: Promise<void>;
    act(() => {
      buying = useBilling.getState().buyPlan("pro");
    });
    await waitFor(() => expect(checkoutIds()).toHaveLength(1));
    act(() => {
      void signOutDesktop();
    });
    gate.resolve();
    await act(async () => {
      await buying;
    });
    await settle();
    expect(commands("open_billing_link")).toEqual([]);
    expect(useBilling.getState().waiting).toBeNull();
  });
});

describe("finding 4: a purchase keeps its request id until the server says how it ended", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a lost answer, then a retry more than ten minutes later: the same id, so the server makes one purchase", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));
    await readUsage();
    server(A).loseNextCheckoutAnswer = true;
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    expect(useBilling.getState().error).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-10T10:11:00Z"));
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    const [first, second] = checkoutIds();
    expect(second).toBe(first);
    expect(server(A).purchases.size).toBe(1);
  });

  it("another account on this computer never sends the first account's id, and the first one still finds its own", async () => {
    await readUsage();
    server(A).loseNextCheckoutAnswer = true;
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    const [mine] = checkoutIds();
    act(() => {
      clearUsage();
      useBilling.getState().reset();
    });
    signIn("user_b");
    await readUsage();
    server(A).loseNextCheckoutAnswer = true;
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    const theirs = checkoutIds()[1];
    expect(theirs).not.toBe(mine);
    act(() => {
      clearUsage();
      useBilling.getState().reset();
    });
    signIn("user_a");
    await readUsage();
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    expect(checkoutIds()[2]).toBe(mine);
  });

  it("another server never receives this server's id", async () => {
    await readUsage();
    server(A).loseNextCheckoutAnswer = true;
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    const [onA] = checkoutIds();
    act(() => {
      setApiBase(B);
      useBilling.getState().reset();
    });
    // A change of server is checked again (src/components/AuthProvider.tsx): /me is read afresh from B.
    signIn("user_a");
    await readUsage();
    server(B).loseNextCheckoutAnswer = true;
    await act(async () => {
      await useBilling.getState().buyPlan("pro");
    });
    const onB = checkoutIds()[1];
    expect(seen.filter((s) => s.path === "/billing/checkouts").map((s) => s.origin)).toEqual([
      A,
      B,
    ]);
    expect(onB).not.toBe(onA);
  });
});

describe("a purchase is kept for the account this server verified for this sign-in, never for an older answer's", () => {
  /** Who /me says is signed in, asked the way the app asks it: its own check (src/store/auth.ts) on the session's
   *  token, which reads /usage and then /me. */
  function checkAs(account: string): Promise<void> {
    setClerkTokenProvider(async () => `token-${account}`);
    return useAuth.getState().verify();
  }

  /** A's check is under way and its /me is out, held by the server. */
  async function aIsBeingChecked(): Promise<{
    late: ReturnType<typeof deferred<void>>;
    checking: Promise<void>;
  }> {
    const late = server(A).holdMe("user_a");
    let checking!: Promise<void>;
    act(() => {
      checking = checkAs("user_a");
    });
    await waitFor(() => expect(seen.some((s) => s.path === "/me")).toBe(true));
    return { late, checking };
  }

  /** A signs out: what the account menu does (src/components/AccountMenu.tsx). */
  function signOut(): void {
    act(() => {
      void signOutDesktop();
      useAuth.getState().markLocked();
    });
  }

  async function landed(checking: Promise<void>): Promise<void> {
    await act(async () => {
      await checking;
    });
    await settle();
  }

  async function buyTopup(): Promise<void> {
    await act(async () => {
      await useBilling.getState().buyTopup(25);
    });
  }

  it("A's /me, still out when A signed out, lands after B is in: B's retry after a lost answer keeps its id", async () => {
    const a = await aIsBeingChecked();
    signOut();
    await landed(checkAs("user_b"));
    expect(getUsage().billing).toBe("test");
    expect(useAuth.getState().profile?.user_id).toBe("user_b");

    server(A).loseNextCheckoutAnswer = true;
    await buyTopup();
    expect(useBilling.getState().error).not.toBeNull();
    a.late.resolve();
    await landed(a.checking);
    await buyTopup();

    const [first, retry] = checkoutIds();
    expect(retry).toBe(first);
    expect(server(A).purchases.size).toBe(1);
    expect(useAuth.getState().profile?.user_id).toBe("user_b");
  });

  it("the other order, A's late /me before B's own: nothing is bought until B's /me, then one id", async () => {
    const a = await aIsBeingChecked();
    signOut();
    const lateB = server(A).holdMe("user_b");
    let checkingB!: Promise<void>;
    act(() => {
      checkingB = checkAs("user_b");
    });
    await waitFor(() => expect(getUsage().billing).toBe("test")); // billing is open for B
    a.late.resolve();
    await landed(a.checking);

    await buyTopup();
    expect(checkoutIds()).toEqual([]);
    expect(useBilling.getState().error).toMatch(/couldn't confirm your account/);
    expect(localStorage.getItem("artdaddy.billing.intents.v2")).toBeNull();

    lateB.resolve();
    await landed(checkingB);
    server(A).loseNextCheckoutAnswer = true;
    await buyTopup();
    await buyTopup();
    const [first, retry] = checkoutIds();
    expect(retry).toBe(first);
    expect(server(A).purchases.size).toBe(1);
  });

  it("an answer about who is signed in, from the server the app was pointed away from, is not kept", async () => {
    const a = await aIsBeingChecked();
    act(() => setApiBase(B));
    await landed(checkAs("user_b"));
    a.late.resolve();
    await landed(a.checking);
    expect(useAuth.getState().profile?.user_id).toBe("user_b");
  });

  it("a profile still held from the last sign-in names nobody for the next: nothing is bought until its own /me", async () => {
    await landed(checkAs("user_a"));
    expect(useAuth.getState().profile?.user_id).toBe("user_a");
    // A sign-in completes while A's profile is still held: a sign-in finished in the browser moves the identity
    // (src/api/desktopAuth.ts) and the app checks the new session, but nothing clears the old profile first.
    act(() => identityChanged());
    const lateB = server(A).holdMe("user_b");
    let checkingB!: Promise<void>;
    act(() => {
      checkingB = checkAs("user_b");
    });
    await waitFor(() => expect(getUsage().billing).toBe("test")); // billing is open for B

    await buyTopup();
    expect(checkoutIds()).toEqual([]);
    expect(useBilling.getState().error).toMatch(/couldn't confirm your account/);

    lateB.resolve();
    await landed(checkingB);
    server(A).loseNextCheckoutAnswer = true;
    await buyTopup();
    await buyTopup();
    const [first, retry] = checkoutIds();
    expect(retry).toBe(first);
    expect(server(A).purchases.size).toBe(1);
  });
});

describe("billing navigation requests belong to the account and server that made them", () => {
  it("a request made while billing is off is not kept for later", async () => {
    server(A).usage = { ...samples.usage_billing_off };
    await readUsage();
    act(() => {
      requestBillingScreen("return");
    });
    server(A).usage = { ...samples.usage_free_account };
    await readUsage();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <BillingNavigator />
        <Where />
      </MemoryRouter>,
    );
    await settle(60);
    expect(screen.getByTestId("where").textContent).toBe("/");
  });

  it("a request made before a sign-out is not acted on for whoever signs in next", async () => {
    await readUsage();
    act(() => {
      requestBillingScreen("open");
    });
    act(() => clearUsage());
    signIn("user_b");
    await readUsage();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <BillingNavigator />
        <Where />
      </MemoryRouter>,
    );
    await settle(60);
    expect(screen.getByTestId("where").textContent).toBe("/");
  });

  it("a request made before a change of server is not acted on there", async () => {
    await readUsage();
    act(() => {
      requestBillingScreen("open");
    });
    act(() => setApiBase(B));
    await readUsage();
    render(
      <MemoryRouter initialEntries={["/"]}>
        <BillingNavigator />
        <Where />
      </MemoryRouter>,
    );
    await settle(60);
    expect(screen.getByTestId("where").textContent).toBe("/");
  });
});

describe("finding 6: the computer's hash is read again for every new account and server", () => {
  beforeEach(() => {
    mocks.platform.name = "tauri";
    mocks.answer = (cmd) => (cmd === "device_hash" ? HASH : null);
  });

  /** The server in use asks for the hash, and a request carrying it has gone out since. */
  async function askedForTheHash(): Promise<void> {
    server(A).usage = { ...samples.usage_free_account, device_hash: "send" };
    server(B).usage = { ...samples.usage_free_account, device_hash: "send" };
    const mark = seen.length;
    await readUsage();
    await waitFor(() => expect(seen.slice(mark).some((s) => s.device)).toBe(true));
  }

  it("after a sign-out, the next account's server gets a hash read afresh from the desktop", async () => {
    await askedForTheHash();
    expect(commands("device_hash")).toHaveLength(1);
    act(() => clearUsage());
    signIn("user_b");
    await askedForTheHash();
    await act(async () => {
      await authedFetch(`${A}/me`);
    });
    expect(commands("device_hash")).toHaveLength(2);
  });

  it("after a change of server, the new server gets a hash read afresh from the desktop", async () => {
    await askedForTheHash();
    expect(commands("device_hash")).toHaveLength(1);
    act(() => setApiBase(B));
    await askedForTheHash();
    expect(commands("device_hash")).toHaveLength(2);
  });

  it("a read still out when the account signs out is not kept for the next one", async () => {
    const reading = deferred<string>();
    mocks.answer = (cmd) => (cmd === "device_hash" ? reading.promise : null);
    server(A).usage = { ...samples.usage_free_account, device_hash: "send" };
    await act(async () => {
      await refreshUsage();
    });
    await waitFor(() => expect(commands("device_hash")).toHaveLength(1));
    act(() => clearUsage());
    reading.resolve(HASH);
    await settle();
    mocks.answer = (cmd) => (cmd === "device_hash" ? HASH : null);
    signIn("user_b");
    await askedForTheHash();
    expect(commands("device_hash")).toHaveLength(2);
  });
});

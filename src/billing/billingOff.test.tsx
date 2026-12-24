// With billing off, the app is what it was before billing existed. Proved against a FROZEN record of what the app did
// before billing existed: ./__fixtures__/billingOff.baseline.json, captured by this very file on the code before any of
// the billing work (the merge base of art-daddy/artdaddy#169, 706c4b87), and compared here, observation by
// observation, with what today's code does.
//
// Observed whole, in order, the way the app meets the world: every request (method, full address, every header with its
// value, the body), every command sent to the desktop with its arguments, every report the app files (sign-in steps,
// credits running out, a launch), and at named moments the screen, the page address and every value kept in storage.
// The sessions are fake (made-up accounts, tokens and refresh tokens) and the clock is fixed, so all of it is
// deterministic; the one thing normalised is React's own element ids, which count every element ever drawn, and the one
// thing left out is an entry in storage that is newer than the record and not billing's (SIGN_IN_HINT below).
//
// Two kinds of run:
//  * Each place the billing work touches (profile, account menu, status bar, the out-of-credits offer, a chat error, a
//    tool row, the app at / and at /billing), in each state a person can be in, after /usage said so.
//  * Journeys across session and server changes: a restored session, the return link from a payment page (alone, during
//    a sign-in in progress, and again), a window focus, the profile and its way out, a sign-out and another account
//    signing in; a change of server while the old one's reply is still on its way, the new server unreachable, then
//    answering, then the old one again; and the app parked at /billing through a change of server.
// Every one runs under every way a server can say billing is off (saying nothing, as every server does today; a value
// that is not exactly "live" or "test"; paid credits or a free-credit reason without billing; a device answer that is
// not exactly "send") and must equal saying nothing, which must equal the frozen record.
//
// THE FROZEN RECORD changes only for an intended change of the app's behaviour that is NOT billing (a reworded Discord
// sentence, a request every screen makes): never to make a billing change pass. It is rewritten by one explicit command,
// on the commit that makes the intended change, and its diff is reviewed in that pull request like code:
//     ARTDADDY_BILLING_OFF_BASELINE=write npx vitest run src/billing/billingOff.test.tsx
// A plain run never writes it. Controls at the end prove the harness does see billing and the hash when a server turns
// them on; they are skipped only on code that has no billing at all (the capture of the record).
import { act, fireEvent, render, screen } from "@testing-library/react";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  /** What went out (requests, desktop commands), in order, during the observation being made. */
  const log: string[] = [];
  /** What the app reported meanwhile. Reports leave on their own schedule (some after a module loads), so they are
   *  compared as a set: what was said, not when. */
  const reports: string[] = [];
  return {
    platform: {
      name: "tauri" as "tauri" | "web",
      capabilities: { localTools: true, fileSystem: true },
      apiBaseUrl: "",
    },
    log,
    reports,
    /** The account whose session the desktop's keychain holds (null: none). */
    account: null as string | null,
    startUrls: null as string[] | null,
    openUrl: null as ((urls: string[]) => void) | null,
    /** A report the app files, written down instead of sent. */
    recorder:
      (name: string) =>
      (...args: unknown[]) => {
        reports.push(`${name} ${JSON.stringify(args)}`);
      },
  };
});

const record = (line: string) => mocks.log.push(line);

vi.mock("../platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform")>()),
  platform: mocks.platform,
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
  resolveHostInfo: async () => undefined,
}));
// The desktop answers every command; a device hash is there to be had, so only the switch can keep it home.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: async (command: string, args?: unknown) => {
    mocks.log.push(`desktop ${command} ${JSON.stringify(args ?? null)}`);
    if (command === "device_hash") return "0123456789abcdef".repeat(4);
    if (command === "load_refresh_token")
      return mocks.account ? `refresh-of-${mocks.account}` : null;
    if (command === "clear_refresh_token") mocks.account = null;
    return null;
  },
}));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => mocks.startUrls,
  onOpenUrl: async (cb: (urls: string[]) => void) => {
    mocks.openUrl = cb;
    return () => undefined;
  },
}));
// The desktop session as the shell restores it, with no keychain or refresh server behind it. Everything else of the
// sign-in module is the real one: the deep-link handler, the sign-out.
vi.mock("../api/desktopAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/desktopAuth")>()),
  refreshDesktopSession: async () =>
    mocks.account
      ? { status: "refreshed", hasStoredSession: true }
      : { status: "missing", hasStoredSession: false },
  ensureFreshAccessToken: async () => (mocks.account ? `token-of-${mocks.account}` : null),
  storedSessionKnown: () => mocks.account !== null,
  getUserId: () => mocks.account,
  getUserEmail: () => (mocks.account ? `${mocks.account}@example.com` : null),
  renewAfterRejection: async () => false,
}));
// What the app reports is recorded as a report, not sent: what it says is compared, not when it is sent.
vi.mock("../api/authEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/authEvents")>()),
  reportAuthStep: mocks.recorder("reportAuthStep"),
  markSignedInBefore: mocks.recorder("markSignedInBefore"),
  resetInstallId: mocks.recorder("resetInstallId"),
  getInstallId: () => "install-id",
}));
// Every report the app files, by name. Written out whole rather than wrapped around the real module: the real one
// imports the sign-in store, which imports the balance, which loads this module again, and a module that loads itself
// while it is being stood in for would let the real one through.
vi.mock("../api/appEvents", () => ({
  MCP_APP_EVENTS: [],
  reportAppEvent: mocks.recorder("reportAppEvent"),
  reportLaunchOnce: mocks.recorder("reportLaunchOnce"),
  reportProjectOpened: mocks.recorder("reportProjectOpened"),
  reportMediaImport: mocks.recorder("reportMediaImport"),
  reportAppError: mocks.recorder("reportAppError"),
  reportMcpEvent: mocks.recorder("reportMcpEvent"),
  reportCreditsExhausted: mocks.recorder("reportCreditsExhausted"),
  resetCreditsExhausted: mocks.recorder("resetCreditsExhausted"),
  reportTurnError: mocks.recorder("reportTurnError"),
  reportTranscription: mocks.recorder("reportTranscription"),
  startHeartbeat: mocks.recorder("startHeartbeat"),
  stopHeartbeat: mocks.recorder("stopHeartbeat"),
  __resetAppEvents: () => undefined,
}));
vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/sentry")>()),
  identifyUser: mocks.recorder("identifyUser"),
  captureError: mocks.recorder("captureError"),
}));
vi.mock("../update/updater", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../update/updater")>()),
  checkForUpdate: async () => null,
}));
vi.mock("../lib/attention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/attention")>()),
  askForAttention: async () => undefined,
}));
// As in App.test.tsx: the editor is not what this compares.
vi.mock("../components/Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));

import App from "../App";
import { __resetAgentEvents } from "../api/agentEvents";
import { setClerkTokenProvider } from "../api/auth";
import { setApiBase } from "../api/config";
import type { TranscriptPart } from "../api/types";
import { clearUsage, CreditLimitError, markOverLimit, refreshUsage } from "../api/usage";
import AccountMenu from "../components/AccountMenu";
import AuthProvider from "../components/AuthProvider";
import DiscordCreditsCta from "../components/DiscordCreditsCta";
import MessagePart from "../components/MessagePart";
import ProfilePage from "../components/ProfilePage";
import StatusBar from "../components/StatusBar";
import ToolCalls from "../components/ToolCalls";
import { summarizeCall, type SummaryContext } from "../components/toolSummary";
import { CREDIT_LIMIT, PLANS_SCREEN } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
import { ClientToolRegistry } from "../tools/registry";

const BASELINE = path.resolve(process.cwd(), "src/billing/__fixtures__/billingOff.baseline.json");
const WRITING = process.env.ARTDADDY_BILLING_OFF_BASELINE === "write";
/** The code before billing existed has no billing screen: there, the controls have nothing to switch on. */
const BILLING_EXISTS = Object.keys(import.meta.glob("./BillingPage.tsx")).length > 0;

type Reply = Record<string, unknown>;

/** What today's server sends, in each state a person can be in. */
const TODAY: Record<string, Reply> = {
  balance: {
    metered: true,
    used: 112,
    limit: 500,
    remaining: 388,
    over: false,
    pause_scope: null,
    held: 24,
  },
  "out of credits": {
    metered: true,
    used: 500,
    limit: 500,
    remaining: 0,
    over: true,
    pause_scope: "user",
  },
  "paused for everyone": {
    metered: true,
    used: 120,
    limit: 500,
    remaining: 380,
    over: true,
    pause_scope: "global",
  },
  "not metered": { metered: false },
};

/** Every way a server can say billing is off. Only "live" and "test" mean on. */
const SAYS_OFF: Record<string, Reply> = {
  "billing null": { billing: null },
  "billing off": { billing: "off" },
  "billing false": { billing: false },
  "billing empty": { billing: "" },
  "billing in capitals": { billing: "LIVE" },
  "billing a number": { billing: 1 },
  "billing a list": { billing: ["live"] },
  "off, with paid credits and a reason for no free credits": {
    wallet: { plan: 6500, topup: 3500, operator: 0, spendable: 10000, frozen: false },
    free_grant: { state: "pending", reason: "device_claimed" },
  },
  "off, and the device answer is not exactly send": { device_hash: "SEND" },
  "off, and the device answer is off": { device_hash: "off" },
  "off, and the device answer is true": { device_hash: true },
};
/** The journeys are longer, so they run under the ways of saying off that differ most. */
const SAYS_OFF_ON_A_JOURNEY = [
  "billing in capitals",
  "off, with paid credits and a reason for no free credits",
  "off, and the device answer is not exactly send",
];

const REFUSED = { error: "credit_limit_reached", scope: "user", used: 500, limit: 500 };

const DEFAULT_SERVER = "https://api.artdaddy.app";
const A = "https://a.billing-off.test";
const B = "https://b.billing-off.test";

interface Mark {
  dom: string;
  where: string | null;
  storage: Record<string, string>;
}
interface Observed {
  log: string[];
  reports: string[];
  marks: Record<string, Mark>;
}

// ── the servers ─────────────────────────────────────────────────────────────
class Server {
  usage: Reply = {};
  down = false;
  usageGate: Promise<void> | null = null;

  async answer(pathname: string, init?: RequestInit): Promise<Response> {
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer token-of-", "");
    if (pathname === "/auth/verify") return token ? json(200, { ok: true }) : json(401, {});
    if (pathname === "/me")
      return token
        ? json(200, {
            user_id: token,
            email: `${token}@example.com`,
            display_name: `Name of ${token}`,
            image_url: "",
            metered: true,
          })
        : json(401, {});
    if (pathname === "/usage") {
      const reply = this.usage;
      const gate = this.usageGate;
      this.usageGate = null;
      if (gate) await gate;
      return json(200, reply);
    }
    if (pathname === "/auth/desktop/revoke") return json(200, { ok: true });
    return json(404, { detail: "Not Found" });
  }
}

const servers = new Map<string, Server>();
const server = (origin: string): Server => {
  let s = servers.get(origin);
  if (!s) {
    s = new Server();
    servers.set(origin, s);
  }
  return s;
};

function serveEverywhere(reply: Reply): void {
  for (const origin of [DEFAULT_SERVER, A, B]) server(origin).usage = reply;
}

function headerLine(init: RequestInit | undefined): string {
  return [...new Headers(init?.headers).entries()]
    .map(([name, value]) => `${name}: ${value}`)
    .sort()
    .join("; ");
}

function bodyLine(init: RequestInit | undefined): string {
  const body = init?.body;
  if (body === undefined || body === null) return "-";
  return typeof body === "string" ? body : `<${Object.prototype.toString.call(body)}>`;
}

function stubTheServers(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, DEFAULT_SERVER);
      record(
        `fetch ${init?.method ?? "GET"} ${url.href} | ${headerLine(init)} | ${bodyLine(init)}`,
      );
      const target = servers.get(url.origin);
      if (!target || target.down) throw new TypeError("Failed to fetch");
      return target.answer(url.pathname, init);
    }),
  );
}

// ── watching ────────────────────────────────────────────────────────────────
let container: HTMLElement | null = null;
let where: string | null = null;

function Where() {
  where = useLocation().pathname;
  return null;
}

/** React numbers every element it ever drew; those numbers say nothing about the app. */
const dom = () => (container?.innerHTML ?? "").replace(/:r[0-9a-z]+:/g, ":id:");

/** Whom each server last confirmed as signed in here, kept so that the next start opens the editor at once
 *  (src/api/signInHint.ts, art-daddy/backlog#224). Known by its key and its whole value: anything more in it is seen. */
const SIGN_IN_HINT = /^artdaddy\.signin-hint:\S+ \{"account":"\w+"\}$/;

function storage(): Record<string, string> {
  const kept: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)!;
    const value = localStorage.getItem(key)!;
    if (!SIGN_IN_HINT.test(`${key} ${value}`)) kept[key] = value;
  }
  return Object.fromEntries(Object.entries(kept).sort(([a], [b]) => a.localeCompare(b)));
}

/** Wait until nothing moves: the screen, the log and the reports stay the same for two turns in a row (not a fixed
 *  time). */
async function settle(): Promise<void> {
  const state = () => `${dom()}|${mocks.log.length}|${mocks.reports.length}`;
  let before = state();
  let quiet = 0;
  for (let turn = 0; turn < 300 && quiet < 2; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const now = state();
    quiet = now === before ? quiet + 1 : 0;
    before = now;
  }
}

function markInto(marks: Record<string, Mark>, name: string): void {
  marks[name] = { dom: dom(), where, storage: storage() };
}

/** Back to a signed-out app on the default server, with nothing kept, and nothing of the last observation still on
 *  its way (a report it filed lands before the next one starts). */
async function resetTheApp(): Promise<void> {
  clearUsage();
  setClerkTokenProvider(null);
  setApiBase(null);
  useAuth.setState({ status: "checking", profile: null, hasStoredSession: false });
  localStorage.clear();
  servers.clear();
  mocks.account = null;
  mocks.startUrls = null;
  mocks.openUrl = null;
  container = null;
  where = null;
  await settle();
  mocks.log.length = 0;
  mocks.reports.length = 0;
}

const observation = (marks: Record<string, Mark>): Observed => ({
  log: [...mocks.log],
  reports: [...mocks.reports].sort(),
  marks,
});

// ── the places billing touches ──────────────────────────────────────────────
const ctx: SummaryContext = { trackLabel: (id) => id };

/** A paid tool refused for credits, through the real registry (run as the browser build runs it: the desktop's own
 *  start-up check is not what this is about). */
async function outOfCreditsCall() {
  const registry = new ClientToolRegistry().register("generate_image", () => {
    throw new CreditLimitError({ used: 500, limit: 500 });
  });
  const shown = mocks.platform.name;
  mocks.platform.name = "web";
  const result = (await registry.run("generate_image", {}).finally(() => {
    mocks.platform.name = shown;
    __resetAgentEvents();
  })) as Record<string, unknown>;
  const { text, running, ok, error } = summarizeCall("generate_image", {}, result, ctx);
  return { name: "generate_image", args: {}, result, text, running, ok, error };
}

/** Press the first button offering more credits, as a person stuck there would. */
const pressTheWayOut = async () => {
  const button = screen.queryAllByRole("button", { name: /discord|credits/i })[0];
  if (button) {
    fireEvent.click(button);
    await settle();
  }
};

const SURFACES: Record<
  string,
  { platform: "tauri" | "web"; show: () => Promise<ReactElement>; then?: () => Promise<void> }
> = {
  "profile page": {
    platform: "tauri",
    show: async () => (
      <MemoryRouter initialEntries={["/profile"]}>
        <ProfilePage />
        <Where />
      </MemoryRouter>
    ),
    then: pressTheWayOut,
  },
  "account menu, open": {
    platform: "tauri",
    show: async () => (
      <MemoryRouter initialEntries={["/"]}>
        <AccountMenu />
        <Where />
      </MemoryRouter>
    ),
    then: async () => {
      fireEvent.click(screen.getByRole("button", { name: /Alice Example/ }));
      await settle();
    },
  },
  "status bar": { platform: "tauri", show: async () => <StatusBar />, then: pressTheWayOut },
  "out-of-credits offer": {
    platform: "tauri",
    show: async () => <DiscordCreditsCta />,
    then: pressTheWayOut,
  },
  "chat error": {
    platform: "tauri",
    show: async () => {
      const part: TranscriptPart = {
        kind: "error",
        error: new CreditLimitError({ used: 500, limit: 500 }).userMessage,
        code: CREDIT_LIMIT,
      };
      return <MessagePart part={part} />;
    },
  },
  "tool row": {
    platform: "tauri",
    show: async () => <ToolCalls calls={[await outOfCreditsCall()]} ctx={ctx} />,
  },
  "app at /": {
    platform: "web",
    show: async () => (
      <MemoryRouter initialEntries={["/"]}>
        <App />
        <Where />
      </MemoryRouter>
    ),
  },
  "app at /billing": {
    platform: "web",
    show: async () => (
      <MemoryRouter initialEntries={["/billing"]}>
        <App />
        <Where />
      </MemoryRouter>
    ),
  },
};

function signIn(): void {
  mocks.account = "user_abc";
  useAuth.setState({
    status: "unlocked",
    hasStoredSession: true,
    profile: {
      user_id: "user_abc",
      email: "alice@example.com",
      display_name: "Alice Example",
      image_url: "",
      metered: true,
    },
  });
  setClerkTokenProvider(async () => "token-of-user_abc");
}

/** Show one surface after the server answered /usage with `reply` (and, if given, a paid call was refused), and
 *  observe everything it did. */
async function observe(surface: string, reply: Reply, refusal?: Reply): Promise<Observed> {
  const { platform, show, then } = SURFACES[surface];
  await resetTheApp();
  mocks.platform.name = platform;
  serveEverywhere(reply);
  signIn();
  const marks: Record<string, Mark> = {};
  // The balance the app holds when a person reaches the surface, read the way the app reads it.
  await act(async () => {
    await refreshUsage();
  });
  if (refusal) {
    act(() => markOverLimit(refusal));
    await settle();
  }
  const view = render(await show());
  container = view.container;
  await settle();
  markInto(marks, "shown");
  if (then) {
    await then();
    markInto(marks, "pressed");
  }
  view.unmount();
  return observation(marks);
}

// ── the journeys ────────────────────────────────────────────────────────────
/** The desktop app's frame, inside the real sign-in gate. */
function Desk() {
  return (
    <MemoryRouter initialEntries={["/"]}>
      <AuthProvider>
        <AccountMenu />
        <StatusBar />
        <Routes>
          <Route path="/" element={<div>home</div>} />
          <Route path="/profile" element={<ProfilePage />} />
        </Routes>
        <Where />
      </AuthProvider>
    </MemoryRouter>
  );
}

const link = async (url: string) => {
  await act(async () => {
    mocks.openUrl?.([url]);
  });
  await settle();
};

const JOURNEYS: Record<string, (marks: Record<string, Mark>, off: Reply) => Promise<void>> = {
  "a session: links back from a payment page, a focus, the profile, a sign-out, another account":
    async (marks, off) => {
      mocks.platform.name = "tauri";
      serveEverywhere({ ...TODAY["out of credits"], ...off });
      mocks.account = "user_a";
      const view = render(<Desk />);
      container = view.container;
      await settle();
      markInto(marks, "restored");
      await link("artdaddy://billing/return");
      markInto(marks, "the return link");
      localStorage.setItem(
        "artdaddy.desktop_auth_pending",
        JSON.stringify({
          verifier: "verifier",
          state: "state",
          at: Date.now(),
          attempt: "abcdefghijkl",
        }),
      );
      await link("artdaddy://billing/return?status=succeeded");
      markInto(marks, "the return link during a sign-in");
      await link("artdaddy://billing/return");
      markInto(marks, "the return link again");
      await act(async () => {
        fireEvent.focus(window);
      });
      await settle();
      markInto(marks, "focus");
      fireEvent.click(screen.getByRole("button", { name: /Name of user_a/ }));
      await settle();
      markInto(marks, "menu");
      fireEvent.click(screen.getByRole("menuitem", { name: "Profile" }));
      await settle();
      markInto(marks, "profile");
      await pressTheWayOut();
      markInto(marks, "the way out");
      fireEvent.click(screen.getByRole("button", { name: /Name of user_a/ }));
      await settle();
      fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
      await settle();
      markInto(marks, "signed out");
      mocks.account = "user_b";
      await act(async () => {
        useAuth.getState().setStoredSession(true);
        await useAuth.getState().verify();
      });
      await settle();
      markInto(marks, "another account");
      view.unmount();
    },

  "servers: a reply from the old one landing late, the new one down, then up, then the old one again":
    async (marks, off) => {
      mocks.platform.name = "tauri";
      serveEverywhere({ ...TODAY.balance, ...off });
      setApiBase(A);
      mocks.account = "user_a";
      const view = render(<Desk />);
      container = view.container;
      await settle();
      markInto(marks, "on A");
      let release!: () => void;
      server(A).usageGate = new Promise<void>((resolve) => (release = resolve));
      server(A).usage = { ...TODAY["out of credits"], ...off };
      server(B).down = true;
      await act(async () => {
        void refreshUsage();
      });
      await act(async () => {
        setApiBase(B);
      });
      await settle();
      release();
      await settle();
      markInto(marks, "on B, down, after A's late reply");
      server(B).down = false;
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await settle();
      markInto(marks, "on B, up");
      await act(async () => {
        setApiBase(A);
      });
      await settle();
      markInto(marks, "back on A");
      view.unmount();
    },

  "the app parked at /billing through a change of server and a sign-out": async (marks, off) => {
    mocks.platform.name = "web";
    serveEverywhere({ ...TODAY.balance, ...off });
    mocks.account = "user_a";
    const view = render(
      <MemoryRouter initialEntries={["/billing"]}>
        <App />
        <Where />
      </MemoryRouter>,
    );
    container = view.container;
    await settle();
    markInto(marks, "at /billing");
    await act(async () => {
      setApiBase(B);
    });
    await settle();
    markInto(marks, "after the change of server");
    mocks.account = "user_b";
    await act(async () => {
      setApiBase(null);
    });
    await act(async () => {
      await useAuth.getState().verify();
    });
    await settle();
    markInto(marks, "another account");
    view.unmount();
  },
};

async function journey(name: string, off: Reply): Promise<Observed> {
  await resetTheApp();
  stubTheServers();
  const marks: Record<string, Mark> = {};
  await JOURNEYS[name](marks, off);
  return observation(marks);
}

// ── the comparison ──────────────────────────────────────────────────────────
const observed: Record<string, Observed> = {};
const frozen: { observed: Record<string, Observed> } | null =
  !WRITING && existsSync(BASELINE)
    ? (JSON.parse(readFileSync(BASELINE, "utf8")) as { observed: Record<string, Observed> })
    : null;

function againstTheRecord(key: string, now: Observed): void {
  observed[key] = now;
  if (WRITING) return;
  expect(frozen, `no frozen record at ${BASELINE}`).not.toBeNull();
  expect(now, `${key}: not what the app did before billing existed`).toEqual(frozen!.observed[key]);
}

/** The billing screen by its one name, as the screen's HTML or the app's words could show it: a button or menu item
 *  named for it, its title, and the words that send a person there ("the Credits screen", "Credits in the account
 *  menu"). The name alone is not enough: the profile has a section called Credits with billing off too. */
function namesTheScreen(): RegExp {
  // On the code from before billing (the capture of the record) there is no such screen, and nothing names it.
  if (typeof PLANS_SCREEN !== "string") return /$^/;
  const forms = [...new Set([PLANS_SCREEN, PLANS_SCREEN.replace(/&/g, "&amp;")])].map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  return new RegExp(
    forms
      .map((name) => `>${name}</(button|h1)>|${name} screen|${name} in the account menu`)
      .join("|"),
  );
}

beforeAll(() => {
  // A fixed clock: what the app writes down with a time in it is the same on every run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T05:30:00Z"));
});

beforeEach(() => {
  stubTheServers();
});

afterEach(async () => {
  await resetTheApp();
});

afterAll(() => {
  vi.useRealTimers();
  if (!WRITING) return;
  mkdirSync(path.dirname(BASELINE), { recursive: true });
  const about =
    "What the app did before billing existed, observed by src/billing/billingOff.test.tsx. Rewritten only by " +
    "ARTDADDY_BILLING_OFF_BASELINE=write npx vitest run src/billing/billingOff.test.tsx, for an intended change that " +
    "is not billing, and reviewed in its pull request. First captured on the merge base of art-daddy/artdaddy#169 " +
    "(706c4b87), the code before any billing work.";
  const sorted = Object.fromEntries(
    Object.entries(observed).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(BASELINE, `${JSON.stringify({ _about: about, observed: sorted }, null, 2)}\n`);
});

describe("billing off is the app as it was", () => {
  for (const surface of Object.keys(SURFACES)) {
    for (const [state, reply] of Object.entries(TODAY)) {
      it(`${surface}, ${state}: what it showed and did before billing existed, however billing is said to be off`, async () => {
        const plain = await observe(surface, reply);
        againstTheRecord(`${surface} | ${state}`, plain);
        for (const [how, extra] of Object.entries(SAYS_OFF)) {
          expect(await observe(surface, { ...reply, ...extra }), how).toEqual(plain);
        }
      });
    }
  }

  it("a refused paid call shows what it always showed, whatever the refusal carries", async () => {
    for (const surface of ["profile page", "status bar", "out-of-credits offer"]) {
      const plain = await observe(surface, TODAY["out of credits"], REFUSED);
      againstTheRecord(`${surface} | refused`, plain);
      const withReason = { ...REFUSED, free_grant: { state: "pending", reason: "no_device" } };
      const other = await observe(surface, TODAY["out of credits"], withReason);
      if (process.env.BILLING_OFF_DEBUG) console.log(JSON.stringify({ plain, other }, null, 1));
      expect(other, surface).toEqual(plain);
    }
  });

  for (const name of Object.keys(JOURNEYS)) {
    it(`journey: ${name}`, async () => {
      const plain = await journey(name, {});
      againstTheRecord(`journey | ${name}`, plain);
      for (const how of SAYS_OFF_ON_A_JOURNEY) {
        expect(await journey(name, SAYS_OFF[how]), how).toEqual(plain);
      }
    });
  }

  it("nothing of billing or of the computer's identity is in any of it", () => {
    for (const [key, seen] of Object.entries(observed)) {
      const text = JSON.stringify(seen);
      expect(text, key).not.toMatch(/\/billing\/|x-artdaddy-device|device_hash|open_billing_link/i);
      expect(text, key).not.toMatch(namesTheScreen());
      expect(text, key).not.toMatch(/Get more credits|Choose a plan/);
      for (const mark of Object.values(seen.marks))
        expect(Object.keys(mark.storage).join(" "), key).not.toMatch(/billing|device/i);
    }
  });
});

// Controls: the same harness, with a server that opens billing or asks for the hash, sees the difference. Without
// them every comparison above could pass because the harness never showed billing at all.
describe.skipIf(!BILLING_EXISTS)(
  "the harness sees billing and the hash when a server turns them on",
  () => {
    it("billing open: the way in appears where billing belongs, and only there", async () => {
      const live = { billing: "live" };
      const menu = await observe("account menu, open", { ...TODAY.balance, ...live });
      expect(menu.marks.pressed.dom).toMatch(namesTheScreen());
      const profile = await observe("profile page", { ...TODAY.balance, ...live });
      expect(profile.marks.shown.dom).toMatch(namesTheScreen());
      const bar = await observe("status bar", { ...TODAY["out of credits"], ...live });
      expect(bar.marks.shown.dom).toMatch(/Get more credits/);
      expect(bar.log.join("\n")).not.toMatch(/open_community_link/);
      const offer = await observe("out-of-credits offer", {
        ...TODAY["out of credits"],
        ...live,
      });
      expect(offer.marks.shown.dom).toMatch(/Get more credits/);
      const page = await observe("app at /billing", { ...TODAY.balance, ...live });
      expect(page.marks.shown.dom).toMatch(namesTheScreen());
      expect(page.log.some((line) => line.includes("/billing/plans"))).toBe(true);
    });

    it("the hash asked for: it rides along, and the desktop is asked for it", async () => {
      const seen = await observe("profile page", { ...TODAY.balance, device_hash: "send" });
      expect(seen.log.join("\n")).toMatch(/x-artdaddy-device/i);
      expect(seen.log.join("\n")).toMatch(/desktop device_hash/);
      // and still nothing of billing, which is a switch of its own
      expect(seen.marks.shown.dom).not.toMatch(namesTheScreen());
    });

    it("billing open on a journey: the return link is the billing screen's, not the sign-in handler's", async () => {
      const off = await journey(Object.keys(JOURNEYS)[0], {});
      const on = await journey(Object.keys(JOURNEYS)[0], { billing: "test" });
      const callbacks = (o: Observed) =>
        o.reports.filter((r) => r.startsWith('reportAuthStep ["callback"')).length;
      expect(callbacks(off)).toBeGreaterThan(0);
      expect(callbacks(on)).toBe(0);
    });
  },
);

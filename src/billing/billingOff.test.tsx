// With billing off, the app is what it was before billing existed: the same screens, the same requests (and the same
// headers on them), the same calls to the desktop and nothing new kept on the computer. A server says billing is off by
// saying nothing about it (today's server), or by sending anything but a mode the app knows, and either way nothing
// may change. The device hash is a separate switch the server must turn on: it never rides along here.
//
// Every place the billing work touches is rendered here from a /usage reply, as the app gets one, and observed whole:
// the markup, each request with the names of its headers, each command sent to the desktop and the keys left in
// storage. Set ARTDADDY_BILLING_OFF_RECORD to a file path and the observations are also written there, so two builds
// (the one before billing and this one) can be compared byte for byte.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { writeFileSync } from "node:fs";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: {
    name: "tauri" as "tauri" | "web",
    capabilities: { localTools: true, fileSystem: true },
    apiBaseUrl: "",
  },
  invoked: [] as string[],
}));

vi.mock("../platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform")>()),
  platform: mocks.platform,
}));
// The desktop answers every command, and a device hash is there to be had: only the switch can keep it home.
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: async (command: string) => {
    mocks.invoked.push(command);
    return command === "device_hash" ? "0123456789abcdef".repeat(4) : null;
  },
}));
// The out-of-credits report goes out on its own schedule, the same with billing on or off; it is not compared here.
vi.mock("../api/appEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/appEvents")>()),
  reportCreditsExhausted: () => undefined,
  resetCreditsExhausted: () => undefined,
}));
// As in App.test.tsx: the editor and the sign-in gate are not what this compares.
vi.mock("../components/Shell", () => ({
  default: ({ projectId }: { projectId: string | null }) => <div>shell:{projectId ?? "none"}</div>,
}));
vi.mock("../components/AuthProvider", () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import App from "../App";
import { __resetAgentEvents } from "../api/agentEvents";
import { setClerkTokenProvider } from "../api/auth";
import type { TranscriptPart } from "../api/types";
import { clearUsage, CreditLimitError, markOverLimit, refreshUsage } from "../api/usage";
import AccountMenu from "../components/AccountMenu";
import DiscordCreditsCta from "../components/DiscordCreditsCta";
import MessagePart from "../components/MessagePart";
import ProfilePage from "../components/ProfilePage";
import StatusBar from "../components/StatusBar";
import ToolCalls from "../components/ToolCalls";
import { summarizeCall, type SummaryContext } from "../components/toolSummary";
import { CREDIT_LIMIT } from "../lib/outOfCredits";
import { useAuth } from "../store/auth";
import { ClientToolRegistry } from "../tools/registry";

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

const REFUSED = { error: "credit_limit_reached", scope: "user", used: 500, limit: 500 };

interface Observed {
  dom: string;
  requests: string[];
  desktop: string[];
  storage: string[];
}

const ctx: SummaryContext = { trackLabel: (id) => id };

/** A paid tool refused for credits, through the real registry (run as the browser build runs it: the desktop's own
 *  start-up check is not what this is about). The registry's own report of the failure is dropped, so it is not sent
 *  while another surface is being watched. */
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

/** What a surface has done so far, while one is being watched: its markup and how many requests and desktop
 *  commands it made. Settling waits until this stops changing, not for a fixed time. */
let watched: (() => string) | null = null;

const settle = async () => {
  let before = watched?.() ?? "";
  let quiet = 0;
  for (let turn = 0; turn < 200 && quiet < 2; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    const now = watched?.() ?? "";
    quiet = now === before ? quiet + 1 : 0;
    before = now;
  }
};

/** Press the first button offering more credits, as a person stuck there would. */
const pressTheWayOut = async () => {
  const button = screen.queryAllByRole("button", { name: /discord|credits/i })[0];
  if (button) {
    fireEvent.click(button);
    await settle();
  }
};

/** Each place the billing work touches, as a person meets it. */
const SURFACES: Record<
  string,
  { platform: "tauri" | "web"; show: () => Promise<ReactElement>; then?: () => Promise<void> }
> = {
  "profile page": {
    platform: "tauri",
    show: async () => (
      <MemoryRouter initialEntries={["/profile"]}>
        <ProfilePage />
      </MemoryRouter>
    ),
    then: pressTheWayOut,
  },
  "account menu, open": {
    platform: "tauri",
    show: async () => (
      <MemoryRouter initialEntries={["/"]}>
        <AccountMenu />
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
      </MemoryRouter>
    ),
  },
  "app at /billing": {
    platform: "web",
    show: async () => (
      <MemoryRouter initialEntries={["/billing"]}>
        <App />
      </MemoryRouter>
    ),
  },
};

function signIn(): void {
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
}

function headerNames(init: RequestInit | undefined): string {
  return [...new Headers(init?.headers).keys()].sort().join(",");
}

/** Show one surface after the server answered /usage with `reply` (and, if given, a paid call was refused), and
 *  observe everything it did. */
async function observe(surface: string, reply: Reply, refusal?: Reply): Promise<Observed> {
  const { platform, show, then } = SURFACES[surface];
  mocks.platform.name = platform;
  mocks.invoked.length = 0;
  localStorage.clear();
  clearUsage();
  signIn();
  const removeToken = setClerkTokenProvider(async () => "session-token");
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "https://api.artdaddy.app");
      requests.push(`${init?.method ?? "GET"} ${url.pathname} [${headerNames(init)}]`);
      if (url.pathname === "/usage") {
        return new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    }),
  );
  try {
    // The balance the app holds when a person reaches the surface, read the way the app reads it.
    await refreshUsage();
    if (refusal) markOverLimit(refusal);
    const view = render(await show());
    watched = () => `${view.container.innerHTML}|${requests.length}|${mocks.invoked.length}`;
    await settle();
    await then?.();
    const observed: Observed = {
      dom: view.container.innerHTML,
      requests,
      desktop: [...mocks.invoked],
      storage: Object.keys(localStorage).sort(),
    };
    view.unmount();
    return observed;
  } finally {
    watched = null;
    removeToken();
    vi.unstubAllGlobals();
  }
}

/** Nothing that exists only for billing, and no identifier of the computer, in what a surface did. */
function expectNothingOfBilling(seen: Observed, where: string): void {
  expect(seen.dom, where).not.toMatch(
    /Plans &amp; credits|Get more credits|Choose a plan|Add credits|free credits/i,
  );
  expect(
    seen.requests.filter((r) => /\/billing/.test(r)),
    where,
  ).toEqual([]);
  expect(seen.requests.join("\n"), where).not.toMatch(/x-artdaddy-device/i);
  expect(seen.desktop, where).not.toContain("device_hash");
  expect(seen.desktop, where).not.toContain("open_billing_link");
  expect(
    seen.storage.filter((key) => /billing|device/i.test(key)),
    where,
  ).toEqual([]);
}

const recorded: Record<string, Observed> = {};

afterAll(() => {
  const target = process.env.ARTDADDY_BILLING_OFF_RECORD;
  if (target) writeFileSync(target, `${JSON.stringify(recorded, null, 2)}\n`, "utf8");
});

beforeEach(() => {
  mocks.platform.name = "tauri";
});

describe("billing off is the app as it was", () => {
  for (const surface of Object.keys(SURFACES)) {
    for (const [state, reply] of Object.entries(TODAY)) {
      it(`${surface}, ${state}: every way of saying off shows and does exactly what saying nothing does`, async () => {
        const plain = await observe(surface, reply);
        recorded[`${surface} | ${state}`] = plain;
        expectNothingOfBilling(plain, `${surface}, ${state}`);
        for (const [how, extra] of Object.entries(SAYS_OFF)) {
          expect(await observe(surface, { ...reply, ...extra }), how).toEqual(plain);
        }
      });
    }
  }

  it("a refused paid call shows what it always showed, whatever the refusal carries", async () => {
    for (const surface of ["profile page", "status bar", "out-of-credits offer"]) {
      const plain = await observe(surface, TODAY["out of credits"], REFUSED);
      recorded[`${surface} | refused`] = plain;
      expectNothingOfBilling(plain, `${surface}, refused`);
      const withReason = {
        ...REFUSED,
        free_grant: { state: "pending", reason: "no_device" },
      };
      expect(await observe(surface, TODAY["out of credits"], withReason), surface).toEqual(plain);
    }
  });
});

// Controls: the same harness, with a server that opens billing or asks for the hash, sees the difference. Without
// them every test above could pass because the harness never showed billing at all.
describe("the harness sees billing and the hash when a server turns them on", () => {
  it("billing open: the way in appears where billing belongs, and only there", async () => {
    const live = { billing: "live" };
    const menu = await observe("account menu, open", { ...TODAY.balance, ...live });
    expect(menu.dom).toMatch(/Plans &amp; credits/);
    const profile = await observe("profile page", { ...TODAY.balance, ...live });
    expect(profile.dom).toMatch(/Plans &amp; credits/);
    const bar = await observe("status bar", { ...TODAY["out of credits"], ...live });
    expect(bar.dom).toMatch(/Get more credits/);
    expect(bar.desktop).not.toContain("open_community_link");
    const offer = await observe("out-of-credits offer", { ...TODAY["out of credits"], ...live });
    expect(offer.dom).toMatch(/Get more credits/);
    const page = await observe("app at /billing", { ...TODAY.balance, ...live });
    expect(page.dom).toMatch(/Plans &amp; credits/);
    expect(page.requests.some((r) => r.startsWith("GET /billing/plans"))).toBe(true);
  });

  it("the hash asked for: it rides along, and the desktop is asked for it", async () => {
    const seen = await observe("profile page", { ...TODAY.balance, device_hash: "send" });
    expect(seen.requests.join("\n")).toMatch(/x-artdaddy-device/i);
    expect(seen.desktop).toContain("device_hash");
    // and still nothing of billing, which is a switch of its own
    expect(seen.dom).not.toMatch(/Plans &amp; credits/);
  });
});

// The billing screen, driven through the real store against a fake server made of the payloads the
// real service produced. What is asserted is what the person can see and press, and what the server
// was asked, never how the component arranges itself.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCredits, type UsageState } from "../api/usage";

const mocks = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  usage: null as unknown as UsageState,
  refreshUsage: vi.fn(),
  openLink: vi.fn(),
}));

vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => mocks.usage,
  subscribeUsage: (fn: () => void) => {
    mocks.listeners.add(fn);
    return () => {
      mocks.listeners.delete(fn);
    };
  },
  refreshUsage: () => mocks.refreshUsage(),
}));
vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));
vi.mock("./openLink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openLink")>()),
  openBillingLink: (url: string) => mocks.openLink(url),
}));

import {
  PLANS,
  PREVIEW_DOWNGRADE,
  endBilling,
  PREVIEW_UPGRADE,
  READY,
  STATE_NEW,
  STATE_SUBSCRIBED,
  UPGRADE,
  deferred,
  harness,
  samples,
  stateOf,
} from "../test/billingKit";
import BillingPage, { POLL_GIVE_UP_MS, pollDelayMs, standingNote } from "./BillingPage";
import { BillingError } from "./errors";
import { formatDate, formatUsd } from "./format";
import { __resetIntents } from "./intents";
import { SUPPORT } from "./messages";
import { parsePlans } from "./parse";
import type { BillingState, CheckoutView, PlanInfo } from "./types";
import { __resetComposer, keepHomeDraft, keptHomeDraft } from "../store/composer";

const usageWith = (extra: Partial<UsageState> = {}): UsageState => ({
  metered: true,
  used: 0,
  limit: 750,
  remaining: 750,
  over: false,
  billing: "test",
  ...extra,
});

// Every captured account renews on one date. The page is shown a week before it unless a test moves
// the clock, so nothing here depends on the day the suite happens to run.
const RENEWS_AT = STATE_SUBSCRIBED.subscription!.renews_at!;
const afterRenewal = (hours: number) => (RENEWS_AT + hours * 3600) * 1000;
const BEFORE_RENEWAL_MS = afterRenewal(-7 * 24);

function setUsage(next: UsageState) {
  mocks.usage = next;
  act(() => {
    for (const fn of [...mocks.listeners]) fn();
  });
}

beforeEach(() => {
  mocks.usage = usageWith();
  mocks.refreshUsage.mockReset().mockResolvedValue(undefined);
  mocks.openLink.mockReset().mockResolvedValue(true);
  __resetIntents();
});
afterEach(() => {
  mocks.listeners.clear();
  __resetIntents();
  endBilling();
});

async function open(
  state: BillingState = STATE_NEW,
  options: {
    usage?: UsageState;
    pollDelay?: (n: number) => number;
    now?: number;
    plans?: typeof PLANS;
  } = {},
) {
  mocks.usage = options.usage ?? usageWith();
  const h = harness();
  if (options.plans) h.api.plans.mockResolvedValue(options.plans);
  h.api.state.mockResolvedValue(state);
  h.api.refresh.mockResolvedValue(state);
  const view = render(
    <MemoryRouter>
      <BillingPage
        store={h.store}
        pollDelay={options.pollDelay}
        now={() => options.now ?? BEFORE_RENEWAL_MS}
      />
    </MemoryRouter>,
  );
  await screen.findByText("Credits");
  return { h, ...view };
}

const rowValue = (label: string) => screen.getByText(label).nextElementSibling?.textContent;
// The plans stand side by side, a column each, headed by the plan's name.
const columnOf = (name: string) =>
  screen.getByRole("heading", { name, level: 3 }).closest("li") as HTMLElement;

describe("the screen exists only where billing does", () => {
  it("shows nothing and asks the server nothing when billing is not open", async () => {
    mocks.usage = usageWith({ billing: undefined });
    const h = harness();
    endBilling();
    const { container } = render(
      <MemoryRouter>
        <BillingPage store={h.store} />
      </MemoryRouter>,
    );
    await act(async () => {});
    expect(container.innerHTML).toBe("");
    expect(h.api.plans).not.toHaveBeenCalled();
    expect(h.api.state).not.toHaveBeenCalled();
  });

  it("listens for nothing without billing: a window focus and the clock ask the server nothing", async () => {
    mocks.usage = usageWith({ billing: undefined });
    const h = harness();
    endBilling();
    render(
      <MemoryRouter>
        <BillingPage store={h.store} pollDelay={() => 5} />
      </MemoryRouter>,
    );
    fireEvent(window, new Event("focus"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    for (const call of Object.values(h.api)) expect(call).not.toHaveBeenCalled();
  });

  it("shows a test-mode badge only in test mode", async () => {
    const test = await open();
    expect(screen.getByText("Test mode")).toBeInTheDocument();
    test.unmount();
    await open(STATE_NEW, { usage: usageWith({ billing: "live" }) });
    expect(screen.queryByText("Test mode")).toBeNull();
  });

  it("drops the account's plan from the screen the moment billing goes away (signing out)", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    expect(screen.getByText("Your plan")).toBeInTheDocument();
    endBilling();
    setUsage(usageWith({ billing: undefined }));
    expect(screen.queryByText("Your plan")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Plans & credits" })).toBeNull();
    expect(h.s().state).toBeNull();
  });

  it("stops listening for the window and stops the payment look-ups the moment billing goes away", async () => {
    const { h } = await open(STATE_NEW, { pollDelay: () => 10 });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    await screen.findByText(/Waiting for your payment/);
    endBilling();
    setUsage(usageWith({ billing: undefined }));
    h.advance(10_000);
    h.api.refresh.mockClear();
    fireEvent(window, new Event("focus"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });
    expect(h.api.refresh).not.toHaveBeenCalled();
  });

  it("forgets everything when the person leaves the page", async () => {
    const { h, unmount } = await open(STATE_SUBSCRIBED);
    expect(h.s().state).not.toBeNull();
    unmount();
    expect(h.s().state).toBeNull();
    expect(h.s().plans).toBeNull();
  });

  it("goes back to the start when it was opened directly (nothing to go back to)", async () => {
    mocks.usage = usageWith();
    const h = harness();
    render(
      <MemoryRouter initialEntries={["/billing"]}>
        <Routes>
          <Route path="/billing" element={<BillingPage store={h.store} />} />
          <Route path="/" element={<div>the editor</div>} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Credits");
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(await screen.findByText("the editor")).toBeInTheDocument();
  });

  it("shows why it could not load, with a way to try again", async () => {
    mocks.usage = usageWith();
    const h = harness();
    h.api.plans.mockRejectedValueOnce(new BillingError(0, "network", "down"));
    render(
      <MemoryRouter>
        <BillingPage store={h.store} />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't reach the server/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Credits")).toBeInTheDocument();
  });
});

// Review of art-daddy/artdaddy#235: the page opens in place of the screen the person was typing on (a project's chat box,
// or the prompt on Home), and that screen starts from its unsent draft after Back. Without billing the page shows
// nothing, and nothing comes back.
describe("the draft of the screen it opened in place of", () => {
  const draft = { text: "A trailer for the trip", footage: [], aspect: "9:16" };
  afterEach(__resetComposer);

  it("comes back once the page has shown", async () => {
    keepHomeDraft(draft);
    expect(keptHomeDraft()).toBeNull();
    const page = await open();
    page.unmount();
    expect(keptHomeDraft()).toEqual(draft);
  });

  it("does not come back from a page that showed nothing because billing is not open", async () => {
    keepHomeDraft(draft);
    mocks.usage = usageWith({ billing: undefined });
    const h = harness();
    endBilling();
    const page = render(
      <MemoryRouter>
        <BillingPage store={h.store} />
      </MemoryRouter>,
    );
    await act(async () => {});
    page.unmount();
    expect(keptHomeDraft()).toBeNull();
  });
});

describe("choosing a plan", () => {
  it("lists every plan the server has with its price and credits", async () => {
    await open(STATE_NEW);
    for (const label of ["Starter", "Pro", "Max"]) {
      expect(screen.getByRole("button", { name: `Upgrade to ${label}` })).toBeEnabled();
    }
    for (const credits of ["3000", "6500", "18000"]) {
      expect(screen.getByText(`${credits} credits each month`)).toBeInTheDocument();
    }
    expect(columnOf("Starter")).toHaveTextContent("$12/month");
    expect(columnOf("Starter")).toHaveTextContent("for your first 3 months, then $15/month");
    expect(columnOf("Max")).toHaveTextContent("$63/month");
    expect(columnOf("Max")).toHaveTextContent("for your first 3 months, then $79/month");
  });

  it("states the introductory price only where the server says it applies", async () => {
    const first = await open(STATE_NEW);
    expect(columnOf("Pro")).toHaveTextContent("$23/month");
    expect(columnOf("Pro")).toHaveTextContent("for your first 3 months, then $29/month");
    first.unmount();
    await open(stateOf("state_returning"));
    expect(screen.queryByText(/first 3 months/)).toBeNull();
    expect(columnOf("Pro")).toHaveTextContent("$29/month");
  });

  it("opens the payment page and says it is waiting for the payment", async () => {
    const { h } = await open(STATE_NEW);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    expect(await screen.findByText(/Waiting for your payment/)).toBeInTheDocument();
    expect(mocks.openLink).not.toHaveBeenCalledWith(expect.stringContaining("artdaddy.app"));
    expect(h.openLink).toHaveBeenCalledWith(READY.checkout_url, h.grant);
    expect(h.api.createCheckout).toHaveBeenCalledWith(
      h.grant,
      expect.objectContaining({ kind: "plan", plan: "pro" }),
    );
    expect(h.api.previewChange).not.toHaveBeenCalled();
  });

  it("cannot be pressed twice while it is being made", async () => {
    const { h } = await open(STATE_NEW);
    const gate = deferred<CheckoutView>();
    h.api.createCheckout.mockReturnValueOnce(gate.promise);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Upgrade to Max" })).toBeDisabled(),
    );
    for (const button of screen.getAllByRole("button", { name: /^Upgrade to / })) {
      expect(button).toBeDisabled();
    }
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Max" }));
    expect(h.api.createCheckout).toHaveBeenCalledTimes(1);
    await act(async () => gate.resolve(READY));
  });

  it("tells the person plainly when the server refuses", async () => {
    const { h } = await open(STATE_NEW);
    h.api.createCheckout.mockRejectedValueOnce(
      new BillingError(409, "billing_plan_exists", "has one"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already have a plan/);
    expect(screen.queryByText(/Waiting for your payment/)).toBeNull();
  });

  it("tells the person when the browser could not be opened, and does not wait for a payment", async () => {
    const { h } = await open(STATE_NEW);
    h.openLink.mockResolvedValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't open your browser/);
    expect(screen.queryByText(/Waiting for your payment/)).toBeNull();
  });

  it("offers nothing to buy to an account that may not buy", async () => {
    await open(stateOf("state_blocked"));
    expect(screen.queryByText("Choose a plan")).toBeNull();
    expect(screen.queryByText("Change plan")).toBeNull();
    expect(screen.queryByText("Add credits")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/Buying is paused/);
  });
});

// art-daddy/backlog#855 and the owner's layout of 19 Dec 2026: the plans side by side like the website's pricing page,
// Free first and always there, each with what it includes in the server's words and order. The plan the account is on
// reads "Current plan" with nothing to press; a plan above it offers Upgrade, a plan below it Downgrade.
describe("the plans, side by side", () => {
  type Raw = Record<string, unknown>;
  const section = (title: string) =>
    screen.getByRole("heading", { name: title }).closest("section") as HTMLElement;
  // The columns' names, left to right.
  const namesIn = (title: string) =>
    within(section(title))
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
  // The lines a column lists, top to bottom, as a screen reader reads them: the tick beside each is decoration.
  const linesIn = (column: HTMLElement) =>
    within(column)
      .queryAllByRole("listitem")
      .map((item) =>
        Array.from(item.childNodes)
          .filter((node) => !(node instanceof Element && node.getAttribute("aria-hidden")))
          .map((node) => node.textContent)
          .join("")
          .trim(),
      );
  const textsOf = (entry: { includes: readonly { text: string }[] }) =>
    entry.includes.map((line) => line.text);
  const BY_RANK = [...PLANS.plans].sort((a, b) => a.rank - b.rank);
  const FREE = PLANS.free?.label ?? "Free";
  const COLUMNS = [FREE, ...BY_RANK.map((plan) => plan.label)];
  const keyOf = (label: string) => PLANS.plans.find((plan) => plan.label === label)!.key;
  const onPlan = (key: string): BillingState => ({
    ...STATE_SUBSCRIBED,
    subscription: { ...STATE_SUBSCRIBED.subscription!, plan: key },
  });
  // What each column offers, left to right: "current" for the account's own plan, else the word on its one button,
  // whose name for a screen reader says where it goes.
  const offers = () =>
    COLUMNS.map((name) => {
      const column = columnOf(name);
      const buttons = within(column).queryAllByRole("button");
      if (buttons.length === 0) {
        return within(column).queryByText("Current plan") ? "current" : "nothing";
      }
      expect(buttons, name).toHaveLength(1);
      const word = buttons[0].textContent ?? "";
      expect(buttons[0], name).toHaveAccessibleName(`${word} to ${name}`);
      return word;
    });

  it("shows Free and every plan the server has, side by side: Free first, then the plans by rank", async () => {
    expect(COLUMNS).toEqual(["Free", "Starter", "Pro", "Max"]);
    const first = await open(STATE_NEW);
    expect(namesIn("Choose a plan")).toEqual(COLUMNS);
    first.unmount();
    await open(STATE_SUBSCRIBED);
    expect(namesIn("Change plan")).toEqual(COLUMNS);
  });

  it("marks the account's own plan, with nothing to press, and offers Upgrade above it and Downgrade below it", async () => {
    const cases: Array<[string, BillingState, string[]]> = [
      ["no plan", STATE_NEW, ["current", "Upgrade", "Upgrade", "Upgrade"]],
      ["Starter", onPlan(keyOf("Starter")), ["Downgrade", "current", "Upgrade", "Upgrade"]],
      ["Pro", onPlan(keyOf("Pro")), ["Downgrade", "Downgrade", "current", "Upgrade"]],
      ["Max", onPlan(keyOf("Max")), ["Downgrade", "Downgrade", "Downgrade", "current"]],
    ];
    for (const [name, state, expected] of cases) {
      const { unmount } = await open(state);
      expect(offers(), name).toEqual(expected);
      expect(screen.getAllByText("Current plan"), name).toHaveLength(1);
      unmount();
    }
  });

  it("sends Downgrade on Free to billing, where a plan is cancelled at the end of its period, and changes nothing itself", async () => {
    const { h } = await open(onPlan(keyOf("Starter")));
    fireEvent.click(screen.getByRole("button", { name: `Downgrade to ${FREE}` }));
    await waitFor(() =>
      expect(h.openLink).toHaveBeenCalledWith(
        (samples.portal as { portal_url: string }).portal_url,
        h.grant,
      ),
    );
    expect(h.api.previewChange).not.toHaveBeenCalled();
    expect(h.api.changePlan).not.toHaveBeenCalled();
    expect(h.api.createCheckout).not.toHaveBeenCalled();
  });

  it("shows, for Downgrade on a lower paid plan, when the switch happens, before anything is changed", async () => {
    const { h } = await open(onPlan(keyOf("Max")));
    h.api.previewChange.mockResolvedValue({
      ...PREVIEW_DOWNGRADE,
      from_plan: keyOf("Max"),
      to_plan: keyOf("Pro"),
    });
    fireEvent.click(screen.getByRole("button", { name: "Downgrade to Pro" }));
    const panel = await screen.findByRole("group", { name: "Confirm plan change" });
    expect(h.api.previewChange).toHaveBeenCalledWith(h.grant, keyOf("Pro"));
    expect(panel).toHaveTextContent(/Your plan will switch to Pro on/);
    expect(panel).toHaveTextContent(/You keep Max and its credits until then/);
    expect(h.api.changePlan).not.toHaveBeenCalled();
    expect(h.openLink).not.toHaveBeenCalled();
  });

  it("offers a plain Change on every plan when the account's plan is not in the list, as it cannot say up or down", async () => {
    await open(onPlan("a-plan-we-never-sold"));
    expect(offers()).toEqual(["Downgrade", "Change", "Change", "Change"]);
    expect(screen.queryByText("Current plan")).toBeNull();
  });

  it("shows Free's lines and $0, and no credits line: the server sends none for it", async () => {
    await open(STATE_NEW);
    const free = columnOf(FREE);
    expect(linesIn(free)).toEqual(textsOf(PLANS.free!));
    expect(free).toHaveTextContent("$0");
    expect(within(free).queryByText(/credits each month/)).toBeNull();
  });

  it("lists under each plan the lines the server sent for it, in its order, below its credits", async () => {
    await open(STATE_NEW);
    for (const plan of PLANS.plans) {
      const column = columnOf(plan.label);
      expect(linesIn(column)).toEqual(textsOf(plan));
      const credits = within(column).getByText(
        `${formatCredits(plan.monthly_credits)} credits each month`,
      );
      const lines = within(column).getByRole("list");
      expect(
        credits.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("gives each plan its own lines when the plans' lists differ, and shows the words as plain text", async () => {
    // The captured reply gives every paid plan the same four lines, which cannot tell one plan's list from another's.
    const lines = ((samples.plans.plans as Raw[])[0].includes as Raw[]).slice();
    const own = [
      lines.slice(0, 1),
      [...lines].reverse(),
      [...lines.slice(2), { id: "markup", text: "Export <b>fast</b> & *more*" }],
    ];
    const varied = parsePlans({
      ...samples.plans,
      plans: (samples.plans.plans as Raw[]).map((plan, i) => ({ ...plan, includes: own[i] })),
    });
    await open(STATE_NEW, { plans: varied });
    for (const plan of varied.plans) {
      const column = columnOf(plan.label);
      expect(linesIn(column)).toEqual(textsOf(plan));
      expect(column.querySelector("b")).toBeNull();
    }
  });

  it("shows a subscriber the same lines, Free's included", async () => {
    await open(STATE_SUBSCRIBED);
    expect(linesIn(columnOf(FREE))).toEqual(textsOf(PLANS.free!));
    for (const plan of PLANS.plans) {
      expect(linesIn(columnOf(plan.label)), plan.label).toEqual(textsOf(plan));
    }
  });

  it("still shows Free first, named Free, beside an older server's plans, which come with no lines", async () => {
    const { free: _free, ...older } = samples.plans;
    const reply = parsePlans({
      ...older,
      plans: (older.plans as Raw[]).map(({ includes: _includes, ...plan }) => plan),
    });
    const first = await open(STATE_NEW, { plans: reply });
    expect(namesIn("Choose a plan")).toEqual(["Free", "Starter", "Pro", "Max"]);
    expect(offers()).toEqual(["current", "Upgrade", "Upgrade", "Upgrade"]);
    for (const name of COLUMNS) {
      expect(within(columnOf(name)).queryByRole("list"), name).toBeNull();
    }
    first.unmount();
    await open(STATE_SUBSCRIBED, { plans: reply });
    expect(namesIn("Change plan")).toEqual(["Free", "Starter", "Pro", "Max"]);
    expect(offers()).toEqual(["Downgrade", "Downgrade", "current", "Upgrade"]);
  });
});

describe("a payment in progress", () => {
  it("keeps looking by itself, and stops, with a note, when the account changes", async () => {
    const { h } = await open(STATE_NEW, { pollDelay: () => 5 });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    await screen.findByText(/Waiting for your payment/);
    h.api.refresh.mockClear();
    await waitFor(() => expect(h.api.refresh.mock.calls.length).toBeGreaterThanOrEqual(2));
    // nothing has changed, so it is still waiting
    expect(screen.getByText(/Waiting for your payment/)).toBeInTheDocument();

    h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
    await screen.findByText("Your account has been updated.");
    expect(screen.queryByText(/Waiting for your payment/)).toBeNull();
    expect(screen.getByText("Your plan")).toBeInTheDocument();

    const calls = h.api.refresh.mock.calls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(h.api.refresh.mock.calls.length).toBe(calls); // and it has stopped looking
  });

  it("lets the person look at once, or stop waiting", async () => {
    const { h } = await open(STATE_NEW, { pollDelay: () => 60_000 });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Pro" }));
    await screen.findByText(/Waiting for your payment/);
    h.api.refresh.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    await waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    expect(screen.queryByText(/Waiting for your payment/)).toBeNull();
  });

  it("looks again when the person comes back to the window", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    h.advance(10_000);
    h.api.refresh.mockClear();
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(1));
  });

  it("stops listening for the window once the page is gone", async () => {
    const { h, unmount } = await open(STATE_SUBSCRIBED);
    unmount();
    h.advance(10_000);
    h.api.refresh.mockClear();
    fireEvent(window, new Event("focus"));
    await act(async () => {});
    expect(h.api.refresh).not.toHaveBeenCalled();
  });

  it("eases off: the pause grows, never below the first or above the last, and the effort is bounded", () => {
    const delays = Array.from({ length: 40 }, (_, n) => pollDelayMs(n));
    expect(delays[0]).toBe(4_000);
    expect(Math.max(...delays)).toBe(30_000);
    for (let n = 1; n < delays.length; n++) expect(delays[n]).toBeGreaterThanOrEqual(delays[n - 1]);
    expect(pollDelayMs(-3)).toBe(4_000);
    // however long it waits, it makes a bounded number of reads before giving up
    let elapsed = 0;
    let reads = 0;
    while (elapsed <= POLL_GIVE_UP_MS) {
      elapsed += pollDelayMs(reads++);
    }
    expect(reads).toBeLessThan(60);
  });
});

describe("the credits", () => {
  it("shows what is available now, and the paid credits by kind", async () => {
    await open(stateOf("state_with_topup"), { usage: usageWith({ remaining: 10_750 }) });
    expect(rowValue("Available now")).toBe("10750");
    expect(rowValue("Plan credits")).toBe("6500");
    expect(rowValue("Top-up credits")).toBe("3500");
    expect(screen.queryByText("Credits from ArtDaddy")).toBeNull();
  });

  it("shows credits we granted by hand only when there are some", async () => {
    const state = stateOf("state_subscribed");
    await open({ ...state, wallet: { ...state.wallet!, operator: 120 } });
    expect(rowValue("Credits from ArtDaddy")).toBe("120");
  });

  it("explains in words why an account has no free credits, for every reason", async () => {
    for (const reason of ["no_device", "device_claimed", "grants_paused", "unavailable"]) {
      const { unmount } = await open(STATE_NEW, {
        usage: usageWith({ freeGrant: { state: "pending", reason, resumes_at: null } }),
      });
      const expected = {
        no_device: /couldn't identify this computer/,
        device_claimed: /already received its free credits/,
        grants_paused: /paused for now/,
        unavailable: /couldn't check your free credits/,
      }[reason]!;
      expect(screen.getByText(expected), reason).toBeInTheDocument();
      unmount();
    }
  });
});

describe("changing plan", () => {
  it("offers a subscriber changes, never a second plan", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    expect(screen.queryByRole("heading", { name: "Choose a plan" })).toBeNull();
    expect(screen.getByRole("button", { name: "Upgrade to Max" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Downgrade to Starter" })).toBeInTheDocument();
    expect(screen.getByText("Current plan")).toBeInTheDocument();
    // Upgrade, the word a person without a plan presses to buy one, here only changes the plan they have.
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Max" }));
    await screen.findByRole("group", { name: "Confirm plan change" });
    expect(h.api.previewChange).toHaveBeenCalledWith(h.grant, "max");
    expect(h.api.createCheckout).not.toHaveBeenCalled();
  });

  it("labels each button with what it does, in words that stand alone (the plan is named beside it)", async () => {
    // Found by looking at the real screen: the visible text was "Upgrade to" with the plan only in the
    // accessible name, so a person read a button that ended mid-sentence.
    await open(STATE_SUBSCRIBED);
    expect(screen.getByRole("button", { name: "Upgrade to Max" })).toHaveTextContent(/^Upgrade$/);
    expect(screen.getByRole("button", { name: "Downgrade to Starter" })).toHaveTextContent(
      /^Downgrade$/,
    );
  });

  it("shows what an upgrade costs, in the server's money, before anything is changed", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue({
      ...PREVIEW_UPGRADE,
      from_plan: "pro",
      to_plan: "max",
      total_amount: 5000,
      credits_added: 11_500,
    });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Max" }));
    const panel = await screen.findByRole("group", { name: "Confirm plan change" });
    expect(panel).toHaveTextContent(/50\.00/);
    expect(panel).toHaveTextContent(/tax included/);
    expect(panel).toHaveTextContent(/11500 credits/);
    expect(h.api.changePlan).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole("button", { name: "Continue to payment" }));
    await waitFor(() => expect(h.openLink).toHaveBeenCalledWith(UPGRADE.payment_link, h.grant));
    expect(screen.queryByRole("group", { name: "Confirm plan change" })).toBeNull();
  });

  it("lets the person back out of a preview without changing anything", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Max" }));
    const panel = await screen.findByRole("group", { name: "Confirm plan change" });
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Confirm plan change" })).toBeNull();
    expect(h.api.changePlan).not.toHaveBeenCalled();
  });

  it("says plainly when a downgrade takes effect, and that the current plan is kept until then", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue({
      ...PREVIEW_DOWNGRADE,
      from_plan: "pro",
      to_plan: "starter",
    });
    fireEvent.click(screen.getByRole("button", { name: "Downgrade to Starter" }));
    const panel = await screen.findByRole("group", { name: "Confirm plan change" });
    expect(panel).toHaveTextContent(/Your plan will switch to Starter on/);
    expect(panel).toHaveTextContent(/\$15\/month/);
    expect(panel).toHaveTextContent(/You keep Pro and its credits until then/);
    expect(within(panel).getByRole("button", { name: "Switch plan" })).toBeInTheDocument();
  });

  it("charges a saved payment method only after saying so", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    h.api.previewChange.mockResolvedValue({
      ...PREVIEW_UPGRADE,
      collect: "saved_method",
      from_plan: "pro",
      to_plan: "max",
    });
    fireEvent.click(screen.getByRole("button", { name: "Upgrade to Max" }));
    const panel = await screen.findByRole("group", { name: "Confirm plan change" });
    expect(panel).toHaveTextContent(/charge .* to your saved payment method/);
  });

  it("shows a scheduled switch and lets the person keep their plan", async () => {
    const { h } = await open(stateOf("state_scheduled_downgrade"));
    expect(screen.getByText(/Your plan switches to Starter on/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep my current plan" }));
    expect(await screen.findByText("Your plan will stay as it is.")).toBeInTheDocument();
    expect(h.api.cancelScheduledChange).toHaveBeenCalledTimes(1);
  });

  it("shows an upgrade waiting for payment, and offers no other change meanwhile", async () => {
    const { h } = await open(stateOf("state_pending_upgrade"));
    expect(screen.getByText("Upgrade waiting for payment")).toBeInTheDocument();
    expect(screen.queryByText("Change plan")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue to payment" }));
    await waitFor(() =>
      expect(h.openLink).toHaveBeenCalledWith(
        stateOf("state_pending_upgrade").pending_change!.payment_link,
        h.grant,
      ),
    );
  });

  it("says when the plan will end, if it was cancelled", async () => {
    await open(stateOf("state_cancelling"));
    expect(screen.getByText("Ends on")).toBeInTheDocument();
    expect(screen.queryByText("Renews on")).toBeNull();
  });
});

describe("what the person is told about their account", () => {
  it("a payment that failed, with the way to fix it", async () => {
    await open(stateOf("state_past_due"));
    expect(screen.getByRole("status")).toHaveTextContent(/last payment didn't go through/);
    expect(screen.getByRole("status")).toHaveTextContent(/update your payment method before/i);
  });

  it("credits on hold during a dispute", async () => {
    await open(stateOf("state_frozen"));
    expect(screen.getByRole("status")).toHaveTextContent(/on hold while a payment dispute is open/);
  });

  it("nothing at all for an ordinary healthy account", async () => {
    await open(STATE_SUBSCRIBED);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("every state the server can describe is said, by words, or deliberately silent", () => {
    const names = Object.keys(samples).filter((n) => n.startsWith("state_"));
    expect(names.length).toBeGreaterThan(8);
    for (const name of names) {
      const state = stateOf(name);
      const note = standingNote(state);
      const unhealthy =
        state.blocked ||
        state.wallet?.frozen === true ||
        (state.subscription !== null && state.subscription.status !== "active");
      expect(note !== null, name).toBe(unhealthy);
      if (note) expect(note.text.length, name).toBeGreaterThan(20);
    }
  });

  it("shows an unfamiliar plan status rather than hiding it", () => {
    const base = stateOf("state_subscribed");
    const note = standingNote({
      ...base,
      subscription: { ...base.subscription!, status: "paused" },
    });
    expect(note?.text).toMatch(/paused/);
    const strange = standingNote({
      ...base,
      subscription: { ...base.subscription!, status: "brand_new" },
    });
    expect(strange?.text).toMatch(/brand_new/);
  });
});

describe("a renewal that has not landed yet", () => {
  const withStatus = (status: string): BillingState => ({
    ...STATE_SUBSCRIBED,
    subscription: { ...STATE_SUBSCRIBED.subscription!, status },
  });
  // The captured blocked account has no plan (losing a dispute cancels it), but its plan can still be
  // running until that cancel goes through.
  const BLOCKED_ON_PLAN: BillingState = {
    ...stateOf("state_blocked"),
    subscription: STATE_SUBSCRIBED.subscription,
  };

  it("says 'renewal processing', calmly, once an active plan's renewal date has passed", async () => {
    await open(STATE_SUBSCRIBED, { now: afterRenewal(49) });
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent(/Renewal processing/);
    expect(note).toHaveTextContent(/your bank is confirming/);
    expect(note).toHaveTextContent(/current credits keep working/);
    expect(note).not.toHaveTextContent(/longer than expected/);
    expect(note).not.toHaveTextContent(SUPPORT);
  });

  it("says nothing before the renewal date, or at the moment of it", async () => {
    for (const hours of [-7 * 24, -1, 0]) {
      const { unmount } = await open(STATE_SUBSCRIBED, { now: afterRenewal(hours) });
      expect(screen.queryByRole("status"), `${hours}h`).toBeNull();
      unmount();
    }
  });

  it("says it is taking longer than expected after three days, and points to support", async () => {
    await open(STATE_SUBSCRIBED, { now: afterRenewal(73) });
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent(/taking longer than expected/);
    expect(note).toHaveTextContent(SUPPORT);
    expect(note.textContent).toContain(formatDate(RENEWS_AT));
    expect(note).not.toHaveTextContent(/keep working/);
  });

  it("is still the calm note at exactly three days, and the longer one only after", async () => {
    const calm = await open(STATE_SUBSCRIBED, { now: afterRenewal(72) });
    expect(screen.getByRole("status")).toHaveTextContent(/your bank is confirming/);
    calm.unmount();
    await open(STATE_SUBSCRIBED, { now: afterRenewal(72) + 1000 }); // one second later
    expect(screen.getByRole("status")).toHaveTextContent(/taking longer than expected/);
  });

  it("is not said for a plan that is not simply active: those have their own notes", async () => {
    const cases: Array<[string, BillingState, RegExp]> = [
      ["past due", stateOf("state_past_due"), /last payment didn't go through/],
      ["on hold", withStatus("on_hold"), /on hold because a payment failed/],
      ["paused", withStatus("paused"), /Your plan is paused/],
      ["a status nobody has heard of", withStatus("brand_new"), /Plan status: brand_new/],
    ];
    for (const [name, state, says] of cases) {
      const { unmount } = await open(state, { now: afterRenewal(49) });
      expect(screen.getByRole("status"), name).toHaveTextContent(says);
      expect(screen.getByRole("status"), name).not.toHaveTextContent(/Renewal processing/i);
      unmount();
    }
  });

  it("is not said for a plan that is set to end, however late", async () => {
    for (const hours of [1, 49, 73, 24 * 30]) {
      const { unmount } = await open(stateOf("state_cancelling"), { now: afterRenewal(hours) });
      expect(screen.getByText("Ends on"), `${hours}h`).toBeInTheDocument();
      expect(screen.queryByRole("status"), `${hours}h`).toBeNull();
      unmount();
    }
  });

  it("leaves the stronger notes in charge: a blocked or disputed account hears about that instead", async () => {
    const cases: Array<[string, BillingState, RegExp]> = [
      ["blocked, its plan still running", BLOCKED_ON_PLAN, /Buying is paused/],
      ["state_frozen", stateOf("state_frozen"), /on hold while a payment dispute is open/],
    ];
    for (const [name, state, says] of cases) {
      const { unmount } = await open(state, { now: afterRenewal(49) });
      expect(screen.getByRole("status"), name).toHaveTextContent(says);
      expect(screen.getByRole("status"), name).not.toHaveTextContent(/Renewal processing/i);
      unmount();
    }
  });

  it("goes away by itself once the server reports the new period", async () => {
    const { h } = await open(STATE_SUBSCRIBED, { now: afterRenewal(49) });
    expect(screen.getByRole("status")).toHaveTextContent(/Renewal processing/);
    await waitFor(() => expect(h.api.refresh).toHaveBeenCalled());
    await act(async () => {});
    const nextRenewal = RENEWS_AT + 30 * 24 * 3600;
    h.api.refresh.mockResolvedValue({
      ...STATE_SUBSCRIBED,
      subscription: { ...STATE_SUBSCRIBED.subscription!, renews_at: nextRenewal },
    });
    h.advance(10_000);
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(rowValue("Renews on")).toBe(formatDate(nextRenewal));
  });

  it("reads the real clock when it is given none, as the app does", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(afterRenewal(49));
    try {
      mocks.usage = usageWith();
      const h = harness();
      h.api.state.mockResolvedValue(STATE_SUBSCRIBED);
      h.api.refresh.mockResolvedValue(STATE_SUBSCRIBED);
      render(
        <MemoryRouter>
          <BillingPage store={h.store} />
        </MemoryRouter>,
      );
      await screen.findByText("Credits");
      expect(screen.getByRole("status")).toHaveTextContent(/Renewal processing/);
    } finally {
      clock.mockRestore();
    }
  });

  it("only ever adds a note to an account that has none: a late renewal never replaces or hides another note", () => {
    const states: Array<[string, BillingState]> = [
      ...Object.keys(samples)
        .filter((n) => n.startsWith("state_"))
        .map((n): [string, BillingState] => [n, stateOf(n)]),
      ["blocked, its plan still running", BLOCKED_ON_PLAN],
    ];
    const times = [-7 * 24, 0, 1, 49, 73, 24 * 30].map((hours) => RENEWS_AT + hours * 3600);
    let added = 0;
    for (const [name, state] of states) {
      const base = standingNote(state);
      for (const now of times) {
        const timed = standingNote(state, now);
        if (base !== null || now <= RENEWS_AT) {
          expect(timed, `${name} at ${now}`).toEqual(base);
        } else if (timed !== null) {
          added++;
          expect(timed.tone, name).toBe("info");
          expect(timed.text, name).toMatch(/renewal processing/i);
        }
      }
    }
    expect(added).toBeGreaterThan(0); // the check has to have seen the note at least once
  });
});

describe("adding credits", () => {
  it("takes whole dollars only, shows their worth at the published rate, and sends the amount", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    const input = screen.getByLabelText("Amount (US$)");
    expect(screen.getByText("1750 credits")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "9" } });
    expect(screen.getByRole("button", { name: "Add credits" })).toBeDisabled();
    expect(screen.getByText("Whole dollars, $10 to $50")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "25.5" } });
    expect(screen.getByRole("button", { name: "Add credits" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "25" } });
    expect(screen.getByText("4375 credits")).toBeInTheDocument();
    h.api.createCheckout.mockResolvedValueOnce(READY);
    fireEvent.click(screen.getByRole("button", { name: "Add credits" }));
    await waitFor(() =>
      expect(h.api.createCheckout).toHaveBeenCalledWith(
        h.grant,
        expect.objectContaining({ kind: "topup", topup_usd: 25 }),
      ),
    );
    expect(screen.getByText("Top-up credits last 12 months.")).toBeInTheDocument();
  });

  it("is not offered to an account without a plan", async () => {
    await open(STATE_NEW);
    expect(screen.queryByText("Add credits")).toBeNull();
  });
});

describe("the next plan up, beside the top-up", () => {
  const TOPUP = PLANS.topup;
  const byRank = [...PLANS.plans].sort((a, b) => a.rank - b.rank);
  const LOWEST = byRank[0];
  const TOP = byRank[byRank.length - 1];
  const nextOf = (plan: PlanInfo) => byRank.find((p) => p.rank > plan.rank);
  /** The whole dollars at which this plan plus the top-up first costs as much as the next plan. */
  const threshold = (plan: PlanInfo) =>
    Math.ceil((nextOf(plan)!.price_cents - plan.price_cents) / 100);
  const onPlan = (
    key: string | null,
    over: Partial<BillingState> = {},
    status = "active",
  ): BillingState => ({
    ...STATE_SUBSCRIBED,
    ...over,
    subscription: { ...STATE_SUBSCRIBED.subscription!, plan: key, status },
  });
  const typeAmount = (value: number | string) =>
    fireEvent.change(screen.getByLabelText("Amount (US$)"), { target: { value: String(value) } });
  const hint = () => screen.queryByText(/costs less than/);

  it("tells a person, in the server's own numbers, once this plan plus their top-up costs as much as the next plan", async () => {
    for (const plan of byRank.filter((p) => nextOf(p) !== undefined)) {
      const next = nextOf(plan)!;
      const usd = threshold(plan);
      // both sides of the line are amounts the box accepts, so the test really walks across it
      expect(usd - 1).toBeGreaterThanOrEqual(TOPUP.min_usd);
      expect(usd).toBeLessThanOrEqual(TOPUP.max_usd);
      const { unmount } = await open(onPlan(plan.key));
      expect(hint(), `${plan.key} at the smallest amount`).toBeNull();
      typeAmount(usd - 1);
      expect(hint(), `${plan.key} at $${usd - 1}`).toBeNull();
      typeAmount(usd);
      const text = hint()?.textContent ?? "";
      expect(text, `${plan.key} at $${usd}`).not.toBe("");
      expect(text).toContain(
        `${next.label} includes ${formatCredits(next.monthly_credits)} credits for ${formatUsd(next.price_cents)} a month`,
      );
      expect(text).toContain(`costs less than ${plan.label} plus top-ups`);
      const projected = Number(/add up to about (\d+) credits this month/.exec(text)?.[1]);
      const breakEven = Number(/above about (\d+) credits a month/.exec(text)?.[1]);
      expect(projected).toBe(plan.monthly_credits + usd * TOPUP.credits_per_usd);
      // the break-even is where this plan plus top-ups costs what the next plan costs
      const owed = (breakEven - plan.monthly_credits) / TOPUP.credits_per_usd;
      expect(plan.price_cents + owed * 100).toBeCloseTo(next.price_cents, 0);
      unmount();
    }
  });

  it("shows exactly when the dollars say so, for every plan and every amount in the box", async () => {
    for (const plan of byRank) {
      const next = nextOf(plan);
      const { unmount } = await open(onPlan(plan.key));
      for (let usd = TOPUP.min_usd; usd <= TOPUP.max_usd; usd++) {
        typeAmount(usd);
        const expected = next !== undefined && plan.price_cents + usd * 100 >= next.price_cents;
        expect(hint() !== null, `${plan.key} at $${usd}`).toBe(expected);
      }
      unmount();
    }
  });

  it("leaves the Add credits button alone: it still buys exactly the typed amount", async () => {
    const usd = threshold(LOWEST);
    const { h } = await open(onPlan(LOWEST.key));
    typeAmount(usd);
    expect(hint()).not.toBeNull();
    const buy = screen.getByRole("button", { name: "Add credits" });
    expect(buy).toBeEnabled();
    fireEvent.click(buy);
    await waitFor(() =>
      expect(h.api.createCheckout).toHaveBeenCalledWith(
        h.grant,
        expect.objectContaining({ kind: "topup", topup_usd: usd }),
      ),
    );
    expect(h.api.createCheckout).toHaveBeenCalledTimes(1);
  });

  it("says nothing where it would be wrong: the top plan, no plan, a status that cannot top up, a blocked account", async () => {
    // the same box does speak for the lowest plan, so the silence below is the rule and not an accident
    const control = await open(onPlan(LOWEST.key));
    typeAmount(TOPUP.max_usd);
    expect(hint()).not.toBeNull();
    control.unmount();
    const cases: Array<[string, BillingState]> = [
      ["the top plan", onPlan(TOP.key)],
      ["no subscription", { ...STATE_SUBSCRIBED, subscription: null }],
      ["a subscription that names no plan", onPlan(null)],
      ["a plan the list does not have", onPlan("a-plan-we-never-sold")],
      ["a plan on hold", onPlan(LOWEST.key, {}, "on_hold")],
      ["a paused plan", onPlan(LOWEST.key, {}, "paused")],
      ["a status nobody has heard of", onPlan(LOWEST.key, {}, "brand_new")],
      ["a blocked account", onPlan(LOWEST.key, { blocked: true })],
    ];
    for (const [name, state] of cases) {
      const { unmount } = await open(state);
      typeAmount(TOPUP.max_usd);
      expect(screen.getByRole("button", { name: "Add credits" }), name).toBeInTheDocument();
      expect(hint(), name).toBeNull();
      unmount();
    }
  });

  it("is not there when there is no top-up box at all", async () => {
    await open(onPlan(LOWEST.key, { can_topup: false }));
    expect(screen.queryByLabelText("Amount (US$)")).toBeNull();
    expect(hint()).toBeNull();
  });

  it("goes away when the amount stops being one the server would accept, and comes back with a good one", async () => {
    const usd = threshold(LOWEST);
    await open(onPlan(LOWEST.key));
    typeAmount(usd);
    expect(hint()).not.toBeNull();
    const refused = [
      "",
      "abc",
      String(TOPUP.min_usd - 1),
      String(TOPUP.max_usd + 1),
      "25.5",
      "1e1",
    ];
    for (const text of [...refused, "-20", "99999"]) {
      typeAmount(text);
      expect(hint(), JSON.stringify(text)).toBeNull();
      expect(screen.getByRole("button", { name: "Add credits" })).toBeDisabled();
      typeAmount(usd);
      expect(hint(), `back at $${usd}`).not.toBeNull();
    }
  });

  it("is also given to a plan whose last payment failed, as the server still lets it top up", async () => {
    const past = stateOf("state_past_due");
    const plan = PLANS.plans.find((p) => p.key === past.subscription?.plan)!;
    await open(past);
    typeAmount(threshold(plan));
    expect(hint()).not.toBeNull();
  });

  it("is plain: 'about' on both estimates, no claim of a saving, and the next plan's price the only money in it", async () => {
    await open(onPlan(LOWEST.key));
    typeAmount(threshold(LOWEST));
    const text = hint()?.textContent ?? "";
    expect(text.match(/\babout\b/g)).toHaveLength(2);
    expect(text.match(/\$/g)).toHaveLength(1);
    expect(text).not.toMatch(/\bsav/i);
  });
});

describe("billing details and the rules", () => {
  it("opens the billing portal", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    fireEvent.click(screen.getByRole("button", { name: "Manage billing" }));
    await waitFor(() =>
      expect(h.openLink).toHaveBeenCalledWith(
        (samples.portal as { portal_url: string }).portal_url,
        h.grant,
      ),
    );
  });

  it("has no portal for an account that never bought anything", async () => {
    await open(STATE_NEW);
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("links the pricing, refund and terms pages, and says tax is not included in the prices", async () => {
    await open(STATE_NEW);
    expect(screen.getByText(/do not include tax/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "pricing" }));
    fireEvent.click(screen.getByRole("button", { name: "refund policy" }));
    fireEvent.click(screen.getByRole("button", { name: "terms" }));
    expect(mocks.openLink.mock.calls.map((c) => c[0])).toEqual([
      "https://artdaddy.app/pricing",
      "https://artdaddy.app/refunds",
      "https://artdaddy.app/terms",
    ]);
  });
});

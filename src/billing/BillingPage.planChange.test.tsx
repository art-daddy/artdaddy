// A change of plan is exactly the one on the person's screen when they agreed to it (art-daddy/backlog#1085), walked
// through the real screen: what they saw is read off the page, what was made is what a small copy of the service really
// did (src/test/planServer.ts), and the account moves in between, as it does when the plan is changed on the website while
// the app is open. ./store.planChange.test.ts walks the same rule through every order of things; here are the two places
// that ask, the dialog of a move down and the panel of any other.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageState } from "../api/usage";

const usage: UsageState = {
  metered: true,
  used: 0,
  limit: 750,
  remaining: 750,
  over: false,
  billing: "test",
};
vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => usage,
  subscribeUsage: () => () => {},
  refreshUsage: async () => undefined,
}));
vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));

import { endBilling, PLANS } from "../test/billingKit";
import {
  CHANGE,
  EVERY_HAPPENING,
  FakePlanServer,
  HAPPENINGS,
  PLAN_LIST,
  quiet,
  REFRESH,
  storeOn,
  type Happening,
  type Knows,
} from "../test/planServer";
import BillingPage from "./BillingPage";
import { CONFIRM_ARM_MS } from "./ConfirmButton";
import { formatDate, formatUsd } from "./format";
import { __resetIntents } from "./intents";
import { messageForCode } from "./messages";
import { UNPAID_NO_CHANGE } from "./planStatus";
import type { PlanInfo, SeenChange } from "./types";

const STALE = messageForCode("billing_change_stale")!;
const UNRESOLVED = messageForCode("billing_change_unresolved")!;
const NOT_SHOWN = messageForCode("billing_change_not_shown")!;
const UNSEEN = messageForCode("billing_change_unseen")!;

// The pause before an answer takes a press (./ConfirmButton.tsx) is the test's to end. Nothing else here waits on a timer.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  __resetIntents();
});
afterEach(() => {
  vi.useRealTimers();
  endBilling();
  __resetIntents();
});

const settle = () => act(quiet);
const labelOf = (key: string) => PLANS.plans.find((plan) => plan.key === key)!.label;

async function open(plan: string, knows?: Knows) {
  __resetIntents();
  const server = new FakePlanServer(plan, knows);
  const { store, openLink, advance } = storeOn(server);
  const now = () => (server.account.renewsAt - 7 * 24 * 3600) * 1000;
  const page = render(
    <MemoryRouter>
      <BillingPage store={store} now={now} />
    </MemoryRouter>,
  );
  await settle();
  /** The person has been elsewhere, and looks at the app again. */
  const comeBack = async () => {
    advance(60_000);
    fireEvent(window, new Event("focus"));
    await settle();
  };
  return { server, openLink, comeBack, close: page.unmount };
}

const columnOf = (label: string) =>
  screen.getByRole("heading", { name: label, level: 3 }).closest("li")!;
/** Press the offer in a plan's column. */
async function choose(label: string) {
  fireEvent.click(within(columnOf(label)).getByRole("button"));
  await settle();
}

const dialog = () => screen.queryByRole("dialog");
const panel = () => screen.queryByRole("group", { name: "Confirm plan change" });
const planShown = () => screen.getByText("Plan").nextElementSibling?.textContent;

/** A question about a change of plan, in the words of the screen. */
interface Asked {
  kind: string;
  from: string | null;
  to: string | null;
  monthly: string | null;
  /** The day a move down starts; null when none is named. */
  on: string | null;
  /** The switch of plan it takes the place of; null when none is spoken of. */
  replaces: string | null;
}

/** What the question about this change has to say, whichever place asks it. */
function inWords(change: SeenChange | null): Asked | null {
  if (change === null) return null;
  const { kind, from_plan, to_plan, scheduled_plan: set, current_renews_at: renews } = change;
  const down = kind === "downgrade";
  const switching = set === null || set === to_plan ? null : set;
  return {
    kind,
    from: labelOf(from_plan),
    to: labelOf(to_plan),
    monthly: formatUsd(change.new_price_cents),
    on: down && typeof renews === "number" ? formatDate(renews) : null,
    replaces:
      switching === undefined
        ? "any other switch of plan you have set"
        : switching && `your switch to ${labelOf(switching)}`,
  };
}

/** The question on screen, as it can be read there and nowhere else. */
function onScreen(): Asked | null {
  const box = dialog() ?? panel();
  if (box === null) return null;
  const text = Array.from(box.querySelectorAll("h2, p"), (line) => line.textContent).join("\n");
  const read = (says: RegExp): string | null => says.exec(text)?.[1] ?? null;
  const money = { monthly: read(/(\$[\d.]+)\/month/), replaces: read(/This replaces (.+?)\./) };
  if (dialog() !== null)
    return {
      ...money,
      kind: "downgrade",
      from: read(/^Until then you keep (\w+) and its credits\.$/m),
      to: read(/^Downgrade to (\w+)\?$/m),
      on: read(/^The switch happens at your next renewal, on (.+)\.$/m),
    };
  if (/to move from/.test(text))
    return {
      ...money,
      kind: "upgrade",
      from: read(/to move from (\w+) to \w+\./),
      to: read(/to move from \w+ to (\w+)\./),
      on: null,
    };
  return {
    ...money,
    kind: "downgrade",
    from: read(/You keep (\w+) and its credits until then\./),
    to: read(/^Your plan will switch to (\w+) /m),
    on: read(/^Your plan will switch to \w+ on (.+?), at \$/m),
  };
}

/** What is on screen has been there long enough to be read. */
const read = () =>
  act(() => {
    vi.advanceTimersByTime(CONFIRM_ARM_MS);
  });

/** Say yes to the question on screen, once it has been read. */
async function sayYes() {
  const box = (dialog() ?? panel())!;
  const [answer] = within(box)
    .getAllByRole("button")
    .filter((button) => !/^(Keep|Cancel)/.test(button.textContent ?? ""));
  read();
  fireEvent.click(answer);
  await settle();
}

/** Press the button that undoes the switch on screen, read or not. */
async function pressKeep() {
  fireEvent.click(screen.getByRole("button", { name: "Keep my current plan" }));
  await settle();
}

describe.each([
  { from: "max", to: "pro", asks: "the dialog" },
  { from: "max", to: "starter", asks: "the dialog" },
  { from: "pro", to: "starter", asks: "the dialog" },
  { from: "starter", to: "pro", asks: "the panel" },
  { from: "starter", to: "max", asks: "the panel" },
  { from: "pro", to: "max", asks: "the panel" },
])("a yes to $asks that asks about $from to $to", ({ from, to, asks }) => {
  const ask = async (knows?: Knows) => {
    const opened = await open(from, knows);
    await choose(labelOf(to));
    const agreed = opened.server.offer(to)!;
    expect(dialog() !== null).toBe(asks === "the dialog");
    expect(onScreen()).toEqual(inWords(agreed));
    return { ...opened, agreed };
  };

  it("makes that move, or none and asks again when it is no longer what the screen says", async () => {
    for (const what of EVERY_HAPPENING) {
      const { server, agreed, close } = await ask();
      const before = server.facts(to);
      HAPPENINGS[what](server);
      const still = server.facts(to) === before;
      await sayYes();
      expect(server.made, what).toMatchObject(still ? [agreed] : []);

      if (!still) {
        expect(screen.getByRole("alert"), what).not.toBeEmptyDOMElement();
        const again = server.offer(to);
        expect(onScreen(), what).toEqual(inWords(again));
        if (again !== null) {
          await sayYes();
          expect(server.made, what).toMatchObject([again]);
        }
      }
      close();
    }
  }, 120_000);

  it("makes none when the account moves to the third plan as the yes reaches the service, and asks again", async () => {
    const third = ["starter", "pro", "max"].find((key) => key !== from && key !== to)!;
    const { server } = await ask();
    server.before(CHANGE, () => {
      server.account = { ...server.account, plan: third };
    });
    await sayYes();
    expect(server.made).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent(STALE);
    expect(onScreen()).toEqual(inWords(server.offer(to)));
    expect(onScreen()?.from).toBe(labelOf(third));
  });

  it("names no day, and says that a switch may be replaced, at a service that does not hold it to them", async () => {
    const { server, agreed } = await ask("the change");
    expect(onScreen()).toMatchObject({
      on: null,
      replaces: "any other switch of plan you have set",
    });
    await sayYes();
    expect(server.made).toMatchObject([agreed]);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it.each<Happening>(["a switch to Starter was set", "the plan renewed"])(
  "sets no switch to Pro when %s as the yes reaches the service, and asks about it as it is then",
  async (what) => {
    const { server } = await open("max");
    await choose("Pro");
    const first = onScreen();
    server.before(CHANGE, () => HAPPENINGS[what](server));
    await sayYes();
    expect(server.made).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent(STALE);
    const now = server.offer("pro")!;
    expect(onScreen()).toEqual(inWords(now));
    expect(onScreen()).not.toEqual(first);
    await sayYes();
    expect(server.made).toMatchObject([now]);
  },
);

// The account moved after the last look, and the service refuses the yes with what the account is by then.
it.each<[Happening, string, () => void]>([
  ["the plan became Pro", "billing_same_plan", () => expect(planShown()).toBe("Pro")],
  [
    "a payment failed",
    "billing_plan_not_active",
    () => expect(screen.getByText(UNPAID_NO_CHANGE)).toBeInTheDocument(),
  ],
  [
    "the plan ended",
    "billing_no_subscription",
    () => expect(screen.getByRole("heading", { name: "Choose a plan" })).toBeInTheDocument(),
  ],
  [
    "an upgrade was started",
    "billing_change_pending",
    () => expect(screen.getByText("Upgrade waiting for payment")).toBeInTheDocument(),
  ],
])(
  "closes the question and shows the account as it is when %s as the yes reaches the service",
  async (what, code, showsIt) => {
    const { server, openLink } = await open("starter");
    await choose("Pro");
    server.before(CHANGE, () => HAPPENINGS[what](server));
    await sayYes();
    expect(server.asked()).toHaveLength(1);
    expect(server.made).toEqual([]);
    expect(openLink).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(messageForCode(code)!);
    expect(onScreen()).toBeNull();
    showsIt();
  },
);

it("does not say that a switch is set when it was undone elsewhere and an old answer to the same yes comes back", async () => {
  const { server, comeBack } = await open("max");
  await choose("Pro");
  server.lose(CHANGE, "the answer");
  server.lose(REFRESH, "the request");
  await sayYes();
  expect(server.made).toHaveLength(1);
  expect(screen.getByRole("alert")).toHaveTextContent(UNRESOLVED);

  HAPPENINGS["the switch was undone"](server);
  await comeBack();
  await choose("Pro");
  await sayYes();
  const [first, second] = server.asked();
  expect(second.request_id).toBe(first.request_id);
  expect(server.made).toHaveLength(1);
  expect(server.account.scheduled).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(NOT_SHOWN);

  // The person decides again, and that is a new request.
  expect(onScreen()).toEqual(inWords(server.offer("pro")));
  await sayYes();
  expect(server.asked()[2].request_id).not.toBe(first.request_id);
  expect(server.made).toHaveLength(2);
  expect(server.account.scheduled).toBe("pro");
  expect(screen.getByRole("status")).toHaveTextContent("Your plan will switch to Pro on");
});

it("says that a change could not be checked when the account cannot be read after it, and looks again when asked to", async () => {
  const { server } = await open("max");
  await choose("Pro");
  server.lose(REFRESH, "the request");
  await sayYes();
  const alert = screen.getByRole("alert");
  expect(alert).toHaveTextContent(UNSEEN);
  expect(screen.queryByText(/^Your plan switches to/)).toBeNull();
  fireEvent.click(within(alert).getByRole("button", { name: "Check again" }));
  await settle();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText(/^Your plan switches to Pro on/)).toBeInTheDocument();
  expect(server.made).toHaveLength(1);
});

it("keeps the plan from the switch on screen alone: one that was set since is shown, and left until it is asked about", async () => {
  const { server, comeBack } = await open("max");
  HAPPENINGS["a switch to Pro was set"](server);
  await comeBack();
  HAPPENINGS["a switch to Starter was set"](server);
  read();
  await pressKeep();
  expect(server.withdrawn).toEqual([]);
  expect(screen.getByRole("alert")).toHaveTextContent(STALE);
  expect(screen.getByText(/^Your plan switches to Starter on/)).toBeInTheDocument();
  read();
  await pressKeep();
  expect(server.withdrawn).toMatchObject([{ plan: "max", scheduled_plan: "starter" }]);
  expect(screen.getByRole("status")).toHaveTextContent("Your plan will stay as it is.");
});

it("keeps the plan only once the switch on screen has been read, the same one on another day too", async () => {
  const { server, comeBack } = await open("max");
  HAPPENINGS["a switch to Pro was set"](server);
  await comeBack();
  read();
  for (const what of [
    "the switch was undone",
    "the plan renewed",
    "a switch to Pro was set",
  ] as const)
    HAPPENINGS[what](server);
  await comeBack();
  await pressKeep();
  expect(server.withdrawn).toEqual([]);
  read();
  await pressKeep();
  expect(server.withdrawn).toMatchObject([{ plan: "max", scheduled_plan: "pro" }]);
});

it("gives what the payment page will ask for as an estimate, and what is charged at once as it is", async () => {
  const { server } = await open("starter");
  await choose("Pro");
  expect(panel()).toHaveTextContent(
    /^You'll pay about \$\d+\.\d\d now \(tax included\) to move from Starter to Pro\. The payment page shows the exact amount\./,
  );
  fireEvent.click(within(panel()!).getByRole("button", { name: "Cancel" }));
  server.collect = "saved_method";
  await choose("Pro");
  expect(panel()).toHaveTextContent(
    /^We'll charge \$\d+\.\d\d \(tax included\) to your saved payment method now, to move from Starter to Pro\./,
  );
});

describe("a question left open while the person is elsewhere", () => {
  it("is gone when they come back to another plan, price or day than it names", async () => {
    for (const [from, to] of [
      ["starter", "pro"],
      ["max", "pro"],
    ])
      for (const what of [
        "the plan ended",
        "Pro's price went up",
        "the plan renewed",
        "a payment failed",
      ] as const) {
        const { server, comeBack, close } = await open(from);
        await choose(labelOf(to));
        expect(onScreen(), what).not.toBeNull();
        HAPPENINGS[what](server);
        await comeBack();
        expect(onScreen(), what).toBeNull();
        expect(server.asked(), what).toEqual([]);
        close();
      }
  });

  it("is still there when nothing it says has changed", async () => {
    for (const from of ["starter", "max"]) {
      const { server, comeBack, close } = await open(from);
      await choose("Pro");
      const asked = onScreen();
      HAPPENINGS["credits were spent"](server);
      await comeBack();
      expect(onScreen()).toEqual(asked);
      close();
    }
  });

  it("about Free is gone too once the plan it would give up is another one", async () => {
    const { server, comeBack } = await open("max");
    await choose("Free");
    expect(dialog()).toHaveTextContent("Downgrade to Free?");
    HAPPENINGS["the plan became Pro"](server);
    await comeBack();
    expect(dialog()).toBeNull();
  });
});

it("asks a move down again as it asked it first: in the dialog, with what is lost and what happens next", async () => {
  // The paid plans list the same lines, so the higher ones get a line of their own here for a loss to be told.
  const OWN = "A line only the higher plans have";
  const server = new FakePlanServer("max");
  const { store } = storeOn(server);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = await server.fetch(input, init);
    if (!String(input).endsWith(PLAN_LIST)) return answer;
    const list = (await answer.json()) as { plans: PlanInfo[] };
    const plans = list.plans.map((plan) =>
      plan.key === "starter"
        ? plan
        : { ...plan, includes: [...plan.includes, { id: "own", text: OWN }] },
    );
    return Response.json({ ...list, plans });
  });
  const now = () => (server.account.renewsAt - 7 * 24 * 3600) * 1000;
  render(
    <MemoryRouter>
      <BillingPage store={store} now={now} />
    </MemoryRouter>,
  );
  await settle();
  const lines = () =>
    Array.from(dialog()!.querySelectorAll("h2, p, li"), (line) => line.textContent);

  await choose("Starter");
  server.account = { ...server.account, plan: "pro" };
  await sayYes();
  expect(server.made).toEqual([]);
  expect(panel()).toBeNull();
  expect(dialog()).toHaveAccessibleName("Downgrade to Starter?");
  expect(dialog()).toContainElement(screen.getByRole("alert"));
  expect(screen.getByRole("alert")).toHaveTextContent(STALE);
  const again = lines().filter((line) => line !== STALE);
  expect(again.join("\n")).toMatch(/Credits each month: .+ → .+/);
  expect(again.join("\n")).toContain(OWN);
  expect(again.join("\n")).toContain("unused plan credits don't carry over");

  fireEvent.click(within(dialog()!).getByRole("button", { name: "Keep Pro" }));
  await settle();
  expect(dialog()).toBeNull();
  await choose("Starter");
  expect(lines()).toEqual(again);
  expect(server.made).toEqual([]);
});

it("says what was done in the words of what was asked", async () => {
  const { server } = await open("max");
  await choose("Pro");
  await sayYes();
  expect(server.made).toHaveLength(1);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent(
    `Your plan will switch to Pro on ${formatDate(server.account.renewsAt)}. You keep your current plan until then.`,
  );
});

// A change of plan is exactly the one on the person's screen when they agreed to it (art-daddy/backlog#1085), walked
// through the real screen: what they saw is read off the page, what was made is what a small copy of the service really
// did (src/test/planServer.ts), and the account moves in between, as it does when the plan is changed on the website while
// the app is open. ./store.planChange.test.ts walks the same rule through every pair of plans; here are the two places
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
  quiet,
  storeOn,
} from "../test/planServer";
import BillingPage from "./BillingPage";
import { CONFIRM_ARM_MS } from "./ConfirmButton";
import { formatDate } from "./format";
import { __resetIntents } from "./intents";
import { messageForCode } from "./messages";
import type { SeenChange } from "./types";

const STALE = messageForCode("billing_change_stale");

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
const keyOf = (label: string) => PLANS.plans.find((plan) => plan.label === label)!.key;
const cents = (dollars: string) => Math.round(Number(dollars) * 100);

async function open(plan: string) {
  __resetIntents();
  const server = new FakePlanServer(plan);
  const { store, openLink, advance } = storeOn(server);
  const now = () => (server.account.renewsAt - 7 * 24 * 3600) * 1000;
  const page = render(
    <MemoryRouter>
      <BillingPage store={store} now={now} />
    </MemoryRouter>,
  );
  await settle();
  return { server, openLink, advance, close: page.unmount };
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

/** The change of plan the question on screen is about, as it can be read there: a question that does not say the new
 *  plan's monthly price stands beside the column that does. */
function onScreen(): SeenChange | null {
  const inColumn = (label: string) =>
    cents(/\$([\d.]+)\/month/.exec(columnOf(label).textContent ?? "")?.[1] ?? "");
  const read = (kind: SeenChange["kind"], from: string, to: string, price = inColumn(to)) => ({
    from_plan: keyOf(from),
    to_plan: keyOf(to),
    kind,
    new_price_cents: price,
  });
  const box = dialog();
  if (box !== null) {
    const [, to] = /^Downgrade to (\w+)\?$/.exec(
      within(box).getByRole("heading").textContent ?? "",
    )!;
    const [, from] = /^Keep (\w+)$/.exec(
      within(box).getByRole("button", { name: /^Keep/ }).textContent ?? "",
    )!;
    return read("downgrade", from, to);
  }
  const text = panel()?.textContent;
  if (text == null) return null;
  const down = /switch to (\w+) on .+, at \$([\d.]+)\/month\. You keep (\w+) and/.exec(text);
  if (down !== null) return read("downgrade", down[3], down[1], cents(down[2]));
  const [, from, to] = /to move from (\w+) to (\w+)\./.exec(text)!;
  return read("upgrade", from, to);
}

/** Say yes to the question on screen, once it has been there long enough to be read. */
async function sayYes() {
  const box = (dialog() ?? panel())!;
  const [answer] = within(box)
    .getAllByRole("button")
    .filter((button) => !/^(Keep|Cancel)/.test(button.textContent ?? ""));
  act(() => {
    vi.advanceTimersByTime(CONFIRM_ARM_MS);
  });
  fireEvent.click(answer);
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
  const ask = async () => {
    const opened = await open(from);
    await choose(labelOf(to));
    expect(dialog() !== null).toBe(asks === "the dialog");
    expect(onScreen()).toEqual(opened.server.offer(to));
    return opened;
  };

  it("makes that move, or none and asks again when it is no longer what the screen says", async () => {
    for (const what of EVERY_HAPPENING) {
      const { server, close } = await ask();
      const asked = onScreen();
      const before = server.facts(to);
      HAPPENINGS[what](server);
      const still = server.facts(to) === before;
      await sayYes();
      expect(server.made, what).toEqual(still ? [asked] : []);

      if (!still) {
        expect(screen.getByRole("alert"), what).not.toBeEmptyDOMElement();
        const again = onScreen();
        expect(again, what).toEqual(server.offer(to));
        if (again !== null) {
          await sayYes();
          expect(server.made, what).toEqual([again]);
        }
      }
      close();
    }
  });

  it("makes none when the account moves to the third plan as the yes reaches the service, and asks again", async () => {
    const third = ["starter", "pro", "max"].find((key) => key !== from && key !== to)!;
    const { server } = await ask();
    server.before(CHANGE, () => {
      server.account = { ...server.account, plan: third };
    });
    await sayYes();
    expect(server.made).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent(STALE!);
    expect(onScreen()).toEqual(server.offer(to));
    expect(onScreen()?.from_plan).toBe(third);
  });
});

describe("a question left open while the person is elsewhere", () => {
  const comeBack = async (advance: (ms: number) => void) => {
    advance(60_000);
    fireEvent(window, new Event("focus"));
    await settle();
  };

  it("is gone when they come back to an account on another plan, or to another price", async () => {
    for (const [from, to] of [
      ["starter", "pro"],
      ["max", "pro"],
    ])
      for (const what of ["the plan ended", "Pro's price went up", "a payment failed"] as const) {
        const { server, advance, close } = await open(from);
        await choose(labelOf(to));
        expect(onScreen(), what).not.toBeNull();
        HAPPENINGS[what](server);
        await comeBack(advance);
        expect(onScreen(), what).toBeNull();
        expect(server.asked(), what).toEqual([]);
        close();
      }
  });

  it("is still there when nothing it says has changed", async () => {
    for (const from of ["starter", "max"]) {
      const { server, advance, close } = await open(from);
      await choose("Pro");
      const asked = onScreen();
      HAPPENINGS["credits were spent"](server);
      await comeBack(advance);
      expect(onScreen()).toEqual(asked);
      close();
    }
  });

  it("about Free is gone too once the plan it would give up is another one", async () => {
    const { server, advance } = await open("max");
    await choose("Free");
    expect(dialog()).toHaveTextContent("Downgrade to Free?");
    HAPPENINGS["the plan became Pro"](server);
    await comeBack(advance);
    expect(dialog()).toBeNull();
  });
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

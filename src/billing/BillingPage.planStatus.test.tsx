// Where a paid plan stands, as the Credits screen says it (art-daddy/backlog#908). The website's account page and this
// screen say one thing for one plan: a plan whose last payment failed reads "Payment: Overdue", says by when to pay and
// offers Manage billing, where the payment method is updated. It never reads "Renews on" and shows no renewal date: the
// dates sent with an unpaid plan are the next billing period's, not the payment that is owed, and "Renews on" reads as
// if all is well. Only an active plan says when it renews or ends.
//
// Walked through the real screen and store for every status the app knows: the ones its code names (read from the code,
// so a status that gains a branch and no line here fails), the ones the billing service can name, and one nobody has
// heard of. Each comes with the flags the service sends with that status, and with a plan set to end or a switch of
// plan set, where a date is most tempting to show.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageState } from "../api/usage";

const mocks = vi.hoisted(() => ({ usage: null as unknown as UsageState }));

vi.mock("../api/usage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/usage")>()),
  getUsage: () => mocks.usage,
  subscribeUsage: () => () => {},
  refreshUsage: async () => undefined,
}));
vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));
vi.mock("./openLink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openLink")>()),
  openBillingLink: vi.fn(async () => true),
}));

import {
  changeOf,
  deferred,
  endBilling,
  harness,
  PLANS,
  PREVIEW_DOWNGRADE,
  samples,
  STATE_SUBSCRIBED,
  stateOf,
} from "../test/billingKit";
import BillingPage from "./BillingPage";
import { formatDate } from "./format";
import { __resetIntents } from "./intents";
import { messageForCode, SUPPORT } from "./messages";
import { downgradeQuestion } from "./planChange";
import type { BillingState, PlanChangeView, SubscriptionView } from "./types";

const PAST_DUE = stateOf("state_past_due");
const RENEWS_AT = STATE_SUBSCRIBED.subscription!.renews_at!;
const DEADLINE = PAST_DUE.subscription!.past_due_until!;
const LOWEST = [...PLANS.plans].sort((a, b) => a.price_cents - b.price_cents)[0];
const PORTAL_URL = (samples.portal as { portal_url: string }).portal_url;
// A week before the renewal, so an active plan has no note about a renewal that has not landed.
const BEFORE_RENEWAL_MS = (RENEWS_AT - 7 * 24 * 3600) * 1000;

/** The website's words for a plan whose payment is owed (its account page), and the app's for the other statuses. */
const PAST_DUE_SENTENCE = (deadline: number | null) =>
  `Your last payment didn't go through. Please update your payment method${
    deadline === null ? "" : ` before ${formatDate(deadline)}`
  } to keep your plan.`;
const NO_CHANGE_WHILE_OWED =
  "Your plan cannot be changed while a payment is outstanding. Update your payment method first.";

/** Every status the app knows, what its banner says and whether its payment is overdue. Pending, cancelled, expired
 *  and failed are named by the billing service for a plan that has not started or has ended, which the screen shows
 *  as no plan; should one come with a plan, it is said as it is, like a status nobody has heard of. */
const STATUSES: Record<
  string,
  { says: (sub: SubscriptionView) => string | null; overdue: boolean }
> = {
  active: { says: () => null, overdue: false },
  past_due: { says: (sub) => PAST_DUE_SENTENCE(sub.past_due_until), overdue: true },
  on_hold: {
    says: () =>
      "Your plan is on hold because a payment failed. Update your payment method in the billing portal to resume it.",
    overdue: true,
  },
  paused: {
    says: () => `Your plan is paused. Contact ${SUPPORT} if you didn't expect this.`,
    overdue: false,
  },
  pending: { says: () => "Plan status: pending.", overdue: false },
  cancelled: { says: () => "Plan status: cancelled.", overdue: false },
  expired: { says: () => "Plan status: expired.", overdue: false },
  failed: { says: () => "Plan status: failed.", overdue: false },
  brand_new: { says: () => "Plan status: brand_new.", overdue: false },
};

/** A plan in this status, with the flags the billing service sends with it: top-ups while it is active or past due, a
 *  change of plan only while it is active, and a deadline only while it is past due. */
function onStatus(status: string, change: Partial<SubscriptionView> = {}): BillingState {
  return {
    ...STATE_SUBSCRIBED,
    can_topup: status === "active" || status === "past_due",
    can_change_plan: status === "active",
    subscription: {
      ...STATE_SUBSCRIBED.subscription!,
      status,
      past_due_until: status === "past_due" ? DEADLINE : null,
      ...change,
    },
  };
}

const usage = (): UsageState => ({
  metered: true,
  used: 0,
  limit: 750,
  remaining: 750,
  over: false,
  billing: "test",
});

beforeEach(() => {
  mocks.usage = usage();
  __resetIntents();
});
afterEach(() => {
  __resetIntents();
  endBilling();
});

async function open(state: BillingState) {
  const h = harness();
  h.api.state.mockResolvedValue(state);
  h.api.refresh.mockResolvedValue(state);
  const view = render(
    <MemoryRouter>
      <BillingPage store={h.store} now={() => BEFORE_RENEWAL_MS} />
    </MemoryRouter>,
  );
  await screen.findByText("Your credits");
  return { h, ...view };
}

const rowValue = (label: string) => screen.getByText(label).nextElementSibling?.textContent;
const pageText = () => document.body.textContent ?? "";
/** Anything that says the plan renews, or when. */
const RENEWAL = /renews? on|renewal/i;

describe("a plan whose last payment failed", () => {
  it("reads 'Payment: Overdue', as the website does, and never 'Renews on' or the date of the next period", async () => {
    await open(PAST_DUE);
    expect(rowValue("Payment")).toBe("Overdue");
    expect(screen.queryByText("Renews on")).toBeNull();
    expect(pageText()).not.toMatch(RENEWAL);
    expect(pageText()).not.toContain(formatDate(PAST_DUE.subscription!.renews_at!));
  });

  it("says by when to pay in the website's words, with Manage billing beside it, which opens the billing portal", async () => {
    const { h } = await open(PAST_DUE);
    const banner = screen.getByRole("status");
    expect(within(banner).getByText(PAST_DUE_SENTENCE(DEADLINE))).toBeInTheDocument();
    fireEvent.click(within(banner).getByRole("button", { name: "Manage billing" }));
    await waitFor(() => expect(h.openLink).toHaveBeenCalledWith(PORTAL_URL, h.grant));
    expect(h.openLink).toHaveBeenCalledTimes(1);
  });

  it("says why the plan cannot be changed, as the website does, where the plans would be", async () => {
    await open(PAST_DUE);
    const section = screen.getByRole("heading", { name: "Change plan" }).closest("section")!;
    expect(section).toHaveTextContent(NO_CHANGE_WHILE_OWED);
    expect(within(section).queryAllByRole("button")).toHaveLength(0);
  });

  it("names no date and no renewal for a switch of plan set before the payment failed, and still lets the person keep their plan", async () => {
    await open({
      ...PAST_DUE,
      subscription: {
        ...PAST_DUE.subscription!,
        scheduled_plan: LOWEST.key,
        scheduled_at: RENEWS_AT,
      },
    });
    expect(screen.getByText(`Your plan is set to switch to ${LOWEST.label}.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep my current plan" })).toBeInTheDocument();
    expect(pageText()).not.toMatch(RENEWAL);
    expect(pageText()).not.toContain(formatDate(RENEWS_AT));
  });

  it("reads 'Payment: Overdue' and never 'Ends on' when the plan was also set to end", async () => {
    await open({ ...PAST_DUE, subscription: { ...PAST_DUE.subscription!, cancels_at: RENEWS_AT } });
    expect(rowValue("Payment")).toBe("Overdue");
    expect(screen.queryByText("Ends on")).toBeNull();
    expect(pageText()).not.toContain(formatDate(RENEWS_AT));
  });

  it("leaves an upgrade that is waiting for payment to speak, rather than also say the plan cannot be changed", async () => {
    await open({ ...PAST_DUE, pending_change: stateOf("state_pending_upgrade").pending_change });
    expect(screen.getByText("Upgrade waiting for payment")).toBeInTheDocument();
    expect(screen.queryByText(NO_CHANGE_WHILE_OWED)).toBeNull();
  });
});

describe("what the screen said when the person moved down a plan stays only while the account backs it", () => {
  // The person moves down a plan while it is active and keeps Credits open. The renewal's payment then fails, and the
  // screen reads the account again when they come back to it (the window's focus). What it said at the move named the
  // switch and its date, which a plan whose payment is owed never shows.
  type Harness = ReturnType<typeof harness>;
  const switchSet = (status: string, at: number | null = RENEWS_AT) =>
    onStatus(status, { scheduled_plan: LOWEST.key, scheduled_at: at });
  /** What the screen says once the server has made the move and the account shows it, for the day `at` (null: the account
   *  gives none). */
  const toldAt = (at: number | null) =>
    `Your plan will switch to ${LOWEST.label}${
      at === null ? " at your next renewal" : ` on ${formatDate(at)}`
    }. You keep your current plan until then.`;
  /** What it says when the server has made the move and the account does not show it yet. */
  const TOLD_EARLY = `Your switch to ${LOWEST.label} went through. It can take a moment to show in your plan below.`;
  /** Any of those words. A question that is asked again says that the plan is kept until then by the plan's name. */
  const TOLD = /keep your current plan until then|switch to \w+ went through/;
  const NOT_SHOWN = messageForCode("billing_change_not_shown")!;

  /** The question the downgrade dialog asks about the lowest plan, as the screen puts it. */
  const downToLowest = (h: Harness) => downgradeQuestion(h.s().state!, h.s().plans!, LOWEST.key)!;

  /** The downgrade dialog's confirm, from the plan `from`: the server makes the switch for the next renewal, and the account
   *  then reads `after`. */
  async function confirmMove(
    h: Harness,
    after: BillingState,
    from = STATE_SUBSCRIBED.subscription!.plan!,
  ) {
    h.api.previewChange.mockResolvedValue({ ...PREVIEW_DOWNGRADE, from_plan: from });
    h.api.changePlan.mockImplementationOnce(async (_grant, id, seen) => {
      h.api.state.mockResolvedValue(after);
      return changeOf(seen, id);
    });
    h.api.refresh.mockResolvedValue(after);
    await act(async () => {
      await h.s().downgrade(downToLowest(h));
    });
    expect(h.api.changePlan).toHaveBeenCalledTimes(1);
    expect(h.s().state).toBe(after);
  }

  /** The same, and the screen says that the server did it, as far as the account shows it. */
  async function moveDown(h: Harness, after: BillingState) {
    await confirmMove(h, after);
    const { scheduled_plan, scheduled_at } = after.subscription!;
    const words = scheduled_plan === null ? TOLD_EARLY : toldAt(scheduled_at);
    expect(screen.getByText(words)).toBeInTheDocument();
  }

  /** Wait out the read the screen asks for as it opens, so the next read is one the test sets up. */
  async function settle(h: Harness) {
    await act(async () => {
      await h.s().refresh({ quiet: true });
    });
    h.api.refresh.mockClear();
  }

  /** The person comes back to the window, and the account now reads `state`. */
  async function comeBack(h: Harness, state: BillingState) {
    h.api.refresh.mockClear().mockResolvedValue(state);
    h.advance(10_000); // past the store's pause between reads
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(h.s().state).toBe(state));
    await act(async () => {});
  }

  it.each([
    ["the day of the switch", RENEWS_AT as number | null],
    ["the switch at the next renewal", null],
  ])(
    "takes back %s once the payment fails, past due and then on hold, and says only that the payment is overdue",
    async (_, at) => {
      const { h } = await open(STATE_SUBSCRIBED);
      await moveDown(h, switchSet("active", at));
      for (const status of ["past_due", "on_hold"]) {
        const state = switchSet(status, at);
        await comeBack(h, state);
        const said = screen.queryAllByRole("status").map((line) => line.textContent);
        expect(said, status).toEqual([
          expect.stringContaining(STATUSES[status].says(state.subscription!)!),
        ]);
        expect(rowValue("Payment"), status).toBe("Overdue");
        expect(pageText(), status).not.toMatch(TOLD);
        expect(pageText(), status).not.toMatch(RENEWAL);
        expect(pageText(), status).not.toContain(formatDate(RENEWS_AT));
      }
    },
  );

  it("keeps it while the plan is active and the switch is set, and while a read has not caught up with the switch", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    await moveDown(h, STATE_SUBSCRIBED); // the read straight after the move does not show the switch yet
    for (let read = 0; read < 2; read++) {
      await comeBack(h, switchSet("active"));
      expect(screen.getByText(TOLD_EARLY)).toBeInTheDocument();
    }
    expect(
      screen.getByText(`Your plan switches to ${LOWEST.label} on ${formatDate(RENEWS_AT)}.`),
    ).toBeInTheDocument();
  });

  it("takes it back once a read that showed the switch is followed by one without it (it was undone on the website)", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    await moveDown(h, switchSet("active"));
    await comeBack(h, STATE_SUBSCRIBED);
    expect(pageText()).not.toMatch(TOLD);
    expect(screen.queryByText(/switches to/)).toBeNull();
    expect(rowValue("Renews on")).toBe(formatDate(RENEWS_AT));
  });

  // The account as read after the move does not show it: what it shows instead speaks, and the person is asked again.
  const A_WEEK_LATER = RENEWS_AT + 7 * 24 * 3600;
  const LATER_SWITCH = onStatus("active", {
    scheduled_plan: LOWEST.key,
    scheduled_at: A_WEEK_LATER,
  });
  const showsLaterSwitch = () =>
    expect(
      screen.getByText(`Your plan switches to ${LOWEST.label} on ${formatDate(A_WEEK_LATER)}.`),
    ).toBeInTheDocument();

  it.each<[string, string, BillingState, () => void]>([
    [
      "another switch of plan",
      "max",
      onStatus("active", { plan: "max", scheduled_plan: "pro", scheduled_at: RENEWS_AT }),
      () =>
        expect(
          screen.getByText(`Your plan switches to Pro on ${formatDate(RENEWS_AT)}.`),
        ).toBeInTheDocument(),
    ],
    [
      "the plan set to end on that day",
      "pro",
      stateOf("state_cancelling"),
      () => expect(rowValue("Ends on")).toBe(formatDate(RENEWS_AT)),
    ],
  ])(
    "says that the account does not show it, and asks again, when the read after the move shows %s",
    async (_, from, after, ownLine) => {
      const { h } = await open(onStatus("active", { plan: from }));
      await confirmMove(h, after, from);
      ownLine();
      expect(pageText()).not.toMatch(TOLD);
      expect(screen.getByRole("alert")).toHaveTextContent(NOT_SHOWN);
      const asked = screen.getByRole("dialog", { name: `Downgrade to ${LOWEST.label}?` });
      const kept = PLANS.plans.find((p) => p.key === from)!.label;
      expect(asked).toHaveTextContent(`Until then you keep ${kept} and its credits.`);
    },
  );

  it("names the day the account gives, not the one the server's answer does", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    await moveDown(h, LATER_SWITCH);
    showsLaterSwitch();
    expect(pageText()).not.toContain(`on ${formatDate(RENEWS_AT)}`);
  });

  it("says it when the move replaces a switch set before, as the read after it shows", async () => {
    const { h } = await open(
      onStatus("active", { plan: "max", scheduled_plan: "pro", scheduled_at: RENEWS_AT }),
    );
    await confirmMove(
      h,
      onStatus("active", { plan: "max", scheduled_plan: LOWEST.key, scheduled_at: RENEWS_AT }),
      "max",
    );
    expect(screen.getByText(toldAt(RENEWS_AT))).toBeInTheDocument();
    expect(
      screen.getByText(`Your plan switches to ${LOWEST.label} on ${formatDate(RENEWS_AT)}.`),
    ).toBeInTheDocument();
  });

  it.each<[string, BillingState, () => void]>([
    ["the payment failed", PAST_DUE, () => expect(rowValue("Payment")).toBe("Overdue")],
    ["this switch on another day", LATER_SWITCH, showsLaterSwitch],
  ])(
    "does not say it when the account cannot be read after the server's answer, only that it could not be checked, and looks again when asked to, beside a read that shows %s",
    async (_, read, ownLine) => {
      const { h } = await open(STATE_SUBSCRIBED);
      await settle(h);
      const answer = deferred<PlanChangeView>();
      h.api.previewChange.mockResolvedValue(PREVIEW_DOWNGRADE);
      h.api.changePlan.mockReturnValueOnce(answer.promise);
      h.api.refresh
        .mockResolvedValue(read)
        .mockResolvedValueOnce(read)
        .mockRejectedValueOnce(new Error("offline"));
      let moving!: Promise<void>;
      await act(async () => {
        moving = h.s().downgrade(downToLowest(h));
      });
      await waitFor(() => expect(h.api.changePlan).toHaveBeenCalledTimes(1));
      h.advance(10_000);
      fireEvent(window, new Event("focus")); // the person comes back while the move is out
      await waitFor(() => expect(h.s().state).toBe(read));
      const [, id, seen] = h.api.changePlan.mock.calls[0];
      await act(async () => {
        answer.resolve(changeOf(seen, id));
        await moving;
      });
      // The window's read, and the one after the move, which failed.
      expect(h.api.refresh).toHaveBeenCalledTimes(2);
      expect(h.s().state).toBe(read);
      ownLine();
      expect(pageText()).not.toMatch(TOLD);
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(messageForCode("billing_change_unseen")!);

      fireEvent.click(within(alert).getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      await waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(3));
      ownLine();
      expect(h.api.changePlan).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps it, and the switch, when a read asked for before the move comes back after the read that showed it", async () => {
    const { h } = await open(STATE_SUBSCRIBED);
    await settle(h);
    const older = deferred<BillingState>();
    h.api.refresh.mockReturnValueOnce(older.promise);
    h.advance(10_000);
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(h.api.refresh).toHaveBeenCalledTimes(1));
    const after = switchSet("active");
    await moveDown(h, after);
    const said = pageText();
    await act(async () => {
      older.resolve(STATE_SUBSCRIBED);
    });
    expect(h.s().state).toBe(after);
    expect(pageText()).toBe(said);
    expect(screen.getByText(toldAt(RENEWS_AT))).toBeInTheDocument();
    expect(
      screen.getByText(`Your plan switches to ${LOWEST.label} on ${formatDate(RENEWS_AT)}.`),
    ).toBeInTheDocument();
  });
});

describe("a healthy plan is unchanged", () => {
  it("reads 'Renews on' with its date, and nothing overdue", async () => {
    await open(STATE_SUBSCRIBED);
    expect(rowValue("Renews on")).toBe(formatDate(RENEWS_AT));
    expect(screen.queryByText("Payment")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads 'Ends on' with its date when it was cancelled", async () => {
    const cancelling = stateOf("state_cancelling");
    await open(cancelling);
    expect(rowValue("Ends on")).toBe(formatDate(cancelling.subscription!.cancels_at!));
    expect(screen.queryByText("Renews on")).toBeNull();
  });
});

describe("every status the app knows says where the plan stands, and only an active plan states a renewal", () => {
  const variants: Array<[string, Partial<SubscriptionView>]> = [
    ["renewing", {}],
    ["set to end", { cancels_at: RENEWS_AT }],
    ["with a switch of plan set", { scheduled_plan: LOWEST.key, scheduled_at: RENEWS_AT }],
    [
      "with a switch of plan set for no stated date",
      { scheduled_plan: LOWEST.key, scheduled_at: null },
    ],
  ];
  const cases: Array<[string, BillingState]> = [
    ...Object.keys(STATUSES).flatMap((status) =>
      variants.map(([how, change]): [string, BillingState] => [
        `${status}, ${how}`,
        onStatus(status, change),
      ]),
    ),
    ["past_due, with no deadline sent", onStatus("past_due", { past_due_until: null })],
  ];

  it.each(cases)("%s", async (name, state) => {
    const sub = state.subscription!;
    const { overdue, says } = STATUSES[sub.status];
    const active = sub.status === "active";
    await open(state);

    if (active && sub.cancels_at === null)
      expect(rowValue("Renews on"), name).toBe(formatDate(RENEWS_AT));
    else expect(screen.queryByText("Renews on"), name).toBeNull();
    if (active && sub.cancels_at !== null)
      expect(rowValue("Ends on"), name).toBe(formatDate(sub.cancels_at));
    else expect(screen.queryByText("Ends on"), name).toBeNull();
    if (!active) {
      expect(pageText(), name).not.toMatch(RENEWAL);
      expect(pageText(), name).not.toContain(formatDate(RENEWS_AT));
    }

    if (overdue) expect(rowValue("Payment"), name).toBe("Overdue");
    else expect(screen.queryByText("Payment"), name).toBeNull();

    const banner = screen.queryByRole("status");
    const said = says(sub);
    if (said === null) expect(banner, name).toBeNull();
    else expect(within(banner!).getByText(said), name).toBeInTheDocument();
    const manageInBanner =
      banner && within(banner).queryByRole("button", { name: "Manage billing" });
    expect(Boolean(manageInBanner), name).toBe(overdue);

    // A change of plan, and the questions and previews that state its renewal, only for an active plan.
    const offers = screen.queryAllByRole("button", { name: /^(Upgrade|Downgrade)\b/ });
    expect(offers.length > 0, name).toBe(active);
    expect(screen.queryByText(NO_CHANGE_WHILE_OWED) !== null, name).toBe(overdue);

    if (sub.scheduled_plan !== null) {
      expect(
        screen.getByRole("button", { name: "Keep my current plan" }),
        name,
      ).toBeInTheDocument();
      if (!active)
        expect(
          screen.getByText(`Your plan is set to switch to ${LOWEST.label}.`),
          name,
        ).toBeInTheDocument();
    }
  });

  it("walks every status the app's code names, so a status that gains a branch gains a line here", () => {
    const named = new Set<string>();
    for (const file of readdirSync(__dirname)) {
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
      const code = readFileSync(path.join(__dirname, file), "utf8");
      for (const m of code.matchAll(/\bstatus\s*[!=]==?\s*"([^"]*)"/g)) named.add(m[1]);
      for (const set of code.matchAll(/STATUSES\b[^=;]*=\s*new Set(?:<[^>]*>)?\(\[([^\]]*)\]/g)) {
        for (const m of set[1].matchAll(/"([^"]*)"/g)) named.add(m[1]);
      }
    }
    const page = readFileSync(path.join(__dirname, "BillingPage.tsx"), "utf8");
    const start = page.indexOf("export function standingNote");
    const note = page.slice(start, page.indexOf("\n}\n", start));
    for (const m of note.matchAll(/case "([^"]*)":/g)) named.add(m[1]);
    for (const sample of Object.values(samples)) {
      const status = (sample.subscription as { status?: unknown } | null | undefined)?.status;
      if (typeof status === "string") named.add(status);
    }
    // The scan has to see the statuses the screen already speaks of, or it is reading nothing.
    for (const status of ["active", "past_due", "on_hold", "paused"])
      expect(named).toContain(status);
    expect([...named].filter((status) => !(status in STATUSES))).toEqual([]);
  });
});

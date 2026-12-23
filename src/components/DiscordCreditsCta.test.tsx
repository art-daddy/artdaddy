// The out-of-credits offer beside a refusal for credits never offers the Discord where the refusal names the Credits page
// (art-daddy/backlog#1082). Before the server says whether paid plans are open (a new sign-in, a server that has not
// answered yet), a refusal made while they were keeps the way to get more it named, read now (wordedNow,
// art-daddy/backlog#1001): the offer beside it then shows nothing, never the Discord, which is never the way where paid
// plans are open (art-daddy/backlog#848). Once the server says, it is the way it says. A refusal made while they were
// closed keeps the Discord, as it always did. Through the REAL balance and the REAL account as the server's payloads set
// them, the REAL error and the REAL registry.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearUsage, CreditLimitError, refreshUsage, WAYS_TO_GET_MORE } from "../api/usage";
import { useBilling } from "../billing/store";
import { CREDIT_LIMIT_REACHED, GET_MORE_CREDITS, OUT_OF_CREDITS } from "../lib/outOfCredits";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import { ClientToolRegistry } from "../tools/registry";
import ToolCalls from "./ToolCalls";
import { summarizeCall, type SummaryContext, type ToolCallView } from "./toolSummary";

const ctx: SummaryContext = { trackLabel: (id) => id };
const FOR_ANYONE = "Get more credits on the Credits page";
const UPGRADE = "Upgrade your plan or add credits on the Credits page";
const OVERDUE =
  "Your plan's payment is overdue. Update your payment method or add credits on the Credits page";
const USED_UP = (way: string) => `You've used all your credits. ${way}.`;

const discord = () => screen.queryByRole("button", { name: /join our discord/i });
const credits = () => screen.queryByRole("button", { name: GET_MORE_CREDITS });

/** What /usage answers. */
let balance: Record<string, unknown> = samples.usage_billing_off;

beforeEach(() => {
  balance = samples.usage_billing_off;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      // The account stays on its way: where the subscription stands is set by each test.
      if (url.endsWith("/billing/state")) return new Promise<Response>(() => undefined);
      return new Response(JSON.stringify(balance), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
});

afterEach(() => {
  act(() => clearUsage());
  useBilling.getState().reset();
  vi.unstubAllGlobals();
});

async function hear(reply: Record<string, unknown>): Promise<void> {
  balance = reply;
  await act(async () => {
    await refreshUsage();
  });
}

/** A generation refused for credits used up, as the registry saves it in the chat. */
async function refused(): Promise<ToolCallView> {
  const reg = new ClientToolRegistry().register("generate_image", () => {
    throw new CreditLimitError({ used: 500, limit: 500 });
  });
  const result = (await reg.run("generate_image", {})) as Record<string, unknown>;
  const { text, running, ok, error } = summarizeCall("generate_image", {}, result, ctx);
  return { name: "generate_image", args: {}, result, text, running, ok, error };
}

describe("the out-of-credits offer beside a refusal for credits", () => {
  it("offers nothing before the server says, beside a refusal made while paid plans were open, then the way it says", async () => {
    await hear(samples.usage_free_account);
    const card = await refused();
    act(() => clearUsage()); // a new sign-in: the server has not said for this account yet
    render(<ToolCalls calls={[card]} ctx={ctx} />);
    expect(screen.getByText(CREDIT_LIMIT_REACHED)).toBeInTheDocument(); // folded: the case it was refused for
    expect(discord()).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(USED_UP(FOR_ANYONE))).toBeInTheDocument();
    expect(discord()).toBeNull();
    await hear(samples.usage_free_account);
    expect(credits()).toBeInTheDocument();
    expect(discord()).toBeNull();
    await hear(samples.usage_billing_off);
    expect(screen.queryByText(/Credits page/)).toBeNull();
    expect(discord()).toBeInTheDocument();
  });

  /** Each way a refusal can name in the app (WAYS_TO_GET_MORE), by where the subscription stood when it was made. */
  const STANDINGS: Array<[string, ReturnType<typeof stateOf> | null, string]> = [
    ["no subscription", null, FOR_ANYONE],
    ["an active subscription", STATE_SUBSCRIBED, UPGRADE],
    ["a payment overdue", stateOf("state_past_due"), OVERDUE],
  ];
  it.each(STANDINGS)(
    "with %s, the way the refusal names is the only one beside it before the server says",
    async (_, state, way) => {
      await hear(samples.usage_subscriber);
      act(() => useBilling.setState({ state }));
      const card = await refused();
      act(() => clearUsage());
      render(<ToolCalls calls={[card]} ctx={ctx} />);
      expect(discord()).toBeNull();
      fireEvent.click(screen.getByRole("button", { expanded: false }));
      expect(screen.getByText(USED_UP(way))).toBeInTheDocument();
      expect(discord()).toBeNull();
    },
  );

  it("walks every way a refusal can name", () => {
    expect(new Set(STANDINGS.map(([, , way]) => way))).toEqual(new Set(WAYS_TO_GET_MORE));
  });

  it("offers the Discord before the server says, beside a refusal made while paid plans were closed, as it always did", async () => {
    await hear(samples.usage_billing_off);
    const card = await refused();
    act(() => clearUsage());
    render(<ToolCalls calls={[card]} ctx={ctx} />);
    expect(screen.getByText(OUT_OF_CREDITS)).toBeInTheDocument();
    expect(discord()).toBeInTheDocument();
  });
});

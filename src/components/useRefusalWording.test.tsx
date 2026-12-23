// A saved refusal for credits is worded for the billing state when it is read (art-daddy/backlog#1001), and that state
// arrives in parts after a screen is drawn: whether paid plans are open (the balance, /usage), then where the account's
// subscription stands (the account, /billing/state). A surface that shows the words of one says them again as each part
// arrives or changes, never keeping the words of the moment it was drawn (art-daddy/backlog#1082). Through the REAL
// balance and the REAL account as the server's payloads set them, the REAL error and the REAL registry.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearUsage, CreditLimitError, refreshUsage, refusalWording } from "../api/usage";
import { useBilling } from "../billing/store";
import { samples, STATE_SUBSCRIBED, stateOf } from "../test/billingKit";
import { ClientToolRegistry } from "../tools/registry";
import { CreditRefusedClip } from "./ClipThumbnail";
import { TopBarGetMoreCredits } from "./GetMoreCreditsButton";
import ToolCalls from "./ToolCalls";
import { summarizeCall, type SummaryContext, type ToolCallView } from "./toolSummary";
import { useRefusalWording } from "./useRefusalWording";

const ctx: SummaryContext = { trackLabel: (id) => id };
const FOR_ANYONE = "Get more credits on the Credits page";
const UPGRADE = "Upgrade your plan or add credits on the Credits page";
const OVERDUE =
  "Your plan's payment is overdue. Update your payment method or add credits on the Credits page";
const USED_UP = (way: string) => `You've used all your credits. ${way}.`;
/** What a failed clip's tooltip says: the same words, with no stop at the end. */
const CLIP_TOLD = (way: string) => `You've used all your credits. ${way}`;

/** What /usage answers. */
let balance: Record<string, unknown> = samples.usage_billing_off;
/** The account /billing/state answers with, once the test lets it arrive (`arrive`); until then it is on its way. */
let account: Record<string, unknown> | null = null;
const onTheWay: Array<() => void> = [];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

beforeEach(() => {
  balance = samples.usage_billing_off;
  account = null;
  onTheWay.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.endsWith("/billing/state")) return json(balance);
      return new Promise<Response>((resolve) => {
        const send = () => resolve(json(account));
        if (account === null) onTheWay.push(send);
        else send();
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

async function arrive(state: Record<string, unknown>): Promise<void> {
  account = state;
  await act(async () => {
    for (const send of onTheWay.splice(0)) send();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** A generation refused for credits with `detail`, as the registry saves it in the chat. */
async function refused(detail: Record<string, unknown>): Promise<ToolCallView> {
  const reg = new ClientToolRegistry().register("generate_image", () => {
    throw new CreditLimitError(detail);
  });
  const result = (await reg.run("generate_image", {})) as Record<string, unknown>;
  const { text, running, ok, error } = summarizeCall("generate_image", {}, result, ctx);
  return { name: "generate_image", args: {}, result, text, running, ok, error };
}

describe("a saved refusal for credits on screen follows the billing state as it arrives", () => {
  it("a failed clip names the way for where the subscription stands once the account is read", async () => {
    await hear(samples.usage_billing_off);
    const saved = new CreditLimitError({ used: 500, limit: 500 }).message; // made while paid plans were closed
    await hear(samples.usage_subscriber); // they open; where the subscription stands is not known yet
    render(
      <>
        <TopBarGetMoreCredits />
        <CreditRefusedClip reason={saved} />
      </>,
    );
    const told = () => screen.getByRole("group").title;
    expect(told()).toBe(CLIP_TOLD(FOR_ANYONE));
    await waitFor(() => expect(onTheWay.length).toBeGreaterThan(0)); // the account is asked for
    await arrive(samples.state_past_due);
    expect(useBilling.getState().state?.subscription?.status).toBe("past_due");
    expect(told()).toBe(CLIP_TOLD(OVERDUE));
  });

  it("a tool card's opened words name the way for the subscription as it changes, and only the case once paid plans close", async () => {
    await hear(samples.usage_subscriber);
    render(<ToolCalls calls={[await refused({ used: 500, limit: 500 })]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText(USED_UP(FOR_ANYONE))).toBeInTheDocument();
    act(() => useBilling.setState({ state: STATE_SUBSCRIBED }));
    expect(screen.getByText(USED_UP(UPGRADE))).toBeInTheDocument();
    act(() => useBilling.setState({ state: stateOf("state_past_due") }));
    expect(screen.getByText(USED_UP(OVERDUE))).toBeInTheDocument();
    await hear(samples.usage_billing_off);
    expect(screen.queryByText(/Credits page/)).toBeNull();
    expect(screen.getByRole("button", { name: /join our discord/i })).toBeInTheDocument();
  });

  it("a tool card drawn before the server says whether paid plans are open names the way once it says they are", async () => {
    await hear(samples.usage_billing_off);
    const card = await refused({ used: 500, limit: 500 }); // made while paid plans were closed
    act(() => clearUsage()); // a new sign-in: the server has not said for this account yet
    render(<ToolCalls calls={[card]} ctx={ctx} />);
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const said = () =>
      screen.getByText(/^You've used all your credits|^Out of credits/).textContent;
    expect(said()).not.toMatch(/Credits page|discord/i);
    await hear(samples.usage_free_account);
    expect(said()).toBe(USED_UP(FOR_ANYONE));
  });

  it("a surface that listens says the wording of now once the server first says, though the balance shows nothing new", async () => {
    act(() => clearUsage()); // a new sign-in: the server has not said for this account yet
    function Listening() {
      return <output>{useRefusalWording()}</output>;
    }
    render(<Listening />);
    const shown = () => screen.getByRole("status").textContent;
    const before = shown();
    expect(before).toBe(refusalWording());
    await hear(samples.usage_unmetered); // as empty a balance as before it said: only that it has said is new
    expect(refusalWording()).not.toBe(before);
    expect(shown()).toBe(refusalWording());
  });

  it("a request refused for needing more than is left says, folded, the way for where the subscription stands once it arrives", async () => {
    await hear({ ...samples.usage_free_account, used: 99, limit: 100, remaining: 1 });
    const card = await refused({ used: 99, limit: 100, remaining: 1, requested: 3, scope: "user" });
    render(<ToolCalls calls={[card]} ctx={ctx} />);
    const said = (way: string) =>
      `You don't have enough credits for this. It needs up to 3 and you have 1 left. ${way}.`;
    expect(screen.getByText(said(FOR_ANYONE))).toBeInTheDocument();
    act(() => useBilling.setState({ state: stateOf("state_past_due") }));
    expect(screen.getByText(said(OVERDUE))).toBeInTheDocument();
  });
});

// "Get more credits" beside a refusal for not enough credits (art-daddy/backlog#846): one request needed more than was
// left, so other work that fits still runs and nothing else on the screen offers a way to more. Through the REAL balance
// as /usage sets it, the REAL refusal and the REAL registry, on the card of a later call that met the failed generation
// (the refusal itself arrives with the background job, whose note ChatView.test.tsx covers).
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { __resetBillingRequests, takeBillingRequest } from "../billing/returnLink";
import { forThePerson } from "../lib/forThePerson";
import { failedPlacementMessage } from "../tools/refState";
import { ClientToolRegistry } from "../tools/registry";
import ToolCalls from "./ToolCalls";
import { summarizeCall, type SummaryContext, type ToolCallView } from "./toolSummary";

const ctx: SummaryContext = { trackLabel: (id) => id };
const NOT_ENOUGH = { scope: "user", used: 460, limit: 500, remaining: 40, requested: 200 };
const WORDS =
  /You don't have enough credits for this\. It needs up to 200 and you have 40 left\. Get more credits on the Credits page/;
const OFFER = /get more credits/i;

async function balance(reply: Record<string, unknown>): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            metered: true,
            used: 460,
            limit: 500,
            remaining: 40,
            over: false,
            ...reply,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ),
  );
  await act(async () => {
    await refreshUsage();
  });
}

/** A video refused because it needed more than was left, then a call that tried to place it, as the chat builds its
 *  card. The words are chosen when the refusal is made, from what the balance said then. */
async function placedAfterTheRefusal(): Promise<ToolCallView> {
  const why = new CreditLimitError(NOT_ENOUGH).message;
  const reg = new ClientToolRegistry().register("add_clips", () => ({
    ok: false,
    error: failedPlacementMessage("gen_v1", why),
  }));
  const result = (await reg.run("add_clips", {})) as Record<string, unknown>;
  const { text, running, ok, error } = summarizeCall("add_clips", {}, result, ctx);
  return { name: "add_clips", args: {}, result, text, running, ok, error };
}

describe("a card that says a request needed more credits than were left", () => {
  afterEach(() => {
    act(() => clearUsage());
    __resetBillingRequests();
    vi.unstubAllGlobals();
  });

  it("with paid plans open: Get more credits beside the words, folded and opened, and it opens the plans screen", async () => {
    await balance({ billing: "live" });
    render(<ToolCalls calls={[await placedAfterTheRefusal()]} ctx={ctx} />);

    const folded = screen.getByText(WORDS);
    expect(screen.getAllByRole("button", { name: OFFER })).toHaveLength(1);
    fireEvent.click(within(folded).getByRole("button", { name: "Get more credits" }));
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    expect(screen.queryByText(/discord/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const opened = screen.getByText(WORDS);
    expect(screen.getAllByRole("button", { name: OFFER })).toHaveLength(1);
    const offer = screen.getByRole("button", { name: "Get more credits" });
    expect(opened.nextElementSibling).toContainElement(offer);
    fireEvent.click(offer);
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });
  });

  it("with paid plans closed: the words alone, as the card says any failure to a person", async () => {
    await balance({});
    const off = await placedAfterTheRefusal();
    render(<ToolCalls calls={[off]} ctx={ctx} />);
    const line = screen.getByText(
      (_, el) => el?.textContent === forThePerson(off.error!, off.name),
    );
    expect(line.children).toHaveLength(0);
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
  });

  // A saved refusal is read as a refusal made now would be (art-daddy/backlog#1001): words said while paid plans were open
  // name a way to get more that is gone once they close, so the card says what one made now says, and names no way.
  it("once plans close, words said while they were open read as a refusal made now: no way named, nothing offered", async () => {
    await balance({ billing: "live" });
    const said = await placedAfterTheRefusal();
    await balance({}); // the next balance says paid plans are closed for the account
    const now = await placedAfterTheRefusal();
    render(<ToolCalls calls={[said]} ctx={ctx} />);
    const line = screen.getByText(
      (_, el) => el?.textContent === forThePerson(now.error!, now.name),
    );
    expect(line.children).toHaveLength(0);
    expect(screen.queryByText(WORDS)).toBeNull();
    expect(screen.queryByText(/credits page/i)).toBeNull();
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.queryByText(WORDS)).toBeNull();
    expect(screen.queryByText(/credits page/i)).toBeNull();
    expect(screen.queryByRole("button", { name: OFFER })).toBeNull();
  });
});

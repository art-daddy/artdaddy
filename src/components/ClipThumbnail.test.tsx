// The clip is the ONLY place a user learns their media does not exist yet. Nothing else on the
// timeline distinguishes a placeholder from a clip that renders black, so this label is the
// whole visual contract of async generation — and it had no test at all.
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../preview/resolve", () => ({
  resolveSourceUrl: vi.fn(async () => "blob:fake"),
}));

import { clearUsage, CreditLimitError, refreshUsage } from "../api/usage";
import { __resetBillingRequests, takeBillingRequest } from "../billing/returnLink";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { ClipThumbnail } from "./ClipThumbnail";
import type { Clip } from "../timeline/model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const store = {
  projectDir: "/p",
  resolveRef: vi.fn(async (r: string) => `/p/library/${r}.png`),
} as Any;

const clip = { id: "c1", media_ref: "media_gen_abc", kind: "image" } as unknown as Clip;

describe("ClipThumbnail while its media is still being made", () => {
  it("says the media is generating", () => {
    render(<ClipThumbnail store={store} clip={clip} kind="image" status="generating" />);
    expect(screen.getByText(/Generating/)).toBeTruthy();
  });

  it("says so when it failed, and does not keep claiming it is on the way", () => {
    render(<ClipThumbnail store={store} clip={clip} kind="image" status="failed" />);
    expect(screen.getByText("Generation failed")).toBeTruthy();
    expect(screen.queryByText(/Generating/)).toBeNull();
  });

  // The label has to CLEAR, or every generated clip wears it forever.
  it("shows the real thumbnail once the media has landed", async () => {
    const { container } = render(
      <ClipThumbnail store={store} clip={clip} kind="image" status={undefined} />,
    );
    expect(screen.queryByText(/Generating/)).toBeNull();
    await waitFor(() => expect(container.querySelector("img")).toBeTruthy());
  });

  // An unknown status must read as READY: guessing "generating" would label ordinary
  // imported media as a placeholder across the whole timeline.
  it("treats an unrecognised status as ready", () => {
    render(<ClipThumbnail store={store} clip={clip} kind="image" status="something-else" />);
    expect(screen.queryByText(/Generating/)).toBeNull();
    expect(screen.queryByText("Generation failed")).toBeNull();
  });
});

// Review of art-daddy/artdaddy#235: a clip already on the timeline whose generation was refused for credits said only
// "Generation failed". Where paid plans are open it says the case in a few words a clip a few seconds long has room for
// (the job note's words for it), the whole of what the person is told as its tooltip, and Get more credits under it;
// anywhere else it is the failed clip it always was. Through the REAL balance as /usage sets it and the REAL refusals.
describe("ClipThumbnail when its generation was refused for credits", () => {
  const NOT_ENOUGH = { scope: "user", used: 460, limit: 500, remaining: 40, requested: 200 };
  const WORDS = /^You don't have enough credits for this: it needs up to 200 and you have 40 left/;
  const LIMIT_WORDS = new RegExp(
    `^You've reached your credit limit\\. You can get more credits on the ${PLANS_SCREEN} screen`,
  );
  const PAUSED_WORDS = /^Free AI is paused for everyone right now\. Paid plans keep working/;
  const LIVE = { billing: "live" };
  const USED_UP = { ...LIVE, used: 500, remaining: 0, over: true };
  const PAUSED = { ...LIVE, over: true, pause_scope: "global" };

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

  /** The refusal the server gives under the balance `reply`: its words are chosen as it is made. */
  async function refusal(reply: Record<string, unknown>, detail: unknown): Promise<string> {
    await balance(reply);
    return new CreditLimitError(detail).message;
  }

  /** The failed clip as a failure with no reason draws it: what every failed clip looked like before. */
  function plainFailed(): string {
    const { container, unmount } = render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" />,
    );
    const html = container.innerHTML;
    unmount();
    return html;
  }

  afterEach(() => {
    act(() => clearUsage());
    __resetBillingRequests();
    vi.unstubAllGlobals();
  });

  it("not enough for this request: says so, the words in its tooltip, and Get more credits, which opens plans and neither drags nor selects the clip", async () => {
    const reason = await refusal(LIVE, NOT_ENOUGH);
    const drag = vi.fn();
    const select = vi.fn();
    render(
      <div onPointerDown={drag} onClick={select}>
        <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />
      </div>,
    );
    const said = screen.getByTitle(WORDS);
    expect(said).toHaveTextContent(/^Not enough credits\.Get more credits$/);
    expect(said.title).not.toMatch(/Tell the user|Do NOT/);
    expect(screen.queryByText("Generation failed")).toBeNull();
    const offer = screen.getByRole("button", { name: "Get more credits" });
    fireEvent.pointerDown(offer);
    fireEvent.click(offer);
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    expect(drag).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it.each([
    ["credits used up", USED_UP, { used: 500, limit: 500 }, "Credit limit reached.", LIMIT_WORDS],
    // The owner's words for a clip (19 Dec): "Free AI paused."; the whole sentence stays its tooltip.
    ["free AI paused for everyone", PAUSED, { scope: "global" }, "Free AI paused.", PAUSED_WORDS],
  ])(
    "%s: says the case the job note says, the words in its tooltip, and Get more credits",
    async (_, reply, detail, headline, words) => {
      const reason = await refusal(reply, detail);
      render(
        <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
      );
      expect(screen.getByTitle(words)).toHaveTextContent(`${headline}Get more credits`);
      expect(screen.queryByText("Generation failed")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Get more credits" }));
      expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    },
  );

  it("says the case as it is now: a refusal for the person's own limit, while free AI is paused for everyone, says the pause", async () => {
    const reason = await refusal(USED_UP, { used: 500, limit: 500 });
    await balance(PAUSED);
    render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
    );
    expect(screen.getByText("Free AI paused.")).toBeTruthy();
    expect(screen.queryByText("Credit limit reached.")).toBeNull();
  });

  it("a refusal made before paid plans opened says the case, never what the agent was told", async () => {
    const reason = await refusal(
      { used: 500, remaining: 0, over: true },
      { used: 500, limit: 500 },
    );
    await balance(USED_UP);
    render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
    );
    expect(screen.getByTitle("Credit limit reached.")).toHaveTextContent(
      "Credit limit reached.Get more credits",
    );
    expect(document.body.innerHTML).not.toMatch(/Discord|Do NOT|tell the user/i);
  });

  it.each([
    ["not enough for this request", NOT_ENOUGH, {}],
    ["credits used up", { used: 500, limit: 500 }, { used: 500, remaining: 0, over: true }],
    ["paused for everyone", { scope: "global" }, { over: true, pause_scope: "global" }],
  ])(
    "with paid plans closed, %s is exactly the failed clip it always was",
    async (_, detail, reply) => {
      const reason = await refusal(reply, detail);
      const before = plainFailed();
      const { container } = render(
        <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
      );
      expect(container.innerHTML).toBe(before);
      expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
    },
  );

  it("with paid plans open, another failure keeps the failed clip it always was", async () => {
    await balance(LIVE);
    const before = plainFailed();
    const { container } = render(
      <ClipThumbnail
        store={store}
        clip={clip}
        kind="image"
        status="failed"
        reason="The image model could not make this picture."
      />,
    );
    expect(container.innerHTML).toBe(before);
    expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
  });
});

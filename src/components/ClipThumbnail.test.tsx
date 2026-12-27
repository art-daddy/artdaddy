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
import { jobWakePrompt } from "../store/chat";
import { ClipThumbnail } from "./ClipThumbnail";
import { jobNoteSummary } from "./jobNoteSummary";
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
  const MORE = `Get more credits on the ${PLANS_SCREEN} page`;
  const WORDS = `You don't have enough credits for this. It needs up to 200 and you have 40 left. ${MORE}`;
  const LIMIT_WORDS = `You've used all your credits. ${MORE}`;
  const PAUSED_WORDS = `Free AI is paused for everyone right now. Paid plans still work. ${MORE}`;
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

  /** What the chat's note says of the same refusal, after "failed — ", through the REAL wake the app sends. */
  function noteSays(reason: string): string {
    const wake = jobWakePrompt([
      {
        id: "j1",
        tool: "generate_image",
        label: "an image",
        status: "failed",
        startedBy: "chat",
        error: reason,
      },
    ]);
    return jobNoteSummary(wake).replace(/^an image failed — /, "");
  }

  /** The clip as a person reads it: the words drawn on it and the whole of what its tooltip tells them. */
  function clipSays(reason: string): { drawn: string; told: string } {
    const { unmount } = render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
    );
    const offer = screen.getByRole("button", { name: "Get more credits" });
    const plate = offer.closest("[title]") as HTMLElement;
    const said = { drawn: plate.firstElementChild?.textContent ?? "", told: plate.title };
    unmount();
    return said;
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

  // Review of art-daddy/artdaddy#225: a refusal is said as the case it was written for, never the case of the moment, on
  // the clip as in the job note and the tool card. A refusal at the person's own limit stays "Credit limit reached." once
  // free AI is paused for everyone, and one written during the pause stays "Free AI paused." once the pause ends.
  it("keeps the case its refusal was written for when a pause for everyone starts or ends, as the job note does", async () => {
    const atTheLimit = await refusal(USED_UP, { used: 500, limit: 500 });
    const whilePaused = await refusal(PAUSED, { scope: "global" });
    const said = () => {
      expect(clipSays(atTheLimit).drawn).toBe("Credit limit reached.");
      expect(noteSays(atTheLimit)).toBe("credit limit reached");
      expect(clipSays(whilePaused).drawn).toBe("Free AI paused.");
      expect(noteSays(whilePaused)).toBe("Free AI is paused for everyone right now");
    };
    said();
    await balance(PAUSED); // a pause for everyone starts
    said();
    await balance(USED_UP); // and ends
    said();
  });

  // A saved refusal is read as a refusal made now would be (art-daddy/backlog#1001): the case stays the one it was written
  // for, and its tooltip is what a refusal made now tells the person, with the way to get more there is now.
  it("a refusal made before paid plans opened says the case it was written for, out of credits, and tells what one made now tells, never what the agent was told", async () => {
    const reason = await refusal(
      { used: 500, remaining: 0, over: true },
      { used: 500, limit: 500 },
    );
    await balance(USED_UP);
    render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
    );
    expect(screen.getByTitle(LIMIT_WORDS)).toHaveTextContent("Out of credits.Get more credits");
    expect(noteSays(reason)).toBe("out of credits");
    expect(document.body.innerHTML).not.toMatch(/Discord|Do NOT|tell the user/i);
  });

  // Merging art-daddy/artdaddy#246 into #242 kept its rule beside #225's: the clip and the job note say the same of one
  // refusal. Where the refusal gives the person words, the clip's tooltip is the note's words, to the letter; otherwise
  // the clip draws the one case the note names, and its tooltip is the words the agent was given to say.
  it.each([
    ["not enough for this request", LIVE, NOT_ENOUGH, WORDS, "Not enough credits.", WORDS],
    [
      "credits used up",
      USED_UP,
      { used: 500, limit: 500 },
      "credit limit reached",
      "Credit limit reached.",
      LIMIT_WORDS,
    ],
    [
      "free AI paused for everyone",
      PAUSED,
      { scope: "global" },
      "Free AI is paused for everyone right now",
      "Free AI paused.",
      PAUSED_WORDS,
    ],
  ])("%s: the clip says what the job note says", async (_, reply, detail, note, drawn, told) => {
    const reason = await refusal(reply, detail);
    expect(noteSays(reason)).toBe(note);
    expect(clipSays(reason)).toEqual({ drawn, told });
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

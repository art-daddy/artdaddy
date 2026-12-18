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

// Review of art-daddy/artdaddy#235: a clip already on the timeline whose generation was refused because it needed more
// credits than were left said only "Generation failed". Where paid plans are open it says the words the job note says,
// with the same way to more; anywhere else it is the failed clip it always was. Through the REAL balance as /usage sets
// it and the REAL refusal.
describe("ClipThumbnail when its generation was refused for credits", () => {
  const NOT_ENOUGH = { scope: "user", used: 460, limit: 500, remaining: 40, requested: 200 };
  const WORDS = /You don't have enough credits for this: it needs up to 200 and you have 40 left/;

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

  it("with paid plans open: the words and Get more credits, which opens plans and neither drags nor selects the clip", async () => {
    await balance({ billing: "live" });
    const drag = vi.fn();
    const select = vi.fn();
    render(
      <div onPointerDown={drag} onClick={select}>
        <ClipThumbnail
          store={store}
          clip={clip}
          kind="image"
          status="failed"
          reason={new CreditLimitError(NOT_ENOUGH).message}
        />
      </div>,
    );
    expect(screen.getByText("Generation failed")).toBeTruthy();
    expect(screen.getByText(WORDS)).toBeTruthy();
    expect(screen.queryByText(/Tell the user/)).toBeNull();
    const offer = screen.getByRole("button", { name: "Get more credits" });
    fireEvent.pointerDown(offer);
    fireEvent.click(offer);
    expect(takeBillingRequest()).toMatchObject({ kind: "open" });
    expect(drag).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it("with paid plans closed: exactly the failed clip it always was", async () => {
    await balance({});
    const before = plainFailed();
    const { container } = render(
      <ClipThumbnail
        store={store}
        clip={clip}
        kind="image"
        status="failed"
        reason={new CreditLimitError(NOT_ENOUGH).message}
      />,
    );
    expect(container.innerHTML).toBe(before);
    expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
  });

  it.each([
    ["another failure", "The image model could not make this picture."],
    ["credits used up (the button by the profile offers more then)", "OUT_OF_CREDITS"],
  ])("with paid plans open, %s keeps the failed clip it always was", async (_, why) => {
    await balance({ billing: "live" });
    const before = plainFailed();
    const reason =
      why === "OUT_OF_CREDITS" ? new CreditLimitError({ used: 500, limit: 500 }).message : why;
    const { container } = render(
      <ClipThumbnail store={store} clip={clip} kind="image" status="failed" reason={reason} />,
    );
    expect(container.innerHTML).toBe(before);
    expect(screen.queryByRole("button", { name: /get more credits/i })).toBeNull();
  });
});

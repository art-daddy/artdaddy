import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { closeCompactDialog, openCompactDialog, useCompactDialog } from "../store/compactDialog";
import CompactDialog from "./CompactDialog";

const TITLE = "Compact the conversation";
const FIELD = "Anything it must keep? (optional)";

function setup(over: Partial<Parameters<typeof CompactDialog>[0]> = {}) {
  const user = userEvent.setup();
  const onCompact = vi.fn();
  const view = render(
    <CompactDialog onCompact={onCompact} creditsEstimate={2} disabled={false} {...over} />,
  );
  return { user, onCompact, view };
}

const openIt = () => act(() => openCompactDialog());
const dialog = () => screen.queryByRole("dialog", { name: TITLE });
const field = () => screen.getByRole("textbox", { name: FIELD });
const button = (name: string) => screen.getByRole("button", { name });
const scrim = () => screen.getByRole("dialog").parentElement!;

beforeEach(() => closeCompactDialog());

describe("CompactDialog: compacting the conversation by hand", () => {
  it("shows nothing until it is opened, then asks with the field ready to type in", () => {
    const { view } = setup();
    expect(dialog()).toBeNull();
    expect(view.container).toBeEmptyDOMElement();

    openIt();
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(dialog()).toHaveAccessibleDescription(
      "Older steps become a summary for the editor. Your chat and project stay as they are.",
    );
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue("");
    expect(field()).toHaveAttribute("placeholder", "e.g. the brand colours and the caption style");
  });

  it("compacts with what the person typed, trimmed, and closes at once", async () => {
    const { user, onCompact } = setup();
    openIt();
    await user.type(field(), "  keep the brand colours  ");
    await user.click(button("Compact"));
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(onCompact).toHaveBeenCalledWith("keep the brand colours");
    expect(dialog()).toBeNull();
    expect(useCompactDialog.getState().open).toBe(false);
  });

  it.each([
    { label: "left empty", typed: "" },
    { label: "only spaces", typed: "   " },
  ])("compacts with no focus when the field is $label", async ({ typed }) => {
    const { user, onCompact } = setup();
    openIt();
    if (typed) await user.type(field(), typed);
    await user.click(button("Compact"));
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(onCompact).toHaveBeenCalledWith(undefined);
  });

  it("does not wait for the compaction to finish before it closes", async () => {
    const { user } = setup({ onCompact: () => new Promise(() => {}) });
    openIt();
    await user.click(button("Compact"));
    expect(dialog()).toBeNull();
  });

  it("closes without compacting on Cancel, on Escape and on a click outside it", async () => {
    const { user, onCompact } = setup();
    openIt();
    await user.type(field(), "keep the logo");
    await user.click(button("Cancel"));
    expect(dialog()).toBeNull();

    openIt();
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(dialog()).toBeNull();

    openIt();
    await user.click(scrim());
    expect(dialog()).toBeNull();

    expect(onCompact).not.toHaveBeenCalled();
  });

  it("keeps its Escape from whatever is behind it", () => {
    setup();
    openIt();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      fireEvent.keyDown(field(), { key: "Escape" });
    } finally {
      window.removeEventListener("keydown", behind);
    }
    expect(dialog()).toBeNull();
    expect(behind).not.toHaveBeenCalled();
  });

  it("stays open for a click inside it, and for a drag that starts in the field and ends outside", async () => {
    const { user } = setup();
    openIt();
    await user.click(screen.getByText(TITLE));
    expect(dialog()).toBeVisible();

    fireEvent.pointerDown(field());
    fireEvent.click(scrim());
    expect(dialog()).toBeVisible();
  });

  it.each([
    { estimate: 2, line: "About 2 credits. You can undo it until your next message." },
    { estimate: 1, line: "About 1 credit. You can undo it until your next message." },
    { estimate: 0.4, line: "About 0.4 credits. You can undo it until your next message." },
    { estimate: 12.4, line: "About 12 credits. You can undo it until your next message." },
    {
      estimate: null,
      line: "It costs about as much as one step. You can undo it until your next message.",
    },
    {
      estimate: Number.NaN,
      line: "It costs about as much as one step. You can undo it until your next message.",
    },
  ])("says what it costs when the estimate is $estimate", ({ estimate, line }) => {
    setup({ creditsEstimate: estimate });
    openIt();
    expect(screen.getByText(line)).toBeVisible();
  });

  it("cannot compact while the chat is busy, and can still be closed", async () => {
    const { user, onCompact } = setup({ disabled: true });
    openIt();
    expect(button("Compact")).toBeDisabled();
    fireEvent.click(button("Compact"));
    expect(onCompact).not.toHaveBeenCalled();
    expect(dialog()).toBeVisible();

    await user.click(button("Cancel"));
    expect(dialog()).toBeNull();
  });

  it("starts with an empty field each time it opens", async () => {
    const { user } = setup();
    openIt();
    await user.type(field(), "keep the captions");
    await user.click(button("Cancel"));

    openIt();
    expect(field()).toHaveValue("");
    expect(field()).toHaveFocus();
  });

  it("takes at most 2000 characters", async () => {
    const { user } = setup();
    openIt();
    await user.paste("k".repeat(2_100));
    expect(field()).toHaveValue("k".repeat(2_000));
  });

  // A failure that escaped the click would be an unhandled error, which fails the test run.
  it("closes even when the compaction fails later", async () => {
    const onCompact = vi.fn(async () => {
      throw new Error("the server refused");
    });
    const { user } = setup({ onCompact });
    openIt();
    await user.click(button("Compact"));
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it("closes even when the compaction fails at once", async () => {
    const onCompact = vi.fn(() => {
      throw new Error("no session");
    });
    const { user } = setup({ onCompact });
    openIt();
    await user.click(button("Compact"));
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });
});

// QA row G2 (art-daddy/artdaddy#183): where the chat's server cannot take a compaction at all (an older one, which is sent
// the chat as it is), the dialog says so plainly and offers what can be done; it never offers a Compact that cannot work.
describe("CompactDialog: a chat no compaction can be made in", () => {
  const WHY = "This chat can't be compacted on this server. Start a new chat to carry on.";

  it("says why, and offers a new chat instead of Compact", async () => {
    const onNewChat = vi.fn();
    const { user, onCompact } = setup({ unavailable: WHY, onNewChat });
    openIt();
    expect(dialog()).toHaveAccessibleDescription(WHY);
    expect(screen.queryByRole("button", { name: "Compact" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: FIELD })).toBeNull();
    await user.click(button("Start a new chat"));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(onCompact).not.toHaveBeenCalled();
  });

  it("can still be closed without doing anything", async () => {
    const onNewChat = vi.fn();
    const { user, onCompact } = setup({ unavailable: WHY, onNewChat });
    openIt();
    await user.click(button("Cancel"));
    expect(dialog()).toBeNull();
    expect(onNewChat).not.toHaveBeenCalled();
    expect(onCompact).not.toHaveBeenCalled();
  });
});

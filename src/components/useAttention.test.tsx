import { StrictMode } from "react";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The test setup loads lib/confirm.ts, which loads the attention helper with the real platform and window. Start from
// a clean module registry, so every module here uses the stand-ins below.
vi.hoisted(() => vi.resetModules());

// A desktop window behind another one: the system's request is what the person would see.
const win = vi.hoisted(() => ({
  focused: false,
  /** The taskbar button is flashing now. */
  flashing: false,
  isFocused: vi.fn(async (): Promise<boolean> => false),
  requestUserAttention: vi.fn(async (_kind: unknown): Promise<void> => undefined),
  onFocusChanged: vi.fn(async () => () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => win,
  UserAttentionType: { Critical: 1, Informational: 2 },
}));
vi.mock("../platform", () => ({ platform: { name: "tauri" } }));

import { __resetAttentionForTests } from "../lib/attention";
import ConfirmDialog from "./ConfirmDialog";
import { Overlay } from "./ui";
import { useAskForAttention, WaitingOnPerson } from "./useAttention";

/** The requests the system was asked for (not the ones taken back). */
const asked = () => win.requestUserAttention.mock.calls.filter(([kind]) => kind !== null);

/** Lets the helper's look at the window, and its request, finish. */
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function Waits({ waiting }: { waiting: boolean }) {
  useAskForAttention(waiting);
  return null;
}

beforeEach(() => {
  win.focused = false;
  win.flashing = false;
  win.isFocused.mockImplementation(async () => win.focused);
  // Like the shell: a window in front is not made to flash, and taking a request back stops the flash.
  win.requestUserAttention.mockImplementation(async (kind) => {
    if (!win.focused) win.flashing = kind !== null;
  });
  vi.spyOn(document, "hasFocus").mockImplementation(() => win.focused);
});

afterEach(() => {
  __resetAttentionForTests();
  vi.clearAllMocks();
});

describe("a dialog or a screen that waits on the person", () => {
  it("asks nothing until it waits, then once, however often it draws", async () => {
    const view = render(<Waits waiting={false} />);
    await settle();
    expect(asked()).toHaveLength(0);
    view.rerender(<Waits waiting />);
    await settle();
    view.rerender(<Waits waiting />);
    await settle();
    expect(asked()).toHaveLength(1);
  });

  it("asks once in the development build too, where React runs every effect twice", async () => {
    render(
      <StrictMode>
        <Waits waiting />
      </StrictMode>,
    );
    await settle();
    expect(asked()).toHaveLength(1);
    expect(win.flashing).toBe(true); // React's second run does not end the wait
  });

  it("takes the call back when the wait is over while the person is away: it stops waiting, or it goes", async () => {
    const view = render(<Waits waiting />);
    await settle();
    expect(win.flashing).toBe(true);
    view.rerender(<Waits waiting={false} />);
    expect(win.flashing).toBe(false);
    view.rerender(<Waits waiting />);
    await settle();
    expect(win.flashing).toBe(true);
    view.unmount();
    expect(win.flashing).toBe(false);
  });

  it("asks nothing while the window is in front", async () => {
    win.focused = true;
    render(<Waits waiting />);
    await settle();
    expect(asked()).toHaveLength(0);
  });

  it("asks for a state of a larger screen while that state is drawn", async () => {
    const view = render(<div />);
    await settle();
    view.rerender(
      <div>
        <WaitingOnPerson />
      </div>,
    );
    await settle();
    expect(asked()).toHaveLength(1);
  });
});

// The two shells the app's dialogs are built from. A dialog that uses neither must call the hook itself, which the
// conformance test checks for every file.
describe("the shared dialogs", () => {
  it("a confirm asks as it opens, not while it is closed", async () => {
    const props = {
      title: "Delete this chat?",
      confirmLabel: "Delete",
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    };
    const view = render(
      <ConfirmDialog {...props} open={false}>
        Gone for good.
      </ConfirmDialog>,
    );
    await settle();
    expect(asked()).toHaveLength(0);
    view.rerender(
      <ConfirmDialog {...props} open>
        Gone for good.
      </ConfirmDialog>,
    );
    await settle();
    expect(asked()).toHaveLength(1);
    // Closed with nobody at the window (the question went away by itself): the call goes with it.
    view.rerender(
      <ConfirmDialog {...props} open={false}>
        Gone for good.
      </ConfirmDialog>,
    );
    expect(win.flashing).toBe(false);
  });

  it("the overlay every other dialog sits in asks as it opens", async () => {
    render(
      <Overlay title="Open Project" onClose={() => undefined}>
        <p>projects</p>
      </Overlay>,
    );
    await settle();
    expect(asked()).toHaveLength(1);
  });

  it("a dialog draws and answers as ever when the system refuses the request", async () => {
    win.requestUserAttention.mockRejectedValue(new Error("not supported"));
    const onConfirm = vi.fn();
    const view = render(
      <ConfirmDialog
        title="Go back?"
        confirmLabel="Go back anyway"
        onConfirm={onConfirm}
        onCancel={vi.fn()}
        open
      >
        Changes will be lost.
      </ConfirmDialog>,
    );
    await settle();
    expect(asked()).toHaveLength(1);
    await act(async () => view.getByRole("button", { name: "Go back anyway" }).click());
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

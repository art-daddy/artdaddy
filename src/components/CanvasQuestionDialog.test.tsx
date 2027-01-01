import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const attention = vi.hoisted(() => ({ askForAttention: vi.fn(async () => undefined) }));
vi.mock("../lib/attention", () => attention);

import { useAuth } from "../store/auth";
import { confirmCanvasChange } from "../store/canvasQuestionHost";
import { useCanvasSetting } from "../store/canvasSetting";
import { useCloseCoordinator } from "../store/closeCoordinator";
import { useExportQuestions } from "../store/exportQuestionHost";
import CanvasQuestionDialog from "./CanvasQuestionDialog";

const WORDS =
  "Your project is 1080x1920 at 30 fps. This clip is 1920x1080 at 24 fps.\n\nChange the project to match the clip?";
const CHANGE = "Change to Match";
const KEEP = "Keep Current";

const dialog = () => screen.queryByRole("dialog");
const button = (name: string) => screen.getByRole("button", { name });
const tick = () => screen.getByRole("checkbox", { name: "Don't ask again" });
const choice = () => useCanvasSetting.getState().setting.choice;

/** The editor with the box in it: a button the person was on, and the shortcuts that listen on the window and the document. */
function editor() {
  const shortcut = vi.fn();
  window.addEventListener("keydown", shortcut);
  document.addEventListener("keydown", shortcut);
  cleanups.push(() => {
    window.removeEventListener("keydown", shortcut);
    document.removeEventListener("keydown", shortcut);
  });
  const pressed = vi.fn();
  const view = render(
    <div onKeyDown={shortcut}>
      <button onClick={pressed}>Timeline</button>
      <CanvasQuestionDialog />
    </div>,
  );
  const timeline = button("Timeline");
  timeline.focus();
  return { user: userEvent.setup(), shortcut, pressed, timeline, view };
}
const cleanups: Array<() => void> = [];

/** Ask, and hear the answer: null until there is one, "nobody" when it ends without. */
function ask(about?: { subject: "pictures" }, closed?: AbortSignal) {
  const heard = { answer: null as boolean | "nobody" | null };
  act(() => {
    void confirmCanvasChange(WORDS, about, closed).then(
      (change) => (heard.answer = change),
      () => (heard.answer = "nobody"),
    );
  });
  return heard;
}

beforeEach(() => {
  attention.askForAttention.mockClear();
  useCanvasSetting.setState({ setting: { choice: "ask", since: 0 } });
});
afterEach(() => {
  for (const undo of cleanups.splice(0)) undo();
  useCloseCoordinator.setState({ pending: null });
  useExportQuestions.setState({ open: null });
  useAuth.setState({ early: false });
});

describe("the box that asks whether a project changes to match a clip", () => {
  it("is a dialog with the question's title and words, not ticked, and asks for the person's attention", () => {
    editor();
    expect(dialog()).toBeNull();
    expect(attention.askForAttention).not.toHaveBeenCalled();
    ask();
    expect(dialog()).toHaveAccessibleName("Clip and project differ");
    expect(dialog()).toHaveAccessibleDescription(WORDS.replace(/\s+/g, " "));
    expect(dialog()).toHaveAttribute("aria-modal", "true");
    expect(tick()).not.toBeChecked();
    expect(tick()).toHaveAccessibleDescription(
      "Remembers your answer for every project. To change it later, use View > Show Inspector with nothing selected.",
    );
    expect(attention.askForAttention).toHaveBeenCalledTimes(1);
  });

  it("is titled for pictures when it is about pictures", () => {
    editor();
    ask({ subject: "pictures" });
    expect(dialog()).toHaveAccessibleName("Pictures and project differ");
  });

  it.each([
    ["Win32", [CHANGE, KEEP]],
    ["MacIntel", [KEEP, CHANGE]],
  ])(
    "on %s has its buttons in the system's order, the change ready under Enter",
    (platform, order) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      editor();
      ask();
      const names = screen.getAllByRole("button").map((b) => b.textContent);
      expect(names.filter((name) => name !== "Timeline")).toEqual(order);
      expect(button(CHANGE)).toHaveFocus();
    },
  );

  it.each<[string, string, boolean, string]>([
    ["Enter", "{Enter}", true, "ask"],
    ["Space on the button", " ", true, "ask"],
    ["Escape", "{Escape}", false, "ask"],
    ["Tab to Keep Current, Enter", "{Tab}{Enter}", false, "ask"],
    ["tick, then the button", "{Tab}{Tab} {Tab}{Enter}", true, "change"],
    [
      "tick, then Keep Current",
      "{Shift>}{Tab}{/Shift} {Shift>}{Tab}{/Shift}{Enter}",
      false,
      "keep",
    ],
    ["tick, then Escape", "{Tab}{Tab} {Escape}", false, "keep"],
    ["tick and untick", "{Tab}{Tab}  {Tab}{Enter}", true, "ask"],
  ])("answers by keyboard alone: %s", async (_name, keys, change, setting) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const { user, shortcut, pressed, timeline } = editor();
    const heard = ask();
    await user.keyboard(keys);
    expect(heard.answer).toBe(change);
    expect(choice()).toBe(setting);
    expect(dialog()).toBeNull();
    expect(timeline).toHaveFocus();
    expect(shortcut).not.toHaveBeenCalled();
    expect(pressed).not.toHaveBeenCalled();
  });

  it.each<[string, string, boolean, string]>([
    ["Change to Match", CHANGE, true, "change"],
    ["Keep Current", KEEP, false, "keep"],
  ])("answers by mouse, the tick by its words: %s", async (_name, name, change, setting) => {
    const { user } = editor();
    const heard = ask();
    await user.click(screen.getByText("Don't ask again"));
    await user.click(button(name));
    expect(heard.answer).toBe(change);
    expect(choice()).toBe(setting);
  });

  it("lets no key reach the editor while it is up, and every key again after", async () => {
    const { user, shortcut } = editor();
    const heard = ask();
    await user.keyboard(
      "{Delete}{Backspace}{ArrowLeft}{ArrowRight}{Home}sjkl{Control>}z{/Control}{Tab}",
    );
    expect(shortcut).not.toHaveBeenCalled();
    expect(heard.answer).toBeNull();
    await user.keyboard("{Escape}");
    await user.keyboard("{Delete}");
    expect(shortcut).toHaveBeenCalled();
  });

  it.each(["Enter", " ", "Escape"])(
    "does not take a held %s from before it came up as an answer",
    (key) => {
      const { shortcut } = editor();
      const heard = ask();
      // Prevented: the button under it is not pressed by it either.
      expect(fireEvent.keyDown(button(CHANGE), { key, repeat: true })).toBe(false);
      expect(heard.answer).toBeNull();
      expect(dialog()).not.toBeNull();
      expect(shortcut).not.toHaveBeenCalled();
    },
  );

  it("keeps the keyboard in itself: a key typed behind it does nothing there, and Tab comes back in", async () => {
    const { user, pressed, timeline } = editor();
    const heard = ask();
    act(() => timeline.focus());
    await user.keyboard("{Enter} ");
    expect(pressed).not.toHaveBeenCalled();
    expect(heard.answer).toBeNull();
    await user.keyboard("{Tab}");
    expect(dialog()).toContainElement(document.activeElement as HTMLElement);
  });

  it("is not answered by a click beside it, and a click anywhere leaves Enter with the button that had it", async () => {
    const { user } = editor();
    const heard = ask();
    await user.click(dialog()!.parentElement!);
    await user.click(screen.getByText("Clip and project differ"));
    expect(heard.answer).toBeNull();
    expect(button(CHANGE)).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(heard.answer).toBe(true);
  });

  it("leaves the focus where something else has taken it when it goes", async () => {
    editor();
    const closed = new AbortController();
    const heard = ask(undefined, closed.signal);
    const field = document.body.appendChild(document.createElement("input"));
    cleanups.push(() => field.remove());
    act(() => field.focus());
    await act(async () => closed.abort());
    expect(heard.answer).toBe("nobody");
    expect(dialog()).toBeNull();
    expect(field).toHaveFocus();
  });

  it.each<[string, () => void, () => void]>([
    [
      "the sign-in screen",
      () => useAuth.setState({ early: true, status: "locked" }),
      () => useAuth.setState({ early: false }),
    ],
    [
      "the question about leaving",
      () => useCloseCoordinator.setState({ pending: { failedId: "p", target: null } }),
      () => useCloseCoordinator.setState({ pending: null }),
    ],
    [
      "a question about an export",
      () => useExportQuestions.setState({ open: { id: 1, hidden: false } as never }),
      () => useExportQuestions.setState({ open: null }),
    ],
  ])("waits behind %s, unanswered, and comes back after it", async (_name, cover, uncover) => {
    const { user } = editor();
    const heard = ask();
    act(cover);
    expect(dialog()).toBeNull();
    await user.keyboard("{Escape}{Enter}");
    expect(heard.answer).toBeNull();
    act(uncover);
    expect(button(CHANGE)).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(heard.answer).toBe(true);
  });

  it("ends the question without an answer when the editor goes away under it", async () => {
    const { view } = editor();
    const heard = ask();
    view.unmount();
    await act(async () => undefined);
    expect(heard.answer).toBe("nobody");
    expect(choice()).toBe("ask");
  });
});

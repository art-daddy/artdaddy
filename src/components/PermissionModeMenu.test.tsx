// The permission mode under the message box (art-daddy/backlog#229), and through it the small menu the message box's
// pickers share (ChoiceMenu.tsx): the modes are named "Ask" and "Auto" (once "Default permissions" and "Autopilot"),
// each says what it means while it is pointed at or has the keyboard's focus, choosing the mode already in use changes
// nothing, and the values the app stores and sends stay "default" and "autopilot".
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ApprovalMode } from "../api/types";
import PermissionModeMenu from "./PermissionModeMenu";

/** What each mode means, in the words the owner approved (11 Dec 2026). */
const ASK_MEANS = "You're asked before anything that spends credits or deletes.";
const AUTO_MEANS = "Works on its own to finish the job; it doesn't ask you before generating.";

function renderMenu(mode: ApprovalMode = "default") {
  const onChange = vi.fn();
  const view = render(<PermissionModeMenu mode={mode} onChange={onChange} />);
  return {
    onChange,
    rerender: (next: ApprovalMode) =>
      view.rerender(<PermissionModeMenu mode={next} onChange={onChange} />),
  };
}

const modeButton = () => screen.getByRole("button", { name: /^Permissions:/ });
const menu = () => screen.queryByRole("menu", { name: "Permissions" });
const openMenu = () => {
  fireEvent.click(modeButton());
  return menu()!;
};
const choice = (name: "Ask" | "Auto") => screen.getByRole("menuitemradio", { name });
/** The meanings showing now. */
const tips = () => screen.queryAllByRole("tooltip").map((tip) => tip.textContent);

/** Everything on the page a person can read or hear: its text, and the names and hints its elements carry. */
function everythingReadable(): string {
  const attributes = [...document.body.querySelectorAll("*")].flatMap((el) =>
    ["aria-label", "aria-description", "title"].map((name) => el.getAttribute(name) ?? ""),
  );
  return [document.body.textContent ?? "", ...attributes].join("\n");
}

describe("the permission mode", () => {
  it("names the mode in use on its button: Ask for the default mode, Auto for autopilot", () => {
    const { rerender } = renderMenu("default");
    expect(modeButton()).toHaveAccessibleName("Permissions: Ask");
    expect(modeButton().textContent).toBe("Ask");
    rerender("autopilot");
    expect(modeButton()).toHaveAccessibleName("Permissions: Auto");
    expect(modeButton().textContent).toBe("Auto");
  });

  it("lists Ask then Auto, with the mode in use ticked", () => {
    const { rerender } = renderMenu("default");
    const items = within(openMenu()).getAllByRole("menuitemradio");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAccessibleName("Ask");
    expect(items[1]).toHaveAccessibleName("Auto");
    expect(choice("Ask")).toBeChecked();
    expect(choice("Auto")).not.toBeChecked();
    expect(choice("Ask").textContent).toContain("✓");
    expect(choice("Auto").textContent).not.toContain("✓");
    rerender("autopilot");
    expect(choice("Auto")).toBeChecked();
    expect(choice("Ask")).not.toBeChecked();
    expect(choice("Auto").textContent).toContain("✓");
    expect(choice("Ask").textContent).not.toContain("✓");
  });

  it("says what a mode means while the pointer rests on it, and stops when it leaves", () => {
    renderMenu();
    openMenu();
    expect(tips()).toEqual([]);
    fireEvent.mouseEnter(choice("Ask"));
    expect(tips()).toEqual([ASK_MEANS]);
    expect(choice("Ask")).toHaveAccessibleDescription(ASK_MEANS);
    fireEvent.mouseLeave(choice("Ask"));
    expect(tips()).toEqual([]);
    fireEvent.mouseEnter(choice("Auto"));
    expect(tips()).toEqual([AUTO_MEANS]);
    expect(choice("Auto")).toHaveAccessibleDescription(AUTO_MEANS);
    fireEvent.mouseLeave(choice("Auto"));
    expect(tips()).toEqual([]);
  });

  it("says what a mode means to a keyboard user too: while it has the focus, and not after", () => {
    renderMenu();
    openMenu();
    fireEvent.focus(choice("Auto"));
    expect(tips()).toEqual([AUTO_MEANS]);
    expect(choice("Auto")).toHaveAccessibleDescription(AUTO_MEANS);
    fireEvent.blur(choice("Auto"));
    expect(tips()).toEqual([]);
    fireEvent.focus(choice("Ask"));
    expect(tips()).toEqual([ASK_MEANS]);
  });

  it("shows one meaning at a time, the one pointed at last, even when the other mode lets go after", () => {
    renderMenu();
    openMenu();
    fireEvent.focus(choice("Ask"));
    fireEvent.mouseEnter(choice("Auto"));
    expect(tips()).toEqual([AUTO_MEANS]);
    fireEvent.blur(choice("Ask"));
    expect(tips()).toEqual([AUTO_MEANS]);
    fireEvent.mouseLeave(choice("Auto"));
    expect(tips()).toEqual([]);

    // The other way round: the pointer was on Ask, the keyboard moves to Auto, then the pointer leaves Ask.
    fireEvent.mouseEnter(choice("Ask"));
    fireEvent.focus(choice("Auto"));
    expect(tips()).toEqual([AUTO_MEANS]);
    fireEvent.mouseLeave(choice("Ask"));
    expect(tips()).toEqual([AUTO_MEANS]);
  });

  const SWITCHES: [ApprovalMode, "Ask" | "Auto", ApprovalMode][] = [
    ["default", "Auto", "autopilot"],
    ["autopilot", "Ask", "default"],
  ];
  it.each(SWITCHES)(
    "in mode %s, choosing %s hands back %s once and closes the list",
    (mode, name, sent) => {
      const { onChange } = renderMenu(mode);
      openMenu();
      const other = choice(name);
      // The press that starts the click must not close the list before the choice lands.
      fireEvent.mouseDown(other);
      expect(menu()).not.toBeNull();
      fireEvent.click(other);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith(sent);
      expect(menu()).toBeNull();
      expect(modeButton()).toHaveAttribute("aria-expanded", "false");
    },
  );

  it("changes nothing when the mode in use is chosen again, and closes the list", () => {
    const { onChange } = renderMenu("default");
    openMenu();
    fireEvent.click(choice("Ask"));
    expect(onChange).not.toHaveBeenCalled();
    expect(menu()).toBeNull();
  });

  it("opens its list on a press and closes it on another", () => {
    renderMenu();
    expect(menu()).toBeNull();
    expect(modeButton()).toHaveAttribute("aria-expanded", "false");
    openMenu();
    expect(modeButton()).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseDown(modeButton());
    fireEvent.click(modeButton());
    expect(menu()).toBeNull();
    expect(modeButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes on Escape and on a press outside without choosing, and opens again with no meaning left showing", () => {
    const { onChange } = renderMenu();
    openMenu();
    fireEvent.mouseEnter(choice("Ask"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(menu()).toBeNull();
    // The keys go back to the button that opened the list, not to the page.
    expect(modeButton()).toHaveFocus();
    openMenu();
    expect(tips()).toEqual([]);

    fireEvent.focus(choice("Auto"));
    fireEvent.mouseDown(document.body);
    expect(menu()).toBeNull();
    openMenu();
    expect(tips()).toEqual([]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("never calls a mode by its old name, Default permissions or Autopilot, anywhere it can be read", () => {
    const { rerender } = renderMenu("default");
    for (const mode of ["default", "autopilot"] as const) {
      rerender(mode);
      expect(everythingReadable()).not.toMatch(/default permissions|autopilot/i);
      if (!menu()) openMenu();
      for (const name of ["Ask", "Auto"] as const) {
        fireEvent.mouseEnter(choice(name));
        expect(tips()).toHaveLength(1);
        expect(everythingReadable()).not.toMatch(/default permissions|autopilot/i);
        fireEvent.mouseLeave(choice(name));
      }
    }
  });
});

// The native select it replaced was worked from the keyboard; so is the menu (review of #180, finding 4). Real key
// presses, through user-event: what has the focus, what is shown and what is chosen afterwards is what is asserted.
describe("the permission mode from the keyboard", () => {
  it("opens on Enter onto the mode in use, moves with the arrows, Home and End, and chooses with Enter", async () => {
    const user = userEvent.setup();
    const { onChange } = renderMenu("default");
    await user.tab();
    expect(modeButton()).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(menu()).not.toBeNull();
    expect(choice("Ask")).toHaveFocus();
    expect(tips()).toEqual([ASK_MEANS]); // what a mode means follows the keys
    await user.keyboard("{ArrowDown}");
    expect(choice("Auto")).toHaveFocus();
    expect(tips()).toEqual([AUTO_MEANS]);
    await user.keyboard("{ArrowDown}"); // past the last: back to the first
    expect(choice("Ask")).toHaveFocus();
    await user.keyboard("{End}");
    expect(choice("Auto")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(choice("Ask")).toHaveFocus();
    await user.keyboard("{ArrowUp}"); // before the first: the last
    expect(choice("Auto")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("autopilot");
    expect(menu()).toBeNull();
    expect(modeButton()).toHaveFocus();
  });

  it("opens on Space and on an arrow key as well, and chooses with Space", async () => {
    const user = userEvent.setup();
    const { onChange } = renderMenu("autopilot");
    await user.tab();
    await user.keyboard(" ");
    expect(choice("Auto")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(menu()).toBeNull();
    await user.keyboard("{ArrowDown}");
    expect(menu()).not.toBeNull();
    expect(choice("Auto")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(choice("Ask")).toHaveFocus();
    await user.keyboard(" ");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("default");
    expect(menu()).toBeNull();
    expect(modeButton()).toHaveFocus();
  });

  it("closes on Escape without choosing, the keys back on its button", async () => {
    const user = userEvent.setup();
    const { onChange } = renderMenu("default");
    await user.tab();
    await user.keyboard("{Enter}{ArrowDown}{Escape}");
    expect(menu()).toBeNull();
    expect(modeButton()).toHaveFocus();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opens on a pointer press without taking the focus off the button, so no meaning shows by itself", async () => {
    const user = userEvent.setup();
    renderMenu("default");
    await user.click(modeButton());
    expect(menu()).not.toBeNull();
    expect(modeButton()).toHaveFocus();
    expect(tips()).toEqual([]);
  });
});

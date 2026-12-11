// The "Effort · Window" button in the message box and its panel (art-daddy/backlog#229), tested through what a person
// sees and presses: the effort as one row, where a model is never offered an effort it refuses; the context size as
// another, the standard size named from the window the app was given; longer sessions (1M) shown but not yet a choice,
// their cost said in relative terms only; and, once they can be chosen, the choice kept for the one chat it was made
// in, across a restart.
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __resetContextSizes, __setLongSessionsAvailable } from "../store/contextSize";
import EffortWindowPanel from "./EffortWindowPanel";

type PanelProps = ComponentProps<typeof EffortWindowPanel>;

function renderPanel(over: Partial<Omit<PanelProps, "onEffort" | "onLongSessionsPressed">> = {}) {
  const onEffort = vi.fn();
  const onLongSessionsPressed = vi.fn();
  const props = (more: Partial<PanelProps> = {}): PanelProps => ({
    model: "gpt-6-luna",
    effort: "medium",
    onEffort,
    chatId: "chat-a",
    standardWindow: 272_000,
    onLongSessionsPressed,
    ...over,
    ...more,
  });
  const view = render(<EffortWindowPanel {...props()} />);
  return {
    onEffort,
    onLongSessionsPressed,
    rerender: (more: Partial<PanelProps>) => view.rerender(<EffortWindowPanel {...props(more)} />),
    unmount: view.unmount,
  };
}

const button = () => screen.getByRole("button", { name: /^Effort and context size:/ });
const panel = () => screen.queryByRole("dialog", { name: "Effort and context size" });
const openPanel = () => {
  fireEvent.click(button());
  return panel()!;
};
const effortRow = () => screen.getByRole("radiogroup", { name: "Effort" });
const efforts = () => within(effortRow()).getAllByRole("radio");
const sizeRow = () => screen.getByRole("radiogroup", { name: "Context size" });
const standardSize = (name = "272K") => within(sizeRow()).getByRole("radio", { name });
/** Longer sessions: "1M", with its "Higher cost" mark. */
const longSessions = () => within(sizeRow()).getByRole("radio", { name: /^1M/ });
const QUOTA_LINE = "Longer sessions, available when our quota allows.";

/** The app starting again: it reads what it kept, in a build whose longer sessions are on or off. */
function restart(longAvailable: boolean): void {
  __resetContextSizes();
  __setLongSessionsAvailable(longAvailable);
}

beforeEach(() => {
  localStorage.clear();
  __resetContextSizes();
});

describe("the Effort · Window button", () => {
  const EFFORT_NAMES: [string, string][] = [
    ["none", "None"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra high"],
  ];
  it.each(EFFORT_NAMES)("names the effort %s as %s, beside the context size", (effort, name) => {
    renderPanel({ effort });
    expect(button()).toHaveAccessibleName(`Effort and context size: ${name} · 272K`);
    expect(button().textContent).toBe(`${name} · 272K`);
  });

  it("names the standard size from the window it is given, not a fixed 272K", () => {
    renderPanel({ standardWindow: 128_000 });
    expect(button().textContent).toBe("Medium · 128K");
    const shown = openPanel();
    expect(standardSize("128K")).toBeChecked();
    expect(
      within(shown).getByText("Higher cost: about 2x per step above 128K"),
    ).toBeInTheDocument();
    expect(shown.textContent).not.toContain("272K");
  });

  it("opens its panel on a press and closes it on another", () => {
    renderPanel();
    expect(panel()).toBeNull();
    expect(button()).toHaveAttribute("aria-expanded", "false");
    openPanel();
    expect(button()).toHaveAttribute("aria-expanded", "true");
    fireEvent.mouseDown(button());
    fireEvent.click(button());
    expect(panel()).toBeNull();
    expect(button()).toHaveAttribute("aria-expanded", "false");
  });

  it("closes its panel on Escape and on a press outside, not on a press inside, and Escape gives the keys back to its button", () => {
    renderPanel();
    openPanel();
    fireEvent.mouseDown(efforts()[0]);
    expect(panel()).not.toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(button()).toHaveFocus();
    openPanel();
    fireEvent.mouseDown(document.body);
    expect(panel()).toBeNull();
  });
});

describe("the effort row", () => {
  it("is titled with the model and offers Luna every effort, None to Extra high, the one in use checked", () => {
    renderPanel({ model: "gpt-6-luna", effort: "high" });
    const shown = openPanel();
    expect(within(shown).getByText("GPT-6 Luna")).toBeInTheDocument();
    expect(efforts().map((e) => e.textContent)).toEqual([
      "None",
      "Low",
      "Medium",
      "High",
      "Extra high",
    ]);
    expect(
      efforts()
        .filter((e) => e.getAttribute("aria-checked") === "true")
        .map((e) => e.textContent),
    ).toEqual(["High"]);
  });

  it("never offers Sol None, an effort it refuses", () => {
    renderPanel({ model: "gpt-6.1-sol", effort: "low" });
    const shown = openPanel();
    expect(within(shown).getByText("GPT-6.1 Sol")).toBeInTheDocument();
    expect(efforts().map((e) => e.textContent)).toEqual(["Low", "Medium", "High", "Extra high"]);
  });

  it("hands back another effort once when it is chosen, and nothing for the one in use", () => {
    const { onEffort } = renderPanel({ effort: "medium" });
    openPanel();
    fireEvent.click(within(effortRow()).getByRole("radio", { name: "Extra high" }));
    expect(onEffort).toHaveBeenCalledTimes(1);
    expect(onEffort).toHaveBeenCalledWith("xhigh");
    fireEvent.click(within(effortRow()).getByRole("radio", { name: "Medium" }));
    expect(onEffort).toHaveBeenCalledTimes(1);
  });
});

describe("the context size row", () => {
  it("shows longer sessions as not available yet: 1M marked higher cost, the standard size checked, and why", () => {
    renderPanel();
    const shown = openPanel();
    expect(standardSize()).toBeChecked();
    expect(longSessions()).not.toBeChecked();
    expect(longSessions()).toHaveAttribute("aria-disabled", "true");
    expect(within(longSessions()).getByText("Higher cost")).toBeInTheDocument();
    expect(
      within(shown).getByText("Higher cost: about 2x per step above 272K"),
    ).toBeInTheDocument();
    expect(within(shown).getByText(QUOTA_LINE)).toBeInTheDocument();
  });

  it("says what longer sessions cost in relative terms only, never as money or a price per token", () => {
    renderPanel();
    const shown = openPanel();
    const price = /[$€£₹¢]|\bUSD\b|\bcents?\b|\bper\s+(?:\w+\s+)?tokens?\b/i;
    expect(shown.textContent).toContain("about 2x per step");
    expect(shown.textContent).not.toMatch(price);
    act(() => __setLongSessionsAvailable(true));
    expect(shown.textContent).not.toMatch(price);
  });

  it("tells a press on 1M while it cannot be chosen, and changes nothing: the button still reads 272K, nothing kept", () => {
    const { onLongSessionsPressed } = renderPanel();
    openPanel();
    fireEvent.click(longSessions());
    expect(onLongSessionsPressed).toHaveBeenCalledTimes(1);
    expect(button().textContent).toBe("Medium · 272K");
    expect(standardSize()).toBeChecked();
    expect(longSessions()).not.toBeChecked();
    // Nothing was kept for the chat: even once longer sessions can be chosen, it reads the standard size.
    act(() => __setLongSessionsAvailable(true));
    expect(button().textContent).toBe("Medium · 272K");
  });

  it("chooses 1M for the chat once longer sessions can be chosen, and says so on the button", () => {
    __setLongSessionsAvailable(true);
    const { onLongSessionsPressed } = renderPanel();
    const shown = openPanel();
    expect(longSessions()).not.toHaveAttribute("aria-disabled", "true");
    expect(within(shown).queryByText(QUOTA_LINE)).toBeNull();
    fireEvent.click(longSessions());
    expect(button()).toHaveAccessibleName("Effort and context size: Medium · 1M");
    expect(button().textContent).toBe("Medium · 1M");
    expect(longSessions()).toBeChecked();
    expect(standardSize()).not.toBeChecked();
    // Chosen, so not a press on something that could not be chosen.
    expect(onLongSessionsPressed).not.toHaveBeenCalled();
  });

  it("keeps 1M for the chat it was chosen in only, and still after the app starts again", () => {
    __setLongSessionsAvailable(true);
    const { rerender, unmount } = renderPanel({ chatId: "chat-a" });
    openPanel();
    fireEvent.click(longSessions());
    rerender({ chatId: "chat-b" });
    expect(button().textContent).toBe("Medium · 272K");
    expect(standardSize()).toBeChecked();
    rerender({ chatId: "chat-a" });
    expect(button().textContent).toBe("Medium · 1M");
    unmount();

    restart(true);
    renderPanel({ chatId: "chat-a" });
    expect(button().textContent).toBe("Medium · 1M");
  });

  it("puts the chat back at the standard size when 272K is chosen again, also after the app starts again", () => {
    __setLongSessionsAvailable(true);
    const { unmount } = renderPanel();
    openPanel();
    fireEvent.click(longSessions());
    fireEvent.click(standardSize());
    expect(button().textContent).toBe("Medium · 272K");
    expect(standardSize()).toBeChecked();
    unmount();

    restart(true);
    renderPanel();
    expect(button().textContent).toBe("Medium · 272K");
  });

  it("reads 272K for a chat at 1M while longer sessions are turned off, and 1M again once they are back", () => {
    __setLongSessionsAvailable(true);
    renderPanel();
    openPanel();
    fireEvent.click(longSessions());
    act(() => __setLongSessionsAvailable(false));
    expect(button().textContent).toBe("Medium · 272K");
    expect(standardSize()).toBeChecked();
    expect(longSessions()).toHaveAttribute("aria-disabled", "true");
    act(() => __setLongSessionsAvailable(true));
    expect(button().textContent).toBe("Medium · 1M");
  });
});

// The Export window's Quality | Fast toggle (the owner's pick for art-daddy/backlog#609, variant (ii)), driven the way a person drives it (the pointer, Tab, the arrow keys) and read the way a screen
// reader reads it (role and accessible name). The expected words are written out here, never read from the words file. No store and no dialog: the toggle only reports a pick.
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { Choice } from "../timeline/exportChoiceView";
import ChoiceRow from "./ChoiceRow";

/** The toggle between two buttons (the rest of a window's tab order), with a recording onPick. */
function mount(start: Choice = "quality") {
  const onPick = vi.fn<(choice: Choice) => void>();
  let now: Choice = start;
  const draw = () => (
    <>
      <button type="button">before</button>
      <ChoiceRow choice={now} onPick={onPick} />
      <button type="button">after</button>
    </>
  );
  const view = render(draw());
  return {
    onPick,
    user: userEvent.setup(),
    update(next: Choice) {
      now = next;
      view.rerender(draw());
    },
  };
}

/** The toggle as the view uses it: a pick changes the choice, which the checked segment then follows. */
function Live({ start, spy }: { start: Choice; spy: (choice: Choice) => void }) {
  const [choice, setChoice] = useState<Choice>(start);
  return (
    <>
      <button type="button">before</button>
      <ChoiceRow
        choice={choice}
        onPick={(picked) => {
          spy(picked);
          setChoice(picked);
        }}
      />
      <button type="button">after</button>
    </>
  );
}

const radio = (name: string) => screen.getByRole("radio", { name });
const button = (name: string) => screen.getByRole("button", { name });

describe("ChoiceRow, the two-part toggle", () => {
  it("is one radiogroup named export choice holding exactly the two words Quality and Fast, with no figure, tooltip or description", () => {
    mount();
    const group = screen.getByRole("radiogroup", { name: "export choice" });
    expect(group).toBe(screen.getByTestId("export-choice"));
    expect(within(group).getAllByRole("radio")).toHaveLength(2);
    expect(group.textContent).toBe("QualityFast");
    expect(radio("Quality")).toHaveAttribute("name", "export-choice");
    expect(radio("Fast")).toHaveAttribute("name", "export-choice");
    expect(radio("Fast")).toHaveAccessibleDescription("");
    expect(screen.queryByRole("tooltip", { hidden: true })).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/faster|\dx\b/i);
  });

  it("checks the segment the choice prop names, and only that one, and follows the prop", () => {
    const { update } = mount("quality");
    expect(radio("Quality")).toBeChecked();
    expect(radio("Fast")).not.toBeChecked();
    update("fast");
    expect(radio("Quality")).not.toBeChecked();
    expect(radio("Fast")).toBeChecked();
    update("quality");
    expect(radio("Quality")).toBeChecked();
    expect(radio("Fast")).not.toBeChecked();
  });
});

describe("ChoiceRow picks", () => {
  it("reports a click on the Fast segment as fast, and never as quality", async () => {
    const { user, onPick } = mount("quality");
    await user.click(screen.getByText("Fast"));
    expect(onPick).toHaveBeenLastCalledWith("fast");
    expect(onPick).not.toHaveBeenCalledWith("quality");
    onPick.mockClear();
    await user.click(screen.getByText("Quality"));
    expect(onPick).toHaveBeenLastCalledWith("quality");
  });

  it.each(["quality", "fast"] as const)(
    "still reports a click on the segment that is already checked (%s), so a re-pick can reset the view",
    async (choice) => {
      const { user, onPick } = mount(choice);
      await user.click(radio(choice === "quality" ? "Quality" : "Fast"));
      expect(onPick).toHaveBeenCalledWith(choice);
    },
  );

  it("moves the pick with the arrow keys, and the checked segment follows the pick", async () => {
    const spy = vi.fn<(choice: Choice) => void>();
    render(<Live start="quality" spy={spy} />);
    const user = userEvent.setup();
    await user.tab();
    await user.tab();
    expect(radio("Quality")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(spy).toHaveBeenLastCalledWith("fast");
    expect(radio("Fast")).toBeChecked();
    expect(radio("Fast")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(spy).toHaveBeenLastCalledWith("quality");
    expect(radio("Quality")).toBeChecked();
    expect(radio("Quality")).toHaveFocus();
  });

  it.each([
    { choice: "quality", name: "Quality" },
    { choice: "fast", name: "Fast" },
  ] as const)(
    "is one tab stop, on the checked segment ($choice), in both directions",
    async ({ choice, name }) => {
      const { user } = mount(choice);
      await user.tab();
      expect(button("before")).toHaveFocus();
      await user.tab();
      expect(radio(name)).toHaveFocus();
      await user.tab();
      expect(button("after")).toHaveFocus();
      await user.tab({ shift: true });
      expect(radio(name)).toHaveFocus();
    },
  );
});

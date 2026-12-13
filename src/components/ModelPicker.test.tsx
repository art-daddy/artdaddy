// The model picker in the message box (art-daddy/backlog#229): it names the model in use on its button, lists every
// model the app offers by its name (never its id), GPT-6 Luna first with the one in use ticked, and hands back the id
// of the model chosen; choosing the one in use changes nothing.
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { PICKER_MODELS } from "../store/chatControls";
import ModelPicker from "./ModelPicker";

function renderPicker(model: string) {
  const onChange = vi.fn();
  render(<ModelPicker model={model} onChange={onChange} />);
  return { onChange };
}

const modelButton = () => screen.getByRole("button", { name: /^Model:/ });
const list = () => screen.queryByRole("menu", { name: "Model" });
const openList = () => {
  fireEvent.click(modelButton());
  return list()!;
};
const models = () => within(list()!).getAllByRole("menuitemradio");
const listed = (name: string) => within(list()!).getByRole("menuitemradio", { name });

describe("the model picker", () => {
  const NAMED: [string, string][] = [
    ["gpt-6-luna", "GPT-6 Luna"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ];
  it.each(NAMED)("names %s on its button as %s", (id, name) => {
    renderPicker(id);
    expect(modelButton()).toHaveAccessibleName(`Model: ${name}`);
    expect(modelButton().textContent).toBe(name);
  });

  it("lists GPT-6 Luna then GPT-6.1 Sol, every model it offers by its name and never by its id", () => {
    renderPicker("gpt-6-luna");
    openList();
    const items = models();
    expect(items).toHaveLength(PICKER_MODELS.length);
    expect(items[0]).toHaveAccessibleName("GPT-6 Luna");
    expect(items[1]).toHaveAccessibleName("GPT-6.1 Sol");
    // A model added to the picker without a name would be listed as its id.
    PICKER_MODELS.forEach((id, i) => expect(items[i]).not.toHaveAccessibleName(id));
  });

  it("ticks the model in use, and only it", () => {
    renderPicker("gpt-6.1-sol");
    openList();
    expect(listed("GPT-6.1 Sol")).toBeChecked();
    expect(listed("GPT-6 Luna")).not.toBeChecked();
    expect(listed("GPT-6.1 Sol").textContent).toContain("✓");
    expect(listed("GPT-6 Luna").textContent).not.toContain("✓");
  });

  it("hands back the id of another model once when it is chosen, and closes the list", () => {
    const { onChange } = renderPicker("gpt-6-luna");
    openList();
    fireEvent.mouseDown(listed("GPT-6.1 Sol"));
    fireEvent.click(listed("GPT-6.1 Sol"));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("gpt-6.1-sol");
    expect(list()).toBeNull();
  });

  it("changes nothing when the model in use is chosen again, and closes the list", () => {
    const { onChange } = renderPicker("gpt-6-luna");
    openList();
    fireEvent.click(listed("GPT-6 Luna"));
    expect(onChange).not.toHaveBeenCalled();
    expect(list()).toBeNull();
  });

  it("still names a model it does not offer, and ticks nothing in the list for it", () => {
    renderPicker("gpt-5.2-chat");
    expect(modelButton()).toHaveAccessibleName("Model: gpt-5.2-chat");
    openList();
    for (const item of models()) expect(item).not.toBeChecked();
  });

  it("shows no empty hint beside a model, as models carry none", () => {
    renderPicker("gpt-6-luna");
    openList();
    fireEvent.mouseEnter(listed("GPT-6.1 Sol"));
    fireEvent.focus(listed("GPT-6.1 Sol"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(listed("GPT-6.1 Sol")).not.toHaveAttribute("aria-describedby");
  });
});

describe("the model picker from the keyboard", () => {
  it("opens on Enter onto the model in use, and the arrows and Enter choose another", async () => {
    const user = userEvent.setup();
    const { onChange } = renderPicker("gpt-6-luna");
    await user.tab();
    await user.keyboard("{Enter}");
    expect(listed("GPT-6 Luna")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(listed("GPT-6.1 Sol")).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("gpt-6.1-sol");
    expect(list()).toBeNull();
    expect(modelButton()).toHaveFocus();
  });

  it("starts on the first model when the one in use is not offered", async () => {
    const user = userEvent.setup();
    renderPicker("gpt-5.2-chat");
    await user.tab();
    await user.keyboard("{ArrowDown}");
    expect(listed("GPT-6 Luna")).toHaveFocus();
  });
});

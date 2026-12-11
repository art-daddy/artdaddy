import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TooLongActions, TooLongNotice } from "./TooLongCard";

// The turn's error part as the server sends it for a message that cannot fit.
const refusal = (fields: Record<string, unknown> = {}) => ({
  kind: "error",
  error: "Your message is too long for this model.",
  error_code: "context_too_long",
  input_tokens: 291_000,
  window: 272_000,
  ...fields,
});

// Either apostrophe passes: the design writes "wasn’t", the shared sentence "wasn't".
const WITHOUT_SIZES = /Your message and the chat are too long for this model\. It wasn.t sent\./;

describe("TooLongNotice: a message that was not sent", () => {
  it("says so, with the sizes from the refusal and the model's name", () => {
    render(<TooLongNotice part={refusal()} model="gpt-6-luna" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("⚠ Too long for this chat");
    expect(alert).toHaveTextContent(
      /Your message and the chat come to 291K tokens; GPT-6 Luna holds 272K\. It wasn.t sent\./,
    );
  });

  it.each([
    { label: "gives no size", fields: { input_tokens: undefined } },
    { label: "gives the size as text", fields: { input_tokens: "291000" } },
    { label: "gives no window", fields: { window: undefined } },
    { label: "gives a window that is not a number", fields: { window: Number.NaN } },
  ])("says it without numbers when the refusal $label", ({ fields }) => {
    render(<TooLongNotice part={refusal(fields)} model="gpt-6-luna" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(WITHOUT_SIZES);
    expect(alert.textContent).not.toMatch(/\d/);
  });

  it("says it without numbers when the model is not named, rather than leave the sentence without one", () => {
    render(<TooLongNotice part={refusal()} model="" />);
    expect(screen.getByRole("alert")).toHaveTextContent(WITHOUT_SIZES);
  });
});

describe("TooLongActions: what the person can do instead", () => {
  function setup(over: Partial<Parameters<typeof TooLongActions>[0]> = {}) {
    const onCompactAndRetry = vi.fn();
    const onNewChat = vi.fn();
    render(
      <TooLongActions
        canCompact
        busy={false}
        onCompactAndRetry={onCompactAndRetry}
        onNewChat={onNewChat}
        {...over}
      />,
    );
    return { onCompactAndRetry, onNewChat };
  }

  it("runs each action from its own button, passing nothing on", () => {
    const { onCompactAndRetry, onNewChat } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Compact and retry" }));
    expect(onCompactAndRetry).toHaveBeenCalledTimes(1);
    expect(onCompactAndRetry).toHaveBeenCalledWith();
    expect(onNewChat).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Start a new chat" }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onNewChat).toHaveBeenCalledWith();
    expect(onCompactAndRetry).toHaveBeenCalledTimes(1);
  });

  it("offers only a new chat when the chat cannot be compacted", () => {
    setup({ canCompact: false });
    expect(screen.queryByRole("button", { name: "Compact and retry" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start a new chat" })).toBeEnabled();
  });

  it("holds both while the chat is busy", () => {
    const { onCompactAndRetry, onNewChat } = setup({ busy: true });
    for (const name of ["Compact and retry", "Start a new chat"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(onCompactAndRetry).not.toHaveBeenCalled();
    expect(onNewChat).not.toHaveBeenCalled();
  });
});

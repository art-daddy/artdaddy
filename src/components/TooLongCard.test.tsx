import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { TooLongActions, TooLongNotice } from "./TooLongCard";

// The turn's error part as the server sends it for a message that cannot fit. Its figure is the server's own estimate.
const refusal = (fields: Record<string, unknown> = {}) => ({
  kind: "error",
  error: "Your message is too long for this model.",
  error_code: "context_too_long",
  input_tokens: 291_000,
  window: 272_000,
  ...fields,
});

/** The app's own refusal (agent/compactor.ts tooLongRound): its figure is the app's own measure. */
const appRefusal = (fields: Record<string, unknown> = {}) => refusal({ by_app: true, ...fields });

// Either apostrophe passes: the design writes "wasn’t", the shared sentence "wasn't".
const WITHOUT_SIZES = /Your message and the chat are too long for this model\. It wasn.t sent\./;
/** A token figure written as the ring writes one (291K, 1.2M), or the word tokens. */
const TOKEN_FIGURE = /tokens|\d+(\.\d+)?[KM]\b/;
/** Words that say, or let the person read, that nothing went out or nothing was charged. */
const NOT_SENT = /wasn.t sent|was not sent|not sent|nothing was charged|no credits/i;

describe("TooLongNotice: a message that was not sent", () => {
  it("gives the app's own measure, said as an estimate, with the model's name", () => {
    render(<TooLongNotice part={appRefusal()} model="gpt-6-luna" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("⚠ Too long for this chat");
    expect(alert).toHaveTextContent(
      /Your message and the chat come to about 291K tokens; GPT-6 Luna holds 272K\. It wasn.t sent\./,
    );
  });

  // The server refused a request the app had measured as fitting, so its count and the app's disagree: beside the ring,
  // which shows the app's measure, any figure from it would contradict what the person sees (round 2's estimate ran
  // about 1.25x the real count for a typical chat). So the card says it without one.
  it("gives no figure from the server's refusal, only the model's name", () => {
    render(<TooLongNotice part={refusal()} model="gpt-6-luna" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      /Your message and the chat are too long for GPT-6 Luna\. It wasn.t sent\./,
    );
    expect(alert.textContent).not.toMatch(TOKEN_FIGURE);
  });

  it.each([
    { label: "gives no size", fields: { input_tokens: undefined } },
    { label: "gives the size as text", fields: { input_tokens: "291000" } },
    { label: "gives no window", fields: { window: undefined } },
    { label: "gives a window that is not a number", fields: { window: Number.NaN } },
  ])("says it without numbers when the app's refusal $label", ({ fields }) => {
    render(<TooLongNotice part={appRefusal(fields)} model="gpt-6-luna" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/too long for GPT-6 Luna\. It wasn.t sent\./);
    expect(alert.textContent).not.toMatch(TOKEN_FIGURE);
  });

  it("says it without numbers when the model is not named, rather than leave the sentence without one", () => {
    render(<TooLongNotice part={appRefusal()} model="" />);
    expect(screen.getByRole("alert")).toHaveTextContent(WITHOUT_SIZES);
  });
});

// A refusal that came after a model call of the round ran (its reply cut at the reply reserve, the rest over the window):
// that call was charged. The card says what happened and what it cost, and never that the message was not sent or that
// nothing was charged.
describe("TooLongNotice: an answer that stopped part-way", () => {
  it("says it stopped part-way and what the answer cost", () => {
    render(<TooLongNotice part={refusal({ ran: true, credits: 2.35 })} model="gpt-6-luna" />);
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/GPT-6 Luna/);
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/This answer used 2\.35 credits\./);
    expect(text).not.toMatch(NOT_SENT);
    expect(text).not.toMatch(TOKEN_FIGURE);
  });

  it.each([
    [1, /used 1 credit\./],
    [38.62, /used 38\.6 credits\./],
    [0.004, /used less than 0\.01 credits\./],
  ])("writes %s credits as the ring's popover does, never as nothing", (credits, words) => {
    render(<TooLongNotice part={refusal({ ran: true, credits })} model="gpt-6-luna" />);
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toMatch(words);
    expect(text).not.toMatch(/used 0 credits/);
  });

  it.each([
    { label: "is not known", fields: { ran: true } },
    { label: "does not read", fields: { ran: true, credits: "2.35" } },
    { label: "is below nothing", fields: { ran: true, credits: -1 } },
  ])("says the cost is not known when it $label", ({ fields }) => {
    render(<TooLongNotice part={refusal(fields)} model="gpt-6-luna" />);
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/stopped part-way/);
    expect(text).toMatch(/not known/);
    expect(text).not.toMatch(NOT_SENT);
    expect(text).not.toMatch(/\d credits?/);
  });

  it("names no model it was not given", () => {
    render(<TooLongNotice part={refusal({ ran: true, credits: 2 })} model="" />);
    const text = screen.getByRole("alert").textContent ?? "";
    expect(text).toMatch(/the AI model/);
    expect(text).not.toMatch(NOT_SENT);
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

// The chat's sentences for the person are drawn in the reply's normal white letters, and its thinking stays small and
// grey (backlog#922). Each check reads the style the words are drawn in, with the app's real stylesheet
// (test/renderedStyle.ts), never the classes they carry.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeCompactDialog, openCompactDialog } from "../store/compactDialog";
import { __resetContextSizes } from "../store/contextSize";
import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import ChatHistoryMenu from "./ChatHistoryMenu";
import CompactDialog from "./CompactDialog";
import EffortWindowPanel from "./EffortWindowPanel";
import MessagePart from "./MessagePart";
import PermissionModeMenu from "./PermissionModeMenu";
import SpeechCard from "./SpeechCard";
import { TooLongNotice } from "./TooLongCard";

beforeEach(() => {
  closeCompactDialog();
  __resetContextSizes();
});
afterEach(() => closeCompactDialog());

describe("the chat: a sentence for the person is drawn like the reply", () => {
  it("the reply itself is the measure: normal white, and the thinking beside it small and grey", async () => {
    render(
      <>
        <MessagePart part={{ kind: "text", text: "I cut the intro to 4 seconds." }} />
        <MessagePart
          part={{ kind: "reasoning", text: "The intro runs long; trim it first.", partial: true }}
        />
      </>,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText("I cut the intro to 4 seconds."));
    expectSmallGrey(screen.getByText("The intro runs long; trim it first."));
  });

  it("the speech card's lines and its notes", async () => {
    render(
      <SpeechCard
        view={{
          lines: ["Downloading the speech model (one time): 40%, about 3 min left"],
          notes: [{ id: "a", text: "The speech engine failed on 1 file." }],
        }}
        onDismiss={vi.fn()}
      />,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Downloading the speech model/));
    expectNormalWhite(screen.getByText("The speech engine failed on 1 file."));
  });

  it("the card for a message too long for the model", async () => {
    render(
      <TooLongNotice
        part={{
          kind: "error",
          error: "too long",
          error_code: "context_too_long",
          input_tokens: 291_000,
          window: 272_000,
          by_app: true,
        }}
        model="gpt-6-luna"
      />,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByRole("alert"));
  });

  it("the compact dialog's explanation and its price line, and its words when a chat cannot be compacted", async () => {
    const { unmount } = render(
      <CompactDialog onCompact={vi.fn()} creditsEstimate={2} disabled={false} />,
    );
    act(() => openCompactDialog());
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^Older steps become a summary for the editor\./));
    expectNormalWhite(screen.getByText(/You can undo it until your next message\.$/));
    unmount();
    closeCompactDialog();

    render(
      <CompactDialog
        onCompact={vi.fn()}
        creditsEstimate={2}
        disabled={false}
        unavailable="This chat's server cannot compact it. Start a new chat to carry on."
        onNewChat={vi.fn()}
      />,
    );
    act(() => openCompactDialog());
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^This chat's server cannot compact it\./));
  });

  it("the chat history's empty line and its failure", async () => {
    const menu = (listChats: () => Promise<never[]>) => (
      <ChatHistoryMenu
        currentTitle="Cut the intro"
        busy={false}
        listChats={listChats}
        openChat={async () => true}
        deleteChat={async () => true}
      />
    );
    const { unmount } = render(menu(async () => []));
    fireEvent.click(screen.getByRole("button", { name: "Chat history" }));
    const empty = await screen.findByText("No earlier chats yet");
    await applyAppStyles();
    expectNormalWhite(empty);
    unmount();

    render(menu(() => Promise.reject(new Error("unreadable"))));
    fireEvent.click(screen.getByRole("button", { name: "Chat history" }));
    const failure = await screen.findByRole("alert");
    expect(failure).toHaveTextContent("Couldn't read your earlier chats.");
    await applyAppStyles();
    expectNormalWhite(failure);
  });

  it("what a permission mode means, shown beside it", async () => {
    render(<PermissionModeMenu mode="default" onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Permissions:/ }));
    fireEvent.mouseEnter(screen.getByRole("menuitemradio", { name: "Auto" }));
    const tip = screen.getByRole("tooltip");
    expect(tip).toHaveTextContent(/^Works on its own to finish the job/);
    await applyAppStyles();
    expectNormalWhite(tip);
  });

  it("the notes under the context sizes", async () => {
    render(
      <EffortWindowPanel
        model="gpt-6-luna"
        effort="medium"
        onEffort={vi.fn()}
        chatId="chat-a"
        standardWindow={272_000}
        onLongSessionsPressed={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Effort and context size:/ }));
    await applyAppStyles();
    const notes = [
      screen.getByText(/^Higher cost: about 2x per step above/),
      screen.getByText("Longer sessions, available when our quota allows."),
    ];
    for (const note of notes) expectNormalWhite(note);
  });
});

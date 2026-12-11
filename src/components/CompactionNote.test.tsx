import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { COMPACTION_PART, compactionOf, type CompactionPart } from "../agent/compaction";
import CompactionNote from "./CompactionNote";

const SUMMARY = {
  goal: "A 30-second teaser for the bakery's spring menu, for Shorts.",
  requests_verbatim: ["put the flour shots between her lines", "music light, no vocals"],
  earlier_requests: "",
  done: ["Five lines from take 3 on v1.", "B-roll on v2: clip_81c2f07a, clip_81c5b3e1."],
  decisions: ["Take 3 for every line."],
  todo: ["Captions and the end card."],
  failed: [],
};

// Read through the transcript's own reader, so each fixture is a part the chat would really show.
function compaction(fields: Record<string, unknown> = {}): CompactionPart {
  const part = compactionOf({
    kind: COMPACTION_PART,
    id: "cmp-1",
    method: "summary",
    trigger: "manual",
    cleared: [],
    summary: SUMMARY,
    summary_text: "The summary, as the model reads it.",
    carried: ["make a 30 sec teaser from the bakery interview"],
    carried_dropped: 0,
    before_tokens: 231_000,
    after_tokens: 47_000,
    credits: 2,
    ...fields,
  });
  if (!part) throw new Error("the fixture is not a compaction part the chat would show");
  return part;
}

function setup(part = compaction(), { undoable = true, busy = false } = {}) {
  const onUndo = vi.fn();
  render(<CompactionNote part={part} undoable={undoable} busy={busy} onUndo={onUndo} />);
  return { onUndo };
}

const toggle = () => screen.getByRole("button", { name: /^Conversation compacted/ });
const headings = () => screen.queryAllByRole("heading").map((h) => h.textContent);
const section = (title: string) => screen.getByRole("heading", { name: title }).parentElement!;
function items(title: string): (string | null)[] {
  const list = within(section(title)).getAllByRole("listitem");
  return list.map((li) => li.textContent);
}
const CLEARED =
  "Old tool results were cleared from what the editor re-reads; the latest of each stays.";

describe("CompactionNote: a compaction in the chat", () => {
  it("is one folded line: how far the chat shrank, and what the summary cost", () => {
    setup();
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(toggle().textContent).toBe("▸ Conversation compacted · 231K → about 47K · 2 credits");
    expect(screen.queryByText(SUMMARY.goal)).toBeNull();
    expect(screen.queryByText(/put the flour shots/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("opens to the person's requests word for word, in order, numbered on from the carried ones", () => {
    setup(compaction({ carried_dropped: 2 }));
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(toggle().textContent).toBe("▾ Conversation compacted · 231K → about 47K · 2 credits");
    expect(screen.getByText(SUMMARY.goal)).toBeVisible();

    // One numbered list: a second list would start counting at 1 again.
    const lists = within(section("Your requests, word for word")).getAllByRole("list");
    expect(lists).toHaveLength(1);
    expect(lists[0].tagName).toBe("OL");
    expect(items("Your requests, word for word")).toEqual([
      "“make a 30 sec teaser from the bakery interview”",
      "“put the flour shots between her lines”",
      "“music light, no vocals”",
    ]);
    expect(screen.getByText("(2 older requests are in the whole chat.)")).toBeVisible();

    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(SUMMARY.goal)).toBeNull();
  });

  it("says one older request in the singular, and puts the short account of earlier ones before the list", () => {
    setup(
      compaction({
        carried_dropped: 1,
        summary: { ...SUMMARY, earlier_requests: "asked for a vertical cut in warm colours" },
      }),
    );
    fireEvent.click(toggle());
    expect(screen.getByText("(1 older request is in the whole chat.)")).toBeVisible();
    const earlier = screen.getByText(
      "Earlier requests, in short: asked for a vertical cut in warm colours",
    );
    const list = within(section("Your requests, word for word")).getByRole("list");
    expect(earlier.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows each section only when it holds something, in the order the summary is read", () => {
    setup(
      compaction({
        files_read: [
          { path: "notes/brief.txt", kind: "text", shown: "lines 1-40 of 40" },
          { path: "music/cue-sheet.txt" },
        ],
      }),
    );
    fireEvent.click(toggle());
    expect(headings()).toEqual([
      "Goal",
      "Your requests, word for word",
      "Done so far",
      "Decisions",
      "Still to do",
      "Files read",
    ]);
    expect(items("Done so far")).toEqual(SUMMARY.done);
    expect(items("Still to do")).toEqual(SUMMARY.todo);
    expect(items("Files read")).toEqual([
      "notes/brief.txt (text): lines 1-40 of 40",
      "music/cue-sheet.txt",
    ]);
  });

  it("leaves out empty and blank sections: a summary of only a goal shows only the goal", () => {
    setup(
      compaction({
        carried: [],
        summary: {
          goal: "Just the goal.",
          requests_verbatim: ["  "],
          earlier_requests: " ",
          done: [],
          decisions: [""],
          todo: [],
          failed: [],
        },
      }),
    );
    fireEvent.click(toggle());
    expect(headings()).toEqual(["Goal"]);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/older request/)).toBeNull();
  });

  it("opens a part from a damaged file without failing, showing what still reads", () => {
    setup(
      compaction({
        summary: "not a summary",
        carried: ["make a teaser", 7, "  "],
        carried_dropped: "3",
        files_read: [null, { path: 5 }, { path: "notes/brief.txt", kind: 3 }],
      }),
    );
    fireEvent.click(toggle());
    expect(headings()).toEqual(["Your requests, word for word", "Files read"]);
    expect(items("Your requests, word for word")).toEqual(["“make a teaser”"]);
    expect(screen.queryByText(/older request/)).toBeNull();
    expect(items("Files read")).toEqual(["notes/brief.txt"]);
  });

  it("a clearing says it used no credits and what it did, with no summary to show", () => {
    setup(
      compaction({
        method: "cleared",
        cleared: ["call-1", "call-2"],
        summary: undefined,
        summary_text: undefined,
        carried: undefined,
        credits: undefined,
      }),
    );
    expect(toggle().textContent).toBe(
      "▸ Conversation compacted · 231K → about 47K · no credits used",
    );
    fireEvent.click(toggle());
    expect(screen.getByText(CLEARED)).toBeVisible();
    expect(headings()).toEqual([]);
    expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
  });

  it.each([
    { label: "absent", credits: undefined },
    { label: "not a number", credits: "2" },
    { label: "below zero", credits: -1 },
  ])("says nothing of the cost when it is $label", ({ credits }) => {
    setup(compaction({ credits }));
    expect(toggle().textContent).toBe("▸ Conversation compacted · 231K → about 47K");
  });

  it.each([
    { credits: 1, words: "1 credit" },
    { credits: 0.4, words: "0.4 credits" },
    { credits: 2.46, words: "2.5 credits" },
    { credits: 12.4, words: "12 credits" },
  ])("writes a cost of $credits as $words", ({ credits, words }) => {
    setup(compaction({ credits }));
    expect(toggle().textContent).toBe(`▸ Conversation compacted · 231K → about 47K · ${words}`);
  });

  it("offers Undo while it can be taken back, and Undo asks once, passing nothing on", () => {
    const { onUndo } = setup();
    fireEvent.click(toggle());
    expect(screen.getByText("until your next message")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onUndo).toHaveBeenCalledWith();
  });

  it("has no Undo once it can no longer be taken back", () => {
    setup(compaction(), { undoable: false });
    fireEvent.click(toggle());
    expect(screen.getByText(SUMMARY.goal)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(screen.queryByText("until your next message")).toBeNull();
  });

  it("holds Undo while the chat is busy", () => {
    const { onUndo } = setup(compaction(), { busy: true });
    fireEvent.click(toggle());
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo).toBeDisabled();
    fireEvent.click(undo);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("sets ids apart without splitting or losing them, and shows markup as the words it is", () => {
    const done = [
      "B-roll on v2: clip_81c2f07a, clip_81c5b3e1.",
      "Logo media_97a96bef9baa on the end card.",
      "Kept <b>bold</b> as typed; clip_12345 is too short to be an id.",
    ];
    setup(compaction({ summary: { ...SUMMARY, done } }));
    fireEvent.click(toggle());
    for (const id of ["clip_81c2f07a", "clip_81c5b3e1", "media_97a96bef9baa"]) {
      const element = screen.getByText(id);
      expect(element.closest("li")).not.toBe(element);
      expect(element.closest("li")).not.toBeNull();
    }
    expect(items("Done so far")).toEqual(done);
    expect(screen.queryByText("clip_12345")).toBeNull();
    expect(section("Done so far").querySelector("b")).toBeNull();
  });
});

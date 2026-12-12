# Context window: every screen against the approved mockups (by hand, computer use or screenshots)

What it proves: the screens of the context-window feature read and look like the approved mockups (the owner's
`mockups-final.html` of 11 Dec 2026, frames 1 to 8): the same words, in the same order and place, in the same
colours, nothing extra and nothing missing. The browser lane checks the words and the order
(`e2e/ui/context-window/*.spec.ts`); this script is the look a person gives it. Scenario G6 of
`e2e/ui/context-window/README.md`.

## Build and set-up

- Either the browser lane with screenshots (`npm run e2e:ui -- e2e/ui/context-window`, each spec saves
  `at-rest.png`, `narrow.png` and the failure shots under `test-results/`), or the real app from the real-app lane
  (`e2e/desktop/context-window/run.mjs`), inside the real-app slot. Name the build (the worktree, HEAD, clean or not).
- Open the mockups beside it: the file the QA brief names (`mockups-final.html`), at 100% zoom.

## Steps (each: compare, then write "same" or the difference)

1. **At rest (frame 1).** The message box holds, top row: Attach (paper clip), @, then any file chips; the text
   "Message the editor…"; bottom row: the model ("GPT-6 Luna"), a thin divider, "Medium · 272K", and Send (square,
   brand colour, an up arrow) at the right. Under the box: "Ask ⌄" at the left, the grey dot and "Connect your own
   agent/MCP", the ring with "NN%" at the right. No Undo or Redo arrows.
2. **Effort and window (frame 2).** Clicking "Medium · 272K" opens a panel above it: the model's name in bold;
   "Effort" with None, Low, Medium, High, Extra high; "Context size" with 272K selected and 1M dimmed with an amber
   "Higher cost" tag; the two grey lines "Higher cost: about 2x per step above 272K" and "Longer sessions, available
   when our quota allows."
3. **Ask or Auto (frame 3).** Clicking "Ask" opens a small menu above it: "✓ Ask", "Auto". Hovering each shows its
   sentence in a box to the right: "You're asked before anything that spends credits or deletes." and "Works on its
   own to finish the job; it doesn't ask you before generating."
4. **The ring (frame 4).** Hover the ring: the popover above it at the right: "Context window" in bold and
   "104K / 272K · 38%" at the right; one rounded bar: the used part light grey, then empty, then the hatched end;
   hovering the bar: "Kept for the reply · 32K"; a divider; "Credits used by this chat" and the number; a divider;
   the button "Compact now" and the underlined brand-coloured link "Start a new chat". Nothing else.
5. **Filling up (frame 5).** At 75% the ring and its number are amber; at 90% red.
6. **Compact by hand (frame 6).** The dialog: "Compact the conversation"; "Older steps become a summary for the
   editor. Your chat and project stay as they are."; "Anything it must keep? (optional)" over a two-line field with
   the example "e.g. the brand colours and the caption style"; "About 2 credits. You can undo it until your next
   message."; "Cancel" (quiet) and "Compact" (white) at the bottom right.
7. **In the chat (frame 7).** While it runs: a spinner, the shimmering "Compacting the conversation…" and the time
   (0:06). Then one dim italic line "▸ Conversation compacted · 231K → 47K · 2 credits" above the turn's steps.
   Opened: "▾ …", a thin left border, small dim headings Goal, Your requests word for word (numbered, quoted), Done
   so far (clip ids in a fixed-width font), Decisions, Still to do, Tried and failed; "Undo until your next
   message" with Undo in the brand colour.
8. **Too long (frame 8).** Under the person's message and its 📎 chip: a red-tinted box "⚠ Too long for this chat"
   / "Your message and the chat come to 291K tokens; GPT-6 Luna holds 272K. It wasn't sent."; under it the brand
   button "Compact and retry" and the grey button "Start a new chat". Since art-daddy/artdaddy#184 the card gives a
   figure only when the app measured the chat itself, as "come to about NK tokens"; after the server's refusal it
   reads "Your message and the chat are too long for GPT-6 Luna. It wasn't sent." (no figure), and that card shows
   only when the automatic compaction and one more send could not help. These differ from the mockup on purpose
   (art-daddy/artdaddy#184): judge those words against that pull request, the rest against the frame.

## Clean-up

Close what you opened; the lanes remove their `sweep_` projects. Put each difference in the receipt with a
screenshot path, the frame number and whose branch draws it (composer: frames 1 to 5; compaction: 6 to 8).

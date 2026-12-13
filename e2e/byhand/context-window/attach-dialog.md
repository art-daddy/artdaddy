# Context window: attach a document through the real Attach dialog (by hand, computer use)

What it proves: the composer's Attach button opens the system's own file dialog, takes a document (not only
pictures, video and sound), and the chosen file reaches the message as the browser lane says (small: its words
inlined; large: its path and size), without being imported into the project. The browser lane answers the dialog
itself (`e2e/ui/context-window/attach.spec.ts`); only a person (or computer use) meets the real dialog. Scenario
F23 of `e2e/ui/context-window/README.md`.

## Build and set-up

- The real app from the worktree under test, built and started by the real-app lane with its own identity, inside
  the real-app slot: `python <wiki>/scripts/dispatch.py slot real-app --item ctxw-qa -- node --experimental-websocket e2e/desktop/context-window/run.mjs --keep-open`
  (or the lane's documented way to leave the app open for a by-hand step). Its window title is
  "ArtDaddy QA (test): context window". Name the build in the receipt: the worktree folder, `git rev-parse HEAD`,
  whether `git status --short` was empty, and the command line read from the process.
- The stand-in answers the model with pre-written replies; nothing reaches a real model.
- Fixtures: copy `e2e/ui/context-window/fixtures/documents/brief-3p.pdf` and `no-headings.docx` into the lane's run
  folder (`reports\qa\context-window\run-<stamp>\docs\`). Never pick a file from the owner's own folders.
- Computer use: the first call lists the windows; act only on the window of the app this run started (match the
  process, then bind to its window by id).

## Steps

1. In the Assistant pane, press the Attach button (the paper clip at the top of the message box).
   - The system's "Open" dialog appears, titled for attaching.
   - The dialog's file-type list offers documents (PDF, Word, text, subtitles), not only media.
2. In the dialog, go to the run folder's `docs` and choose `brief-3p.pdf`; press Open.
   - A chip "brief-3p.pdf" with an × appears inside the message box, above the text.
   - Time from Open to the chip: note it (wait "attach dialog to the chip (real app)").
3. Type "what does the brief say?" and press Enter.
   - The stand-in's log shows one model round; the round's body (the lane's report) carries NEEDLE-BRIEF-P1, P2, P3.
   - `%APPDATA%\ArtDaddy-test\projects\<id>\internals\library.json` is unchanged (no new asset), and the project folder
     holds no copy of the PDF.
4. Attach again, choose `no-headings.docx`; press Open; send "summarize it".
   - The round carries the file's path and size, not NEEDLE-NOHEAD-P075 (the words arrive only when the model reads
     the file in pieces).
5. Attach once more and press Cancel in the dialog.
   - No chip appears; nothing is sent.

## Clean-up

Close the app through File > Exit; the lane removes its `sweep_qa-ctxw …` projects. Delete the run folder's `docs`.
Record in the receipt: the build, each step's result, the times, the window id used.

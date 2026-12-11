# Context window: QA lane (art-daddy/backlog#229)

Browser tests on scripted replies for the chat's context window: the Copilot-style composer, the ring and its
popover, compaction (automatic, by hand, Undo), the "too long" refusal, replies continued past the 32K reserve,
and `read_file` on documents. They drive the assistant pane the way a person does and judge what the person
gets: the screen, the saved chat (`internals/transcript.json`), and what the app SENT (each model round and each
compaction request), never only that a step ran. No test reaches a real model or a paid service.

```
npm run e2e:ui -- e2e/ui/context-window
```

The real-app half (typed Windows paths outside the project, a drop from Explorer, quitting mid-compaction, MCP
from another program) is `e2e/desktop/context-window/`; the parts only a person's eyes or the native file dialog
can judge are `e2e/byhand/context-window/`.

## How it works

- **The rig** (`lib/rig.ts`) is the agent lane's (`e2e/ui/agent-and-models/lib/qa.ts`: a fake ArtDaddy server
  on a real socket answering each model round with the next scripted reply, a QA shell with a real disk and no
  internet) plus the compaction route (`lib/compactDesk.ts`): `POST /inference/compact` answered inside the
  page's network layer with the next scripted answer, held, failed or cut off as a test says. A model round or a
  compaction that arrives with nothing scripted fails the test, so an extra round, a retry nobody asked for or a
  compaction loop cannot pass unnoticed.
- **Scripted replies** (`fixtures/replies/`) are built from the server's own shapes (the `context` block, the
  `credits` in `usage`, the typed `context_too_long` error, the compaction answer and its errors): `context.ts`,
  `compaction.ts`, `readFile.ts`. The numbers that sit on each line the owner drew are in `AT` (204,000 = 75%,
  217,600 = 80%, 244,800 = 90% of 272,000) with their one-token-under twins.
- **Documents** (`fixtures/documents/`, facts in `manifest.json`, proved by `fixtures/make/verify_documents.py`)
  are real PDFs (printed by a Chromium engine, with outlines), hand-built Word files (built-in and localized
  heading styles, tables, tracked changes, a TOC field), subtitles (CRLF, BOM, UTF-16, broken cues), JSON, CSV
  and text in several encodings, plus the damaged and the refused kinds. Big and awkward ones are made at test
  time by `fixtures/generate.mjs` (5,000 lines, a 30,000-line log, a 300 KB one-line JSON, a 101 MB text file, a
  21 MB PDF, a folder of 253 entries, a path with spaces, an en dash, accents, Japanese and Devanagari).

## Waits (the shared timing helper, `e2e/lib/timing`)

| Wait a person feels | Name (`context-window: … [browser]`) | Starting budget |
| --- | --- | --- |
| The ring shows the new percent after a reply | `ring shows the new percent after a reply` | 500 ms |
| The popover opens on hover / on click | `popover opens on hover`, `popover opens on click` | 400 ms / 250 ms |
| The effort and window panel opens | `effort panel opens` | 250 ms |
| "Compacting the conversation…" shows after Compact | `compacting status shows after Compact` | 300 ms |
| Compact (by hand) to the folded line, stand-in answering at once | `manual compaction to the folded line` | 1,500 ms |
| Automatic compaction between steps: trigger to the next round sent | `auto compaction between steps to the next round` | 2,000 ms |
| "Compact and retry" to the answer's first words | `compact and retry to the first words` | 2,500 ms |
| The "too long" card after Send (nothing sent) | `too long card after Send` | 500 ms |
| `read_file`: pages 1-20 of a PDF, call to the tool result sent | `read_file pdf 20 pages to the result sent` | 4,000 ms |
| `read_file`: find in a 30,000-line log | `read_file find in a 30,000-line log` | 1,500 ms |
| `read_file`: a 101 MB file refused | `read_file 101 MB refused` | 1,500 ms |

The budgets are starting limits for a new feature (no "today's time" exists yet); they are calibrated with
`node scripts/qa/timingBudgets.mjs` from runs on a quiet lab PC, then written to `e2e/timing-budgets.json`.

## Scenarios

Levels: **UI** this lane (browser, scripted replies); **APP** the real app (`e2e/desktop/context-window/`);
**HAND** a by-hand script (`e2e/byhand/context-window/`, computer use); **EVAL** a real model on the Copilot lane
(the evals skill; not this lane). `needs model`: no, scripted (pre-written replies), or real.

### A. The composer (mockup frames 1 to 3)

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A1 | At rest | open a project | inside the box: Attach and @ at the top, the text "Message the editor…", the model ("GPT-6 Luna") and "Medium · 272K" at the bottom, Send at the right; under the box: "Ask" left, "Connect your own agent/MCP", the ring right; no Undo or Redo button anywhere in the composer; per-message "Undo back to before this message" still there | composer.spec.ts > at rest | UI | none | no | no |
| A2 | Model picker | click the model, choose the other model; keys: Enter, arrows, Escape | the button names the new model; the next round's request carries it; Escape closes without a change | composer.spec.ts > model picker | UI | none | no | scripted |
| A3 | Effort and window panel | click "Medium · 272K" | panel "Effort and context size": the model's name, Effort (only the efforts the model takes), Context size 272K on and 1M off with "Higher cost", "Higher cost: about 2x per step above 272K", "Longer sessions, available when our quota allows."; no per-token price anywhere | composer.spec.ts > effort and window panel | UI | none | panel opens | no |
| A4 | Choose an effort | choose High | the button reads "High · 272K"; the next round asks for high; a model switch that lacks the effort falls back without a stale label | composer.spec.ts > effort choice is sent | UI | none | no | scripted |
| A5 | 1M is off | click 1M, press Enter on it | nothing changes: 272K stays chosen, the request asks for no other window | composer.spec.ts > 1M disabled | UI | none | no | scripted |
| A6 | Ask and Auto, hover texts | click "Ask"; hover Ask, then Auto | menu "Permissions" with Ask checked and Auto; hover texts "You're asked before anything that spends credits or deletes." and "Works on its own to finish the job; it doesn't ask you before generating." | composer.spec.ts > Ask and Auto | UI | none | no | no |
| A7 | Ask asks, Auto does not | in Ask a reply calls a paid tool and a delete; switch to Auto, the same | Ask: the approval bar for each, nothing paid called before Allow; Auto: no bar, the paid route is called | composer.spec.ts > Ask asks, Auto does not | UI | none | no | scripted |
| A8 | The mode is kept | choose Auto, reopen the project | still Auto | composer.spec.ts > mode kept | UI | none | no | no |
| A9 | The MCP chip stays | click "Connect your own agent/MCP" | its panel opens as before | composer.spec.ts > MCP chip | UI | none | no | no |
| A10 | Attach a file | the Attach button, the dialog answers a PDF; × on the chip | a chip "brief-3p.pdf" inside the box at the top; × removes it; nothing is imported into the library | attach.spec.ts > chip in the box | UI | none | no | no |
| A11 | @ context | the @ button; typing "@" | the context picker opens from its new place; a pick becomes a chip | composer.spec.ts > @ context | UI | none | no | no |
| A12 | Keys | Tab through; Enter sends; Shift+Enter breaks a line | focus order: Attach, @, text, model, effort, Send, mode, MCP chip, ring; Enter sends once | composer.spec.ts > keyboard | UI | none | no | scripted |
| A13 | Narrow pane | the assistant pane at its narrowest | nothing clipped or overlapping; the ring stays visible | composer.spec.ts > narrow pane | UI | none | no | no |
| A14 | Old labels gone | search the window | no "Default permissions", "Autopilot", composer Undo/Redo | composer.spec.ts > at rest | UI | none | no | no |

### B. The ring and its popover (frames 1, 4, 5)

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B1 | The ring follows the server | send; the reply reports 104,213 of 272,000 | the ring reads 38%; the popover "Context window 104K / 272K · 38%" (the last call's input, not a sum and not a guess) | ring.spec.ts > follows the server | UI | none | ring update | scripted |
| B2 | The lines, exactly | replies at 203,999 / 204,000 / 217,599 / 244,799 / 244,800 | 74% grey, 75% amber, 79% amber, 89% amber, 90% red (colours from the palette) | ring.spec.ts > amber at 75, red at 90 | UI | none | no | scripted |
| B3 | Hover opens, leaving closes | hover the ring, move into the popover, leave | opens on hover, stays while the pointer is on it, closes after leaving | ring.spec.ts > hover | UI | none | popover opens | no |
| B4 | Click pins it | click the ring; click outside; Escape | opens and stays; outside click and Escape close it; focus goes back to the ring | ring.spec.ts > click and keys | UI | none | popover opens | no |
| B5 | The popover's contents | open it | one bar: used part, then the reserve hatched at the end; hover the bar: "Kept for the reply · 32K"; "Credits used by this chat"; "Compact now"; "Start a new chat"; no window choice, no used/reserved/free table, no prices | ring.spec.ts > contents | UI | none | no | scripted |
| B6 | Credits add up | two rounds booked 1.2 and 0.4, then a compaction booked 2 | "1.6", then "3.6"; the same after reopening the project | ring.spec.ts > credits | UI | none | no | scripted |
| B7 | Credits not known | a round with no `credits` (charge unknown), then one with credits | "—", and it stays "—" (unknown stays unknown) | ring.spec.ts > credits unknown | UI | none | no | scripted |
| B8 | No account from the server | a 402 refused at the door; an older server's round (input in `usage`, no `context`) | the ring keeps its last figure after the 402; an older server gives "about …" | ring.spec.ts > no context | UI | none | no | scripted |
| B9 | The ring moves between steps | one turn: a tool round at 100K, then the answer at 120K | the ring reads 36% during the turn, 44% after | ring.spec.ts > between steps | UI | none | ring update | scripted |
| B10 | Reopen | reopen the project | the ring shows the saved figure, not 0% | ring.spec.ts > reopen | UI | none | no | scripted |
| B11 | New chat | "Start a new chat" in the popover | an empty chat at 0% and 0 credits; the old chat kept whole beside the project | ring.spec.ts > new chat | UI | none | no | scripted |
| B12 | Busy | open the popover while a turn runs | "Compact now" and "Start a new chat" are off, saying why | ring.spec.ts > busy | UI | none | no | scripted |
| B13 | A served model | the picker says gpt-6.1-sol, the round ran gpt-6.2-sol | the ring reads the window the server named | ring.spec.ts > served model | UI | none | no | scripted |
| B14 | The ring equals the vendor's own count | a replayed real chat | the ring within the vendor's count | — | EVAL | none | no | real |

### C. Compaction (frames 6 and 7)

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C1 | The dialog, then Cancel | Compact now, then Cancel | dialog "Compact the conversation" with its words, the optional focus field, "About 2 credits. You can undo it until your next message."; Cancel sends nothing | compaction.spec.ts > cancel | UI | none | no | no |
| C2 | Compact by hand | Compact now, a focus, Compact; then the next message | one request: trigger manual, the focus as typed, each `typed` exactly as typed; "Compacting the conversation…" then one dim folded line "▸ Conversation compacted · 231K → 47K · 2 credits" (the server's numbers, or the app's own marked "about"); the ring drops; credits +2; under about 15K tokens of typed messages, every one reaches the next round word for word | compaction.spec.ts > C2 | UI | none | status shows; to the folded line | scripted |
| C2b | Past the 15K line | four long messages (about 6K tokens each) and a short one, then Compact | the oldest are summarized (their words no longer sent, the summary of them is), the newest that fit stay word for word, the newest message always; the saved chat keeps them all | compaction.spec.ts > C2b | UI | none | no | scripted |
| C3 | Open the summary | click the line; keys | ▾ Goal, "Your requests, word for word" (each exactly as typed), Done so far (clip ids), Decisions, Still to do, Tried and failed; "Undo until your next message"; dim like thinking text | compaction.spec.ts > open the summary | UI | none | no | scripted |
| C4 | What is sent after | send the next message | the round carries the summary first (as conversation, never instructions), a fresh project snapshot, the turns after it, the new message word for word; the screen and the saved chat still hold every old turn | compaction.spec.ts > what is sent after | UI | none | no | scripted |
| C5 | Undo | Undo before the next message | the line goes, the ring goes back, the next round carries the whole chat again; the credits spent stay | compaction.spec.ts > undo | UI | none | no | scripted |
| C6 | Undo after the next message | send, then look for Undo | not offered | compaction.spec.ts > no undo after next message | UI | none | no | scripted |
| C7 | Automatic at 80% | the last reply at 217,600; send a short message | one compaction (trigger auto) before the round; at 217,599 none | compaction.spec.ts > automatic at 80 | UI | none | trigger to next round | scripted |
| C8 | Between steps | a turn's tool round reaches 80% | the app compacts before the next step and the turn goes on to its answer | compaction.spec.ts > between steps | UI | none | trigger to next round | scripted |
| C9 | No loop | the summary leaves it at 85% | no second compaction in the same step; the round is sent or the "too long" card shows | compaction.spec.ts > no loop | UI | none | no | scripted |
| C10 | Clearing is enough | old bulky reads, clearing them brings it under 80% | no summary request at all (free); the request leaves old bulky outputs out, the latest read of each thing stays | compaction.spec.ts > clearing alone | UI | none | no | scripted |
| C11 | The summary fails | 502 compaction_failed (by hand, then automatic) | the chat unchanged, no summary saved, the person told; by hand: can try again; automatic: the turn goes on when it still fits | compaction.spec.ts > summary fails | UI | none | no | scripted |
| C12 | Out of credits / nothing to compact | 402; 409 | the out-of-credits words; "nothing to compact yet" words; nothing changes | compaction.spec.ts > 402 and 409 | UI | none | no | scripted |
| C13 | Cancel midway | Stop while "Compacting the conversation…" | the request is dropped by the app, the chat unchanged, the next message works and is not compacted twice | compaction.spec.ts > stop midway | UI | none | no | scripted |
| C14 | Closed midway, reopened | reload (the app closed) while a compaction is held; reopen the project | the chat as before, no half compaction, no second charge; Compact now works | compaction.spec.ts > closed midway | UI, APP | none | reopen | scripted |
| C15 | Twice | two compactions in one long chat | the person's first message still reaches the model word for word after the second | compaction.spec.ts > twice | UI | none | no | scripted |
| C16 | Rewind across a compaction | "Undo back to before this message" on a message before the compaction | the compaction goes with it; what is sent is the chat as rewound | compaction.spec.ts > rewind | UI | none | no | scripted |
| C17 | Reopen after a compaction | reopen with no new message | the folded line is there; Undo still offered until the next message | compaction.spec.ts > reopen | UI | none | no | scripted |
| C18 | No content in telemetry | a compaction with a focus | no focus or summary words in any telemetry request; no `context_breakdown` sent | compaction.spec.ts > telemetry | UI | none | no | scripted |
| C19 | A rule from the first message survives | a long chat crosses 80% | the next answers still honour it | — | EVAL | none | no | real |

### D. Too long (frame 8)

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D1 | The server refuses | a round comes back `context_too_long` (291,000 of 272,000) | "⚠ Too long for this chat" with "Your message and the chat come to 291K tokens; GPT-6 Luna holds 272K. It wasn't sent.", "Compact and retry", "Start a new chat"; never "azure error" | tooLong.spec.ts > server refuses | UI | none | card shows | scripted |
| D2 | The app refuses before sending | a message that cannot fit even after a compaction | the same card; the model round is never sent | tooLong.spec.ts > never sent | UI | none | card shows | scripted |
| D3 | Compact and retry | click it | one compaction (trigger retry), then the same message sent once; the answer replaces the card | tooLong.spec.ts > compact and retry | UI | none | to the first words | scripted |
| D4 | Retry still too long | the compaction answers 413 | only "Start a new chat" left | tooLong.spec.ts > still too long | UI | none | no | scripted |
| D5 | Start a new chat from the card | click it | a new chat; the typed message is not lost | tooLong.spec.ts > new chat | UI | none | no | scripted |
| D6 | Nothing charged | after the refusal | credits unchanged | tooLong.spec.ts > nothing charged | UI | none | no | scripted |

### E. A reply past the 32K reserve

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E1 | Continued twice | the server streams 3 parts, `continued: 2` | one reply, every part once, in order, on screen and saved | continued.spec.ts > one reply | UI | none | no | scripted |
| E2 | Cut after the third | `continued: 3`, still cut | the reply shown, and said to be cut short (not silently) | continued.spec.ts > still cut | UI | none | no | scripted |

### F. read_file and documents

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| F1 | A typed path outside the project | type a path; the model reads it | read without asking, in Ask mode too; the result carries the file's words | readFile.spec.ts > typed path | UI, APP | none | round trip | scripted |
| F2 | Paging | a 5,000-line file, then `offset` | lines 1-2,000 with the total and how to go on; the next page starts at 2,001 | readFile.spec.ts > paging | UI | none | no | scripted |
| F3 | The token cap | no-headings.docx (about 30.5K tokens) | cut by tokens, saying how to read the rest | readFile.spec.ts > token cap | UI | none | no | scripted |
| F4 | A long line | long-line.txt | line 3 clipped at 2,000 with its length; a find still finds its tail | readFile.spec.ts > long line | UI | none | no | scripted |
| F5 | Find | 30,000-line log, find "WARN" (500 hits); a /regex/ | 100 matches with line numbers and "more"; the regex works | readFile.spec.ts > find | UI | none | find time | scripted |
| F6 | A folder | 253 entries | 200 names and how many more | readFile.spec.ts > folder | UI | none | no | scripted |
| F7 | PDF pages | brief-3p whole; interview (12 p.) without pages; pages "5"; pages-25 "1-25"; pages-101 whole and "101"; the 21 MB one | 3 pages whole; page count and outline only; the table page; 20 pages and how to get 21-25; refused and the last page; refused | readFile.spec.ts > pdf | UI | none | 20 pages | scripted |
| F8 | PDF edges | 0 pages; scanned; password; truncated; Hindi, Japanese, Arabic | "no pages"; "no text on these pages"; "needs a password"; damaged, none of its words shown; the words readable | readFile.spec.ts > pdf edges | UI | none | no | scripted |
| F9 | Word | style-guide sections and "4.2"; localized headings; no headings; .doc; broken | the outline of 15 sections; 4.2's words with the inserted words and not the deleted; 8 sections by outline level; no outline, paged; "save it as .docx"; refused | readFile.spec.ts > word | UI | none | no | scripted |
| F10 | Subtitles | find in interview.srt; read cues; broken.srt; the VTT; UTF-16 | cue 87 with its timecode; cues by number; read leniently; header and NOTE/STYLE not cues; decoded | readFile.spec.ts > subtitles | UI | none | no | scripted |
| F11 | JSON, CSV, encodings, empty | min.json, 300 KB one line, invalid.json, shots.csv, latin1, utf16, empty.txt, blank-lines | pretty-printed and paged; said invalid; the BOM hidden, quoted fields whole; decoded; "empty"; 40 lines | readFile.spec.ts > data and text | UI | none | no | scripted |
| F12 | Refused kinds | a picture, a video, binary.bin, sample.zip | media: "use the media tools"; the rest refused | readFile.spec.ts > refused kinds | UI | none | no | scripted |
| F13 | Huge | a 101 MB text file | refused at once, the app stays responsive | readFile.spec.ts > huge | UI, APP | none | refusal time | scripted |
| F14 | Not there, odd paths | a missing path; spaces, en dash, accents, Japanese, Devanagari | "not found"; the odd path read like any other | readFile.spec.ts > odd paths | UI, APP | none | no | scripted |
| F15 | output_ref still works | run_ffmpeg writes a report, read_file reads its ref | the report's words | readFile.spec.ts > output_ref | UI | none | no | scripted |
| F16 | The earlier chat | after a compaction the model reads the earlier chat | pieces of the earlier turns, paged | readFile.spec.ts > earlier chat | UI | none | no | scripted |
| F17 | Read twice, nothing rewritten | read one file twice | the later request keeps the first read as it was (no "[outdated]" stub) | readFile.spec.ts > no outdated stub | UI | none | no | scripted |
| F18 | Big results are cut, not spilled | a tool result over 200,000 characters; one of 100,000 | the first cut at 200,000 with the note; the second whole; no file written for either | readFile.spec.ts > no spill | UI | none | no | scripted |
| F19 | A small document attached | attach brief-3p.pdf, send | its words inlined in the message (at most 25K tokens and 256 KB); no read_file needed | attach.spec.ts > small inlined | UI | none | no | scripted |
| F20 | A big document attached | attach interview.pdf / no-headings.docx | path, size and page count arrive, not the words | attach.spec.ts > big by path | UI | none | no | scripted |
| F21 | Not imported | after F19/F20 | the library and the project folder unchanged | attach.spec.ts > not imported | UI, APP | none | no | scripted |
| F22 | Drop from Explorer | drag a PDF from Explorer onto the chat | a chip in the box, as F19/F20 | run.mjs > drop-on-chat | APP | none | drop to chip | scripted |
| F23 | The native Attach dialog | Attach, pick a .docx in the real dialog | a chip; as F19/F20 | attach-dialog.md | HAND | none | no | scripted |
| F24 | A real Windows path | type `C:\Users\<you>\Documents\…` (with spaces and non-English letters) | read without asking | run.mjs > typed-path | APP | none | round trip | scripted |
| F25 | MCP from another program | an outside agent calls read_file on a path | the same reply, no question asked | run.mjs > mcp-read-file | APP | none | no | no |

### G. Around it

| # | scenario | user action | expected result | covered by | level | status | latency matters | needs model |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| G1 | A chat saved before this feature | open a project whose chat has no `context` and no compaction | it opens; the ring shows an estimate ("about"); the chat works | lifecycle.spec.ts > old chat | UI | none | no | scripted |
| G2 | An older server | no `context` block, `/inference/compact` 404 | the ring says "about"; Compact now says it cannot, nothing breaks | lifecycle.spec.ts > older server | UI | none | no | scripted |
| G3 | Offline | the server unreachable | the ring keeps its figure; Compact now fails with words, the chat unchanged | lifecycle.spec.ts > offline | UI | none | no | scripted |
| G4 | Two projects | switch between projects with different chats | each chat its own ring and credits | lifecycle.spec.ts > two projects | UI | none | no | scripted |
| G5 | A long chat stays quick | 60 turns | typing stays responsive; the ring updates within its budget at turn 60 | lifecycle.spec.ts > 60 turns | UI | none | ring update | scripted |
| G6 | The screens match the mockups | compare each frame | the same words, order and colours as mockups-final.html | look.md | HAND | none | no | scripted |

# Attachments in the real app: each file named by its library ref, never by its folders (art-daddy/backlog#80)

`attachRefs.mjs` drives the real app (built from this worktree under its own identity, `com.artdaddy.qa.attach`, link
scheme `artdaddy-qa-attach`, window "ArtDaddy QA (test): attachments") with the in-app agent on pre-written replies,
against an in-process stand-in service (`attachStandIn.mjs`, the context-window lane's stand-in plus the bodies of
model rounds and problem reports). It attaches files the way a person does and judges what the app sends: the request
the stand-in received for each message (the model's input is rebuilt from it), the saved chat
(`%APPDATA%\ArtDaddy-test\projects\<id>\internals\transcript.json`), a problem report, and the text the server makes
its prompt record of each message from (`round_input.user_text`, kept whole but for attached documents' text).

```
python <wiki>/scripts/dispatch.py slot heavy --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/attachRefs.mjs --build-only
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/agent-and-models/attachRefs.mjs [filter] [--no-bundle]
```

`filter` picks scenarios by name, comma-separated. `--no-bundle` skips the start screen (it needs a page built for
production, about a minute of `vite build`). Ports: page 5402, debugging 9402 (one more for each start), stand-in 8402;
`ARTDADDY_QA_ATTACH_PAGE_PORT`, `ARTDADDY_QA_ATTACH_CDP_PORT` and `ARTDADDY_QA_ATTACH_API_PORT` move them. Every
message's text and the fields its prompt record is filed under go to `prompts.json`, for a reader with the server's own
code to turn into its rows; the lane itself starts no server code.

| Scenario          | What a person does                                                                                                                       | Checked on                                                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `start-screen`    | types a prompt on the start screen, "Add footage…" (the native dialog), Start; on a page built for production (no StrictMode double run) | the first message goes out with the footage; its note gives the file's library ref and name; Start to that message timed |
| `paperclip`       | the paperclip twice (the native "Attach files" dialog): a linked clip and a linked picture, then a message                               | both named by their library refs (the rows' ids in `library.json`) and names; the saved chat keeps the refs              |
| `os-drop`         | drags a clip from the shell onto the chat box (`../media-library/osDropFiles.ps1`), then a message                                       | the chip; the ref and name in the note; drop to chip timed                                                               |
| `paste`           | Ctrl+V of a picture copied as a file (`clipboard.ps1`; a copied picture if the file gives nothing), then a message                       | the chip; the ref (a copied import's row id) in the note                                                                 |
| `documents`       | the paperclip with a PDF and a Word document, then a message                                                                             | each document by its `doc_` ref and name, its words inlined                                                              |
| `retry-resend`    | the round fails, "Try again"; thumbs down; Restore Checkpoint and Enter                                                                  | the retried round, the problem report's chat and the message sent again all name the file by its ref                     |
| `old-chat`        | a chat saved as v0.31.0 saved it (the attachment's disk path in the file) is opened, and the person carries on                           | the history sent with the next message names the file by its name only; once saved again, the file names no folder       |
| `still-importing` | drops a long file on the chat and presses Enter while it comes in; then File > Import Media of another and a message while it comes in   | Enter sends nothing until the file is in, then the ref; the import note names the file still coming in by its name       |

For every message: the note's line for each file gives its ref and its name; the message (and so its prompt record),
the history it carries, the saved chat and the problem report name no folder of any attached file (whole path parts,
ordinary words like "Desktop" aside: `leaks.mjs`), not the computer's account name, and no disk path; nothing anywhere
in the request names a folder of the files or the account. Every file is a copy the lane makes in its run folder under folders named
like a person's (`Users QA203\Asha Verma QA203\OneDrive - Contoso QA203\Private QA203\…`) inside the account's own
folder, so a path that leaked would carry the account name and those folders.

Rules it keeps (the qa skill; the context-window lane's README says why each is there):

- Every `/auth/` route is answered 503 and never read, any request carrying a token is refused unread, and every paid
  route (`/ai/…`) is refused 503 and counted: no saved sign-in is cleared, rotated or overwritten (this lane's build keeps
  its own: src-tauri/src/build_profile.rs), and nothing reaches a model, a vendor or a payment provider. With sign-in
  refused a test build stays "locked" (its chat box off), so the lane switches the AI on in the page's own sign-in store,
  as a reachable server would leave it (the context-window lane's one test hook): through its module in the dev page,
  and through `globalThis.__artdaddyQaAuth` in the built page, the one line `buildPage.mjs` adds to it.
- The request bodies kept in the run folder hold only the lane's own test data (the person-like folders above are made
  by the lane), and stay on this PC: `reports/` is ignored by git.
- The paste puts a file on the Windows clipboard for a moment: `clipboard.ps1` keeps whatever was there in its own
  memory (text, rich text, HTML, a file list, a picture), never writes it anywhere, and puts it back.
- Throwaway projects only (`sweep_qa-attach …`), removed through the app at the end, with any an interrupted run left.
  The two long files of `still-importing` (about 0.9 GB each) are deleted at the end.
- The drag moves the PC's mouse and holds its button for about two seconds: run the lane only inside the real-app slot.

Output: `reports/qa/agent-and-models/attach-<stamp>/report.json` (the build named: worktree, HEAD, clean or not, the
identifier and version the app reports, its command line, which page each start loaded; each scenario's checks, notes
and timings), `rounds/<scenario>-<n>.json` (each request the stand-in received), `feedback-retry-resend.json`,
`saved-<scenario>*.json` (the saved chats), `prompts.json`, app logs and screenshots on a
failure. The waits go to the shared timing file (`e2e/lib/timing.mjs`), named `attachments: … [real app]`.

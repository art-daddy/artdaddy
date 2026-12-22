# The chat's context window in the real app (art-daddy/backlog#229)

`run.mjs` drives the real app (built from this worktree under its own identity, `com.artdaddy.qa.ctxw`, link scheme
`artdaddy-qa-ctxw`, window "ArtDaddy QA (test): context window") with the in-app agent on pre-written replies
(`replies.mjs`), against an in-process stand-in service (`standIn.mjs`) that also answers the compaction route as each
scenario scripts it. It covers the APP rows of the browser lane's scenario table (`e2e/ui/context-window/README.md`):
what only the real app can show (a real Windows path, a drag from the shell, quitting the app, another program on the
MCP port). It judges what a person gets: the screen, the saved chat under
`%APPDATA%\ArtDaddy-test\projects\<id>\internals\` (the test builds' data folder, `e2e/desktop/webdriver.mjs`
`projectsRoot()`: `transcript.json`, `library.json`, and the project folder's files), and what the stand-in saw (each
model round, each compaction request).

```
python <wiki>/scripts/dispatch.py slot heavy --item ctxw-qa -- node --experimental-websocket e2e/desktop/context-window/run.mjs --build-only
python <wiki>/scripts/dispatch.py slot real-app --item ctxw-qa -- node --experimental-websocket e2e/desktop/context-window/run.mjs [filter]
```

The first builds the shell under this lane's identity (seconds when nothing changed, minutes after another worker built
into the shared `CARGO_TARGET_DIR`); the second runs the app inside the real-app slot (it builds again, in seconds when
the first ran just before). `filter` picks scenarios by name, comma-separated (`typed-path,mcp-read-file`). Ports:
page 5396, debugging 9396 (one more for each restart), stand-in 8397; `ARTDADDY_QA_CTXW_PAGE_PORT`,
`ARTDADDY_QA_CTXW_CDP_PORT` and `ARTDADDY_QA_CTXW_API_PORT` move them.

| Scenario              | Rows         | What a person does                                                                                                                                                                                                             | Checked on                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `typed-path`          | F1, F14, F24 | types a message naming a PDF (`brief-3p.pdf`) by its full Windows path, in a real folder whose path has spaces, an en dash, accents, Japanese and Devanagari (`generate.mjs` `unicodePath`); the model calls `read_file` on it | Ask mode; no approval bar or dialog at any moment; the message reached the model with the path whole; the next round carries `read_file`'s result with NEEDLE-BRIEF-P1..P3; no copy in the project folder, no library row; the saved chat holds the message and the read; the round trip timed                                                                                                                                              |
| `huge-file`           | F13          | the model reads a 101 MiB text file (`generate.mjs` `hugeText`, in the run folder, deleted after)                                                                                                                              | refused with a size reason and none of its lines; the round that carries it is small; the refusal within 1,500 ms (the browser lane's budget, timed); the app process's working set (Get-Process by pid, before and after) and the app with its web view processes (the preview lane's `memSampler.ps1`, peak during the read) up by at most 150 MB; the chat box still takes typing; the saved chat holds the message and the refused read |
| `drop-on-chat`        | F21, F22     | drags `brief-3p.pdf` from the shell onto the chat box (a real OLE drop, `../media-library/osDropFiles.ps1`), then sends "what does the brief say?"                                                                             | a chip with the file's name in the box (drop to chip timed); the drop sent nothing by itself; the message's one round carries all three pages' needles, no tool needed; no library row, no copy in the project folder. "Not run" when the drag cannot reach the chat box                                                                                                                                                                    |
| `quit-mid-compaction` | C14          | two turns with a tool round; the ring's Compact now, a focus, Compact; File > Exit while the stand-in holds the compaction; starts the app, File > Open Project                                                                | the request was `manual`, with a focus and the person's typed words (counts only); the stand-in saw the app hang up on it, never answered; no compaction saved; after reopening: the ring's figure from before (reopen timed), no folded line, no "Compacting…", both turns on screen and saved, no second compaction, no model round; then Compact now works once (the folded line, one new request, one compaction saved; timed)          |
| `mcp-read-file`       | F25          | another program calls `read_file` over MCP on the run folder's `brief-3p.pdf`, `pages: "2"`                                                                                                                                    | the reply carries NEEDLE-BRIEF-P2 and not P1 or P3; no question in the app; nothing sent to the model, nothing added to the open chat (timed). "Not run" unless this run's app holds port 19787                                                                                                                                                                                                                                             |

Rules it keeps (the qa skill, as `../generation/busy.desktop.mjs` keeps them):

- Every `/auth/` route is answered 503 and never read, and any request carrying a token is refused unread: no saved
  sign-in is ever cleared, rotated or overwritten (this lane's build keeps its own: src-tauri/src/build_profile.rs).
  Every paid route (`/ai/…`) is refused 503 and counted: this lane needs none, and one asked for fails the run. Only
  method, path and status are logged. Nothing reaches a model, a vendor or a payment provider.
- A compaction is kept as facts only (its trigger, whether it carried a focus, how many messages and how many of them
  carried the person's `typed` words, and how many words: counts, never the words), with when it came and how it
  ended (answered, or `left` when the app hung up). A model round is kept as its size, its tool results' names and
  which of the fixtures' needles it carried. A round or a compaction nothing was scripted for is answered 500 and
  fails the run.
- With sign-in refused the app stays offline: its chat box is off and it takes no drop or attachment
  (art-daddy/backlog#142). The lane switches the AI on in the page's own auth store (`useAuth.setState({status:
"unlocked"})`), before every scenario that finds it off: the one step not done the way a person does it.
- MCP requests are sent only while Windows says this run's app holds port 19787, only to free, local tools
  (`../mcp/client.mjs`), and only while one of this run's projects is open. If another program holds the port at the
  start, `mcp-read-file` is "not run".
- Throwaway projects only (`sweep_qa-ctxw <time> read|drop|compact`), removed through the app at the end, with any an
  interrupted run left. No other project is opened. Every file read or dropped is in the run folder.
- A message is typed, then sent with Enter only once the box takes it: Send enabled, no "Reading …" chip of a document
  still being read, no answer still streaming. The app's Enter sends nothing before that, without a word
  (art-daddy/backlog#862), so the lane waits up to 60 s and otherwise fails with what the box showed.
- The drag moves the PC's mouse and holds its button for about two seconds: run the lane only inside the real-app slot.
  The app's window is placed wholly inside the screen's work area (`osDropFiles.ps1 -Raise`), and a drop point off
  every screen is "not run" with its reason, never a drag.

Every selector and visible word the lane looks for is in `UI` at the top of `run.mjs`, the expected wording of an
answer in `WORDS`, the limits in `BUDGET`, and the name of `read_file`'s path argument in `replies.mjs` `PATH_ARG`:
they follow the approved mockups and the builders' work in progress, so check them first on a new integration build.
The scripted shapes are the JS twins of the browser lane's (`e2e/ui/context-window/fixtures/replies/`): change both
together.

Output: `reports/qa/context-window/run-<stamp>/report.json` (the build named: worktree, HEAD, clean or not, the
identifier the app reports, its command line; each scenario's checks, notes and timings; what the stand-in saw), the
stand-in's request log, the memory samples of `huge-file`, app logs and screenshots on a failure. The waits go to the
shared timing file (`e2e/lib/timing.mjs`), named `context-window: … [real app]`. Exit code 1 when a check failed.

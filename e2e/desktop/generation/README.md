# Generation in the real app: a picture or video the vendor refused as busy

`busy.desktop.mjs` drives the real app (built from this worktree under its own identity, `com.artdaddy.qa.genbusy`,
window "ArtDaddy QA (test): busy generation") with the in-app agent on pre-written replies, against an in-process
stand-in service (`standIn.mjs`) whose order desk takes the paid call as an order and then answers as the test says.
It judges what a person gets: the saved project under `%APPDATA%\ArtDaddy-test\projects\<id>\internals\` (the test
builds' data folder, where this lane's build keeps its projects: `library.json`,
`jobs.json`, `timeline.json`), the screen (the chat, the timeline clip), what an outside agent hears over MCP, and what
the stand-in saw (one paid order, never a second).

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/generation/busy.desktop.mjs [filter]
```

The shell is built inside the run (the shared `CARGO_TARGET_DIR` holds one `artdaddy.exe`, which another real-app run
may be using; `--build-only` builds and exits).

| Scenario | What a person does | Checked on |
| --- | --- | --- |
| `busy-image` | asks the assistant for a picture, Allows it; the agent places it; the vendor answers busy after the order was taken | the row failed with the switch-model words within seconds (timed), the ledger row failed, the chat line, the placed clip says "Generation failed", the agent woken with the advice, one paid call, no confirmation |
| `mcp-asks` | an outside agent asks for that ref (`inspect_media`, `library_op get`) and for an export | "failed to generate" with why and no wait promised; the export refused naming the clip as failed; no file written |
| `busy-video` | the same for a four-second video | the same, with the video advice (timed) |
| `quit-reopen` | quits with File > Exit while a picture is being made; the vendor answers busy while the app is closed; starts the app and opens the project | the row failed after opening (timed), the ledger row failed, the order asked about and never sent again |
| `success` | asks for a picture that the order desk makes | the file lands byte for byte, the ledger row done, the order confirmed once (timed) |

Rules it keeps (the qa skill):

- Every `/auth/` route is answered 503 and never read, and any request carrying a token is refused unread: no saved
  sign-in is ever cleared, rotated or overwritten (this lane's build keeps its own, never the installed app's:
  src-tauri/src/build_profile.rs). Only method, path and
  status are logged. Nothing reaches a model, a vendor or a payment provider.
- With sign-in refused the app stays offline and keeps its chat box off, so the lane switches the AI on in the page's
  own auth store (`useAuth.setState({status: "unlocked"})`): the one step not done the way a person does it.
- MCP requests are sent only while Windows says this run's app holds port 19787, and only to free, local tools
  (`../mcp/client.mjs`). If another program holds the port at the start, `mcp-asks` is "not run".
- Throwaway projects only (`sweep_qa-busy …`), removed through the app at the end, with any an interrupted run left. No
  other project is opened. An export the lane asks for points into the run folder.

Output: `reports/qa/generation/busy-<stamp>/report.json`, the stand-in's request log, app logs and screenshots. The waits
go to the shared timing file (`e2e/lib/timing.mjs`), named `generation: … [real app]`, and the report sets each beside
the browser lane's time for the same wait (`e2e/ui/generation/refused.spec.ts`).

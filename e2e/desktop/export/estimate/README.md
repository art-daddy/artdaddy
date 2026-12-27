# The export-estimate lane: what an export teaches the time estimate (real app, release page)

QA of art-daddy/backlog#366 (art-daddy/artdaddy#115 and #121): an export that stood still, waited, slept or was taken over
must not teach the estimate this PC's pace, and an old sample must never take a heavy project's memory peak with it.
Judged in the real app with the page as a release build serves it (`vite build --mode e2e`, no dev seam), on what a
person reads (the export card's "Expected: …" line and its gentle-rung line, the questions Export asks) and on what the
app keeps (the history in the web view's localStorage, `artdaddy-export-calibration-v4`).

`run.mjs` holds the rows; `rerun.ps1` builds the page and the shell, runs the rows and leaves a verdict, with no agent.

## Repeat a run on a commit (no agent)

Needs Windows, the lab's cargo target (`rerun.ps1` uses `<lab>\cargo-target` when `CARGO_TARGET_DIR` is not set) and a
client worktree with `node_modules` and the sidecars in `src-tauri/binaries`. `dispatch.py new --detach` makes one on
the branch under test; paste, with an item name of your own and the branch (and, for an older commit, that commit):

```powershell
python <wiki>\scripts\dispatch.py new <item> client --base <branch> --detach
$wt = '<lab>\wt\<item>.<n>\akaru-client'      # the worktree its WHERE block names
git -C $wt checkout --detach <commit>          # only for a commit before the branch's head; it must carry this lane
python <wiki>\scripts\dispatch.py slot real-app --item <item> --wait 240 -- powershell -NoProfile -ExecutionPolicy Bypass -File "$wt\e2e\desktop\export\estimate\rerun.ps1" -Rows stall,shortstall,nearstall,heavy -Label rerun
Get-Content (Get-ChildItem "$wt\reports\qa\export\estimate\rerun-*\verdict.json" | Sort-Object { $_.Directory.Name } | Select-Object -Last 1).FullName
python <wiki>\scripts\dispatch.py finish <item>  # then run the removal commands it prints
```

In a worktree you already have, skip `new` and `finish`: `git -C $wt fetch origin`, then `git -C $wt checkout --detach
<commit>` (the worktree must be clean; if the commit changed `package-lock.json`, `npm --prefix $wt ci` too).

- The slot command waits its turn behind any other real-app run (up to 240 minutes). When its turn comes while the lab
  gate says NOT READY (the console says "the lab gate says the PC is not ready, so the command did not run"), nothing
  ran: paste it again a little later. Inside the slot `rerun.ps1` builds the page (1 to 2 min), builds and stages the
  shell (2 to 5 min, less when the cargo target already holds this identity's build), runs the rows, then removes the
  big leftovers.
- **The verdict** is `<worktree>\reports\qa\export\estimate\rerun-<time>\verdict.json`. PASS looks like this (with more
  fields beside), and the exit code is 0:

  ```json
  { "verdict": "PASS", "rows": { "stall": "PASS", "shortstall": "PASS", "nearstall": "PASS", "heavy": "PASS" }, "failed": [] }
  ```

  It also names the page's and the shell's commits (`page`, `shell`) and the app's version: check they are the commit
  you meant. FAIL lists each failed check under `"failed"` (exit code 1). Exit code 2 means the page or the shell did
  not build (no run). No verdict file means the lane stopped before its end: the console says why. `"retried"` names a
  row the lane ran once more on a fresh history because an attempt tested nothing (stall: the encoder finished before
  the hold took, the progress the page shows lagging the encoder's own); its verdict is the second attempt's.
- `report.json` beside it has every check, wait, card line and saved history; a row that threw leaves a screenshot;
  `shim-logs` holds the slow-PC shim's log of every ffmpeg it ran (when it was told to hold or run, and what it relayed).
- **A RED run** on a commit that does not carry the lane (an older staging): check it out in a second worktree that has
  `node_modules` and add `-PageSource <that worktree>`. The shell is still built from the lane's worktree, so the two
  must have the same `src-tauri`.
- Times on the lab PC: `stall` about 6 min, `nearstall` about 5 min, `shortstall` about 2 min, `heavy` about 2 min,
  `underrule` about 2 min, and about 40 s more for each row, which starts the app again on a fresh history of its own.
  `-WebviewDir <folder>` runs every row on that one web view folder instead (the history goes from row to row, and stays).
  The four default rows take about 20 to 25 min in the slot, builds included (one more stall attempt adds about 6).

On the QA machine instead (no agent, beside this PC's real-app slot), on a pushed commit that carries the lane; the rows'
reports come back with the run's evidence under `<lab>\qa-win1\<item>`:

```powershell
python <wiki>\scripts\dispatch.py slot qa-win1 --item <item> --wait 240 -- powershell -NoProfile -ExecutionPolicy Bypass -File <wiki>\scripts\lab\qa_win1\qa_win1_lane.ps1 -Item <item> -Ref <commit> -Mode lane -Lane e2e/desktop/export/estimate/qaMachine.mjs -Filter normal,stall,shortstall,nearstall,heavy
```

## The rows

P is 3 s of 720p, Q the same kind (picture, rate, layers) 400 times longer; every export runs on the processor.

| Row | What it does | PASS means |
| --- | --- | --- |
| `stall` | three normal exports of P (from fewer of its kind P's time is a rough guess, which the card leaves out); then P's encoder suspended at the first rendering progress the page shows: the no-progress question, Keep waiting, it moves, Done; then P again, then Q | asked 175 to 240 s after the stand-still, same words on card and dialog, never again once it moved; the stalled run's time does not count; P's next card expects "under a minute"; Q is not asked "This export will take many hours", and what Q is told is under an hour (or no time: the faster setting, or a rough guess) |
| `shortstall` | three normal exports of P; P held 36 to 50 s before its first picture (more than 8 times P's own time; no question: the rule waits 5 min there); then two normal exports of P | the held time does not count afterwards; both later cards expect "under a minute" |
| `nearstall` | one normal export of P; P held 240 s before its first picture; then Q | no question during the hold; the held run's time does not count; Q is not asked "This export will take many hours", and what Q is told is under an hour (or no time: from one export of P, Q's time is a rough guess, which the card leaves out) |
| `underrule` | a probe, not in the default rows: one normal export of P; P held 15 s before its first picture (under the 20 s a standstill must last to count); two normal exports of P; then Q | no question during the hold; what Q is told is under an hour (the report says what was learned and whether it still counts) |
| `heavy` | an old saved history (the heavy project's sample on the gentle rung, with a peak the normal rung cannot fit, shaped on one export of P by the build under test, or on `--seed-template`), a real lighter export of the same shape, then the heavy project again | its card is not absurd (no time, or not over two minutes: from two exports of its kind the time is a rough guess, which the card leaves out), it runs on the gentle rung ("Using a gentler setting to fit this PC's memory") and finishes, and the old peak stays saved |
| `normal` | four exports of P | each is learned as a real span of its run; the third card says no time (two exports of P make a rough guess); the fourth expects "under a minute" |
| `look`, `backstop` | a history another build left (run them with `-WebviewDir` on a folder that build's run used), then two exports of P | the page loads and Export opens; the second card is not over two minutes |
| `sleep` | the page held 40 s by the debugger (what a sleep looks like to the watch) while rendering, and while the file is checked | both finish, neither is learned |
| `reload`, `relaunch` | an export taken over by a reloaded page; the same edit exported twice, quit, start again | the file is delivered; nothing is learned |
| `minimised` | an export with the window minimised for over 5 minutes | it finishes; not learned, or learned with its own time |
| `fourhours` | the four-hour question on a 60x page clock | its words on card and dialog; Keep going takes it away for good; it finishes |

## Safety

- Its own identity (`com.artdaddy.qa.estimate`, link scheme `artdaddy-qa-estimate`, window "ArtDaddy QA (test)"), and
  a stand-in server that answers the build check and refuses everything else with 503 (`/auth/` included). `rerun.ps1`
  leaves model and cloud variables out of the run's environment (it prints their names, never their values): no request
  can reach a model or a vendor.
- Projects are named `sweep_qa115 …` and removed at the end through the app (Open Project, Delete), then from the
  Recycle Bin by their exact ids. The projects folder is shared with every other app on the PC: nothing else is touched.
  The link scheme's registry key is removed again when the run made it, and `rerun.ps1` removes the test identity's own
  app folder (`%LOCALAPPDATA%\com.artdaddy.qa.estimate`) after keeping its log with the report.
- The app opens its MCP door on port 19787 while it runs, as any ArtDaddy does; the lane never calls it.

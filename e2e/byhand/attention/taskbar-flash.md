# By hand: the Dock bounce on macOS, and a look at the Windows taskbar (art-daddy/backlog#333)

When ArtDaddy starts waiting on the person and its window is not in front, it asks the system to call them: on
Windows the taskbar button flashes until the window is brought to the front, on macOS the Dock icon bounces until
the app is active, on Linux the window is marked urgent. With the window in front nothing is asked.

The Windows side is checked by `e2e/desktop/attention/qa.mjs` (and the builder's `run.mjs`): what the Windows shell
is told, the app's own record, and the taskbar button's pixels. macOS cannot be checked there: this script is that
check, done by a person (or an AI agent's computer use) on a Mac. The last section is an optional human look at the
Windows taskbar. Run it from this page, step by step, not from memory. About 15 minutes.

## Before you start

- Rules: one real-app run at a time on a shared machine; never drive an installed ArtDaddy; never call a paid
  tool or send a prompt to the assistant (nothing here needs the assistant).
- A dev build of this branch, under its own identity so it does not share the installed app's link and storage:
  `TAURI_CONFIG='{"identifier":"com.artdaddy.qa.attention-qa","plugins":{"deep-link":{"desktop":{"schemes":["artdaddy-qa-attention-qa"]}}}}' npx tauri dev`
  from this worktree. Name the build in the receipt: `git rev-parse HEAD`, `git status --short` (empty), and the
  version in About ArtDaddy.
- A video that does not fit a 9:16 project, made with the bundled ffmpeg:
  `src-tauri/binaries/artdaddy-ffmpeg-<target triple> -f lavfi -i testsrc2=s=1920x1080:r=30:d=5 -pix_fmt yuv420p wide.mp4`
  in a folder you can see in Finder (for example `~/Desktop/sweep_qa97/`).
- Dock settings as they are (do not turn on "Minimise windows into application icon" or hide the Dock).

## macOS steps (each with what must be true after it)

1. In ArtDaddy: File > New Project…, name `sweep_qa97 mac`, Aspect `9:16`, Create.
   - True: an empty timeline; the project is 1080 x 1920 (the canvas size in the project settings).
2. Click a Finder window so that Finder is the active app. Keep ArtDaddy's timeline visible beside or behind it.
   - True: the menu bar says Finder. ArtDaddy's Dock icon is still, with its running dot.
3. Drag `wide.mp4` from Finder and drop it on ArtDaddy's first video track, without clicking ArtDaddy first.
   - True: within a second ArtDaddy's Dock icon starts bouncing, and keeps bouncing while you watch for 10
     seconds (a bounce that stops by itself after one hop is the old kind of request: a FAIL). In ArtDaddy's
     window a box "Clip and project differ" asks "Change the project to match the clip?" with Keep Current and
     Change to Match. Time from the drop to the first bounce.
   - If ArtDaddy became the active app by itself when the file was dropped, nothing should bounce: write that
     down, and repeat this step with the ArtDaddy window minimised to the Dock (the drop then needs the
     spring-loaded Dock icon: hold the file over the icon until the window opens, then drop on the timeline).
4. Click ArtDaddy's Dock icon.
   - True: ArtDaddy comes to the front and the bouncing stops at once. The box is still there.
5. Click Keep Current.
   - True: the clip is on the timeline; the project is still 1080 x 1920.
6. With ArtDaddy the active app: Edit > Undo (the clip goes). A project asks once, so bring the question back: View >
   Show Inspector, and under Project > Canvas click "Ask me" at "When a clip doesn't fit". Then drag `wide.mp4` onto the
   track again.
   - True: the same box appears and the Dock icon does not bounce at all (the person is right there).
7. Click Change to Match.
   - True: the project is 1920 x 1080 and the clip is on the timeline.
8. File > Export Video (.mp4)…, Export, save as `~/Desktop/sweep_qa97/quit.mp4`. While it says
   "Rendering and encoding", click Finder, then right-click ArtDaddy's Dock icon and choose Quit.
   - Write down what happens: whether ArtDaddy asks "An export is still running. Quit and stop it?", and whether
     the Dock icon bounces while it asks. Then click the Dock icon and answer Cancel.
   - True: the export goes on (the percentage keeps rising) and ArtDaddy stays open. (On Windows, closing from
     the taskbar asks this question and flashes; whether macOS's Quit goes the same way is what this step finds.)
9. Let the export finish or press Cancel render, then click Close.

## Linux (optional, if a Linux desktop is at hand)

Steps 1 to 7 with the desktop's file manager instead of Finder. True at step 3: the window list or taskbar marks
ArtDaddy as wanting attention (how depends on the desktop); at step 4 the mark goes once ArtDaddy is in front.

## Windows (optional): a person's look at the taskbar

`qa.mjs` compares the taskbar button's pixels while it flashes and after the person is back
(`reports/qa/attention/qa-pr-<stamp>/taskbar/`). For a person's eye: run
`node --experimental-websocket e2e/desktop/attention/qa.mjs --only approval` inside the real-app slot and watch the
taskbar while it says `--- approval`.

- True: the "ArtDaddy QA (test)" button flashes (its colour changes on and off) once the approval lands behind
  the test window, and is still the moment the lane brings ArtDaddy back to the front.

## Clean-up

In ArtDaddy: File > Close Project, then File > Open Project…, the bin icon on `sweep_qa97 mac`, OK. Remove that one
item from the Trash (or the Recycle Bin), and delete `~/Desktop/sweep_qa97/`.

## Record

In the receipt: the build, the machine and OS version, each step pass or fail (with a screen recording of steps 3
and 4 if you can), the time at step 3, and what step 8 found.

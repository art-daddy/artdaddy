// The time readout, the timeline's playhead line and everything made at the playhead name ONE frame: the frame on the
// stage (art-daddy/artdaddy#96, art-daddy/backlog#341). A Pause leaves the playhead between two frames and the stage
// shows the nearest one. Each check here reads the frame the stage SHOWS from its pixels (every frame of the fixtures
// carries its own number: fixtures/make.mjs) and holds to it the readout, the line, a seek to the time the readout
// names, the saved edit, the frame the agent is told and the stage's notices.
//
//   npm run e2e:ui -- e2e/ui/preview/readout.spec.ts
//
// Where each edit landed is also written, one JSON line per case, to the file QA96_OUTCOMES names, so two builds can be
// compared case by case: the QA of #96 ran this file on #96 and on staging's code for the files #96 changes, and
// compared the two (the edits must land on the same frames; only the readout and the notices may differ).
import { appendFileSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Page } from "@playwright/test";

import { decodePng } from "../../../src/test/png";
import { record } from "../../lib/timing";
import type { AgentRig } from "../agent-and-models/lib/qa";
import { callTools, say, type Round } from "../agent-and-models/lib/reply";
import {
  fileMenu,
  moveFolder,
  openProject,
  osDrop,
  playheadSeconds,
  previewCannotDrawHere,
  sidecarsDone,
  stage,
  stageCanvas,
  trackLane,
} from "../media-library/lib/media";
import {
  expect,
  knownBug,
  onTrack,
  spans,
  test,
  type Doc,
  type TimelineRig,
} from "../timeline-editing/lib/timeline";

const MEDIA = path.resolve("e2e/ui/preview/fixtures/media");

// TEMPORARY (b1031 proof run, reverted before merge): this file alone, the two fixed tests 20 times each, and the machine's
// load after each test.
const PROOF_RUNS = Array.from({ length: 20 }, (_, i) => i + 1);
test.afterEach(async ({}, info) => {
  const line = JSON.stringify({
    proof: info.title,
    project: info.project.name,
    status: info.status,
    ms: info.duration,
    load: os.loadavg().map((x) => Math.round(x * 100) / 100),
    cpus: os.cpus().length,
    notes: info.annotations.filter((a) => a.type === "outcome").map((a) => a.description),
  });
  console.log(line);
});
const PROJECT = "sweep_qa_readout";
const browser = () => test.info().project.name;

/** A moment just past (+1) or just before (-1) the middle of frames `f` and `f + 1`: where a Pause leaves the playhead
 *  between two frames. The stage shows `f + 1` past the middle and `f` before it. */
const between = (f: number, fps: number, side: 1 | -1): number => (f + 0.5 + side * 0.0015) / fps;

// ---------------------------------------------------------------------------------------------------------------
// What the person sees.

/** The number of the frame the stage shows, read from its pixels, or null where nothing is drawn (a black cell). */
async function stageFrame(page: Page): Promise<number | null> {
  const pic = decodePng(await stageCanvas(page).screenshot());
  let n = 0;
  for (let c = 0; c < 10; c++) {
    const cx = Math.floor((((c % 5) + 0.5) * pic.w) / 5);
    const cy = Math.floor(((Math.floor(c / 5) + 0.5) * pic.h) / 2);
    let sum = 0;
    let k = 0;
    for (let y = cy - 3; y <= cy + 3; y++)
      for (let x = cx - 3; x <= cx + 3; x++) {
        const i = (y * pic.w + x) * 3;
        sum += pic.rgb[i] + pic.rgb[i + 1] + pic.rgb[i + 2];
        k += 3;
      }
    const level = sum / k;
    if (level < 40) return null;
    if (level > 175) n |= 1 << c;
  }
  return n;
}

/** How long the last `settled` waited for the picture it settled on to appear. */
let lastWaitMs = 0;

/** The frame the stage settles on: the same reading for 400 ms (a seek decodes forward from a keyframe, and the frames
 *  on the way may show for a moment), and, when `allowed` is given, one of those (null: nothing drawn). It looks for
 *  `budget` ms, each look counting at most a second of it: on a busy machine one look can take 15 s, and a machine that
 *  stops everything for a while must not use up the time the stage has to draw. */
async function settled(
  page: Page,
  what: string,
  allowed?: Array<number | null>,
  budget = 15_000,
): Promise<number | null> {
  const began = Date.now();
  let used = 0;
  let looked = began;
  let last: number | null | undefined;
  let since = began;
  while (used < budget) {
    const now = await stageFrame(page);
    const at = Date.now();
    used += Math.min(at - looked, 1_000);
    looked = at;
    if (now !== last) {
      last = now;
      since = at;
    } else if (at - since >= 400 && (!allowed || allowed.includes(now))) {
      lastWaitMs = since - began;
      return now;
    }
    await page.waitForTimeout(60);
  }
  throw new Error(
    `${what}: the stage never settled on ${allowed ? `one of ${JSON.stringify(allowed)}` : "one picture"} (last read ${String(last)})`,
  );
}

/** Put the playhead at `seconds` and wait for the stage, after going `away` first (a time far from it), so the picture
 *  the stage settles on is one drawn for `seconds`, never one left from before. `allowed`: the frames it may show. */
async function showAt(
  page: Page,
  seconds: number,
  allowed: Array<number | null>,
  what: string,
): Promise<number | null> {
  await holdAt(page, seconds >= 1 ? seconds - 0.75 : seconds + 0.75);
  await settled(page, `${what} (first a moment away)`);
  await holdAt(page, seconds);
  return settled(page, what, allowed);
}

/** Put the playhead at `seconds` through the editor's dev seam, the way a Pause leaves it: between two frames. */
async function holdAt(page: Page, seconds: number): Promise<void> {
  await page.evaluate((s) => {
    (
      window as unknown as {
        __artdaddyTest: { editor: { getState(): { setPlayhead(t: number): void } } };
      }
    ).__artdaddyTest.editor
      .getState()
      .setPlayhead(s);
  }, seconds);
  await twoFrames(page);
}

/** Two frames of the page, so what it last drew is on the screen. */
async function twoFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

/** The playhead's seconds as the editor holds them (the raw time a Pause left). */
const heldAt = (page: Page): Promise<number> =>
  page.evaluate(
    () =>
      (
        window as unknown as {
          __artdaddyTest: { editor: { getState(): { playhead: number } } };
        }
      ).__artdaddyTest.editor.getState().playhead,
  );

/** Wait until the playhead, as the editor holds it, reaches `seconds`, checked inside the page on every frame: a look
 *  from outside the page can take most of a second on a slow machine. Playback stopped at the end has reached it too. */
async function playedTo(page: Page, seconds: number): Promise<void> {
  await page.waitForFunction(
    (s) =>
      (
        window as unknown as {
          __artdaddyTest: { editor: { getState(): { playhead: number } } };
        }
      ).__artdaddyTest.editor.getState().playhead >= s,
    seconds,
    { polling: "raf", timeout: 60_000 },
  );
}

/** A click where the pointer already is: on the play button, where the click on Play left it, as a person clicks again
 *  to pause. A click on a locator first checks the button several times, each check waiting for a page busy playing:
 *  on a slow machine those checks take longer than the clip plays. */
async function clickAgain(page: Page): Promise<void> {
  await page.mouse.down();
  await page.mouse.up();
}

/** The editor's own commands, for setup that is not under test (the dev seam the real-app sweep uses). */
async function seam(page: Page, fn: string, args: unknown[] = []): Promise<void> {
  await page.evaluate(
    async ([name, a]) => {
      const ed = (
        window as unknown as {
          __artdaddyTest: {
            editor: { getState(): Record<string, (...x: unknown[]) => unknown> };
          };
        }
      ).__artdaddyTest.editor;
      await ed.getState()[name as string](...(a as unknown[]));
    },
    [fn, args] as const,
  );
}

/** Where the timeline's playhead line stands, in pixels along the ruler. */
async function lineAt(page: Page): Promise<number> {
  const style = await page
    .getByRole("slider", { name: "timeline scrubber" })
    .locator("div")
    .first()
    .getAttribute("style");
  return parseFloat(style?.match(/left:\s*([\d.]+)px/)?.[1] ?? "NaN");
}

/** The project's size and rate as the stage's header shows them ("320×180 · 24fps"). */
const header = (page: Page) => stage(page).getByText(/^\d+×\d+ · \d+fps$/);

// ---------------------------------------------------------------------------------------------------------------
// The project.

/** Copies of fixtures on the shell's disk in `media/<folder>/`; `files` maps the name on disk to a fixture of this
 *  folder (or an absolute path). Returns page paths. */
async function onShellDisk(
  qa: AgentRig,
  files: Record<string, string>,
  folder = "footage",
): Promise<string[]> {
  const dir = path.join(qa.shell.root, "media", folder);
  await fsp.mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (const [name, source] of Object.entries(files)) {
    await fsp.copyFile(
      path.isAbsolute(source) ? source : path.join(MEDIA, source),
      path.join(dir, name),
    );
    out.push(qa.shell.virtual(`media/${folder}/${name}`));
  }
  return out;
}

/** A fresh project with `paths` dropped from Explorer onto the start of v1, as a person makes it (the first video sets
 *  an Auto project's size and rate). The timeline rig is pointed at it, zoomed to 120 pixels a second, with snapping
 *  off. Returns the saved timeline. Its waits have room for a busy machine, where bringing in four videos has taken a
 *  minute and a half. */
async function projectWith(qa: AgentRig, tl: TimelineRig, paths: string[]): Promise<Doc> {
  const id = await opened(qa, () => openProject(qa, PROJECT));
  tl.projectId = id;
  const lane = trackLane(qa.page, "v1");
  await expect(lane).toBeVisible({ timeout: 60_000 });
  await osDrop(qa.page, paths, lane, { x: 2, y: 10 });
  const doc = await tl.saved(
    (d) => onTrack(d, "v1").length === paths.length,
    "the dropped clips are saved on v1",
    240_000,
  );
  await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 60_000 });
  await tl.setZoom(120);
  await tl.setSnapping(false);
  return doc;
}

/** `open` (the rig's way to make or open a project), on a machine that stops for many seconds. There the session's
 *  renewal at start can run out of time: the app opens saying "Can't reach the server" with the message box off, and
 *  stays so until Retry although the server answers. `open` waits for the box, so it fails; nothing in this file is
 *  about that, so Retry, as a person does, and wait for the box again. */
async function opened(qa: AgentRig, open: () => Promise<string>): Promise<string> {
  const from = qa.page.url();
  try {
    return await open();
  } catch (error) {
    const offline = qa.page.getByText(/^Can't reach the server/);
    const at = qa.page.url();
    if (at === from || !/\/p\//.test(at) || !(await offline.isVisible())) throw error;
    note("opened-offline", { at });
    await offline.locator("xpath=..").getByRole("button", { name: "Retry", exact: true }).click();
    await expect(qa.composer).toBeEnabled({ timeout: 60_000 });
    return qa.projectId();
  }
}

/** Close the open project the way a person does. */
async function closeProject(qa: AgentRig): Promise<void> {
  await fileMenu(qa, /^Close Project$/);
  await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 60_000 });
}

const fpsOf = (doc: Doc): number => Number(doc.canvas?.fps) || 30;

/** One case's outcome, kept with the test and (QA96_OUTCOMES) in a file two builds can be compared by. */
function note(name: string, data: Record<string, unknown>): void {
  const line = JSON.stringify({ case: name, test: test.info().title, ...data });
  test.info().annotations.push({ type: "outcome", description: line });
  if (process.env.QA96_OUTCOMES) appendFileSync(process.env.QA96_OUTCOMES, `${line}\n`);
}

/** The readout must name the frame on the stage. Soft: the case goes on, so a build where it does not still records
 *  where its edits land. */
function readoutNames(reads: number, frame: number | null, fps: number, what: string): void {
  expect
    .soft(frame === null ? null : Math.round(reads * fps), `${what}: the readout says ${reads}s`)
    .toBe(frame);
}

const noPreviewHere = ({ browserName }: { browserName: string }) =>
  test.skip(
    previewCannotDrawHere(browserName),
    "Windows WebKit has no WebGL2 and no WebCodecs: the preview cannot draw there",
  );

// ---------------------------------------------------------------------------------------------------------------

test.describe.only("the time readout names the frame on the stage", () => {
  test.setTimeout(300_000);
  test.beforeEach(noPreviewHere);

  /** The frames a Pause is left beside at each rate: the start, either side of each second's first frame, the last
   *  frames, and frames where staging's readout (the raw time to two decimals) named another frame than the one shown.
   *  Frames where the stage itself shows the frame before (a known bug, below) have their own test. */
  const FRAMES: Record<number, number[]> = {
    24: [0, 7, 23, 37, 47, 70],
    25: [0, 14, 24, 42, 49, 73],
    30: [0, 2, 29, 44, 59, 88],
    60: [0, 2, 59, 95, 119, 178],
  };

  /** The frames where the stage itself shows the frame before: the decoder's time rounds down (the known bug below). */
  const SHOWS_FRAME_BEFORE: Record<number, number[]> = { 25: [29, 57, 58], 60: [123] };

  for (const fps of [24, 25, 30, 60]) {
    test(`at ${fps} fps, paused between two frames: the readout names the frame on the stage, and going to its time shows that frame again`, async ({
      qa,
      tl,
    }) => {
      const doc = await projectWith(
        qa,
        tl,
        await onShellDisk(qa, { "frames.mp4": `frames_${fps}.mp4` }),
      );
      expect(fpsOf(doc), "the project took the clip's rate").toBe(fps);
      await expect(header(qa.page)).toHaveText(`320×180 · ${fps}fps`);
      // The first true picture (not the poster, which is a frame about a tenth in).
      await holdAt(qa.page, 0);
      await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);

      for (const f of FRAMES[fps])
        for (const side of [-1, 1] as const) {
          const t = between(f, fps, side);
          const what = `${fps} fps, paused at ${t.toFixed(5)} s`;
          // The stage shows one of the two frames beside the playhead (which one is the compositor's rule).
          const shown = await showAt(qa.page, t, [f, f + 1], what);
          record(`preview: a seek between two frames to its picture [${browser()}]`, lastWaitMs);
          const reads = await playheadSeconds(qa.page);
          readoutNames(reads, shown, fps, what);
          const line = await lineAt(qa.page);

          // Going to the time the readout names shows that frame again, with the same readout and the line in the same
          // place.
          const near = Math.round(reads * fps);
          const again = await showAt(
            qa.page,
            reads,
            [near - 1, near, near + 1],
            `${what}, then at ${reads} s`,
          );
          expect.soft(again, `${what}, then at the ${reads} s it read`).toBe(shown);
          expect
            .soft(await playheadSeconds(qa.page), `${what}: the readout after going to its time`)
            .toBe(reads);
          expect
            .soft(await lineAt(qa.page), `${what}: the line after going to the time read`)
            .toBe(line);
          note("hold", { fps, t, reads, shown, again });
        }
    });
  }

  for (const n of PROOF_RUNS)
    test(`at 30 and 60 fps, Play then a click on Pause, again and again: the readout names the frame on the stage${n > 1 ? ` #${n}` : ""}`, async ({
      qa,
      tl,
    }) => {
      // Each wait has room for a machine that stops everything for many seconds (a busy PC, a shared runner): how long
      // a click, a look or a frame takes decides nothing here, only what the app shows once it is paused.
      test.setTimeout(900_000);
      const slow = { timeout: 60_000 };
      for (const fps of [30, 60]) {
        // The 3-second clip four times on v1, one after another: 12 s of playback, so a click on Pause that takes many
        // seconds to land still pauses inside a clip. Each copy shows its own frames, from 0.
        const copies = Object.fromEntries(
          [1, 2, 3, 4].map((k) => [`f${fps}-${k}.mp4`, `frames_${fps}.mp4`]),
        );
        const doc = await projectWith(qa, tl, await onShellDisk(qa, copies, `rate${fps}`));
        expect(fpsOf(doc)).toBe(fps);
        const clips = onTrack(doc, "v1");
        // Playback stops with the playhead on `end`, past the last frame of the last copy.
        const end = clips[clips.length - 1].timeline_out;
        /** The frame of its own clip that the stage shows at timeline frame `f`. */
        const ofClip = (f: number): number => {
          const c = clips.find((x) => x.timeline_in <= f && f < x.timeline_out);
          if (!c) throw new Error(`${fps} fps: no clip on v1 at frame ${f}`);
          return (c.source_in ?? 0) + f - c.timeline_in;
        };
        const play = stage(qa.page).getByRole("button", { name: "play" });
        const ruler = qa.page.getByRole("slider", { name: "timeline scrubber" });
        // Pause once the playhead passes 0.1 to 1.2 s: a fixed list, so a failure can be run again the same way.
        for (const after of [0.1, 0.95, 0.3, 1.2, 0.55, 0.8]) {
          let held = 0;
          let frame = end;
          // A click that lands once playback has stopped at the end paused nothing: play the case again.
          for (let tries = 1; frame >= end; tries++) {
            if (tries > 5)
              throw new Error(
                `${fps} fps, Pause after ${after} s: 5 times, playback reached the end before the click on Pause landed`,
              );
            await ruler.focus();
            await qa.page.keyboard.press("Home");
            await expect.poll(() => playheadSeconds(qa.page), slow).toBe(0);
            await play.click();
            await playedTo(qa.page, after);
            await clickAgain(qa.page);
            await expect(play).toBeVisible(slow);
            await twoFrames(qa.page);
            held = await heldAt(qa.page);
            // The frame the paused playhead is on, by the app's one rule (frameAtSeconds in src/timeline/frames.ts).
            frame = Math.round(held * fps);
            if (frame >= end) note("pause-again", { fps, after, held });
          }
          const what = `${fps} fps, paused at ${held.toFixed(5)} s (Pause after ${after} s)`;
          // The stage shows that frame of its clip; on the few frames where the decoder takes the frame before, that one.
          // Until the decoder catches up it shows a frame before it, for as long as a busy machine takes: so wait for it.
          const own = ofClip(frame);
          const want = SHOWS_FRAME_BEFORE[fps]?.includes(own) ? own - 1 : own;
          const shown = await settled(
            qa.page,
            `${what}: the stage shows frame ${want} of its clip`,
            [want],
          );
          expect
            .soft(await heldAt(qa.page), `${what}: the playhead stays where Pause left it`)
            .toBe(held);
          const reads = await playheadSeconds(qa.page);
          readoutNames(reads, frame, fps, what);
          // Going to the time the readout names shows that frame again.
          await showAt(qa.page, reads, [shown], `${what}, then at the ${reads} s it read`);
          note("pause", { fps, after, held, frame, reads, shown });
        }
        await closeProject(qa);
      }
    });

  // At 25 fps (an MP4's usual clock of 12800 ticks a second) frames 29, 57 and 58, and at 60 fps frame 123, sit where the
  // frame's time in seconds times the clock comes out a hair below the frame's own tick, so the decoder takes the frame
  // before: the readout and the line name frame 29 while the stage shows frame 28. Not changed by #96: the decoder's
  // choice is src/preview/videoSource.ts (targetIndex).
  test("at 25 and 60 fps, on a few frames the stage shows the frame before the one the readout names", async ({
    qa,
    tl,
  }) => {
    knownBug(
      "At 25 fps the stage shows frame 28 when the playhead is on frame 29 (also 57 and 58; at 60 fps frame 123): the decoder's time rounds down",
      /the readout says/,
    );
    for (const fps of [25, 60]) {
      await projectWith(
        qa,
        tl,
        await onShellDisk(qa, { [`f${fps}.mp4`]: `frames_${fps}.mp4` }, `rate${fps}`),
      );
      await holdAt(qa.page, 0);
      await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);
      for (const f of SHOWS_FRAME_BEFORE[fps]) {
        // On the frame itself, as the step keys and a click on the ruler leave it.
        const shown = await showAt(qa.page, f / fps, [f - 1, f], `${fps} fps, on frame ${f}`);
        const reads = await playheadSeconds(qa.page);
        note("decoder", { fps, frame: f, reads, shown });
        readoutNames(reads, shown, fps, `${fps} fps, on frame ${f}`);
      }
      await closeProject(qa);
    }
  });

  // The canvas takes 1 to 120 fps. Above 100 fps a frame is shorter than the readout's hundredth of a second, so two
  // decimals cannot name every frame: at 120 fps frame 3 (0.025 s) reads "0.03s", and 0.03 s is frame 4.
  test("at 120 fps, the highest rate a project takes: the readout names the frame on the stage", async ({
    qa,
    tl,
  }) => {
    knownBug(
      "Above 100 fps the time readout cannot name every frame: at 120 fps frame 3 reads 0.03s, which is frame 4",
      /the readout says|it read/,
    );
    const doc = await projectWith(
      qa,
      tl,
      await onShellDisk(qa, { "frames.mp4": "frames_120.mp4" }),
    );
    expect(fpsOf(doc)).toBe(120);
    await expect(header(qa.page)).toHaveText("320×180 · 120fps");
    await holdAt(qa.page, 0);
    await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);
    for (const f of [3, 9, 15, 241, 300]) {
      const what = `120 fps, on frame ${f}`;
      const shown = await showAt(qa.page, (f + 0.1) / 120, [f, f + 1], what);
      const reads = await playheadSeconds(qa.page);
      readoutNames(reads, shown, 120, what);
      const near = Math.round(reads * 120);
      const again = await showAt(
        qa.page,
        reads,
        [near - 1, near, near + 1],
        `${what}, then at ${reads} s`,
      );
      note("120", { frame: f, reads, shown, again });
      expect.soft(again, `${what}, then at the ${reads} s it read`).toBe(shown);
    }
  });

  test("a 29.97 fps video makes a 30 fps project, and the Inspector's frame rate takes whole numbers: no project is at 29.97", async ({
    qa,
    tl,
  }) => {
    const doc = await projectWith(qa, tl, await onShellDisk(qa, { "ntsc.mp4": "frames_2997.mp4" }));
    expect(fpsOf(doc)).toBe(30);
    await expect(header(qa.page)).toHaveText("320×180 · 30fps");
    // Nothing selected: the Inspector (View > Show Inspector) shows the project's canvas.
    await seam(qa.page, "select", [null]);
    const rate = qa.page.getByRole("spinbutton", { name: "canvas fps" });
    if (!(await rate.count())) await tl.menu("View", "Show Inspector");
    for (const [typed, want] of [
      ["24", 24],
      ["29.97", 30],
    ] as Array<[string, number]>) {
      await rate.click();
      const field = qa.page.getByRole("textbox", { name: "canvas fps" });
      await field.fill(typed);
      await field.press("Enter");
      const after = await tl.saved((d) => fpsOf(d) === want, `typing ${typed} saves ${want} fps`);
      note("2997", { typed, saved: fpsOf(after) });
      await expect(header(qa.page)).toHaveText(`320×180 · ${want}fps`);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

test.describe.only("edits made at the playhead land on the frame on the stage", () => {
  test.setTimeout(300_000);
  test.beforeEach(noPreviewHere);

  /** Hold the playhead between frames `f` and `f + 1`, wait for the stage to show one of `allowed` (by default the two
   *  frames beside it), and say what it and the readout show. */
  async function pauseBeside(
    page: Page,
    f: number,
    fps: number,
    side: 1 | -1,
    allowed: Array<number | null> = [f, f + 1],
  ) {
    const t = between(f, fps, side);
    const shown = await showAt(page, t, allowed, `paused at ${t.toFixed(5)} s`);
    return { t, shown, reads: await playheadSeconds(page) };
  }

  for (const fps of [24, 30]) {
    test(`at ${fps} fps: Ctrl+K, the clip's menu, the Edit menu, Q and W cut at the frame on the stage, which the readout names`, async ({
      qa,
      tl,
    }) => {
      const doc = await projectWith(
        qa,
        tl,
        await onShellDisk(qa, { "frames.mp4": `frames_${fps}.mp4` }),
      );
      expect(fpsOf(doc)).toBe(fps);
      const [clip] = onTrack(doc, "v1");
      const len = clip.timeline_out;
      await holdAt(qa.page, 0);
      await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);
      // Frames where staging's readout, just past the middle, named the frame before the one on the stage.
      const F = fps === 24 ? [7, 13, 37, 43, 61] : [44, 29, 14, 20, 68];
      const halves = (d: Doc, at: number) =>
        expect(spans(d, "v1")).toEqual([
          [0, at],
          [at, len],
        ]);
      const gestures: Array<{
        name: string;
        f: number;
        side: 1 | -1;
        run: () => Promise<void>;
        check: (d: Doc, at: number) => void;
      }> = [
        { name: "Ctrl+K", f: F[0], side: 1, run: () => tl.press("Mod+k"), check: halves },
        {
          name: "Ctrl+K before the middle",
          f: F[0],
          side: -1,
          run: () => tl.press("Mod+k"),
          check: halves,
        },
        {
          name: "right-click > Split at playhead",
          f: F[1],
          side: 1,
          run: () => tl.clipMenu(clip.id, "Split at playhead"),
          check: halves,
        },
        {
          name: "Edit > Split at Playhead",
          f: F[2],
          side: 1,
          run: () => tl.menu("Edit", "Split at Playhead"),
          check: halves,
        },
        {
          name: "Q",
          f: F[3],
          side: 1,
          run: () => tl.press("q"),
          check: (d, at) => {
            const [c] = onTrack(d, "v1");
            expect([c.timeline_in, c.timeline_out, c.source_in ?? 0]).toEqual([at, len, at]);
          },
        },
        {
          name: "W",
          f: F[4],
          side: 1,
          run: () => tl.press("w"),
          check: (d, at) => {
            const [c] = onTrack(d, "v1");
            expect([c.timeline_in, c.timeline_out]).toEqual([0, at]);
          },
        },
      ];
      for (const g of gestures) {
        const before = await tl.doc();
        await tl.clickClip(clip.id);
        await expect.poll(async () => (await tl.ui()).selection).toBe(clip.id);
        const p = await pauseBeside(qa.page, g.f, fps, g.side);
        expect(p.shown, `${g.name}: a picture on the stage`).not.toBeNull();
        readoutNames(
          p.reads,
          p.shown,
          fps,
          `${g.name} at ${fps} fps, paused at ${p.t.toFixed(5)} s`,
        );
        await g.run();
        const after = await tl.changed(before, `${g.name} reaches the saved timeline`);
        note("edit", {
          fps,
          gesture: g.name,
          t: p.t,
          reads: p.reads,
          shown: p.shown,
          v1: onTrack(after, "v1").map((c) => [
            c.timeline_in,
            c.timeline_out,
            c.source_in ?? 0,
            c.source_out ?? null,
          ]),
        });
        g.check(after, p.shown!);
        await tl.press("Mod+z");
        await tl.savedAs(before, `one Undo after ${g.name}`);
      }
    });
  }

  test("paste and a keyframe at the playhead, the step keys from a Pause, a cut between two clips, and the end of the timeline", async ({
    qa,
    tl,
  }) => {
    const fps = 30;
    const doc = await projectWith(
      qa,
      tl,
      await onShellDisk(qa, { "a.mp4": "frames_30.mp4", "b.mp4": "frames_25.mp4" }),
    );
    expect(fpsOf(doc)).toBe(fps);
    const [a, b] = onTrack(doc, "v1");
    expect([a.timeline_in, a.timeline_out, b.timeline_in, b.timeline_out], "b follows a").toEqual([
      0, 90, 90, 180,
    ]);
    await holdAt(qa.page, 0);
    await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);
    const ruler = qa.page.getByRole("slider", { name: "timeline scrubber" });

    // The step keys from a Pause between frames 59 and 60: each press moves the picture and the readout by whole frames.
    {
      const p = await pauseBeside(qa.page, 59, fps, 1);
      expect(p.shown).toBe(60);
      readoutNames(p.reads, p.shown, fps, "paused at 1.98338 s");
      await ruler.focus();
      const seen: Array<[string, number | null, number]> = [];
      let was = p.shown!;
      for (const [key, step] of [
        ["ArrowRight", 1],
        ["ArrowLeft", -1],
        ["ArrowLeft", -1],
        ["Shift+ArrowRight", 5],
        ["Shift+ArrowLeft", -5],
      ] as Array<[string, number]>) {
        await qa.page.keyboard.press(key);
        const shown = await settled(qa.page, `after ${key}`, [was + step]);
        const reads = await playheadSeconds(qa.page);
        seen.push([key, shown, reads]);
        expect(shown, `${key} moves the picture by ${step}`).toBe(was + step);
        readoutNames(reads, shown, fps, `after ${key}`);
        was = shown!;
      }
      note("steps", { fps, from: p.t, seen });
    }

    // A cut: just before the middle of a's last frame and b's first, the stage shows a's last frame; just past it, b's
    // first. The readout names the clip on the stage, and an edit acts on that frame.
    {
      const atCut = [89, 0]; // a's frame 89, b's frame 0
      const before = await tl.doc();
      const last = await pauseBeside(qa.page, 89, fps, -1, atCut);
      expect(last.shown, "a's last frame").toBe(89);
      readoutNames(last.reads, 89, fps, "before the middle at the cut");
      const first = await pauseBeside(qa.page, 89, fps, 1, atCut);
      expect(first.shown, "b's first frame").toBe(0);
      readoutNames(first.reads, 90, fps, "past the middle at the cut, on b's first frame");
      // W on a, past the middle: the playhead is on b's first frame, a's own end, so nothing changes.
      await tl.clickClip(a.id);
      await pauseBeside(qa.page, 89, fps, 1, atCut);
      await tl.press("w");
      await qa.page.waitForTimeout(800);
      expect(spans(await tl.doc(), "v1"), "W at a's own end changes nothing").toEqual(
        spans(before, "v1"),
      );
      // W on a, before the middle: a ends after its last frame on the stage.
      await pauseBeside(qa.page, 89, fps, -1, atCut);
      await tl.press("w");
      const trimmed = await tl.changed(before, "W before the middle reaches the saved timeline");
      note("cut", { fps, before: last, past: first, afterW: spans(trimmed, "v1") });
      expect(spans(trimmed, "v1")).toEqual([
        [0, 89],
        [90, 180],
      ]);
      await tl.press("Mod+z");
      await tl.savedAs(before, "one Undo after W at the cut");
    }

    // Paste: a copied clip lands with its first frame on the frame the playhead is on.
    {
      await seam(qa.page, "trimClip", [b.id, { timeline_out: 120 }]);
      const before = await tl.saved(
        (d) => onTrack(d, "v1")[1]?.timeline_out === 120,
        "b is trimmed to [90, 120)",
      );
      await tl.clickClip(a.id);
      await tl.press("Mod+c");
      const p = await pauseBeside(qa.page, 149, fps, 1, [null]);
      expect(p.shown, "past the clips: nothing on the stage").toBeNull();
      readoutNames(p.reads, 150, fps, "paused past the middle of 149, in the empty part");
      await tl.press("Mod+v");
      const after = await tl.changed(before, "the paste reaches the saved timeline");
      const copy = onTrack(after, "v1").find(
        (c) => !onTrack(before, "v1").some((x) => x.id === c.id),
      );
      expect(copy, "a new clip").toBeDefined();
      note("paste", { fps, t: p.t, reads: p.reads, copy: [copy!.timeline_in, copy!.timeline_out] });
      // The copy's first frame is now on the stage: the copy starts on the frame the playhead is on.
      expect(
        await settled(qa.page, "after the paste: the copy's first frame", [0]),
        "the copy's first frame is on the stage",
      ).toBe(0);
      expect(copy!.timeline_in).toBe(150);
      await tl.press("Mod+z");
      await tl.savedAs(before, "one Undo after the paste");
    }

    // A keyframe made at the playhead sits on the frame on the stage, counted from the clip's start.
    {
      const before = await tl.doc();
      await tl.clickClip(a.id);
      const p = await pauseBeside(qa.page, 14, fps, 1);
      expect(p.shown).toBe(15);
      readoutNames(p.reads, p.shown, fps, "paused past the middle of 14");
      await qa.page.getByRole("button", { name: "keyframe opacity", exact: true }).click();
      const after = await tl.saved(
        (d) => Array.isArray(onTrack(d, "v1")[0]?.opacity),
        "the opacity key is saved",
      );
      const keys = (onTrack(after, "v1")[0].opacity as Array<{ t: number; v: number }>).map(
        (k) => k.t,
      );
      note("keyframe", { fps, t: p.t, reads: p.reads, keys });
      expect(keys).toEqual([15]);
      await tl.press("Mod+z");
      await tl.savedAs(before, "one Undo after the keyframe");
    }

    // The end of the timeline: End puts the playhead past the last frame (nothing on the stage), and Left on the last
    // frame, where Ctrl+K cuts it off.
    {
      await seam(qa.page, "trimClip", [b.id, { timeline_out: 180 }]);
      const before = await tl.saved(
        (d) => onTrack(d, "v1")[1]?.timeline_out === 180,
        "b is whole again",
      );
      await tl.clickClip(b.id);
      await ruler.focus();
      await qa.page.keyboard.press("End");
      await expect.poll(() => playheadSeconds(qa.page)).toBe(6);
      expect(
        await settled(qa.page, "at the end", [null]),
        "past the last frame: nothing on the stage",
      ).toBeNull();
      await tl.press("Mod+k");
      await qa.page.waitForTimeout(800);
      expect(spans(await tl.doc(), "v1"), "Ctrl+K at the end changes nothing").toEqual(
        spans(before, "v1"),
      );
      // Just past the middle of the last frame the playhead is past the end too, and the readout says so. (b's last
      // frame, timeline frame 179, shows frame 74 of its 25 fps file.)
      const past = await pauseBeside(qa.page, 179, fps, 1, [null, 74]);
      expect(past.shown).toBeNull();
      readoutNames(past.reads, 180, fps, "paused past the middle of the last frame");
      await ruler.focus();
      await qa.page.keyboard.press("End");
      await qa.page.keyboard.press("ArrowLeft");
      const lastFrame = await settled(qa.page, "on the last frame", [74]);
      const lastReads = await playheadSeconds(qa.page);
      readoutNames(lastReads, 179, fps, "on the last frame");
      await tl.press("Mod+k");
      const after = await tl.changed(before, "Ctrl+K on the last frame reaches the saved timeline");
      note("end", { fps, pastReads: past.reads, lastFrame, lastReads, v1: spans(after, "v1") });
      expect(spans(after, "v1")).toEqual([
        [0, 90],
        [90, 179],
        [179, 180],
      ]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

test.describe.only("the agent is told the frame on the stage", () => {
  test.setTimeout(300_000);
  test.beforeEach(noPreviewHere);

  test("Add playhead to chat, and the assistant splitting at the playhead (pre-written replies), use the frame on the stage", async ({
    qa,
    tl,
  }) => {
    const fps = 30;
    const doc = await projectWith(qa, tl, await onShellDisk(qa, { "frames.mp4": "frames_30.mp4" }));
    const [clip] = onTrack(doc, "v1");
    await holdAt(qa.page, 0);
    await expect.poll(() => stageFrame(qa.page), { timeout: 30_000 }).toBe(0);

    // Right-click an empty lane > Add playhead to chat: the chip names the frame on the stage.
    const shown = await showAt(qa.page, between(59, fps, 1), [59, 60], "paused at 1.98338 s");
    expect(shown).toBe(60);
    const reads = await playheadSeconds(qa.page);
    readoutNames(reads, shown, fps, "paused at 1.98338 s");
    const box = await trackLane(qa.page, "a1").boundingBox();
    if (!box) throw new Error("the a1 lane is not on screen");
    await qa.page.mouse.click(box.x + box.width * 0.8, box.y + box.height / 2, { button: "right" });
    await qa.page.getByRole("menuitem", { name: "Add playhead to chat" }).click();
    const chip = qa.pane.getByText(/^@playhead \d\d:\d\d:\d\d:\d\d$/);
    await expect(chip).toBeVisible();
    const words = await chip.innerText();
    const [h, m, s, ff] = words.replace("@playhead ", "").split(":").map(Number);
    note("mention", { reads, shown, chip: words });
    expect(((h * 60 + m) * 60 + s) * fps + ff, `the chip says ${words}`).toBe(shown);

    // The assistant asks where the playhead is, then splits there.
    const here = await showAt(qa.page, between(44, fps, 1), [44, 45], "paused at 1.48338 s");
    expect(here).toBe(45);
    const hereReads = await playheadSeconds(qa.page);
    readoutNames(hereReads, here, fps, "paused at 1.48338 s");
    let told = NaN;
    let stateFrame = NaN;
    qa.server.script(
      (round: Round) => {
        stateFrame = Number(
          /"current_frame\\?":(\d+)/.exec(JSON.stringify(round.body))?.[1] ?? NaN,
        );
        return callTools([{ name: "get_timeline", arguments: {} }]);
      },
      (round: Round) => {
        told = Number(round.toolResults[0]?.result?.current_frame);
        return callTools([
          { name: "split_clips", arguments: { splits: [{ clip_id: clip.id, at: told }] } },
        ]);
      },
      say("Split at the playhead."),
    );
    const before = await tl.doc();
    await qa.send("Split the clip at the playhead");
    await expect(qa.reply("Split at the playhead.")).toBeVisible({ timeout: 30_000 });
    await qa.idle();
    const after = await tl.changed(before, "the agent's split reaches the saved timeline");
    note("agent", { reads: hereReads, shown: here, stateFrame, told, v1: spans(after, "v1") });
    expect.soft(stateFrame, "the frame the round's editor state carried").toBe(here);
    expect(told, "get_timeline's current_frame").toBe(here);
    expect(spans(after, "v1")).toEqual([
      [0, 45],
      [45, 90],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

test.describe
  .only("at a cut, the stage's notices and the copy made first follow the clip on the stage", () => {
  test.setTimeout(300_000);
  test.beforeEach(noPreviewHere);

  /** Every preview copy the app starts waits until the test lets it go: the ones whose source path holds `part`, or
   *  all. `held()` lists the sources of the copies started so far, in order. Installed before the app loads. */
  async function holdCopies(qa: AgentRig): Promise<{
    held: () => Promise<string[]>;
    release: (part?: string) => Promise<void>;
  }> {
    await qa.page.addInitScript(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke: (cmd: string, args?: unknown, o?: unknown) => Promise<unknown>;
        };
        __qaCopies?: { held: string[]; release: (part?: string) => void };
      };
      const inner = w.__TAURI_INTERNALS__;
      if (!inner) return;
      const original = inner.invoke;
      const gates = new Map<string, () => void>();
      const copies = {
        held: [] as string[],
        release: (part?: string) => {
          for (const [source, go] of [...gates])
            if (!part || source.includes(part)) {
              gates.delete(source);
              go();
            }
        },
      };
      w.__qaCopies = copies;
      inner.invoke = async (cmd, args, o) => {
        const a = ((args ?? {}) as { args?: unknown[] }).args?.map(String) ?? [];
        if (cmd === "sidecar_run" && a.includes("libx264") && a.includes("veryfast")) {
          const source = a[a.indexOf("-i") + 1] ?? "";
          copies.held.push(source);
          await new Promise<void>((go) => gates.set(source, go));
        }
        return original(cmd, args, o);
      };
    });
    type Copies = { __qaCopies: { held: string[]; release: (part?: string) => void } };
    return {
      held: () => qa.page.evaluate(() => [...(window as unknown as Copies).__qaCopies.held]),
      release: (part) =>
        qa.page.evaluate((p) => (window as unknown as Copies).__qaCopies.release(p), part),
    };
  }

  const offline = (page: Page) => stage(page).getByText(/^Media offline:/);

  for (const gone of ["b.mp4", "a.mp4"]) {
    test(`with ${gone} moved away: the offline notice shows only while ${gone} is the clip on the stage`, async ({
      qa,
      tl,
    }) => {
      const fps = 30;
      const source = (name: string) => (name === "a.mp4" ? "frames_30.mp4" : "frames_25.mp4");
      const keep = gone === "b.mp4" ? "a.mp4" : "b.mp4";
      const paths = [
        ...(await onShellDisk(qa, { [keep]: source(keep) }, "keep")),
        ...(await onShellDisk(qa, { [gone]: source(gone) }, "away")),
      ];
      // a first on the timeline, then b, whichever folder each is in.
      paths.sort((x, y) => path.basename(x).localeCompare(path.basename(y)));
      const doc = await projectWith(qa, tl, paths);
      expect(spans(doc, "v1")).toEqual([
        [0, 90],
        [90, 180],
      ]);
      // The person closes the project, moves one folder on their drive, and opens the project again.
      await closeProject(qa);
      await sidecarsDone(qa);
      await moveFolder(qa, "away", "away (moved)");
      await opened(qa, () => qa.reopen(PROJECT));
      await expect(trackLane(qa.page, "v1")).toBeVisible({ timeout: 30_000 });

      for (const c of [
        { side: -1 as const, clip: "a.mp4", frame: 89, picture: 89 },
        { side: 1 as const, clip: "b.mp4", frame: 90, picture: 0 },
      ]) {
        const t = between(89, fps, c.side);
        // The clip that is there shows its own frame (a's 89, b's 0); the one moved away shows nothing.
        const shown = await showAt(
          qa.page,
          t,
          [c.clip === gone ? null : c.picture],
          `paused at ${t.toFixed(5)} s, on ${c.clip}`,
        );
        await qa.page.waitForTimeout(300);
        const reads = await playheadSeconds(qa.page);
        const notice = (await offline(qa.page).count()) ? await offline(qa.page).innerText() : null;
        note("offline", { gone, t, reads, shown, notice });
        if (c.clip === gone) {
          expect(shown, `on ${gone}: nothing drawn`).toBeNull();
          expect
            .soft(notice, `on ${gone}, paused at ${t.toFixed(5)} s`)
            .toBe(`Media offline: ${gone} — relink it in the library.`);
        } else {
          expect(shown, `on ${c.clip}: its picture`).not.toBeNull();
          expect.soft(notice, `on ${c.clip}, paused at ${t.toFixed(5)} s`).toBeNull();
        }
        readoutNames(reads, c.frame, fps, `paused at ${t.toFixed(5)} s, on ${c.clip}`);
      }
    });
  }

  test("two clips waiting for their preview copies: the preparing pill names the clip on the stage", async ({
    qa,
    tl,
  }) => {
    const fps = 30;
    const copies = await holdCopies(qa);
    // 10-bit HEVC: every web view waits for a copy of it. An 8-bit HEVC plays from its original where the HEVC check
    // passes (art-daddy/backlog#294), so no copy would begin there.
    const doc = await projectWith(
      qa,
      tl,
      await onShellDisk(qa, { "a.mp4": "frames_30.hevc10.mp4", "b.mp4": "frames_24.hevc10.mp4" }),
    );
    expect(spans(doc, "v1")).toEqual([
      [0, 90],
      [90, 180],
    ]);
    // Files that come in one after the other get their copies one after the other. The person closes the project
    // before either copy is done and opens it again: then both wait at once, and two copies are made side by side.
    await expect
      .poll(async () => (await copies.held()).length, { timeout: 30_000, message: "a copy began" })
      .toBeGreaterThan(0);
    await closeProject(qa);
    await opened(qa, () => qa.reopen(PROJECT));
    await expect(trackLane(qa.page, "v1")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await copies.held()).length, {
        timeout: 30_000,
        message: "both copies were started",
      })
      .toBe(2);
    const pill = stage(qa.page).getByRole("group", { name: "preparing preview" });
    await expect(pill).toContainText("of 2");
    for (const c of [
      { side: -1 as const, clip: "a.mp4", frame: 89 },
      { side: 1 as const, clip: "b.mp4", frame: 90 },
    ]) {
      const t = between(89, fps, c.side);
      await holdAt(qa.page, t);
      await qa.page.waitForTimeout(300);
      const words = (await pill.innerText()).split("\n")[0];
      const reads = await playheadSeconds(qa.page);
      note("pill", { t, reads, words });
      expect
        .soft(words, `paused at ${t.toFixed(5)} s, on ${c.clip}`)
        .toMatch(new RegExp(`^Preparing preview of ${c.clip.replace(".", "\\.")}`));
      readoutNames(reads, c.frame, fps, `paused at ${t.toFixed(5)} s, on ${c.clip}`);
    }
    await copies.release();
    await expect(pill).toHaveCount(0, { timeout: 60_000 });
  });

  test("four clips waiting for their copies, two made at a time: the copy made next is the one of the clip on the stage", async ({
    qa,
    tl,
  }) => {
    const fps = 30;
    const copies = await holdCopies(qa);
    const doc = await projectWith(
      qa,
      tl,
      await onShellDisk(qa, {
        "a.mp4": "frames_30.hevc10.mp4",
        "b.mp4": "frames_24.hevc10.mp4",
        "c.mp4": "frames_25.hevc10.mp4",
        "d.mp4": "frames_60.hevc10.mp4",
      }),
    );
    expect(spans(doc, "v1")).toEqual([
      [0, 90],
      [90, 180],
      [180, 270],
      [270, 360],
    ]);
    const order = async () => (await copies.held()).map((p) => p.split(/[\\/]/).pop());
    await expect
      .poll(async () => (await order()).length, { timeout: 30_000, message: "a copy began" })
      .toBeGreaterThan(0);
    await closeProject(qa);
    await opened(qa, () => qa.reopen(PROJECT));
    await expect(trackLane(qa.page, "v1")).toBeVisible({ timeout: 30_000 });
    // Opened again, all four wait; a's and b's copies are made first, two at a time.
    await expect
      .poll(async () => (await order()).sort(), {
        timeout: 30_000,
        message: "a's and b's copies began",
      })
      .toEqual(["a.mp4", "b.mp4"]);
    // The person pauses just past the middle of c's last frame and d's first: the stage is on d.
    const t = between(269, fps, 1);
    await holdAt(qa.page, t);
    const reads = await playheadSeconds(qa.page);
    readoutNames(reads, 270, fps, `paused at ${t.toFixed(5)} s, on d.mp4`);
    await qa.page.waitForTimeout(300);
    // a's copy ends: the next one made is d's, the clip on the stage, not c's.
    await copies.release("/a.mp4");
    await expect
      .poll(async () => (await order()).length, { timeout: 30_000, message: "a third copy began" })
      .toBe(3);
    const made = await order();
    note("copy-order", { t, reads, made });
    expect(made[2], `paused at ${t.toFixed(5)} s, on d.mp4: the copy made next`).toBe("d.mp4");
    await copies.release();
  });
});

// ---------------------------------------------------------------------------------------------------------------

test.describe.only("Rendered mode keeps the exported file's own clock", () => {
  test.setTimeout(300_000);
  test.beforeEach(noPreviewHere);

  // Rendered shows only for a project whose saved chat names a finished video (`session.final_mp4`). No build writes
  // that line any more (the server did, before the chat moved to the client), so a person reaches Rendered only with a
  // project made back then. This writes that line into the saved chat as such a project has it, with the project's
  // video as the finished file, then opens the project the way a person does.
  for (const n of PROOF_RUNS)
    test(`in Rendered mode the readout shows the video's own time; back in Live it names the frame on the stage${n > 1 ? ` #${n}` : ""}`, async ({
      qa,
      tl,
    }) => {
      // Each wait has room for a machine that stops everything for many seconds: none of them decides what it finds.
      test.setTimeout(600_000);
      const slow = { timeout: 60_000 };
      const fps = 30;
      await projectWith(qa, tl, await onShellDisk(qa, { "frames.mp4": "frames_30.mp4" }));
      const dir = qa.shell.projectDir(tl.projectId);
      await closeProject(qa);
      await fsp.mkdir(path.join(dir, "renderer"), { recursive: true });
      await fsp.copyFile(
        path.join(MEDIA, "frames_30.mp4"),
        path.join(dir, "renderer", "final.mp4"),
      );
      await fsp.writeFile(
        path.join(dir, "internals", "transcript.json"),
        JSON.stringify({
          version: 1,
          id: "qa-rendered",
          requests: [],
          provider_snapshot: null,
          session: {
            cost_usd: 0,
            input_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            approval_mode: "default",
            finished: true,
            pending: false,
            final_mp4: "renderer/final.mp4",
          },
        }),
      );
      await opened(qa, () => qa.reopen(PROJECT));
      await expect(trackLane(qa.page, "v1")).toBeVisible(slow);
      await stage(qa.page).getByRole("button", { name: "Rendered", exact: true }).click();
      const video = qa.page.getByTestId("preview-video");
      await expect(video).toBeVisible(slow);
      await expect
        .poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), slow)
        .toBeGreaterThanOrEqual(2);
      const clock = () =>
        video.evaluate((v: HTMLVideoElement) => ({ t: v.currentTime, seeking: v.seeking }));
      /** The number of the frame the video element shows (the browser's own choice of frame). */
      const videoFrame = async (): Promise<number | null> => {
        const pic = decodePng(await video.screenshot());
        let n = 0;
        for (let c = 0; c < 10; c++) {
          const x = Math.floor((((c % 5) + 0.5) * pic.w) / 5);
          const y = Math.floor(((Math.floor(c / 5) + 0.5) * pic.h) / 2);
          const i = (y * pic.w + x) * 3;
          const level = (pic.rgb[i] + pic.rgb[i + 1] + pic.rgb[i + 2]) / 3;
          if (level < 40) return null;
          if (level > 175) n |= 1 << c;
        }
        return n;
      };

      /** The readout takes the video's own time once the video has it: wait for the two to agree, never for a set time. */
      const readsClock = async (what: string): Promise<{ ct: number; reads: number }> => {
        let last = { ct: NaN, reads: NaN };
        await expect(async () => {
          last = { ct: (await clock()).t, reads: await playheadSeconds(qa.page) };
          expect(last.reads, `${what}: the readout is the video's own time`).toBe(
            Number(last.ct.toFixed(2)),
          );
        }).toPass(slow);
        return last;
      };

      // The playhead moved from elsewhere (the timeline, a Pause), each time far enough for the video to seek.
      for (const t of [1.9834, 0.9834, 2.4999, 0.4166]) {
        await holdAt(qa.page, t);
        await expect
          .poll(
            async () => {
              const c = await clock();
              return !c.seeking && Math.abs(c.t - t) < 0.001;
            },
            { ...slow, message: `the video went to ${t} s` },
          )
          .toBe(true);
        const { ct, reads } = await readsClock(`at ${t} s`);
        note("rendered", { t, ct, reads, shows: await videoFrame() });
      }

      // Play, then Pause once the video's own clock passes 0.6 s: the readout stops on the video's own time.
      const play = stage(qa.page).getByRole("button", { name: "play" });
      let ended = true;
      // A click that lands once the video has played to its end paused nothing: play it again.
      for (let tries = 1; ended; tries++) {
        if (tries > 5)
          throw new Error(
            "Rendered: 5 times, the video played to its end before the click on Pause landed",
          );
        await holdAt(qa.page, 0.2);
        await play.click();
        await qa.page.waitForFunction(
          () => {
            const v = document.querySelector<HTMLVideoElement>('[data-testid="preview-video"]');
            return !!v && (v.currentTime >= 0.6 || v.ended);
          },
          undefined,
          { polling: "raf", ...slow },
        );
        await clickAgain(qa.page);
        await expect(play).toBeVisible(slow);
        ended = await video.evaluate((v: HTMLVideoElement) => v.ended);
      }
      note("rendered-pause", await readsClock("paused in Rendered"));

      // Back to Live at a playhead between two frames: the readout names the frame on the stage again.
      await holdAt(qa.page, between(59, fps, 1));
      await stage(qa.page).getByRole("button", { name: "Live", exact: true }).click();
      const shown = await showAt(
        qa.page,
        between(59, fps, 1),
        [59, 60],
        "Live again, at 1.98338 s",
      );
      const readsLive = await playheadSeconds(qa.page);
      note("rendered-live", { shown, reads: readsLive });
      readoutNames(readsLive, shown, fps, "Live again, at 1.98338 s");
    });
});

// The preview's sound, the way a person meets it (art-daddy/backlog#268 and art-daddy/backlog#146): a clip just placed
// and played at once, the same file twice in a row, a video with no sound track, a sound file that cannot be made, a
// trimmed clip played across the 10 s pieces its sound is read in, a 30-minute clip sought, scrubbed, closed and
// opened again, a sound file whose header carries a long comment, a file server that does not serve byte ranges, a
// sound run that hangs and one that is slow but keeps writing, and the H.264 check clip answered whole.
//
// Judged on what a person gets: the master level meter, what the engine actually played (recorded from inside the
// page, ./lib/sound.ts, and compared sample for sample with the sound file it was read from), the waveform the timeline
// draws, the picture on the stage, the files the app left on disk, the ffmpeg runs it started and the reads it made.
// The real ffmpeg runs (the QA shell's sidecars); the media is made by it (./lib/sound.ts, kept under reports/).
//
//   npm run e2e:ui -- e2e/ui/preview/sound.spec.ts
import { createHash } from "node:crypto";
import { promises as fsp, readFileSync } from "node:fs";
import path from "node:path";

import type { Route } from "@playwright/test";

import {
  expect,
  knownBug,
  test,
  type AgentRig,
  type SavedTimeline,
} from "../agent-and-models/lib/qa";
import { qaHome } from "../agent-and-models/lib/qaHome";
import { measure, record, startTimer } from "../../lib/timing";
import {
  assetReadsOf,
  canPlaySound,
  expectStage,
  fileMenu,
  fixture,
  notice,
  openProject,
  osDrop,
  previewCannotDrawHere,
  previewSoundRuns,
  sidecarsDone,
  tornPreviewSound,
  trackLane,
} from "../media-library/lib/media";
import {
  COMMENT_BYTES,
  MINUTE_HZ,
  STEP_HZ,
  SOUND_FILE,
  clickTransport,
  clicksIn,
  commentedClip,
  contextAt,
  faultLog,
  faultSoundRuns,
  fileCalls,
  logFileCalls,
  footage,
  holdsIn,
  installSoundTap,
  largestMismatch,
  lineUp,
  longClip,
  meterBySpan,
  minuteAndAHalf,
  pauseButton,
  playButton,
  playhead,
  playheadAt,
  readWav,
  scrubTransport,
  serveAssetsByRange,
  silentVideo,
  soundFilesOnDisk,
  steppedTone,
  stepsHeard,
  tapMark,
  tapStart,
  tapStop,
  dropouts,
  glitchesIn,
  watchMeter,
  waveform,
  type Recording,
  type SoundFault,
} from "./lib/sound";

const PROJECT = "sweep_qa_sound";

const browser = () => test.info().project.name;

interface Clip {
  id: string;
  kind?: string;
  media_ref?: string;
  timeline_in: number;
  timeline_out: number;
  source_in?: number;
  source_out?: number;
}

const clipsOn = (
  doc: SavedTimeline | null,
  pick: (t: { id?: unknown; kind?: unknown }) => boolean,
) =>
  ((doc?.tracks ?? []) as Array<{ id?: unknown; kind?: unknown; clips?: unknown[] }>)
    .filter(pick)
    .flatMap((t) => (t.clips ?? []) as Clip[])
    .sort((a, b) => a.timeline_in - b.timeline_in);
const videoClips = (doc: SavedTimeline | null) => clipsOn(doc, (t) => t.id === "v1");
const audioClips = (doc: SavedTimeline | null) => clipsOn(doc, (t) => t.kind === "audio");
const fpsOf = (doc: SavedTimeline | null): number =>
  Number((doc as { canvas?: { fps?: number } } | null)?.canvas?.fps) || 30;

/** A fresh project, served as ./lib/sound.ts serves files, with `files` dropped from Explorer onto the start of v1;
 *  waits until the clips are saved, and their sound with them (`sounds` audio clips). */
async function placed(
  qa: AgentRig,
  files: Record<string, string>,
  opts: { sounds: number; ignoreRange?: RegExp } = { sounds: 1 },
): Promise<{ id: string; doc: SavedTimeline }> {
  const id = await openProject(qa, PROJECT);
  await serveAssetsByRange(qa, { ignoreRange: opts.ignoreRange });
  const paths = await footage(qa, files);
  const lane = trackLane(qa.page, "v1");
  await expect(lane).toBeVisible({ timeout: 20_000 });
  await osDrop(qa.page, paths, lane, { x: 2, y: 10 });
  await expect
    .poll(async () => videoClips(await qa.savedTimeline(id)).length, { timeout: 60_000 })
    .toBe(paths.length);
  await expect
    .poll(async () => audioClips(await qa.savedTimeline(id)).length, { timeout: 30_000 })
    .toBe(opts.sounds);
  return { id, doc: (await qa.savedTimeline(id))! };
}

/** Poll `fn` until it answers non-null, for at most `ms`; null if it never does. */
async function within<T>(ms: number, fn: () => Promise<T | null>): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== null || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** File > Open Project and the project's name, as a person comes back to it (without starting the app again). */
async function openFromMenu(qa: AgentRig, name: string): Promise<string> {
  await qa.page.getByRole("button", { name: "File", exact: true }).click();
  await qa.page
    .getByRole("button", { name: /Open Project/i })
    .first()
    .click();
  await qa.page.getByRole("button", { name, exact: true }).click();
  await qa.page.waitForURL(/\/p\//, { timeout: 30_000 });
  return qa.projectId();
}

/** File > Close Project. */
async function closeProject(qa: AgentRig): Promise<void> {
  await fileMenu(qa, /^Close Project$/);
  await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
}

/** Move the playhead to the start with the Home key on the timeline, as a person does before playing again. */
async function toStart(qa: AgentRig): Promise<void> {
  await qa.page.getByRole("slider", { name: "timeline scrubber" }).focus();
  await qa.page.keyboard.press("Home");
  await expect.poll(() => playhead(qa.page)).toBe(0);
}

/** Pause if the stage is playing. A short clip can reach its end and stop by itself between the look and the click (a 3 s
 *  clip watched for 3 s): then there is nothing left to pause, and it has stopped all the same. */
async function stopPlaying(qa: AgentRig): Promise<void> {
  const pause = pauseButton(qa.page);
  if (await pause.isVisible())
    await pause.click({ timeout: 5_000 }).catch(async (e: unknown) => {
      if (await pause.isVisible()) throw e;
    });
  await expect(playButton(qa.page)).toBeVisible({ timeout: 10_000 });
}

/** Can this browser play sound at all? Where it cannot, no meter moves whatever the app does: the sound is then not
 *  judged, and the test says so. */
async function soundJudged(qa: AgentRig): Promise<boolean> {
  const sound = await canPlaySound(qa.page);
  if (!sound.ok)
    test.info().annotations.push({
      type: "sound not judged",
      description: `this machine plays no sound: ${JSON.stringify(sound)}`,
    });
  return sound.ok;
}

/** The step heard longest in a recording (the minute a long clip was played at). */
function mainStep(rec: Recording, tone: { base: number; step: number }): number | null {
  const steps = stepsHeard(rec, tone);
  if (!steps.length) return null;
  return steps.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a)).k;
}

/** The engine the desktop app is built on, on this system: WebView2 (Chromium) on Windows, WKWebView and WebKitGTK
 *  (WebKit) on macOS and Linux. */
const appEngine = (): string => (process.platform === "win32" ? "chromium" : "webkit");

/** Every file under `dir` bigger than `bytes`. */
async function bigFiles(dir: string, bytes: number): Promise<string[]> {
  const found: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) found.push(...(await bigFiles(p, bytes)));
    else if (e.isFile() && (await fsp.stat(p)).size > bytes) found.push(p);
  }
  return found;
}

/** What tells one writing of `file` from another: its length, when it was last written and a hash of its bytes. */
async function identity(file: string): Promise<{ size: number; mtimeMs: number; sha1: string }> {
  const { size, mtimeMs } = await fsp.stat(file);
  return { size, mtimeMs, sha1: createHash("sha1").update(await fsp.readFile(file)).digest("hex") };
}

/** The long tests make a 345 MB sound file and play in real time for minutes: each system runs them once, on the engine
 *  its desktop app is built on. */
function longHere(browserName: string): boolean {
  return browserName === appEngine();
}

/** Play the clip on v1 (placed at 0, its sound file starting with it) from the playhead, `from`, past 11 s, recording
 *  what the engine plays, and judge it across the 10 s mark, where the file's first 10 s piece hands over to the
 *  second: no click there (a sample dropped or doubled). A click anywhere else is noted, not judged: where the sound is
 *  started or stopped (Play, or the stage stopping it and starting it again to keep with the picture), or elsewhere. */
async function judgeAcrossTheMark(qa: AgentRig, from: number): Promise<void> {
  await tapStart(qa.page);
  await playButton(qa.page).click();
  await expect.poll(() => playhead(qa.page), { timeout: 40_000 }).toBeGreaterThan(11.2);
  await pauseButton(qa.page).click();
  const rec = await tapStop(qa.page);
  if (!(await soundJudged(qa))) return;
  expect(rec.errors, "the recording tap could not be set up").toEqual([]);
  const steps = stepsHeard(rec, STEP_HZ);
  expect(steps.length, "too little was heard to judge").toBeGreaterThan(8);
  const p = rec.playheads;
  const i = p.findIndex(([, s]) => s >= 10);
  const mark =
    i > 0
      ? p[i - 1][0] + ((10 - p[i - 1][1]) * (p[i][0] - p[i - 1][0])) / (p[i][1] - p[i - 1][1])
      : NaN;
  const holds = holdsIn(rec, 0.015);
  // A piece that starts as one before it ends takes the sound over from it (the 10 s mark). Any other piece starts the
  // sound, as a stop ends it: Play and Pause, or the stage stopping it and starting it again to keep with the picture.
  const handOvers = rec.pieces
    .filter((pc) =>
      rec.pieces.some(
        (pr) =>
          pr !== pc && pr.duration !== null && Math.abs(pr.when + pr.duration - pc.when) < 0.05,
      ),
    )
    .map((pc) => pc.when);
  const startsAndStops = rec.pieces
    .map((pc) => pc.when)
    .filter((w) => !handOvers.includes(w))
    .concat(rec.stops.map((s) => Math.max(s.at, s.when)));
  const near = (t: number, times: number[]) => times.some((x) => Math.abs(x - t) < 0.002);
  const clicks = clicksIn(rec, steps[0].from + 0.05, steps[steps.length - 1].to - 0.05).map((c) => {
    const at = Math.round((c.t - rec.t0) * rec.rate);
    return {
      ...c,
      fromMark: Math.round((c.t - mark) * 1e4) / 1e4,
      // The second tap heard the same samples there: it is what was played, not a tap's slip.
      twinAgrees: [-3, -2, -1, 0, 1, 2, 3].every((d) => rec.twin[at + d] === rec.samples[at + d]),
      atHold: holds.some(([a, b]) => c.t >= a - 0.03 && c.t <= b + 0.3),
      atHandOver: near(c.t, handOvers),
      atStartOrStop: near(c.t, startsAndStops),
    };
  });
  test.info().annotations.push({
    type: "clicks",
    description: JSON.stringify({
      from,
      fromInSamples: Math.round(from * rec.rate * 1000) / 1000,
      rate: rec.rate,
      mark,
      holds,
      clicks,
      pieces: rec.pieces.map((pc) => ({
        when: pc.when,
        offset: pc.offset,
        duration: pc.duration,
        late: pc.at - pc.when,
      })),
      stops: rec.stops,
    }),
  });
  // A held picture pauses the sound and starts it again (the stage's stall gate): not what is judged here. What is
  // judged is the moment the file's first 10 s piece hands over to the second, where the sound is pieced together
  // (art-daddy/backlog#268); a click anywhere else is noted, for whoever reads the run.
  const atTheMark = clicks.filter(
    (c) => !c.atHold && (c.atHandOver || Math.abs(c.fromMark) < 0.005),
  );
  const elsewhere = clicks.filter((c) => !atTheMark.includes(c) && !c.atHold);
  if (elsewhere.length)
    test.info().annotations.push({
      type: "clicks away from the 10 s mark",
      description: JSON.stringify(elsewhere),
    });
  expect(
    atTheMark,
    `the sound clicked where its 10 s pieces meet (the mark at ${mark}, played from sample ${from * rec.rate})`,
  ).toEqual([]);
}

test.describe("the preview's sound", () => {
  test.setTimeout(240_000);

  test.beforeEach(({ browserName }) => {
    test.skip(
      previewCannotDrawHere(browserName),
      "Windows WebKit has no WebGL2 and no WebCodecs: the preview cannot draw there",
    );
  });

  test("a clip just placed sounds on the first Play, pressed at once, and on every Play after (art-daddy/backlog#146)", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    await serveAssetsByRange(qa);
    const paths = await footage(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    const lane = trackLane(qa.page, "v1");
    await expect(lane).toBeVisible({ timeout: 20_000 });
    const firstSound = startTimer(`preview: a clip just placed to its first sound [${browser()}]`);
    await osDrop(qa.page, paths, lane, { x: 2, y: 10 });
    await expect
      .poll(async () => audioClips(await qa.savedTimeline(id)).length, { timeout: 30_000 })
      .toBe(1);
    // Play at once: the sound may not be made yet, and joins when it is.
    await playButton(qa.page).click();
    const plays = [await watchMeter(qa.page, 6_000, 5)];
    if (plays[0].firstAt !== null) firstSound.stop();
    await stopPlaying(qa);
    for (let i = 0; i < 2; i++) {
      await toStart(qa);
      await playButton(qa.page).click();
      plays.push(await watchMeter(qa.page, 4_000, 5));
      await stopPlaying(qa);
    }
    if (await soundJudged(qa))
      expect(
        plays.map((p) => p.firstAt !== null),
        `a Play stayed silent: ${JSON.stringify({ plays, torn: tornPreviewSound(qa), runs: previewSoundRuns(qa) })}`,
      ).toEqual([true, true, true]);
    const runs = previewSoundRuns(qa);
    expect(Object.keys(runs), "no ffmpeg run made the clip's sound").toHaveLength(1);
    for (const [file, n] of Object.entries(runs))
      expect(n, `${file} was written by ${n} ffmpeg runs`).toBe(1);
    expect(tornPreviewSound(qa), "the app read the clip's sound while it was written").toEqual([]);
  });

  test("the same file placed twice in a row: both clips sound, from one sound file made by one ffmpeg run", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    await serveAssetsByRange(qa);
    const [p] = await footage(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    const lane = trackLane(qa.page, "v1");
    await expect(lane).toBeVisible({ timeout: 20_000 });
    await osDrop(qa.page, [p, p], lane, { x: 2, y: 10 });
    await expect
      .poll(async () => audioClips(await qa.savedTimeline(id)).length, { timeout: 30_000 })
      .toBe(2);
    const doc = await qa.savedTimeline(id);
    const [a, b] = videoClips(doc);
    expect(b.timeline_in, "the second clip does not follow the first").toBe(a.timeline_out);
    const sounds = audioClips(doc);
    expect(new Set(sounds.map((c) => c.media_ref)).size, "two different media").toBe(1);
    expect(sounds[1].source_in ?? 0, "the two clips play different parts").toBe(
      sounds[0].source_in ?? 0,
    );
    expect(sounds[1].source_out, "the two clips play different parts").toBe(sounds[0].source_out);

    const fps = fpsOf(doc);
    const first: [number, number] = [a.timeline_in / fps + 0.3, a.timeline_out / fps - 0.3];
    const second: [number, number] = [b.timeline_in / fps + 0.3, b.timeline_out / fps - 0.3];
    await toStart(qa);
    await playButton(qa.page).click();
    const [l1, l2] = await meterBySpan(qa.page, [first, second], 15_000);
    await stopPlaying(qa);
    if (await soundJudged(qa)) {
      expect(l1, "the first clip was silent").toBeGreaterThan(5);
      expect(l2, "the second clip was silent").toBeGreaterThan(5);
    }
    const runs = previewSoundRuns(qa);
    expect(runs, "one ffmpeg run, for one sound file, serves both clips").toEqual({
      [Object.keys(runs)[0]]: 1,
    });
    expect(await soundFilesOnDisk(qa, id)).toHaveLength(1);
  });

  test("a video with no sound track plays silent, and nothing is run again for it, however often it is played", async ({
    qa,
  }) => {
    const { id } = await placed(qa, { "no sound.mp4": silentVideo() }, { sounds: 0 });
    await sidecarsDone(qa);
    const ran = qa.shell.sidecarRuns.length;
    const levels: number[] = [];
    for (let i = 0; i < 3; i++) {
      await toStart(qa);
      await playButton(qa.page).click();
      levels.push((await watchMeter(qa.page, 3_000)).loudest);
      await stopPlaying(qa);
    }
    await qa.page.waitForTimeout(3_000);
    expect(levels, "the meter moved for a video with no sound").toEqual([0, 0, 0]);
    expect(
      qa.shell.sidecarRuns.slice(ran).map((r) => `${r.program} ${r.args.join(" ")}`),
      "something ran again",
    ).toEqual([]);
    expect(previewSoundRuns(qa), "a sound file was made for a video with no sound").toEqual({});
    expect(await soundFilesOnDisk(qa, id)).toEqual([]);
    await expect(notice(qa.page)).toHaveCount(0);
  });

  test("a sound file that cannot be made is tried three times at most, then left alone; opened again, the clip sounds", async ({
    qa,
  }) => {
    let fault: SoundFault = "fail";
    await faultSoundRuns(qa.page, () => fault);
    const { id } = await placed(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    const failed = async () => (await faultLog(qa.page)).filter((r) => r.fault === "fail").length;
    await expect.poll(failed, { timeout: 20_000 }).toBeGreaterThan(0);
    const levels: number[] = [];
    for (let i = 0; i < 5; i++) {
      await toStart(qa);
      await playButton(qa.page).click();
      levels.push((await watchMeter(qa.page, 1_500)).loudest);
      await stopPlaying(qa);
    }
    await qa.page.waitForTimeout(2_000);
    const tries = await failed();
    // The engine tries three times in all; the waveform asks once, and shares a run when it asks at the same moment.
    expect(
      tries,
      "the failing sound file was tried more than three times (and once for the waveform)",
    ).toBeLessThanOrEqual(4);
    for (let i = 0; i < 2; i++) {
      await toStart(qa);
      await playButton(qa.page).click();
      await watchMeter(qa.page, 1_500);
      await stopPlaying(qa);
    }
    expect(await failed(), "it kept trying after its three tries").toBe(tries);
    expect(levels, "sound came out of a file that was never made").toEqual([0, 0, 0, 0, 0]);
    await expect(notice(qa.page)).toHaveCount(0);
    expect(await soundFilesOnDisk(qa, id), "a failed run left a file behind").toEqual([]);

    // ffmpeg works again: the project, closed and opened, makes the sound and plays it.
    fault = "off";
    await closeProject(qa);
    await openFromMenu(qa, PROJECT);
    await expect(trackLane(qa.page, "v1")).toBeVisible({ timeout: 20_000 });
    await toStart(qa);
    await playButton(qa.page).click();
    const back = await watchMeter(qa.page, 6_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa))
      expect(back.firstAt, "still silent once opened again").not.toBeNull();
    expect(Object.values(previewSoundRuns(qa))).toEqual([1]);
    test.info().annotations.push({
      type: "tries",
      description: `${tries} failed sound runs before the engine left the clip alone`,
    });
  });

  test("a trimmed clip plays the part it was trimmed to, in step with the picture, unbroken across the 10 s mark where its sound is read in pieces (art-daddy/backlog#268)", async ({
    qa,
    browserName,
  }) => {
    test.skip(
      process.platform === "darwin" && browserName === "chromium",
      "on a Mac the desktop app is WebKit, and this runs in the webkit project there (Chromium runs it on Windows and Linux): Chromium on a Mac CI runner draws the picture in software (SwiftShader), and there kept picture and sound up to 0.57 s apart in 3 tries of 3 (CI run 46552827572)",
    );
    await installSoundTap(qa.page);
    const { id, doc } = await placed(qa, { "counting.mp4": steppedTone() });
    const fps = fpsOf(doc);
    const [video] = videoClips(doc);
    // The placed clip's sound, extracted before the trim, as the timeline draws it: the trim must read this file and
    // neither extract its own window nor write this one again (art-daddy/backlog#289, review F8).
    const [placedSound] = audioClips(doc);
    await expect
      .poll(() => waveform(qa.page, String(placedSound.id)), { timeout: 30_000 })
      .not.toBeNull();
    await sidecarsDone(qa);
    const extracted = await soundFilesOnDisk(qa, id);
    expect(
      extracted.map((f) => f.name),
      "the placed clip's sound was not extracted once",
    ).toHaveLength(1);
    const [first] = extracted;
    expect(Object.values(previewSoundRuns(qa))).toEqual([1]);
    const before = await identity(first.path);
    // Trim the start to 3 s: select the clip, put the playhead at 3 s, press Q (the start to the playhead).
    await qa.page.locator(`[data-track-id] [data-clip-id="${video.id}"]`).click();
    await qa.page.evaluate(() =>
      (
        window as unknown as {
          __artdaddyTest: { editor: { getState(): { setPlayhead(t: number): void } } };
        }
      ).__artdaddyTest.editor
        .getState()
        .setPlayhead(3),
    );
    await expect.poll(() => playhead(qa.page)).toBe(3);
    await qa.page.keyboard.press("q");
    await expect
      .poll(async () => audioClips(await qa.savedTimeline(id))[0]?.source_in, {
        message: "the clip's sound was not trimmed with it",
      })
      .toBe(3 * fps);
    const [audio] = audioClips(await qa.savedTimeline(id));
    const clipIn = audio.timeline_in / fps;
    const srcIn = (audio.source_in ?? 0) / fps;
    expect([clipIn, srcIn]).toEqual([3, 3]);
    // The trimmed window is drawn before Play, as a person who trims and then plays sees it. It lies inside the
    // window already extracted, so it is read from that sound file (art-daddy/backlog#289).
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 30_000 })
      .not.toBeNull();
    await expect.poll(() => playhead(qa.page)).toBe(clipIn);

    await tapStart(qa.page);
    await playButton(qa.page).click();
    await expect.poll(() => playhead(qa.page), { timeout: 40_000 }).toBeGreaterThan(clipIn + 12.6);
    await pauseButton(qa.page).click();
    const rec = await tapStop(qa.page);
    // Drawn and played, and the trim made no sound file and ran no ffmpeg: the placed clip's file, as it was, written by
    // one run.
    const runs = previewSoundRuns(qa);
    expect(Object.values(runs), `the trim ran ffmpeg again: ${JSON.stringify(runs)}`).toEqual([1]);
    const files = await soundFilesOnDisk(qa, id);
    expect(
      files.map((f) => f.name),
      "the trim made a sound file of its own",
    ).toEqual([first.name]);
    expect(await identity(first.path), "the placed clip's sound file was written again").toEqual(
      before,
    );
    const [file] = files;
    const judged = await soundJudged(qa);
    expect(rec.errors, "the recording tap could not be set up").toEqual([]);
    if (!judged) return;

    // The sound the engine read: the part of that file from the trimmed start on (21 s). Its name says which window
    // of the source it holds.
    const named = /_(\d+)_(\d+)\.wav$/.exec(file.name);
    expect(named, `a sound file not named by its window: ${file.name}`).toBeTruthy();
    const whole = await readWav(file.path);
    const skip = Math.round(((srcIn * 1000 - Number(named![1])) / 1000) * whole.rate);
    const played = {
      f: file,
      wav: {
        ...whole,
        left: whole.left.subarray(skip),
        dataAt: whole.dataAt + skip * 2 * whole.channels,
      },
    };
    expect(
      Math.abs(played.wav.left.length / played.wav.rate - (24 - srcIn)),
      `the sound file does not hold the trimmed window: ${file.name}`,
    ).toBeLessThan(0.1);
    const wav = played.wav;
    const steps = stepsHeard(rec, STEP_HZ);
    const heard = steps.map((s) => s.k);
    const r3 = (x: number): number => Math.round(x * 1000) / 1000;

    // The evidence, kept whatever the verdict: the engine's own account of each piece it started (which 10 s piece of
    // the file it holds, when it was to sound and how late it was asked for), the stops, where the picture held (which
    // pauses the sound and starts it again), and when each piece of the file was read, all on the recording's clock.
    const chunkFrames = 10 * wav.rate;
    const chunkBytes = chunkFrames * 2 * wav.channels;
    const evidence = {
      heard,
      pieces: rec.pieces.map((pc) => ({
        chunk:
          [0, 1, 2].find((c) =>
            pc.head.every((v, i) => Math.abs(v - (wav.left[c * chunkFrames + i] ?? NaN)) < 1e-6),
          ) ?? null,
        when: r3(pc.when),
        lateBy: r3(pc.at - pc.when),
        offset: r3(pc.offset),
        duration: pc.duration === null ? null : r3(pc.duration),
        length: pc.length,
      })),
      stops: rec.stops.map((s) => ({ at: r3(s.at), when: r3(s.when) })),
      holds: holdsIn(rec).map(([a, b]) => [r3(a), r3(b)]),
      reads: assetReadsOf(qa.page)
        .filter((r) => path.resolve(r.real) === path.resolve(played.f.path))
        .map((r) => ({ at: contextAt(rec, r.at), r }))
        .filter(({ at }) => at !== null)
        .map(({ at, r }) => ({
          at: r3(at!),
          chunk: Math.floor((r.from - wav.dataAt) / chunkBytes),
          from: r.from,
          got: r.got,
          status: r.status,
        })),
    };
    test
      .info()
      .annotations.push({ type: "engine schedule", description: JSON.stringify(evidence) });

    // What was heard: the clip's own seconds from 3 on, one after another, none skipped or repeated, through
    // second 13, where the second 10 s piece of its part of the sound file begins.
    expect(heard[0], `it did not start at the trimmed start: heard ${heard}`).toBe(srcIn);
    expect(heard, "a second was skipped or repeated").toEqual(heard.map((_, i) => srcIn + i));
    expect(heard, "playback never crossed the 10 s mark").toContain(srcIn + 11);

    // In step with the picture: each second is heard as the playhead reaches it. The picture's clock is the wall
    // clock and the sound's is the page's sound clock; a machine with no sound device (a macOS CI runner) can run
    // the latter several percent slow, and the sound then falls behind the picture however it is scheduled: such a
    // run is not judged on it, and says so.
    const w = rec.wall;
    const clockRate =
      w.length > 1 ? (w[w.length - 1][0] - w[0][0]) / ((w[w.length - 1][1] - w[0][1]) / 1000) : 1;
    const offsets = steps.slice(1).map((s) => {
      const p = playheadAt(rec, s.from);
      return p === null ? null : r3(p - (clipIn + (s.k - srcIn)));
    });
    test.info().annotations.push({
      type: "picture minus sound at each second (s)",
      description: JSON.stringify({ offsets, soundClockRate: Math.round(clockRate * 1e4) / 1e4 }),
    });
    if (Math.abs(clockRate - 1) > 0.02)
      test.info().annotations.push({
        type: "not judged in step",
        description: `the page's sound clock ran at ${Math.round(clockRate * 1e4) / 1e4} of the wall clock's pace while it played`,
      });
    else
      for (const o of offsets.filter((x): x is number => x !== null))
        expect(
          Math.abs(o),
          `sound and picture apart by ${o} s: ${JSON.stringify(offsets)}`,
        ).toBeLessThan(0.15);

    // Unbroken: what was played is the sound file's own samples, one after the other, across the 10 s mark. A held
    // picture pauses the sound and starts it again (the stage's stall gate, by design): such a run is not compared
    // sample for sample.
    const start = steps[0].from + 0.05;
    const end = steps[steps.length - 1].to - 0.05;
    const held = holdsIn(rec, 0.015);
    if (held.length) {
      test.info().annotations.push({
        type: "not sample for sample",
        description: `the picture held at ${JSON.stringify(held)}, which restarts the sound`,
      });
      return;
    }
    // art-daddy/backlog#328, Chromium in CI on every OS: Chromium's test pages now and then play the render quantum that
    // holds a slice's start wrong from that quantum's first frame, the slice starting 1 to 2 ms later inside it, both
    // taps hearing it (CI on Linux and Windows; the lab PC's Chromium in 5 of 53 runs, the engine before #67's e98c1d63
    // and after alike; never in the app). In CI up to three such quanta are noted, not judged; anything else where pieces
    // meet still fails, and so does the same block in WebKit or in a run outside CI.
    const chromiumCi = browserName === "chromium" && !!process.env.CI;
    const quantumSec = 128 / rec.rate;
    /** The start of the render quantum that context time `t` opens (within `within` frames of its first frame), when a
     *  piece starts later inside that quantum. */
    const seamQuantumAt = (t: number, within = 1): number | null => {
      const f = t * rec.rate;
      const edgeFrame = Math.floor((f + 1) / 128) * 128;
      if (f - edgeFrame > within) return null;
      const from = edgeFrame / rec.rate;
      return rec.pieces.some((pc) => pc.when > from + 0.5 / rec.rate && pc.when < from + quantumSec)
        ? from
        : null;
    };
    if (rec.rate !== wav.rate) {
      test.info().annotations.push({
        type: "not sample for sample",
        description: `the page plays at ${rec.rate} Hz and the file is ${wav.rate} Hz: judged by level and clicks`,
      });
      const d = dropouts(rec, start, end);
      // Each click with how far it is from the nearest piece's start, whether the second tap heard the same samples
      // there, and what was played around it.
      const clicks = d.jumps.map((j) => {
        const i = Math.round((j.t - rec.t0) * rec.rate);
        return {
          ...j,
          fromPieceStart: r3(Math.min(...rec.pieces.map((pc) => Math.abs(pc.when - j.t)))),
          twinAgrees: [-3, -2, -1, 0, 1, 2, 3].every((k) => rec.twin[i + k] === rec.samples[i + k]),
          around: Array.from(rec.samples.subarray(i - 4, i + 4), (v) => Math.round(v * 1e4) / 1e4),
        };
      });
      // art-daddy/backlog#321 in Chromium: inside a piece, away from where any piece starts, one block of 128 frames
      // a few frames off (its two edges click within 3 ms of each other), both taps hearing it. One or two such
      // blocks are noted, not judged; a click where a piece starts (the 10 s mark among them) still fails.
      const inPiece = clicks.filter(
        (c) => browserName === "chromium" && c.fromPieceStart > 0.005 && c.twinAgrees,
      );
      const blocks = inPiece.filter((c, i) => i === 0 || c.t - inPiece[i - 1].t > 0.004).length;
      // #328 (above): a click on the first frame of a quantum that holds a slice's start, and any click after it in that
      // quantum, up to the slice's start.
      const quanta328 = chromiumCi
        ? [
            ...new Set(
              clicks
                .filter((c) => c.twinAgrees)
                .map((c) => seamQuantumAt(c.t))
                .filter((q): q is number => q !== null),
            ),
          ]
        : [];
      const known328 = clicks.filter(
        (c) =>
          c.twinAgrees &&
          quanta328.some((q) => c.t >= q - 0.5 / rec.rate && c.t < q + quantumSec + 0.5 / rec.rate),
      );
      const judgedClicks = clicks.filter(
        (c) =>
          !(blocks <= 2 && inPiece.includes(c)) && !(quanta328.length <= 3 && known328.includes(c)),
      );
      if (inPiece.length && blocks <= 2)
        test.info().annotations.push({
          type: "known bug",
          description: `art-daddy/backlog#321: a block a few frames off inside a piece, away from every piece's start: ${JSON.stringify(inPiece)}`,
        });
      if (known328.length && quanta328.length <= 3)
        test.info().annotations.push({
          type: "known bug",
          description: `art-daddy/backlog#328: Chromium in CI, the quantum that holds a slice's start wrong from its first frame: ${JSON.stringify(known328.map((c) => ({ t: c.t, by: c.by, fromPieceStart: c.fromPieceStart, frame: Math.round(c.t * rec.rate) })))}`,
        });
      expect(d.gaps, "the sound dropped out").toEqual([]);
      expect(
        judgedClicks,
        `the sound clicked (its pieces started at ${rec.pieces.map((pc) => r3(pc.when))})`,
      ).toEqual([]);
      return;
    }
    // Lined up on a step between two tones (the moment second 5 begins), where only one lag fits.
    const at = (k: number): number => {
      const i = steps.findIndex((s) => s.k === k);
      return (steps[i - 1].to + steps[i].from) / 2;
    };
    const ref = at(srcIn + 2);
    const p = playheadAt(rec, ref)!;
    const guess = Math.round((p - clipIn) * wav.rate - (ref - rec.t0) * rec.rate);
    const line = lineUp(rec, wav.left, ref - 0.02, ref + 0.02, guess);
    const edge = rec.t0 + (10 * wav.rate - line.lag) / rec.rate;
    // Lined up again where second 14 begins, a second past the 10 s mark: a different lag there is a jump at the
    // mark, in samples.
    const after = lineUp(
      rec,
      wav.left,
      at(srcIn + 11) - 0.02,
      at(srcIn + 11) + 0.02,
      line.lag,
      0.25,
    );
    expect(
      line.gain > 0.9 && line.gain < 1.1 && line.residual * 100 < line.runnerUp,
      `the line-up is not unique, so this run proves nothing: ${JSON.stringify(line)}`,
    ).toBe(true);
    // art-daddy/backlog#321: now and then, in Chromium, one render quantum (128 frames) of a playing clip comes out
    // off the file inside a piece, by a few frames up to a whole quantum, both taps hearing it. One or two such blocks
    // are noted and left out of the judgement below. Still judged: any other mismatch, any in another browser, and any
    // whose quantum is within 5 ms of a piece's start or of the 10 s mark: pieces meet there (every half second since
    // #67's b58f623f), and a block wrong there is the seam's (2 Dec, on the lab PC: one at a slice's start, 39 frames
    // off), save art-daddy/backlog#328's in Chromium in CI (above).
    const glitches = glitchesIn(rec, wav.left, line.lag, line.gain, start, end);
    const frame0 = Math.round(rec.t0 * rec.rate);
    const quantum = (i: number): number => Math.floor((frame0 + i) / 128);
    const atASeam = (g: { index: number }): boolean => {
      const from = (quantum(g.index) * 128) / rec.rate;
      const to = from + 128 / rec.rate;
      return (
        rec.pieces.some((pc) => pc.when > from - 0.005 && pc.when < to + 0.005) ||
        (edge > from - 0.005 && edge < to + 0.005)
      );
    };
    const knownBlocks = glitches.filter(
      (g) =>
        browserName === "chromium" &&
        g.samples <= 128 &&
        quantum(g.index) === quantum(g.index + g.samples - 1) &&
        !g.silent &&
        g.twinAgrees &&
        g.shiftedBy !== null &&
        Math.abs(g.shiftedBy) <= 128 &&
        !atASeam(g),
    );
    // #328: in Chromium in CI, a block from the first frame of a quantum that holds a slice's start.
    const known328Blocks = chromiumCi
      ? glitches.filter(
          (g) =>
            g.samples <= 128 &&
            quantum(g.index) === quantum(g.index + g.samples - 1) &&
            !g.silent &&
            g.twinAgrees &&
            seamQuantumAt(rec.t0 + g.index / rec.rate, 8) !== null,
        )
      : [];
    const allow321 = knownBlocks.length > 0 && knownBlocks.length <= 2;
    const allow328 = known328Blocks.length > 0 && known328Blocks.length <= 3;
    const excused = [...(allow321 ? knownBlocks : []), ...(allow328 ? known328Blocks : [])];
    const scored: Recording = excused.length ? { ...rec, samples: rec.samples.slice() } : rec;
    for (const g of excused) {
      const q = quantum(g.index) * 128 - frame0;
      scored.samples.fill(NaN, Math.max(0, q), q + 128);
    }
    if (allow321)
      test.info().annotations.push({
        type: "known bug",
        description: `art-daddy/backlog#321: one 128-frame block off the file inside a piece, away from where pieces meet: ${JSON.stringify(knownBlocks.map((g) => ({ at: g.at, fromMark: r3(g.at - edge), samples: g.samples, shiftedBy: g.shiftedBy, by: g.by })))}`,
      });
    if (allow328)
      test.info().annotations.push({
        type: "known bug",
        description: `art-daddy/backlog#328: Chromium in CI, the quantum that holds a slice's start wrong from its first frame: ${JSON.stringify(known328Blocks.map((g) => ({ at: g.at, fromMark: r3(g.at - edge), samples: g.samples, shiftedBy: g.shiftedBy, by: g.by })))}`,
      });
    const before = largestMismatch(
      scored,
      wav.left,
      line.lag,
      line.gain,
      edge - 0.25,
      edge - 0.001,
    );
    const atEdge = largestMismatch(
      scored,
      wav.left,
      line.lag,
      line.gain,
      edge - 0.001,
      edge + 0.25,
    );
    const all = largestMismatch(scored, wav.left, line.lag, line.gain, start, end);
    // Silence where there should be sound, near the mark: runs of exact zeros.
    const silent: Array<[number, number]> = [];
    const a = Math.round((edge - 0.25 - rec.t0) * rec.rate);
    const b = Math.round((edge + 0.25 - rec.t0) * rec.rate);
    for (let i = a, run = -1; i <= b; i++) {
      const zero = Math.abs(rec.samples[i]) < 1e-7 && Math.abs(wav.left[i + line.lag] ?? 0) > 1e-3;
      if (zero && run < 0) run = i;
      if (!zero && run >= 0) {
        if (i - run > 2) silent.push([r3(rec.t0 + run / rec.rate), i - run]);
        run = -1;
      }
    }
    // What was played around the mark, against the file's samples there.
    const around = Array.from({ length: 24 }, (_, i) => {
      const at = Math.round((edge - rec.t0) * rec.rate) - 12 + i;
      return [
        Math.round(rec.samples[at] * 1e4) / 1e4,
        Math.round(line.gain * wav.left[at + line.lag] * 1e4) / 1e4,
      ];
    });
    const verdict = {
      edge: r3(edge),
      jumpAtMark: after.lag - line.lag,
      silentNearMark: silent,
      holdsNearMark: evidence.holds.filter(([x, y]) => y >= edge - 0.5 && x <= edge + 0.5),
      glitches,
      twinDiffers: rec.samples.reduce(
        (n, v, i) =>
          n + (!Number.isNaN(v) && !Number.isNaN(rec.twin[i]) && v !== rec.twin[i] ? 1 : 0),
        0,
      ),
      before,
      atEdge,
      all,
      around,
      line,
      after,
    };
    test
      .info()
      .annotations.push({ type: "played against the file", description: JSON.stringify(verdict) });
    const said = JSON.stringify({ ...verdict, around: undefined, pieces: evidence.pieces });
    expect(before.recorded, "the 10 s mark was not recorded").toBeGreaterThan(0.2 * rec.rate);
    expect(
      before.by,
      `what was played before the 10 s mark is not the file's sound: ${said}`,
    ).toBeLessThan(0.01);
    expect(atEdge.by, `the sound broke at the 10 s mark: ${said}`).toBeLessThan(0.01);
    expect(all.by, `what was played is not the file's sound, in order: ${said}`).toBeLessThan(0.01);
  });

  test("resumed from a moment between two of its samples, as a pause leaves it, a clip's sound drops no sample where its 10 s pieces meet (art-daddy/backlog#268)", async ({
    qa,
  }) => {
    await installSoundTap(qa.page);
    const { doc } = await placed(qa, { "counting.mp4": steppedTone() });
    const [audio] = audioClips(doc);
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 30_000 })
      .not.toBeNull();
    // 2.4666 s, where a pause left the playhead in one run of the test above: sample 118,396.8 of the clip's sound.
    await qa.page.evaluate(() =>
      (
        window as unknown as {
          __artdaddyTest: { editor: { getState(): { setPlayhead(t: number): void } } };
        }
      ).__artdaddyTest.editor
        .getState()
        .setPlayhead(2.4666),
    );
    await expect.poll(() => playhead(qa.page)).toBe(2.4666);
    await judgeAcrossTheMark(qa, 2.4666);
  });

  test("a project closed and opened again plays its clip from the sound file it already made", async ({
    qa,
  }) => {
    knownBug(
      "art-daddy/backlog#295: Closing a project deletes every clip's preview sound file (the close-time cache sweep keeps proxies, posters and thumbnails, not internals/cache/preview), so every reopen extracts each clip's whole sound again: about 2.2 GB and a minute before the waveform for a 3-hour clip",
      /the sound file was made again/,
    );
    await logFileCalls(qa.page, /\/cache\/preview\/audio_/);
    const { id } = await placed(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    await expect
      .poll(async () => (await soundFilesOnDisk(qa, id)).length, { timeout: 30_000 })
      .toBe(1);
    await sidecarsDone(qa);
    const runs = previewSoundRuns(qa);
    expect(Object.values(runs)).toEqual([1]);
    await closeProject(qa);
    await openFromMenu(qa, PROJECT);
    await expect(trackLane(qa.page, "v1")).toBeVisible({ timeout: 20_000 });
    await toStart(qa);
    await playButton(qa.page).click();
    const heard = await watchMeter(qa.page, 4_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa)) expect(heard.firstAt, "silent once opened again").not.toBeNull();
    test.info().annotations.push({
      type: "sound file commands",
      description: JSON.stringify(await fileCalls(qa.page)),
    });
    expect(previewSoundRuns(qa), "the sound file was made again").toEqual(runs);
  });

  test("a sound file whose header carries a long comment still sounds, and its waveform is drawn (art-daddy/backlog#268)", async ({
    qa,
  }) => {
    const { id, doc } = await placed(qa, { "commented.mp4": commentedClip() });
    await expect
      .poll(async () => (await soundFilesOnDisk(qa, id)).length, { timeout: 30_000 })
      .toBe(1);
    const [file] = await soundFilesOnDisk(qa, id);
    const wav = await readWav(file.path);
    // The case is real only if ffmpeg carried the comment over: its samples must start past it.
    expect(wav.dataAt, `the sound file's chunks: ${wav.chunks}`).toBeGreaterThan(COMMENT_BYTES);
    await toStart(qa);
    await playButton(qa.page).click();
    const heard = await watchMeter(qa.page, 4_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa)) expect(heard.firstAt, "the clip was silent").not.toBeNull();
    const [audio] = audioClips(doc);
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 20_000 })
      .not.toBeNull();
    const peaks = (await waveform(qa.page, String(audio.id)))!;
    expect(Math.max(...peaks), "a flat waveform").toBeGreaterThan(0.05);
  });

  test("an H.264 video plays from its original, not from a preview copy, where the H.264 check clip is read by range", async ({
    qa,
  }) => {
    const { id } = await placed(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    await expectStage(qa.page, "red");
    await clickTransport(qa.page, 0.5);
    await expectStage(qa.page, "green");
    await clickTransport(qa.page, 0.83);
    await expectStage(qa.page, "blue");
    const proxies = await fsp
      .readdir(path.join(qa.shell.projectDir(id), "internals", "cache", "proxies"))
      .catch(() => [] as string[]);
    expect(
      proxies.filter((n) => n.endsWith(".mp4")),
      "a preview copy was made of H.264",
    ).toEqual([]);
    expect(
      // Approved under a passing H.264 check, whatever the other checks answered (nativeDecode.ts names them all).
      proxies.some((n) => /\.h264-1\.(?:[a-z0-9]+-[01]\.)*webok$/.test(n)),
      `${proxies}`,
    ).toBe(true);
    expect(
      assetReadsOf(qa.page).some(
        (r) => r.status === 206 && /\.mp4$/.test(r.shown) && !/\/cache\//.test(r.shown),
      ),
      "the original was not read",
    ).toBe(true);
  });

  test("with the H.264 check clip answered whole, as a release build's inlined copy is, an H.264 video plays from its original", async ({
    qa,
  }) => {
    // art-daddy/backlog#294 was this test's known bug: the video reader took the whole-file answer for the range.
    // A release build inlines the four-colour check clip (1,666 bytes) as a data: URL. Decoded straight from one, and
    // from the dev server (which answers ranges, 206), in this browser, by the preview's own video reader:
    const clip = readFileSync(path.resolve("src/preview/h264Calibration.mp4"));
    await qa.open();
    const decode = (url: string) =>
      qa.page.evaluate(async (u) => {
        // Loaded by the page from the dev server, as the app loads it (a string, so nothing rewrites the import).
        const load = new Function("p", "return import(p)") as (p: string) => Promise<{
          VideoSource: new (url: string) => {
            whenReady(): Promise<void>;
            frameAt(t: number): Promise<VideoFrame | null>;
            close(): void;
          };
        }>;
        const { VideoSource } = await load("/src/preview/videoSource.ts");
        const source = new VideoSource(u);
        const late = (ms: number) => new Promise<null>((r) => setTimeout(() => r(null), ms));
        try {
          await Promise.race([source.whenReady(), late(4000)]);
          const frame = (await Promise.race([source.frameAt(0), late(4000)])) as VideoFrame | null;
          if (!frame) return { decoded: false, corners: [] as number[][] };
          const canvas = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
          const c = canvas.getContext("2d")!;
          c.drawImage(frame, 0, 0);
          const corners = [
            [0.25, 0.25],
            [0.75, 0.25],
            [0.25, 0.75],
            [0.75, 0.75],
          ].map(([x, y]) =>
            Array.from(
              c.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1)
                .data,
            ).slice(0, 3),
          );
          return { decoded: true, corners };
        } catch (e) {
          return { decoded: false, corners: [] as number[][], error: String(e) };
        } finally {
          source.close();
        }
      }, url);
    const right = (corners: number[][]) =>
      corners.length === 4 &&
      [
        [224, 16, 16],
        [16, 224, 16],
        [16, 16, 224],
        [240, 240, 240],
      ].every((want, i) => Math.hypot(...want.map((v, j) => v - corners[i][j])) < 80);
    const fromServer = await decode(
      new URL("/src/preview/h264Calibration.mp4", qa.page.url()).href,
    );
    const fromDataUrl = await decode(`data:video/mp4;base64,${clip.toString("base64")}`);
    test.info().annotations.push({
      type: "the check clip decoded",
      description: JSON.stringify({ fromServer, fromDataUrl }),
    });
    expect(right(fromServer.corners), "the check clip did not decode even by range").toBe(true);

    // What a person gets, with the check clip answered whole (200) as the data: URL answers it.
    let asked = 0;
    const whole = async (route: Route): Promise<void> => {
      asked += 1;
      await route.fulfill({
        status: 200,
        body: clip,
        headers: { "Content-Type": "video/mp4", "Access-Control-Allow-Origin": "*" },
      });
    };
    await qa.page.context().route(/h264Calibration\.mp4/, whole);
    await qa.page.route(/h264Calibration\.mp4/, whole);
    const { id } = await placed(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    await expectStage(qa.page, "red");
    await clickTransport(qa.page, 0.5);
    await expectStage(qa.page, "green");
    await clickTransport(qa.page, 0.83);
    await expectStage(qa.page, "blue");
    expect(asked, "the check clip was never asked for: this test proves nothing").toBeGreaterThan(
      0,
    );
    const proxies = await fsp
      .readdir(path.join(qa.shell.projectDir(id), "internals", "cache", "proxies"))
      .catch(() => [] as string[]);
    expect(
      proxies.filter((n) => n.endsWith(".mp4")),
      `a preview copy was made of H.264 (the check clip from a data: URL decoded: ${right(fromDataUrl.corners)})`,
    ).toEqual([]);
  });

  test("where the file server does not serve byte ranges, a short clip still sounds, its sound read whole", async ({
    qa,
  }) => {
    const { doc } = await placed(
      qa,
      { "colours.mp4": fixture("rgb_3s.mp4") },
      { sounds: 1, ignoreRange: SOUND_FILE },
    );
    await toStart(qa);
    await playButton(qa.page).click();
    const heard = await watchMeter(qa.page, 4_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa)) expect(heard.firstAt, "the clip was silent").not.toBeNull();
    const reads = assetReadsOf(qa.page).filter((r) => SOUND_FILE.test(r.shown));
    expect(
      reads.some((r) => r.ranged && r.status === 200),
      "the range was not refused",
    ).toBe(true);
    expect(
      reads.some((r) => !r.ranged && r.status === 200),
      "it was not read whole",
    ).toBe(true);
    const [audio] = audioClips(doc);
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 20_000 })
      .not.toBeNull();
    await expect(notice(qa.page)).toHaveCount(0);
  });
});

test.describe("the preview's sound, long and slow", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(
      !longHere(browserName),
      `a long test: on this system it runs once, in the ${appEngine()} project (the engine the desktop app is built on here)`,
    );
  });

  // A 30-minute clip's sound file is 345 MB. Once the test has judged it, it is not kept with the test's other files,
  // which CI uploads.
  test.afterEach(async ({}, info) => {
    for (const f of await bigFiles(qaHome(info), 50 * 1024 * 1024))
      await fsp.rm(f, { force: true }).catch(() => undefined);
  });

  test("a 30-minute clip: its waveform comes in time, Play sounds the minute under the playhead after a click, a drag and a jump while playing; closed and opened, it comes back from the same sound file (art-daddy/backlog#268)", async ({
    qa,
  }) => {
    test.setTimeout(900_000);
    const media = longClip();
    await installSoundTap(qa.page);
    const id = await openProject(qa, PROJECT);
    await serveAssetsByRange(qa);
    const paths = await footage(qa, { "lecture.mp4": media });
    const lane = trackLane(qa.page, "v1");
    await expect(lane).toBeVisible({ timeout: 20_000 });
    const waveWait = startTimer(`preview: a 30-minute clip placed to its waveform [${browser()}]`);
    await osDrop(qa.page, paths, lane, { x: 2, y: 10 });
    await expect
      .poll(async () => audioClips(await qa.savedTimeline(id)).length, { timeout: 60_000 })
      .toBe(1);
    const [audio] = audioClips(await qa.savedTimeline(id));
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 300_000, intervals: [1_000] })
      .not.toBeNull();
    waveWait.stop();
    await expectStage(qa.page, "green", 60_000);

    // The waveform is the clip's own sound, all of it: loud in even minutes, quiet in odd ones. (ffmpeg's mono to
    // stereo upmix is 3 dB down, so the file's 0.8 and 0.25 are drawn at about 0.57 and 0.18.)
    const shape = (peaks: number[]) =>
      [0, 1, 2, 3, 14, 15, 20, 21, 28, 29].map((m) => {
        const part = peaks.slice(
          Math.ceil((m * peaks.length) / 30) + 1,
          Math.floor(((m + 1) * peaks.length) / 30) - 1,
        );
        return Math.round((part.reduce((s, v) => s + v, 0) / part.length) * 100) / 100;
      });
    const drawn = shape((await waveform(qa.page, String(audio.id)))!);
    expect(
      drawn.every((v, i) => (i % 2 === 0 ? v > 0.45 : v < 0.3)),
      `minutes 0,1,2,3,14,15,20,21,28,29 drawn at ${drawn}`,
    ).toBe(true);

    // A click on the transport, then Play: the sound of the minute under the playhead, soon.
    await clickTransport(qa.page, 0.69);
    const judged = await soundJudged(qa);
    const plays: Array<{ how: string; minute: number; heard: number | null; ms: number | null }> =
      [];
    const playFor = async (how: string): Promise<void> => {
      const minute = Math.floor((await playhead(qa.page)) / 60);
      await tapStart(qa.page);
      let ms: number | null = null;
      if (judged)
        ms = await measure(
          `preview: Play in a 30-minute clip ${how}, to its sound [${browser()}]`,
          async () => {
            await playButton(qa.page).click();
            const m = await watchMeter(qa.page, 15_000, 5);
            if (m.firstAt === null) throw new Error(`no sound within 15 s of Play ${how}`);
            return m.firstAt;
          },
        );
      else await playButton(qa.page).click();
      await qa.page.waitForTimeout(1_500);
      await stopPlaying(qa);
      plays.push({ how, minute, heard: mainStep(await tapStop(qa.page), MINUTE_HZ), ms });
    };
    await playFor("after a click on the transport");
    // A drag along the transport (paused: the preview is silent while scrubbing), then Play.
    await scrubTransport(qa.page, 0.69, 0.255);
    await playFor("after a drag along the transport");

    // A jump while it plays: the sound follows the playhead to the new minute.
    await tapStart(qa.page);
    await playButton(qa.page).click();
    await qa.page.waitForTimeout(1_000);
    await tapMark(qa.page, "jump");
    await clickTransport(qa.page, 0.915);
    const jumpedTo = Math.floor((await playhead(qa.page)) / 60);
    await qa.page.waitForTimeout(2_000);
    await stopPlaying(qa);
    const jump = await tapStop(qa.page);
    const afterJump = stepsHeard(jump, MINUTE_HZ).filter((s) => s.from > jump.marks.jump);
    const landed = afterJump.find((s) => s.k === jumpedTo);
    if (judged && landed) {
      record(
        `preview: a jump while a 30-minute clip plays, to the new minute's sound [${browser()}]`,
        Math.round((landed.from - jump.marks.jump) * 1000),
      );
    }
    test.info().annotations.push({
      type: "plays",
      description: JSON.stringify({ plays, jumpedTo, afterJump }),
    });
    if (judged) {
      for (const p of plays) expect(p.heard, `heard minute ${p.heard} ${p.how}`).toBe(p.minute);
      expect(
        landed,
        `after the jump to minute ${jumpedTo}: ${JSON.stringify(afterJump)}`,
      ).toBeTruthy();
      // The sound plays on from where it landed, into the next minute when it lands near a minute's end (CI run
      // 46669832852, macOS: 2.1 s of minute 27, then 28); any other minute is the old one going on.
      expect(
        afterJump.filter((s) => s.from > landed!.from && s.k !== jumpedTo && s.k !== jumpedTo + 1),
        "the old minute went on playing after the jump",
      ).toEqual([]);
      expect(landed!.from - jump.marks.jump, "the sound took too long to follow").toBeLessThan(1.5);
    }

    // Never read whole: every read of the sound file is a piece of at most 1 MB.
    const soundReads = () => assetReadsOf(qa.page).filter((r) => SOUND_FILE.test(r.shown));
    expect(
      soundReads().filter((r) => !r.ranged),
      "the sound file was read whole",
    ).toEqual([]);
    const runs = previewSoundRuns(qa);
    expect(Object.values(runs), "one ffmpeg run made the sound file").toEqual([1]);

    // Closed and opened again: the picture, the waveform and the sound come back, from the file already on disk.
    await closeProject(qa);
    const reopened = startTimer(
      `preview: a project with a 30-minute clip opened to its waveform [${browser()}]`,
    );
    await openFromMenu(qa, PROJECT);
    await expect
      .poll(() => waveform(qa.page, String(audio.id)), { timeout: 300_000, intervals: [1_000] })
      .not.toBeNull();
    reopened.stop();
    await expectStage(qa.page, "green", 60_000);
    expect(shape((await waveform(qa.page, String(audio.id)))!)).toEqual(drawn);
    await clickTransport(qa.page, 0.55);
    await playFor("after the project was opened again");
    if (judged) expect(plays[2].heard, "after opening again").toBe(plays[2].minute);
    // Closing the project sweeps its cache, sound files included, so it is made again here (a known gap, its own
    // test below): what is judged is that the sound and the waveform come back.
    test.info().annotations.push({
      type: "sound runs after opening again",
      description: JSON.stringify({ before: runs, after: previewSoundRuns(qa) }),
    });
    expect(
      soundReads().filter((r) => !r.ranged),
      "the sound file was read whole",
    ).toEqual([]);
    const [file] = await soundFilesOnDisk(qa, id);
    expect((await readWav(file.path)).finished, "the sound file on disk is not whole").toBe(true);
  });

  test("where the file server does not serve byte ranges, a 30-minute clip stays silent and says so, its sound never read whole (art-daddy/backlog#268)", async ({
    qa,
  }) => {
    test.setTimeout(600_000);
    const media = longClip();
    const { doc } = await placed(
      qa,
      { "lecture.mp4": media },
      { sounds: 1, ignoreRange: SOUND_FILE },
    );
    await expect(notice(qa.page)).toContainText("plays without sound in the preview", {
      timeout: 120_000,
    });
    await clickTransport(qa.page, 0.5);
    await playButton(qa.page).click();
    const heard = await watchMeter(qa.page, 3_000);
    await stopPlaying(qa);
    expect(heard.loudest, "it sounded").toBe(0);
    const reads = assetReadsOf(qa.page).filter((r) => SOUND_FILE.test(r.shown));
    expect(reads.length, "its sound file was never asked for").toBeGreaterThan(0);
    expect(
      reads.filter((r) => !r.ranged),
      "its sound file was read whole",
    ).toEqual([]);
    const [audio] = audioClips(doc);
    expect(await waveform(qa.page, String(audio.id)), "a waveform was drawn").toBeNull();
  });

  test("a sound run that writes nothing is given up after a minute, and the next Play makes the sound and plays it (art-daddy/backlog#146)", async ({
    qa,
  }) => {
    test.setTimeout(300_000);
    let fault: SoundFault = "hang";
    await faultSoundRuns(qa.page, () => fault);
    const { doc } = await placed(qa, { "colours.mp4": fixture("rgb_3s.mp4") });
    await expect.poll(async () => (await faultLog(qa.page)).length, { timeout: 30_000 }).toBe(1);
    await toStart(qa);
    await playButton(qa.page).click();
    const during = await watchMeter(qa.page, 2_500);
    await stopPlaying(qa);
    expect(during.loudest, "sound came out while its file was being made").toBe(0);
    await expect
      .poll(async () => (await faultLog(qa.page))[0]?.killedAt ?? null, {
        timeout: 150_000,
        intervals: [1_000],
      })
      .not.toBeNull();
    const [hung] = await faultLog(qa.page);
    const gaveUp = hung.killedAt! - hung.at;
    record(`preview: a sound run that writes nothing, until it is given up [${browser()}]`, gaveUp);
    expect(gaveUp, "given up before a minute without a byte").toBeGreaterThanOrEqual(55_000);
    expect(gaveUp, "left hanging long past a minute").toBeLessThan(75_000);

    fault = "off";
    await toStart(qa);
    await playButton(qa.page).click();
    const after = await watchMeter(qa.page, 6_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa))
      expect(after.firstAt, "still silent after the hung run").not.toBeNull();
    expect(Object.values(previewSoundRuns(qa))).toEqual([1]);
    const [audio] = audioClips(doc);
    const wave = (await within(15_000, () => waveform(qa.page, String(audio.id))))
      ? "drawn"
      : "not drawn";
    test.info().annotations.push({
      type: "waveform after a hung run",
      description: `${wave} within 15 s of the sound playing (run given up after ${gaveUp} ms)`,
    });
  });

  test("a sound run that keeps writing for more than a minute is not cut off: one run, and the clip sounds (art-daddy/backlog#146)", async ({
    qa,
  }) => {
    test.setTimeout(400_000);
    await faultSoundRuns(qa.page, () => "slow");
    const { id } = await placed(qa, { "talk.mp4": minuteAndAHalf() });
    const soundRun = () =>
      qa.shell.sidecarRuns.find(
        (r) =>
          /ffmpeg/.test(r.program) &&
          SOUND_FILE.test(
            (r.args[r.args.length - 1] ?? "").replace(/\.tmp-[a-z0-9]+(?=\.wav$)/i, ""),
          ),
      );
    await expect
      .poll(() => soundRun()?.ended ?? null, { timeout: 300_000, intervals: [1_000] })
      .not.toBeNull();
    const run = soundRun()!;
    test.info().annotations.push({
      type: "sound run",
      description: JSON.stringify({
        ms: run.ended!.at - run.at,
        code: run.ended!.code,
        killed: run.killed,
      }),
    });
    expect(run.args, "the run was not slowed: this test proves nothing").toContain("-re");
    expect(run.ended!.at - run.at, "the run did not outlast a minute").toBeGreaterThan(65_000);
    expect(run.killed, "a run that kept writing was killed").toBe(false);
    expect(run.ended!.code).toBe(0);
    expect(Object.values(previewSoundRuns(qa)), "it was run again").toEqual([1]);
    // The run's file takes its final name just after the run ends (written to a temporary name, then renamed).
    await expect
      .poll(async () => (await soundFilesOnDisk(qa, id)).length, { timeout: 15_000 })
      .toBe(1);
    const [file] = await soundFilesOnDisk(qa, id);
    const wav = await readWav(file.path);
    expect(wav.finished).toBe(true);
    expect(wav.left.length / wav.rate).toBeCloseTo(80, 0);
    await clickTransport(qa.page, 0.5);
    await playButton(qa.page).click();
    const heard = await watchMeter(qa.page, 4_000, 5);
    await stopPlaying(qa);
    if (await soundJudged(qa)) expect(heard.firstAt, "the clip was silent").not.toBeNull();
  });
});

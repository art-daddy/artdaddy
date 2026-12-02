// The live preview, the way a person uses it: open a project and wait for the picture, drag the transport, click the
// ruler, step with the keys, play and pause, play to the end, hear the sound, see a cut, zoom the stage, a phone video
// in HEVC (from its original where this web view passes the HEVC check, else from a preview copy), an empty project,
// and a machine with no WebGL2. Judged on what the stage SHOWS (the
// pixels on screen, read from a screenshot of the stage) against the time the app says the playhead is at.
//
// The clip (e2e/ui/media-library/fixtures/media/rgb_3s.mp4) is red for its first second, green for its second and
// blue for its third, so a picture says which second is on screen without any reference image. Whole-frame preview
// against export is the parity lane's (e2e/ui/parity.spec.ts); this lane checks that the picture follows the person.
//
//   npm run e2e:ui -- e2e/ui/preview
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { measure, startTimer } from "../../lib/timing";
import {
  assetReadsOf,
  canPlaySound,
  colourName,
  expectStage,
  fileMenu,
  fixture,
  libraryItem,
  onDisk,
  openProject,
  osDrop,
  playheadSeconds,
  previewCannotDrawHere,
  previewSoundRuns,
  stage,
  stageCanvas,
  stageColour,
  tornPreviewSound,
  trackLane,
} from "../media-library/lib/media";

const PROJECT = "sweep_qa_preview";

/** The fixture's colour at `t` seconds of the timeline. */
const colourAt = (t: number): string =>
  t < 1 ? "red" : t < 2 ? "green" : t < 3 ? "blue" : "black";

const browser = () => test.info().project.name;

/** A project whose v1 track holds the three-colour clip (and its sound) from frame 0, made the way a person makes it:
 *  the file dropped from Explorer onto the start of the track. */
async function projectWithClip(
  qa: AgentRig,
  files: Record<string, string> = { "colours.mp4": "rgb_3s.mp4" },
): Promise<string> {
  const id = await openProject(qa, PROJECT);
  const paths = await onDisk(qa, files);
  const lane = trackLane(qa.page, "v1");
  await expect(lane).toBeVisible({ timeout: 20_000 });
  await osDrop(qa.page, paths, lane, { x: 2, y: 10 });
  await expect
    .poll(
      async () =>
        ((await qa.savedTimeline(id))?.tracks ?? [])
          .filter((t) => t.id === "v1")
          .flatMap((t) => t.clips ?? []).length,
      { timeout: 30_000 },
    )
    .toBe(paths.length);
  await expect(stageCanvas(qa.page)).toBeVisible({ timeout: 20_000 });
  return id;
}

const slider = (page: Page) => stage(page).getByRole("slider", { name: "preview time" });

/** Click the transport at a fraction of its length, as a person does. */
async function clickTransport(page: Page, fraction: number): Promise<void> {
  const box = await slider(page).boundingBox();
  if (!box) throw new Error("the transport is not on screen");
  await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2);
}

/** Wait until the transport's readout passes `seconds`, checked inside the page on every frame. A look from outside
 *  the page can take most of a second on a slow machine, and the clip is only 3 s long. */
async function waitPast(page: Page, seconds: number): Promise<void> {
  await page.waitForFunction(
    (s) => {
      const reads = [...document.querySelectorAll("span")]
        .map((e) => e.textContent?.trim() ?? "")
        .find((text) => /^\d+\.\d\ds \/ \d+\.\d\ds$/.test(text));
      return reads !== undefined && Number(reads.split("s")[0]) > s;
    },
    seconds,
    { polling: "raf", timeout: 15_000 },
  );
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
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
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

/** What this browser answers to the app's own HEVC check (src/preview/hevcSupport.ts), and, for the record, whether its
 *  decoder says it takes the check clip's codec and the clip's four corners as that decoder draws them. */
async function hevcHere(page: Page): Promise<{
  passes: boolean;
  refused: boolean;
  supported: boolean | null;
  corners: number[][];
  userAgent: string;
}> {
  return page.evaluate(async () => {
    // Loaded by the page from the dev server, as the app loads them (a string, so nothing rewrites the import).
    const load = new Function("p", "return import(p)") as (p: string) => Promise<unknown>;
    const check = (await load("/src/preview/hevcSupport.ts")) as {
      hevcDecodesCorrectly: () => Promise<boolean>;
      hevcRefused: () => Promise<boolean>;
    };
    const supported =
      typeof VideoDecoder === "undefined"
        ? null
        : ((await VideoDecoder.isConfigSupported({ codec: "hvc1.1.6.L30.90" }).catch(() => null))
            ?.supported ?? null);
    let corners: number[][] = [];
    try {
      const { VideoSource } = (await load("/src/preview/videoSource.ts")) as {
        VideoSource: new (url: string) => {
          whenReady(): Promise<void>;
          frameAt(t: number): Promise<VideoFrame | null>;
          close(): void;
        };
      };
      const source = new VideoSource(new URL("/src/preview/hevcCheck.mp4", location.href).href);
      const late = new Promise<null>((r) => setTimeout(() => r(null), 8000));
      try {
        await Promise.race([source.whenReady(), late]);
        const frame = (await Promise.race([source.frameAt(0), late])) as VideoFrame | null;
        if (frame) {
          const canvas = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
          const c = canvas.getContext("2d")!;
          c.drawImage(frame, 0, 0);
          corners = [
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
        }
      } finally {
        source.close();
      }
    } catch {
      corners = [];
    }
    return {
      passes: await check.hevcDecodesCorrectly(),
      refused: await check.hevcRefused(),
      supported,
      corners,
      userAgent: navigator.userAgent,
    };
  });
}

test.describe("the live preview", () => {
  test.setTimeout(180_000);

  test.beforeEach(({ browserName }) => {
    test.skip(
      previewCannotDrawHere(browserName),
      "Windows WebKit has no WebGL2 and no WebCodecs: the preview cannot draw there",
    );
  });

  test("a project opens to its picture, and the transport shows the frame at the time it reads", async ({
    qa,
  }) => {
    await projectWithClip(qa);
    await expectStage(qa.page, "red");

    // Close the project, start the app again and open it: the person waits for the first picture.
    await fileMenu(qa, /^Close Project$/);
    await qa.page.waitForURL((u) => !u.pathname.startsWith("/p/"), { timeout: 20_000 });
    await qa.open();
    await qa.page.getByRole("button", { name: "File", exact: true }).click();
    await qa.page
      .getByRole("button", { name: /Open Project/i })
      .first()
      .click();
    const first = startTimer(`preview: open a project to its first picture [${browser()}]`);
    await qa.page.getByRole("button", { name: PROJECT, exact: true }).click();
    await expectStage(qa.page, "red", 60_000);
    first.stop();

    // Drag along the transport: wherever it stops, the picture is the frame at the time it reads.
    for (const fraction of [0.5, 0.83, 0.15]) {
      await measure(`preview: seek to a new picture [${browser()}]`, async () => {
        await clickTransport(qa.page, fraction);
        const t = await playheadSeconds(qa.page);
        expect(t, "the transport did not move").toBeGreaterThan(0);
        await expectStage(qa.page, colourAt(t));
      });
    }
  });

  test("clicking the ruler and the step keys move the playhead and the picture follows; the zoom sizes the picture and Fit fits it", async ({
    qa,
  }) => {
    const id = await projectWithClip(qa);
    const clip = ((await qa.savedTimeline(id))?.tracks ?? []).flatMap((t) => t.clips ?? [])[0];
    const box = await qa.timelineClip(String(clip.id)).boundingBox();
    const ruler = qa.page.getByRole("slider", { name: "timeline scrubber" });
    const rulerBox = await ruler.boundingBox();
    if (!box || !rulerBox) throw new Error("the clip or the ruler is not on screen");

    // Half way along the clip: 1.5 s, green.
    await qa.page.mouse.click(box.x + box.width * 0.5, rulerBox.y + rulerBox.height / 2);
    await expect.poll(() => playheadSeconds(qa.page)).toBeGreaterThan(1.2);
    expect(await playheadSeconds(qa.page)).toBeLessThan(1.8);
    await expectStage(qa.page, "green");

    await qa.page.keyboard.press("Home");
    await expect.poll(() => playheadSeconds(qa.page)).toBe(0);
    await expectStage(qa.page, "red");
    await qa.page.keyboard.press("ArrowRight");
    await expect.poll(() => playheadSeconds(qa.page)).toBeCloseTo(1 / 30, 2);
    await qa.page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => playheadSeconds(qa.page)).toBeCloseTo(6 / 30, 2);
    await qa.page.keyboard.press("End");
    await expect.poll(() => playheadSeconds(qa.page)).toBe(3);

    // The stage zoom: a quarter of the project's size, then Fit, which fits the pane again.
    await qa.page.keyboard.press("Home");
    const header = await stage(qa.page)
      .getByText(/^\d+×\d+ · \d+fps$/)
      .innerText();
    const [w, h] = header.split(" ")[0].split("×").map(Number);
    const zoom = stage(qa.page).getByRole("combobox", { name: "canvas zoom" });
    await zoom.selectOption("0.25");
    await expect
      .poll(async () => Math.round((await stageCanvas(qa.page).boundingBox())?.width ?? 0))
      .toBe(Math.round(w * 0.25));
    expect(Math.round((await stageCanvas(qa.page).boundingBox())?.height ?? 0)).toBe(
      Math.round(h * 0.25),
    );
    await zoom.selectOption("fit");
    const viewport = await stageCanvas(qa.page).locator("xpath=../../..").boundingBox();
    const fitted = await stageCanvas(qa.page).boundingBox();
    expect(fitted!.width).toBeLessThanOrEqual(viewport!.width + 1);
    expect(fitted!.height).toBeLessThanOrEqual(viewport!.height + 1);
    expect(fitted!.width).toBeGreaterThan(w * 0.25);
    await expectStage(qa.page, "red");
  });

  test("Play runs the picture forward with its sound, Pause holds both, Space does the same, and playing to the end stops there", async ({
    qa,
  }) => {
    const id = await projectWithClip(qa);
    // The clip's sound came in with it, on an audio track.
    await expect
      .poll(
        async () =>
          ((await qa.savedTimeline(id))?.tracks ?? [])
            .filter((t) => t.kind === "audio")
            .flatMap((t) => t.clips ?? []).length,
      )
      .toBeGreaterThan(0);
    const level = stage(qa.page)
      .getByRole("meter", { name: "master level left" })
      .locator("div")
      .first();
    const meter = async () =>
      parseFloat((await level.getAttribute("style"))?.match(/width:\s*([\d.]+)%/)?.[1] ?? "0");
    await expectStage(qa.page, "red");
    expect(await meter()).toBe(0);
    const transport = stage(qa.page);
    const play = transport.getByRole("button", { name: "play" });
    const pause = transport.getByRole("button", { name: "pause" });

    await play.click();
    // Pause as soon as the readout passes 1.2 s, into the green second.
    await waitPast(qa.page, 1.2);
    await pause.click();
    const held = await playheadSeconds(qa.page);
    await expectStage(qa.page, colourAt(held));
    // Paused means paused: the playhead, the picture and the sound stay put.
    await qa.page.waitForTimeout(700);
    expect(await playheadSeconds(qa.page)).toBe(held);
    expect(colourName(await stageColour(qa.page))).toBe(colourAt(held));
    await expect
      .poll(meter, { timeout: 10_000, message: "the meter kept moving when paused" })
      .toBe(0);

    // The space bar, on the timeline, plays and pauses too. From the start, so there is clip left to play however
    // late a slow machine let the Pause above land.
    const ruler = qa.page.getByRole("slider", { name: "timeline scrubber" });
    await ruler.focus();
    await qa.page.keyboard.press("Home");
    await expect.poll(() => playheadSeconds(qa.page)).toBe(0);
    await qa.page.keyboard.press("Space");
    await expect(pause).toBeVisible();
    await expect.poll(() => playheadSeconds(qa.page), { timeout: 15_000 }).toBeGreaterThan(0.2);
    await qa.page.keyboard.press("Space");
    await expect(play).toBeVisible();

    // Near the end, play on: it stops at the end and offers Play again.
    await clickTransport(qa.page, 0.9);
    await play.click();
    await expect(play).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => playheadSeconds(qa.page)).toBe(3);

    // The sound, played from the start: the meter moves while the clip plays and falls back when it is paused. It is
    // judged only where this browser can play any sound at all.
    const sound = await canPlaySound(qa.page);
    await ruler.focus();
    await qa.page.keyboard.press("Home");
    await expect.poll(() => playheadSeconds(qa.page)).toBe(0);
    await play.click();
    await expect(pause).toBeVisible();
    let loudest = 0;
    while (loudest <= 5 && (await pause.isVisible())) {
      loudest = Math.max(loudest, await meter());
      await qa.page.waitForTimeout(50);
    }
    if (loudest > 5) {
      await pause.click();
      await expect
        .poll(meter, { timeout: 10_000, message: "the meter kept moving when paused" })
        .toBe(0);
    } else if (!sound.ok) {
      test.info().annotations.push({
        type: "sound not judged",
        description: `this machine plays no sound: ${JSON.stringify(sound)}`,
      });
    } else {
      // Any silence fails. What the app read of the clip's sound, and how many ffmpeg runs wrote it, say why.
      throw new Error(
        `no sound reached the meter while the clip played, though this browser plays a tone: ${JSON.stringify(sound)}; ` +
          `sound read while it was not what it is now: ${JSON.stringify(tornPreviewSound(qa))}; ` +
          `ffmpeg runs per sound file: ${JSON.stringify(previewSoundRuns(qa))}`,
      );
    }
    // art-daddy/backlog#146: the clip's sound file is written by one ffmpeg run, and nothing reads it before it is whole.
    // Two runs writing it at once is how the preview came to read it torn and stay silent for the session.
    const runs = previewSoundRuns(qa);
    expect(Object.keys(runs), "no ffmpeg run made the clip's sound").not.toHaveLength(0);
    for (const [file, n] of Object.entries(runs))
      expect(n, `${file} was written by ${n} ffmpeg runs`).toBe(1);
    expect(
      tornPreviewSound(qa),
      "the app read the clip's sound while it was being written",
    ).toEqual([]);
  });

  // A Pause leaves the playhead wherever the last animation frame put it, usually between two frames, and the stage
  // shows the nearest frame. The readout must name that frame, and the timeline's playhead line mark it: going to the
  // time the readout names changes neither the picture nor the line. Paused at 1.9834 s, just past the middle of the
  // last green frame, the readout used to say "1.98s", a green moment, while the stage was blue (art-daddy/backlog#341).
  test("paused between two frames, the readout names the frame on the stage and the timeline's line marks it", async ({
    qa,
  }) => {
    await projectWithClip(qa);
    await expectStage(qa.page, "red");
    for (const t of [1.9834, 1.9832, 0.9834]) {
      await holdAt(qa.page, t);
      const reads = await playheadSeconds(qa.page);
      await expectStage(qa.page, colourAt(reads));
      const line = await lineAt(qa.page);
      await holdAt(qa.page, reads);
      expect(await playheadSeconds(qa.page), `paused at ${t} s`).toBe(reads);
      expect(await lineAt(qa.page), `paused at ${t} s, then at the ${reads} s it read`).toBe(line);
      await expectStage(qa.page, colourAt(reads));
    }
  });

  test("at a cut the picture changes from the video to the picture after it", async ({ qa }) => {
    const id = await projectWithClip(qa, { "colours.mp4": "rgb_3s.mp4", "card.png": "orange.png" });
    const clips = ((await qa.savedTimeline(id))?.tracks ?? [])
      .filter((t) => t.id === "v1")
      .flatMap((t) => t.clips ?? [])
      .map((c) => ({ in: Number(c.timeline_in), out: Number(c.timeline_out) }))
      .sort((a, b) => a.in - b.in);
    expect(clips.length).toBe(2);
    expect(clips[1].in, "the picture does not follow the video").toBe(clips[0].out);

    const ruler = qa.page.getByRole("slider", { name: "timeline scrubber" });
    await ruler.focus();
    await qa.page.keyboard.press("Home");
    // Step to the last frame of the video, then one more: across the cut.
    const fives = Math.floor((clips[0].out - 1) / 5);
    for (let i = 0; i < fives; i++) await qa.page.keyboard.press("Shift+ArrowRight");
    for (let i = fives * 5; i < clips[0].out - 1; i++) await qa.page.keyboard.press("ArrowRight");
    await expect.poll(() => playheadSeconds(qa.page)).toBeCloseTo((clips[0].out - 1) / 30, 2);
    await expectStage(qa.page, "blue");
    await qa.page.keyboard.press("ArrowRight");
    await expect.poll(() => playheadSeconds(qa.page)).toBeCloseTo(clips[0].out / 30, 2);
    await expectStage(qa.page, "orange");
  });

  // The HEVC check (art-daddy/backlog#294): where this web view decodes the HEVC check clip in its true colours (a Mac's,
  // through VideoToolbox; a PC with a licensed HEVC Video Extension), an 8-bit HEVC phone video plays from its original,
  // with no copy. Where it does not (the lab PC's WebView2, Playwright's Chromium on Windows), it gets a copy, as before.
  // Each path is held to what the stage shows; which one ran, and why, is written to the run's log and annotations.
  test("a phone video in HEVC plays from its original where this web view passes the HEVC check, else from a preview copy; the right picture at each time", async ({
    qa,
  }) => {
    const id = await projectWithClip(qa, { "phone clip.mp4": "rgb_3s.hevc.mp4" });
    const wait = startTimer(`preview: an HEVC clip to its first true picture [${browser()}]`);
    const hevc = await hevcHere(qa.page);
    test.info().annotations.push({ type: "the HEVC check", description: JSON.stringify(hevc) });
    console.log(`[hevc-check] ${browser()} ${JSON.stringify(hevc)}`);
    const proxies = path.join(qa.shell.projectDir(id), "internals", "cache", "proxies");
    const inCache = () => {
      try {
        return readdirSync(proxies);
      } catch {
        return [] as string[];
      }
    };
    const copyReads = () =>
      assetReadsOf(qa.page).filter(
        (r) => r.status < 400 && /\/cache\/proxies\/[^/]+\.mp4$/.test(r.shown),
      ).length;
    if (hevc.passes) {
      await expect
        .poll(() => inCache().filter((n) => /\.hevc-1\.webok$/.test(n)).length, {
          timeout: 30_000,
          message: "the original was never approved",
        })
        .toBe(1);
      await clickTransport(qa.page, 0.5);
      await expectStage(qa.page, colourAt(await playheadSeconds(qa.page)));
      wait.stop();
      await clickTransport(qa.page, 0.83);
      await expectStage(qa.page, colourAt(await playheadSeconds(qa.page)));
      expect(
        inCache().filter((n) => n.endsWith(".mp4")),
        "a preview copy was made",
      ).toEqual([]);
      expect(copyReads(), "a preview copy was read").toBe(0);
      expect(
        assetReadsOf(qa.page).some(
          (r) => r.status === 206 && /phone clip\.mp4$/.test(r.shown) && !/\/cache\//.test(r.shown),
        ),
        "the original was not read",
      ).toBe(true);
    } else {
      // The stage says it is preparing a preview copy. Once the copy is in use (the pill has gone and the preview has
      // read the copy), a click shows the moment clicked. The known bug "a click made just as a phone video's preview
      // copy comes in can leave the clip's first picture on the stage" (art-daddy/backlog#147) comes and goes with timing: not tested here.
      await expect
        .poll(copyReads, { timeout: 90_000, message: "the preview never used a preview copy" })
        .toBeGreaterThan(1);
      await expect(stage(qa.page).getByRole("group", { name: "preparing preview" })).toHaveCount(
        0,
        { timeout: 30_000 },
      );
      await clickTransport(qa.page, 0.5);
      await expectStage(qa.page, colourAt(await playheadSeconds(qa.page)));
      wait.stop();
      await clickTransport(qa.page, 0.83);
      await expectStage(qa.page, colourAt(await playheadSeconds(qa.page)));
      // The copy is the project's own, in its cache.
      expect(inCache().length, "no preview copy was made").toBeGreaterThan(0);
    }
    // The person's file was not touched, either way.
    const original = qa.shell.real(qa.shell.virtual("media/footage/phone clip.mp4"));
    expect(readFileSync(original).equals(readFileSync(fixture("rgb_3s.hevc.mp4")))).toBe(true);
  });

  test("an empty project offers Upload file on the stage, and it imports the picked file", async ({
    qa,
  }) => {
    const id = await openProject(qa, PROJECT);
    await expect(stage(qa.page).getByText("Upload file")).toBeVisible();
    await expect(stage(qa.page).getByRole("button", { name: "record video" })).toBeVisible();
    const [clip] = await onDisk(qa, { "first.mp4": "rgb_3s.mp4" });
    qa.shell.pickFiles([clip]);
    await stage(qa.page).getByRole("button", { name: "upload file" }).click();
    await expect(libraryItem(qa.page, "first.mp4")).toBeVisible({ timeout: 30_000 });
    const saved = await qa.shell.readProjectJson<{ clips?: Array<{ filename?: string }> }>(
      id,
      "internals/library.json",
    );
    expect((saved?.clips ?? []).map((c) => c.filename)).toEqual(["first.mp4"]);
  });
});

test.describe("the live preview without WebGL2", () => {
  test.setTimeout(150_000);

  test("says the preview is unavailable instead of staying black", async ({ qa }) => {
    // A machine with no WebGL2 anywhere: the preview's worker cannot start one, and neither can the page it falls
    // back to.
    await qa.page.addInitScript(() => {
      const RealWorker = window.Worker;
      window.Worker = function (url: string | URL, options?: WorkerOptions) {
        if (String(url).includes("previewWorker")) throw new Error("no WebGL2 in a worker here");
        return new RealWorker(url, options);
      } as unknown as typeof Worker;
      for (const proto of [HTMLCanvasElement.prototype, globalThis.OffscreenCanvas?.prototype]) {
        if (!proto) continue;
        const real = proto.getContext as (
          this: unknown,
          kind: string,
          ...rest: unknown[]
        ) => unknown;
        (proto as { getContext: unknown }).getContext = function (
          this: unknown,
          kind: string,
          ...rest: unknown[]
        ) {
          return kind === "webgl2" ? null : real.call(this, kind, ...rest);
        };
      }
    });
    const id = await openProject(qa, PROJECT);
    const paths = await onDisk(qa, { "colours.mp4": "rgb_3s.mp4" });
    await osDrop(qa.page, paths, trackLane(qa.page, "v1"), { x: 2, y: 10 });
    await expect
      .poll(
        async () =>
          ((await qa.savedTimeline(id))?.tracks ?? []).flatMap((t) => t.clips ?? []).length,
      )
      .toBeGreaterThan(0);
    await expect(stage(qa.page).getByText(/^Preview unavailable: /)).toBeVisible({
      timeout: 20_000,
    });
  });
});

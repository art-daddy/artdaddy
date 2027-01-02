// The question about a clip that does not fit the project (art-daddy/backlog#1231): asked once in a project, in no project once
// "Don't ask again" was ticked, and back again from the Inspector. What is judged is what is saved, the project's shape and
// where the clip lies. A clip that is saved with nobody answering was not asked about: the box would have held it back.
import type { Locator } from "@playwright/test";

import { canvasBox } from "../../lib/canvasQuestion.mjs";
import { nextControlKey } from "../../lib/keys";
import {
  clipsOf,
  expect,
  onShippedEngineOnly,
  onTrack,
  test,
  timelineWait,
  type SavedClip,
  type TimelineRig,
} from "./lib/timeline";

interface Shape {
  width: number;
  height: number;
  fps: number;
}

/** A 9:16 project, and an Auto one nobody has chosen a shape for. */
const TALL: Shape = { width: 1080, height: 1920, fps: 30 };
/** What bars_2s.mp4 makes of a project, and what card.png does: pictures bring the usual size for their shape. */
const THE_CLIPS: Shape = { width: 160, height: 90, fps: 30 };
const THE_PICTURES: Shape = { width: 1920, height: 1080, fps: 30 };

const theBox = (tl: TimelineRig): Locator =>
  tl.page.getByRole("dialog", { name: /^(Clip|Pictures) and project differ$/ });
const button = (tl: TimelineRig, name: "Keep Current" | "Change to Match"): Locator =>
  theBox(tl).getByRole("button", { name, exact: true });
const tick = (tl: TimelineRig): Locator =>
  theBox(tl).getByRole("checkbox", { name: "Don't ask again" });
const setting = (tl: TimelineRig, choice: string): Locator =>
  tl.page
    .getByRole("radiogroup", { name: "When a clip doesn't fit" })
    .getByRole("radio", { name: choice, exact: true });
/** The line that says what the app changed by itself. */
const told = (tl: TimelineRig): Locator =>
  tl.page.getByRole("status").filter({ hasText: /^Project changed to/ });

/** Drag the library tile of `file` onto V1, its start at `frame`, with the real mouse. */
async function drop(tl: TimelineRig, file: string, frame: number): Promise<void> {
  await tl.carryTile(file, { x: await tl.xOf(frame), y: await tl.laneY("v1") });
  await tl.page.mouse.up();
}

/** The clip on V1 once it is saved from `frame` on, in a project of this shape, with no box on the screen. */
async function landed(tl: TimelineRig, frame: number, shape: Shape): Promise<SavedClip> {
  const doc = await tl.saved(
    (d) => onTrack(d, "v1").some((c) => c.timeline_in === frame),
    `a clip is saved at frame ${frame}`,
  );
  expect(doc.canvas, "the project's shape").toMatchObject(shape);
  await expect(theBox(tl)).toHaveCount(0);
  return onTrack(doc, "v1")[0];
}

/** Click the clip and press Delete, so the timeline is empty again. */
async function takeOff(tl: TimelineRig): Promise<void> {
  await tl.clickClip(onTrack(await tl.doc(), "v1")[0].id);
  await tl.press("Delete");
  await tl.saved((d) => clipsOf(d).length === 0, "the timeline is empty again");
}

test.describe("timeline: a clip that does not fit the project", () => {
  onShippedEngineOnly();
  test.setTimeout(180_000);

  test("a project asks once: kept, moved, taken off and dropped again, and after a restart, nothing more is asked", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await tl.carryTile("bars_2s.mp4", { x: await tl.xOf(40), y: await tl.laneY("v1") });
    const wait = timelineWait("drop of a clip that does not fit the project to the app's question");
    await tl.page.mouse.up();
    await expect(theBox(tl)).toBeVisible();
    wait.stop();

    // The drag is over while the question is up: no ghost under it, and nothing placed yet.
    await expect(tl.page.getByTestId("drop-ghost")).toHaveCount(0);
    expect(clipsOf(await tl.doc())).toEqual([]);
    // What the desktop lanes' scripts read of the box is what a screen reader is given.
    const seen = (await canvasBox(tl.driver))!;
    expect(seen).toMatchObject({ title: "Clip and project differ", remember: false });
    expect([...seen.buttons].sort()).toEqual(["Change to Match", "Keep Current"]);
    expect(seen.text).toMatch(/160x90.*1080x1920[^]*Change the project to match the clip\?$/);
    await expect(theBox(tl)).toHaveAccessibleDescription(seen.text.replace(/\s+/g, " "));

    await button(tl, "Keep Current").click();
    const clip = await landed(tl, 40, TALL);
    expect(clip.timeline_out, "the whole clip, where it was dropped").toBe(100);
    // The pointer is the person's again.
    await tl.dragClip(clip.id, 15);
    await landed(tl, 55, TALL);

    await takeOff(tl);
    await drop(tl, "bars_2s.mp4", 20);
    await landed(tl, 20, TALL);

    await tl.reopen();
    await takeOff(tl);
    await drop(tl, "bars_2s.mp4", 30);
    await landed(tl, 30, TALL);
  });

  test("Change to Match gives the project the clip's shape; once Undo took both back, the same drop asks nothing more", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    const before = await tl.doc();
    await drop(tl, "bars_2s.mp4", 40);
    await button(tl, "Change to Match").click();
    const clip = await landed(tl, 40, THE_CLIPS);
    expect(clip.timeline_out, "the whole clip, where it was dropped").toBe(100);
    expect(await told(tl).count(), "the person has just said so themselves").toBe(0);

    await tl.press("Mod+z");
    const undone = await tl.saved((d) => clipsOf(d).length === 0, "Undo takes the clip off");
    // The shape is an Undo of its own (art-daddy/backlog#137).
    if (undone.canvas?.width !== TALL.width) await tl.press("Mod+z");
    await tl.savedAs(before, "Undo gives the project its own shape back");

    await drop(tl, "bars_2s.mp4", 10);
    await landed(tl, 10, TALL);
  });

  test("Keep Current with the tick: no project asks any more and every one keeps its shape, after a restart too", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await drop(tl, "bars_2s.mp4", 10);
    await tick(tl).click();
    await button(tl, "Keep Current").click();
    await landed(tl, 10, TALL);

    await tl.newProject(["bars_2s.mp4"], { aspect: "9:16", name: "sweep_qa_timeline new" });
    await drop(tl, "bars_2s.mp4", 10);
    await landed(tl, 10, TALL);

    // Pictures are the same question, and the answer outlives the app.
    await tl.start(["card.png"], { name: "sweep_qa_timeline pictures" });
    await drop(tl, "card.png", 10);
    await landed(tl, 10, TALL);
  });

  test("Change to Match with the tick: every project changes without a question and says so in a line that goes away", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await drop(tl, "bars_2s.mp4", 10);
    await tick(tl).click();
    await button(tl, "Change to Match").click();
    await landed(tl, 10, THE_CLIPS);

    await tl.newProject(["bars_2s.mp4"], { aspect: "9:16", name: "sweep_qa_timeline new" });
    await drop(tl, "bars_2s.mp4", 10);
    await expect(told(tl)).toHaveText("Project changed to 160x90 at 30 fps to match the clip.");
    await landed(tl, 10, THE_CLIPS);
    await expect(told(tl), "nobody has to put the line away").toHaveCount(0);

    await tl.newProject(["card.png"], { name: "sweep_qa_timeline pictures" });
    await drop(tl, "card.png", 10);
    await expect(told(tl)).toHaveText(
      "Project changed to 1920x1080 at 30 fps to match the picture.",
    );
    await landed(tl, 10, THE_PICTURES);
  });

  test("the Inspector shows the remembered answer, and Ask me brings the question back in a project that had asked", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await drop(tl, "bars_2s.mp4", 10);
    await tick(tl).click();
    await button(tl, "Keep Current").click();
    await landed(tl, 10, TALL);
    await takeOff(tl);

    // The Inspector puts itself away with the clip it was showing.
    await tl.menu("View", "Show Inspector");
    await expect(setting(tl, "Keep the project")).toBeChecked();
    await tl.page.screenshot({ path: test.info().outputPath("setting.png") });
    await setting(tl, "Ask me").click();
    await drop(tl, "bars_2s.mp4", 20);
    await expect(tick(tl)).not.toBeChecked();
    await button(tl, "Keep Current").click();
    await landed(tl, 20, TALL);
    await takeOff(tl);

    // Asked and answered again, so quiet again; and Ask me, clicked while it is on, asks once more.
    await drop(tl, "bars_2s.mp4", 30);
    await landed(tl, 30, TALL);
    await takeOff(tl);
    await tl.menu("View", "Show Inspector");
    await setting(tl, "Ask me").click();
    await drop(tl, "bars_2s.mp4", 40);
    await button(tl, "Keep Current").click();
    await landed(tl, 40, TALL);
    await takeOff(tl);

    await tl.menu("View", "Show Inspector");
    await setting(tl, "Change the project").click();
    await tl.reopen();
    await drop(tl, "bars_2s.mp4", 50);
    await landed(tl, 50, THE_CLIPS);
  });

  test("pictures on an Auto project are asked about once, and its first video gives it its shape all the same", async ({
    tl,
  }) => {
    await tl.start(["card.png", "bars_2s.mp4"]);
    await drop(tl, "card.png", 10);
    await expect(theBox(tl)).toHaveAccessibleName("Pictures and project differ");
    await button(tl, "Keep Current").click();
    await landed(tl, 10, TALL);
    await takeOff(tl);

    await drop(tl, "card.png", 20);
    await landed(tl, 20, TALL);
    await takeOff(tl);

    await drop(tl, "bars_2s.mp4", 30);
    await landed(tl, 30, THE_CLIPS);
    expect(await told(tl).count(), "nobody had chosen a shape that could be lost").toBe(0);
  });

  test("with the keyboard alone: Tab stays in the box, Space ticks, Enter answers, and the focus goes back", async ({
    tl,
    browserName,
  }) => {
    const next = nextControlKey(browserName);
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await tl.qa.composer.fill("half a sentence");
    const placing = tl.place({ media: "bars_2s.mp4", track: "v1", at: 10 });
    await expect(button(tl, "Change to Match")).toBeFocused();
    await tl.page.keyboard.type("more"); // letters only: a space presses the button

    const stops = [button(tl, "Change to Match"), button(tl, "Keep Current"), tick(tl)];
    const focused = async (): Promise<number> => {
      const on = await Promise.all(
        stops.map((stop) => stop.evaluate((el) => el === document.activeElement)),
      );
      return on.indexOf(true);
    };
    const round: number[] = [];
    for (let i = 0; i < 4; i++) {
      round.push(await focused());
      await tl.press(next);
    }
    expect([...round.slice(0, 3)].sort(), "each control once, and nothing behind the box").toEqual([
      0, 1, 2,
    ]);
    expect(round[3], "and round again").toBe(round[0]);

    const tabTo = async (stop: Locator): Promise<void> => {
      for (let i = 0; i < 3 && !(await stop.evaluate((el) => el === document.activeElement)); i++)
        await tl.press(next);
      await expect(stop).toBeFocused();
    };
    await tabTo(tick(tl));
    await tl.press("Space");
    await expect(tick(tl)).toBeChecked();
    await tabTo(button(tl, "Keep Current"));
    await tl.press("Enter");
    await placing;
    await landed(tl, 10, TALL);
    await expect(tl.qa.composer).toBeFocused();
    await expect(tl.qa.composer).toHaveValue("half a sentence");

    await tl.newProject(["bars_2s.mp4"], { aspect: "9:16", name: "sweep_qa_timeline new" });
    await drop(tl, "bars_2s.mp4", 10);
    await landed(tl, 10, TALL);
  });

  test("no shortcut of the editor gets past the box, Escape keeps the project, and the shortcuts work again after it", async ({
    tl,
  }) => {
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    // Something for Undo to take back.
    await tl.addTrack("video");
    await tl.setPlayheadFrame(20);
    const before = await tl.doc();
    await drop(tl, "bars_2s.mp4", 40);
    await tick(tl).focus();
    for (const keys of [
      "Mod+z",
      "Mod+Shift+z",
      "Delete",
      "ArrowRight",
      "Home",
      "End",
      "s",
      "Mod+k",
      "Space",
      "Space",
    ])
      await tl.press(keys);
    await expect(theBox(tl)).toBeVisible();
    await expect(tick(tl), "ticked by one Space, cleared by the next").not.toBeChecked();
    expect(await tl.playheadFrame()).toBe(20);
    await expect(
      tl.page.getByRole("button", { name: "snapping", exact: true, includeHidden: true }),
    ).toHaveAttribute("aria-pressed", "false");

    await tl.press("Escape");
    await landed(tl, 40, TALL);
    await tl.press("Mod+z");
    await tl.savedAs(before, "one Undo takes off the clip, and the track added before it stays");
  });

  test("another project opened while the box is up: the box goes, nothing is changed, and the project asks when it is open again", async ({
    tl,
  }) => {
    await tl.start([], { name: "sweep_qa_timeline other" });
    const other = tl.projectId;
    await tl.newProject(["bars_2s.mp4"], { aspect: "9:16" });
    const before = await tl.doc();
    await drop(tl, "bars_2s.mp4", 10);
    await expect(theBox(tl)).toBeVisible();

    // Back, as the mouse's own button goes: to the project that was open before.
    await tl.page.goBack();
    await expect.poll(() => tl.qa.projectId()).toBe(other);
    await expect(tl.qa.composer).toBeEnabled({ timeout: 30_000 });
    await expect(theBox(tl)).toHaveCount(0);
    expect(await tl.doc(), "the project that asked").toEqual(before);

    await tl.reopen();
    await drop(tl, "bars_2s.mp4", 10);
    await button(tl, "Keep Current").click();
    await landed(tl, 10, TALL);
  });

  test("the whole box is on the screen, in the usual window and in the smallest one", async ({
    tl,
  }) => {
    await tl.page.setViewportSize({ width: 1280, height: 820 });
    await tl.start(["bars_2s.mp4"], { aspect: "9:16" });
    await drop(tl, "bars_2s.mp4", 10);
    for (const size of [
      { width: 1280, height: 820 },
      { width: 900, height: 600 },
    ]) {
      await tl.page.setViewportSize(size);
      for (const part of [
        theBox(tl),
        tick(tl),
        button(tl, "Keep Current"),
        button(tl, "Change to Match"),
      ])
        await expect(part).toBeInViewport({ ratio: 1 });
      await tl.page.screenshot({
        path: test.info().outputPath(`box-${size.width}x${size.height}.png`),
      });
    }
    await button(tl, "Keep Current").click();
    await landed(tl, 10, TALL);
  });
});

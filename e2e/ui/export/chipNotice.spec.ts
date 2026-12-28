// The line about the graphics chip under the Export dialog's closed "Advanced settings" door (art-daddy/backlog#608): a saved Off is said on
// the front with one click back to Auto, an NVIDIA driver too old for the chip is said there too, Off wins, and "(slower)" sits beside the
// row's Off choice exactly where the Off note says what Off costs. Driven as a person drives it (the menu bar's Export button, the door, the
// radios, the line's own button by mouse and by keyboard), judged on the screen and on what the app keeps on this PC (the switch's key, which
// chip an export would be handed).
//
// The PC is a stand-in (lib/chipRig.ts): each test names the chips Windows reports and what the chip's test remembers, so the NVIDIA and Intel
// hints, which the lab PC (an AMD Radeon 780M) can never show, are covered here with stated facts. No ffmpeg runs: the shell refuses the chip
// test's job, which the app takes as "busy". The real chip, the real exports and an export started from chat are the real-app lane
// (e2e/desktop/export/scenarios/17-chip-notice.mjs).
import type { Locator } from "@playwright/test";

import { nextControlKey } from "../../lib/keys";
import { startTimer } from "../../lib/timing";
import { expect, test } from "../agent-and-models/lib/qa";
import {
  AMD,
  EXPIRED_PASS_MS,
  FLAGS_ITEM,
  INTEL_LAPTOP_CPU,
  MEMORY_ITEM,
  NVIDIA_NEW,
  NVIDIA_OLD,
  PREF_ITEM,
  StandInPc,
  chipForExport,
  chipMemory,
  chipRow,
  closeExportDialog,
  door,
  exportDialog,
  failPrefWrites,
  notice,
  openExportDialog,
  radio,
  rowHint,
  rowNote,
  seedBeforeStart,
  setCanvas,
  setDoor,
  slowerMark,
  storedPref,
  turnOnButton,
} from "./lib/chipRig";

// What a person reads, word for word. The line's words are drafts for the owner's review: a change to them is a change to this file.
const OFF_LINE = "Graphics chip is off, so exports use the processor.";
const OFF_LINE_SLOWER = "Graphics chip is off, so exports use the processor and take longer.";
const TURN_ON = "Turn it back on";
const SLOWER = "(slower)";
const OFF_NOTE =
  "Off: the graphics chip is not tested, offered or used on this PC. Everything runs on the processor.";
const OFF_COST = "Without the graphics chip, exports are usually slower.";
const AUTO_USED = "Auto: used on this PC. The file is usually larger.";
const AUTO_NOT_USED =
  "Auto: not used. The graphics chip did not pass ArtDaddy's test on this PC, so exports use the processor.";
const NVIDIA_HINT =
  "Your NVIDIA graphics driver is 560.94. ArtDaddy's graphics-chip path needs 610 or newer. If a newer driver exists for your card, updating it can make exports faster. If not, ArtDaddy keeps using the processor.";
const INTEL_HINT =
  "Your processor has Intel graphics, but ArtDaddy can only see AMD graphics. The Intel graphics may be switched off in your PC's BIOS. If it is switched on, ArtDaddy can test it and use it to make exports faster when it passes.";

const OFF_LINE_SHOWN = `${OFF_LINE} ${TURN_ON}`;
const OFF_LINE_SLOWER_SHOWN = `${OFF_LINE_SLOWER} ${TURN_ON}`;

/** A pass the chip's test made a minute ago at 1080p, the class of the new project's 1080 x 1920 canvas: the chip would be used. */
const PASSED = chipMemory([{ adapter: AMD, sizeClass: "hd", result: "passed" }]);

const wait = (what: string): string => `export dialog: ${what} [${test.info().project.name}]`;

/** The dialog as the person sees it, for the owner's review of the words. */
async function shot(target: Locator, name: string): Promise<void> {
  await target.screenshot({
    path: test.info().outputPath(`qa608-${name}-${test.info().project.name}.png`),
  });
}

test.describe("the graphics-chip line under the closed Advanced settings door (#608)", () => {
  test("Off where the chip would be used: the 'take longer' line, (slower) beside Off, gone while the door is open, kept after a restart", async ({
    qa,
    page,
  }) => {
    test.setTimeout(180_000);
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, { [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_costly");

    let dialog = await openExportDialog(page);
    // Auto, once the row has answered: no line, and "(slower)" already beside Off (the chip passed and would be used), never beside Auto.
    await setDoor(dialog, true);
    await expect(radio(dialog, "Auto")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(AUTO_USED);
    await expect(slowerMark(dialog)).toHaveText(SLOWER);
    await expect(radio(dialog, "Off")).toHaveAccessibleDescription(SLOWER);
    await expect(radio(dialog, "Auto")).toHaveAccessibleDescription("");
    await shot(dialog, "row-auto-slower");
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveCount(0);

    // Off, chosen in the row: saved, the row says what Off costs, and the line waits for the door to close.
    await setDoor(dialog, true);
    await radio(dialog, "Off").click();
    await expect(radio(dialog, "Off")).toBeChecked();
    await expect.poll(() => storedPref(page)).toBe("off");
    await expect(rowNote(dialog)).toHaveText(`${OFF_NOTE} ${OFF_COST}`);
    await expect(slowerMark(dialog)).toHaveText(SLOWER);
    await expect(radio(dialog, "Off")).toHaveAccessibleDescription(SLOWER);
    await expect(notice(dialog)).toHaveCount(0);
    await shot(dialog, "row-off-slower");

    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    await expect(turnOnButton(dialog)).toBeVisible();
    await shot(dialog, "off-line-slower");

    // Open again: the line goes (the row says it); closed: it is back.
    await setDoor(dialog, true);
    await expect(notice(dialog)).toHaveCount(0);
    await expect(radio(dialog, "Off")).toBeChecked();
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    await closeExportDialog(page);

    // Quit and start again: the saved Off is on the front of the next opening.
    await qa.reopen("sweep_qa608_costly");
    const opened = startTimer(wait("the saved Off line on screen after Export is clicked"));
    dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    opened.stop();
    expect(await storedPref(page)).toBe("off");
    expect(pc.chipTests()).toHaveLength(0);
  });

  test("Off where nothing says the chip would be used (its pass is too old to believe): the plain line; Turn it back on by mouse saves Auto, tests the chip, focuses the door", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, {
      [PREF_ITEM]: "off",
      [MEMORY_ITEM]: chipMemory([
        { adapter: AMD, sizeClass: "hd", result: "passed", ageMs: EXPIRED_PASS_MS },
      ]),
    });
    await qa.openProject("sweep_qa608_plain");

    const dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
    await shot(dialog, "off-line-plain");
    await setDoor(dialog, true);
    await expect(radio(dialog, "Off")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(OFF_NOTE);
    await expect(slowerMark(dialog)).toHaveCount(0);
    await expect(radio(dialog, "Off")).toHaveAccessibleDescription("");
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
    // Off is never tested.
    expect(pc.chipTests()).toHaveLength(0);

    const gone = startTimer(wait("Turn it back on clicked to the line gone"));
    await turnOnButton(dialog).click();
    await expect(notice(dialog)).toHaveCount(0);
    gone.stop();
    await expect(door(dialog)).toBeFocused();
    expect(await storedPref(page)).toBeNull();
    // Auto again, with no pass to believe: the row asks for the chip's test (its first step is the chip's own encode).
    await expect.poll(() => pc.chipTests().some((job) => job.args.includes("h264_amf"))).toBe(true);
    await setDoor(dialog, true);
    await expect(radio(dialog, "Auto")).toBeChecked();
    await expect(radio(dialog, "Off")).not.toBeChecked();
  });

  test("Turn it back on by keyboard: Tab from the door reaches it, Enter saves Auto and leaves focus on the door, which Enter then opens on Auto", async ({
    qa,
    page,
    browserName,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, { [PREF_ITEM]: "off", [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_keys");

    const dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    await door(dialog).focus();
    // The closed region is out of the tab order: the next stop is the line's button (in WebKit on macOS by Option+Tab,
    // the key a Mac user presses to reach a button: e2e/lib/keys.ts).
    await page.keyboard.press(nextControlKey(browserName));
    await expect(turnOnButton(dialog)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(notice(dialog)).toHaveCount(0);
    await expect(door(dialog)).toBeFocused();
    expect(await storedPref(page)).toBeNull();

    await page.keyboard.press("Enter");
    await expect(door(dialog)).toHaveAttribute("aria-expanded", "true");
    await expect(radio(dialog, "Auto")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(AUTO_USED);
    // The pass is remembered, so Auto uses the chip without testing it again.
    expect(pc.chipTests()).toHaveLength(0);
    expect(await chipForExport(page)).toBe("amd");
  });

  test("Auto with an NVIDIA driver under 610 (stated facts: 560.94, refused by the encoder): the driver hint word for word, no button; at 610.12 no line", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [NVIDIA_OLD];
    await seedBeforeStart(page, {
      [MEMORY_ITEM]: chipMemory([
        { adapter: NVIDIA_OLD, sizeClass: "hd", result: "driver_too_old" },
      ]),
    });
    await qa.openProject("sweep_qa608_nvidia");

    let dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(NVIDIA_HINT);
    await expect(notice(dialog)).toHaveCount(1);
    await expect(notice(dialog).getByRole("button")).toHaveCount(0);
    await shot(dialog, "nvidia-driver-hint-stated-facts");
    await setDoor(dialog, true);
    await expect(notice(dialog)).toHaveCount(0);
    await expect(radio(dialog, "Auto")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(AUTO_NOT_USED);
    await expect(rowHint(dialog)).toHaveText(NVIDIA_HINT);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(NVIDIA_HINT);
    expect(await storedPref(page)).toBeNull();
    await closeExportDialog(page);

    // The same card on driver 610.12, whose encode failed: not the driver, so no hint and no line.
    pc.adapters = [NVIDIA_NEW];
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      MEMORY_ITEM,
      chipMemory([{ adapter: NVIDIA_NEW, sizeClass: "hd", result: "encode_failed" }]),
    ] as const);
    dialog = await openExportDialog(page);
    await setDoor(dialog, true);
    await expect(rowNote(dialog)).toHaveText(AUTO_NOT_USED);
    await expect(rowHint(dialog)).toHaveCount(0);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveCount(0);
  });

  test("Off wins over the driver hint: one line, the Off line; Turn it back on by Space brings the driver hint in its place", async ({
    qa,
    page,
    browserName,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [NVIDIA_OLD];
    await seedBeforeStart(page, {
      [PREF_ITEM]: "off",
      [MEMORY_ITEM]: chipMemory([
        { adapter: NVIDIA_OLD, sizeClass: "hd", result: "driver_too_old" },
      ]),
    });
    await qa.openProject("sweep_qa608_offwins");

    const dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
    await expect(notice(dialog)).toHaveCount(1);
    await door(dialog).focus();
    await page.keyboard.press(nextControlKey(browserName));
    await expect(turnOnButton(dialog)).toBeFocused();
    await page.keyboard.press("Space");
    await expect(notice(dialog)).toHaveText(NVIDIA_HINT);
    await expect(notice(dialog)).toHaveCount(1);
    await expect(notice(dialog).getByRole("button")).toHaveCount(0);
    await expect(door(dialog)).toBeFocused();
    expect(await storedPref(page)).toBeNull();
  });

  // Every state in which Off costs nothing the PC knows of gets the plain words, and the row's Off note says nothing of speed: the line and the
  // row cannot disagree.
  const plain: Array<{ name: string; seed: Record<string, string> }> = [
    { name: "never tested", seed: {} },
    {
      name: "the chip did not pass",
      seed: {
        [MEMORY_ITEM]: chipMemory([{ adapter: AMD, sizeClass: "hd", result: "encode_failed" }]),
      },
    },
    {
      name: "the chip passed but stopped an export and is set aside",
      seed: {
        [MEMORY_ITEM]: chipMemory(
          [{ adapter: AMD, sizeClass: "hd", result: "passed" }],
          [{ adapter: AMD, forMs: 12 * 3_600_000 }],
        ),
      },
    },
    {
      name: "the chip passed but the server switched AMD chips off",
      seed: { [MEMORY_ITEM]: PASSED, [FLAGS_ITEM]: JSON.stringify({ chip_amd: false }) },
    },
  ];
  for (const [i, c] of plain.entries()) {
    test(`Off where it costs nothing known (${c.name}): the plain line, the plain Off note, no (slower)`, async ({
      qa,
      page,
    }) => {
      const pc = new StandInPc(qa.shell);
      pc.adapters = [AMD];
      await seedBeforeStart(page, { [PREF_ITEM]: "off", ...c.seed });
      await qa.openProject(`sweep_qa608_plain_${i}`);

      const dialog = await openExportDialog(page);
      await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
      await setDoor(dialog, true);
      await expect(radio(dialog, "Off")).toBeChecked();
      await expect(rowNote(dialog)).toHaveText(OFF_NOTE);
      await expect(slowerMark(dialog)).toHaveCount(0);
      await expect(radio(dialog, "Off")).toHaveAccessibleDescription("");
      expect(pc.chipTests()).toHaveLength(0);
    });
  }

  test("an 8K canvas, which the chip does not serve: the plain line; 1080p chosen: the 'take longer' line and (slower); back to the project's size: plain", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, { [PREF_ITEM]: "off", [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_8k");
    await setCanvas(page, 7680, 4320);

    // In the window with the Quality | Fast choice, Resolution sits behind the door (the owner's pick for art-daddy/backlog#609), so the size is
    // chosen with the door open and the line is read with it closed.
    const dialog = await openExportDialog(page);
    const size = dialog.getByRole("combobox", { name: "resolution", exact: true });
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
    await setDoor(dialog, true);
    // Above 1080p the window opens on Fast (the owner's rule, same card; this empty project has no estimate, so the size decides): 8K is made as 4K.
    await expect(size).toHaveValue("2160p");
    await expect(rowNote(dialog)).toHaveText(OFF_NOTE);
    await expect(slowerMark(dialog)).toHaveCount(0);

    await size.selectOption("1080p");
    await expect(rowNote(dialog)).toHaveText(`${OFF_NOTE} ${OFF_COST}`);
    await expect(slowerMark(dialog)).toHaveText(SLOWER);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);

    await setDoor(dialog, true);
    await size.selectOption("source");
    await expect(rowNote(dialog)).toHaveText(OFF_NOTE);
    await expect(slowerMark(dialog)).toHaveCount(0);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
  });

  test("a failed write of the switch: Off still holds for this run (line, no chip for the export), and after a restart the switch is Auto again", async ({
    qa,
    page,
  }) => {
    test.setTimeout(180_000);
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await failPrefWrites(page);
    await seedBeforeStart(page, { [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_nowrite");
    expect(await chipForExport(page)).toBe("amd");

    let dialog = await openExportDialog(page);
    await setDoor(dialog, true);
    await expect(rowNote(dialog)).toHaveText(AUTO_USED);
    await radio(dialog, "Off").click();
    await expect(radio(dialog, "Off")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(`${OFF_NOTE} ${OFF_COST}`);
    expect(await storedPref(page)).toBeNull();
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    // The export would use the processor.
    expect(await chipForExport(page)).toBeNull();

    // Closed and opened again in the same run: still Off.
    await closeExportDialog(page);
    dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
    await closeExportDialog(page);

    // A restart: nothing was saved, so the switch is Auto and the chip is used again.
    await qa.reopen("sweep_qa608_nowrite");
    dialog = await openExportDialog(page);
    await setDoor(dialog, true);
    await expect(radio(dialog, "Auto")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(AUTO_USED);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveCount(0);
    expect(await chipForExport(page)).toBe("amd");
  });
});

test.describe("where the line never shows, each beside the same steps that do show it (#608)", () => {
  test("no project: no way into the Export dialog; a new project then shows the saved Off", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, { [PREF_ITEM]: "off" });
    await qa.open();
    await expect(page.getByRole("button", { name: "Export video", exact: true })).toHaveCount(0);
    const file = page.getByRole("button", { name: "File", exact: true });
    await file.click();
    await expect(
      page.getByRole("button", { name: "Export Video (.mp4)…", exact: true }),
    ).toBeDisabled();
    await file.click();
    await expect(exportDialog(page)).toHaveCount(0);
    await expect(page.getByTestId("chip-notice")).toHaveCount(0);

    await qa.newProject("sweep_qa608_noproject");
    const dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
  });

  test("no chip found (Off saved): no line and no row; the same PC with a chip: the line", async ({
    qa,
    page,
  }) => {
    // The shell's own answer: the PC could not be asked, so no chip.
    const pc = new StandInPc(qa.shell);
    await seedBeforeStart(page, { [PREF_ITEM]: "off", [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_nochip");

    const before = pc.resourcesAsked;
    let dialog = await openExportDialog(page);
    // The row's first look asks twice (what is remembered, then again after any test) and has answered by then.
    await expect.poll(() => pc.resourcesAsked - before).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(300);
    await expect(notice(dialog)).toHaveCount(0);
    await setDoor(dialog, true);
    await expect(chipRow(dialog)).toHaveCount(0);
    await closeExportDialog(page);

    pc.adapters = [AMD];
    dialog = await openExportDialog(page);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
  });

  test("before the row has answered (the PC's answer held): no line; once it answers: the line", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, { [PREF_ITEM]: "off" });
    await qa.openProject("sweep_qa608_unanswered");

    // The app waits two seconds for the PC's answer and then takes it as "no chip": the hold stays well inside that.
    pc.hold();
    const before = pc.resourcesAsked;
    const dialog = await openExportDialog(page);
    await expect.poll(() => pc.resourcesAsked).toBeGreaterThan(before);
    await expect(notice(dialog)).toHaveCount(0);
    await page.waitForTimeout(400);
    await expect(notice(dialog)).toHaveCount(0);
    pc.release();
    await expect(notice(dialog)).toHaveText(OFF_LINE_SHOWN);
  });

  test("the Intel hint (stated facts: an i7-8550U beside an AMD chip that passed) stays in the row: no line; Off chosen: the line", async ({
    qa,
    page,
  }) => {
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    pc.processor = INTEL_LAPTOP_CPU;
    await seedBeforeStart(page, { [MEMORY_ITEM]: PASSED });
    await qa.openProject("sweep_qa608_intel");

    const dialog = await openExportDialog(page);
    await setDoor(dialog, true);
    await expect(rowNote(dialog)).toHaveText(AUTO_USED);
    await expect(rowHint(dialog)).toHaveText(INTEL_HINT);
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveCount(0);

    await setDoor(dialog, true);
    await radio(dialog, "Off").click();
    await setDoor(dialog, false);
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
  });

  test("the old layout (quick_route off) draws the row on its front with Off and no line; the new view then shows the line", async ({
    qa,
    page,
  }) => {
    test.setTimeout(180_000);
    const pc = new StandInPc(qa.shell);
    pc.adapters = [AMD];
    await seedBeforeStart(page, {
      [PREF_ITEM]: "off",
      [MEMORY_ITEM]: PASSED,
      [FLAGS_ITEM]: JSON.stringify({ quick_route: false }),
    });
    await qa.openProject("sweep_qa608_oldview");

    let dialog = await openExportDialog(page);
    await expect(chipRow(dialog)).toBeVisible();
    await expect(radio(dialog, "Off")).toBeChecked();
    await expect(rowNote(dialog)).toHaveText(`${OFF_NOTE} ${OFF_COST}`);
    await expect(door(dialog)).toHaveCount(0);
    await expect(notice(dialog)).toHaveCount(0);
    await closeExportDialog(page);

    await page.evaluate((key) => localStorage.removeItem(key), FLAGS_ITEM);
    await qa.reopen("sweep_qa608_oldview");
    dialog = await openExportDialog(page);
    await expect(door(dialog)).toBeVisible();
    await expect(notice(dialog)).toHaveText(OFF_LINE_SLOWER_SHOWN);
  });
});

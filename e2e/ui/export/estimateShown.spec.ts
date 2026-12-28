// The time a person is told an export takes (art-daddy/backlog#366): on the running export's card, in the assistant's answers, in the
// long-export question and in the Export dialog, for what this PC's earlier exports say. The history is what the app saves
// (artdaddy-export-calibration-v4), written before the app starts; an export job is held running or run on the stand-in's ffmpeg.
import type { Locator } from "@playwright/test";

import { plainText } from "../agent-and-models/fixtures/replies/plainText";
import { expect, test, type AgentRig } from "../agent-and-models/lib/qa";
import { callTools, type Round } from "../agent-and-models/lib/reply";
import { TimelineRig } from "../timeline-editing/lib/timeline";
import {
  AMD,
  chipMemory,
  FLAGS_ITEM,
  MEMORY_ITEM,
  openExportDialog,
  seedBeforeStart,
  setCanvas,
  StandInPc,
} from "./lib/chipRig";
import { ExportJobsStandIn } from "./lib/exportJobsStandIn";

const HISTORY = "artdaddy-export-calibration-v4";
/** The dialog before the quick view, the one that writes the time out. */
const CLASSIC = { [FLAGS_ITEM]: JSON.stringify({ quick_route: false }) };
const SURE = /from earlier exports on this PC\.$/;

/** A finished export as the app saves it, the shape a real 1080 x 1920, 30 fps picture export recorded. */
function sample(
  elapsedSeconds: number,
  durationSeconds = 600,
  size = { width: 1080, height: 1920 },
) {
  return {
    workload: {
      ...size,
      fps: 30,
      durationSeconds,
      visualClips: 1,
      captionClips: 0,
      audioClips: 0,
      peakVisualLayers: 1,
      peakMediaLayers: 1,
    },
    output: { ...size, fps: 30 },
    quality: "medium",
    engine: "file-sequence-v1",
    encoder: "x264-crf",
    revision: 2,
    timing: "watched",
    elapsedSeconds,
    finalBytes: 31_457_280,
    memoryBytes: null,
    temporaryBytes: null,
  };
}

/** Start the app on this history with a picture of `seconds` on the timeline; the export jobs are the stand-in's. `pc` puts
 *  further stand-ins on the shell, on top of that one, before the app starts. */
async function start(
  qa: AgentRig,
  history: object[],
  seconds: number,
  items: Record<string, string> = {},
  pc: (qa: AgentRig) => void = () => {},
): Promise<{ jobs: ExportJobsStandIn; rig: TimelineRig }> {
  const jobs = ExportJobsStandIn.install(qa);
  pc(qa);
  await seedBeforeStart(qa.page, { [HISTORY]: JSON.stringify(history), ...items });
  const rig = new TimelineRig(qa);
  await rig.start(["card.png"]);
  if (seconds > 0) await rig.seed([{ media: "card.png", track: "V1", at: 0, len: seconds * 30 }]);
  return { jobs, rig };
}

/** The menu bar's Export, then the dialog's Export button. */
async function exportFromMenu(qa: AgentRig): Promise<Locator> {
  const dialog = await openExportDialog(qa.page);
  await dialog.getByRole("button", { name: "Export", exact: true }).click();
  return dialog;
}

const card = (qa: AgentRig) => qa.page.getByRole("region", { name: "exports" });
const cardTime = (qa: AgentRig) => card(qa).getByTestId("export-card-expected");

/** Ask the assistant to export and then to list the exports; what each of its two calls answered. */
async function exportByAssistant(qa: AgentRig) {
  const results: Round["toolResults"] = [];
  qa.server.script(
    callTools([{ name: "export", arguments: {} }]),
    (round: Round) => {
      results.push(...round.toolResults);
      return callTools([{ name: "manage_exports", arguments: { action: "list" } }]);
    },
    (round: Round) => {
      results.push(...round.toolResults);
      return plainText("The export is running.");
    },
  );
  await qa.send("Export the video");
  await expect(qa.reply("The export is running.")).toBeVisible({ timeout: 30_000 });
  const answer = (name: string) => results.find((r) => r.name === name)!.result;
  const listed = (answer("manage_exports").exports as Array<Record<string, unknown>>)[0];
  return { started: answer("export"), listed };
}

test("card: a running menu export says the middle of this PC's four times, not its one slow run", async ({
  qa,
}) => {
  await start(qa, [sample(150), sample(160), sample(170), sample(1100)], 600);
  await exportFromMenu(qa);
  await expect(cardTime(qa)).toHaveText(/^Expected: about 3 min, a file of about [\d.]+ [MG]B, /);
  await expect(cardTime(qa)).toHaveText(SURE);
});

test("assistant: its export answer and export list say the middle of this PC's four times", async ({
  qa,
}) => {
  await start(qa, [sample(150), sample(160), sample(170), sample(1100)], 600);
  const { started, listed } = await exportByAssistant(qa);
  expect(started.note).toContain("Expected: about 3 min, a file of");
  expect(started.note).toContain("from earlier exports on this PC.");
  expect(listed.expected_s).toBe(170);
});

test("one earlier export is not said as sure: the card and the assistant give no time", async ({
  qa,
}) => {
  await start(qa, [sample(170)], 600);
  const { started, listed } = await exportByAssistant(qa);
  expect(listed.state).toBe("running");
  await expect(card(qa)).toContainText("sweep_qa_timeline.mp4");
  await expect(cardTime(qa)).toHaveCount(0);
  expect(String(started.note ?? "")).not.toContain("Expected");
  expect(listed.expected_s).toBeUndefined();
});

for (const [name, history, seconds, words] of [
  [
    "three earlier exports of its kind",
    [sample(1450, 900), sample(1500, 900), sample(1550, 900)],
    900,
    /about 2[56] min \(from earlier exports on this PC\)/,
  ],
  [
    "one earlier export of its kind",
    [sample(1500, 900)],
    900,
    /about 25 min \(a rough guess from earlier exports on this PC: too few like it to be sure\)/,
  ],
  [
    "no earlier export, an hour-long timeline",
    [],
    3600,
    /about .+ \(a rough guess from the size of the video: nothing like it has been exported on this PC yet\)/,
  ],
] as const)
  test(`long-export question: ${name}`, async ({ qa }) => {
    const { jobs } = await start(qa, [...history], seconds);
    let asked: Round["toolResults"] = [];
    let told: Round["toolResults"] = [];
    // From 5 minutes on, a plain call starts nothing and asks Quality or Fast (the owner's rule, art-daddy/backlog#609); the long-export
    // question comes when the assistant calls again with the pick.
    qa.server.script(
      callTools([{ name: "export", arguments: {} }]),
      (round: Round) => {
        asked = round.toolResults;
        return callTools([{ name: "export", arguments: { mode: "quality" } }]);
      },
      (round: Round) => {
        told = round.toolResults;
        return plainText("Not exporting it then.");
      },
    );
    await qa.send("Export the video");
    const question = qa.page.getByRole("dialog", { name: "This export will take a long time" });
    await expect(question).toContainText("Estimated time", { timeout: 30_000 });
    await expect(question).toContainText(words);
    await question.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(qa.reply("Not exporting it then.")).toBeVisible();
    expect(asked[0]?.result.status).toBe("choose");
    expect(told[0]?.result.ok).toBe(false);
    expect(jobs.jobs.size, "nothing was exported").toBe(0);
  });

const estimate = (dialog: Locator) => dialog.getByLabel("export estimate");

for (const [name, history, line] of [
  [
    "no history: a rough guess from nothing",
    [],
    /^Expected: about 10 min\. A rough guess: nothing like this has been exported on this PC yet\.$/,
  ],
  [
    "one export like it: a rough guess that says so",
    [sample(170)],
    /^Expected: about 3 min\. A rough guess: only one or two exports like this have run on this PC\.$/,
  ],
  [
    // So slow that the export is planned with the faster setting, which this export never ran: its time is read from the
    // other one and held at three times what that setting's size alone says (about 5 min for this export).
    "one very slow export like it: planned faster, held at three times that guess",
    [sample(6000)],
    /^Expected: about 1[56] min\. A rough guess from this PC's other exports\.$/,
  ],
  [
    "three exports like it: said as from earlier exports",
    [sample(150), sample(160), sample(170)],
    /^Expected: about 3 min, a file of about [\d.]+ [MG]B, from earlier exports on this PC\.$/,
  ],
  [
    "only another kind of export: a rough guess from this PC's other exports",
    [sample(30, 60, { width: 720, height: 1280 })],
    /^Expected: about \d+ min\. A rough guess from this PC's other exports\.$/,
  ],
] as const)
  test(`export dialog, ${name}`, async ({ qa }) => {
    await start(qa, [...history], 600, CLASSIC);
    const dialog = await openExportDialog(qa.page);
    await expect(estimate(dialog)).toHaveText(line);
  });

/** The dialog that offers the Mode row: neither the quick view nor the chip row, and a chip this PC's test passed. */
const MODE_ROW = {
  [FLAGS_ITEM]: JSON.stringify({ quick_route: false, quick_export: false }),
  [MEMORY_ITEM]: chipMemory([{ adapter: AMD, sizeClass: "hd", result: "passed" }]),
};
const withChip = (qa: AgentRig) => {
  new StandInPc(qa.shell).adapters = [AMD];
};

for (const [name, history, full] of [
  ["no history", [], /^Full quality would take about 10 min \(a rough guess\)\.$/],
  [
    "three exports like it",
    [sample(150), sample(160), sample(170)],
    /^Full quality would take about 3 min\.$/,
  ],
] as const)
  test(`export dialog Mode row, ${name}: only a rough guess is marked as one`, async ({ qa }) => {
    await start(qa, [...history], 600, MODE_ROW, withChip);
    const dialog = await openExportDialog(qa.page);
    const mode = dialog.getByRole("radiogroup", { name: "export mode" });
    await expect(mode.getByRole("radio", { name: "Fast" })).toBeChecked();
    await expect(dialog.getByText(/would take/)).toHaveText(full);
    await mode.getByRole("radio", { name: "Full quality" }).check();
    await expect(dialog.getByText(/would take/)).toHaveText(
      /^Fast would take .+ \(a rough guess\)\.$/,
    );
  });

test("export dialog, empty timeline: no time at all", async ({ qa }) => {
  await start(qa, [sample(150), sample(160), sample(170)], 0, CLASSIC);
  const dialog = await openExportDialog(qa.page);
  await expect(dialog.getByRole("combobox", { name: "quality" })).toBeVisible();
  await expect(estimate(dialog)).toHaveCount(0);
  await expect(dialog).not.toContainText("Expected");
});

test("a 29.97 fps project finds its own earlier export", async ({ qa }) => {
  test.setTimeout(180_000);
  const { jobs, rig } = await start(qa, [], 0, CLASSIC);
  jobs.mode = "run";
  await setCanvas(qa.page, 1080, 1920, 29.97);
  await rig.seed([{ media: "card.png", track: "V1", at: 0, len: 60 }]);
  const exporting = await exportFromMenu(qa);
  await expect(exporting.getByTestId("export-status")).toHaveText("Done", { timeout: 90_000 });
  await exporting.getByRole("button", { name: "Close", exact: true }).click();
  // The app saves it after the dialog says Done.
  await expect
    .poll(
      () => qa.page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "[]").length, HISTORY),
      { message: "the finished export is remembered" },
    )
    .toBe(1);
  const dialog = await openExportDialog(qa.page);
  await expect(estimate(dialog)).toContainText(
    "A rough guess: only one or two exports like this have run on this PC.",
  );
});

test("an odd-sized project finds its exports by the picture the render makes of it", async ({
  qa,
}) => {
  // What an export of this 2561 x 1439 project records, as the app's planner plans it: drawn at 2562 x 1440, over the
  // one-pass size, so streamed, its x264 on four threads.
  const saved = {
    ...sample(170, 2, { width: 2561, height: 1439 }),
    output: { width: 2562, height: 1440, fps: 30 },
    engine: "partition-pipes-v1",
    encoder: "x264-crf-threads4",
  };
  const { rig } = await start(qa, [saved, saved, saved], 0, CLASSIC);
  await setCanvas(qa.page, 2561, 1439, 30);
  await rig.seed([{ media: "card.png", track: "V1", at: 0, len: 60 }]);
  const dialog = await openExportDialog(qa.page);
  await expect(estimate(dialog)).toHaveText(
    /^Expected: about 3 min, a file of about [\d.]+ [MG]B, from earlier exports on this PC\.$/,
  );
});

/** What the app built at tag v0.32.1 saved on a real PC for two exports of a 3 s 1280 x 720 video with sound, as it wrote it. */
const SAVED_BY_0_32_1 = [
  [2.912, 24477696],
  [2.612, 24420352],
].map(([elapsedSeconds, memoryBytes]) => ({
  workload: {
    width: 1280,
    height: 720,
    fps: 30,
    durationSeconds: 3,
    visualClips: 1,
    captionClips: 0,
    audioClips: 1,
    peakVisualLayers: 1,
    peakMediaLayers: 1,
  },
  output: { width: 1280, height: 720, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1",
  encoder: "x264-crf",
  revision: 2,
  timing: "watched",
  elapsedSeconds,
  finalBytes: 1407149,
  memoryBytes,
  temporaryBytes: null,
}));

for (const [name, history, line] of [
  [
    "its two exports: a rough guess",
    SAVED_BY_0_32_1,
    /^Expected: under a minute\. A rough guess: only one or two exports like this have run on this PC\.$/,
  ],
  [
    "a third like them: said as from earlier exports",
    [...SAVED_BY_0_32_1, SAVED_BY_0_32_1[0]],
    /^Expected: under a minute, a file of about 1 MB, from earlier exports on this PC\.$/,
  ],
] as const)
  test(`history saved by 0.32.1, ${name}`, async ({ qa }) => {
    const { rig } = await start(qa, [...history], 0, CLASSIC);
    await setCanvas(qa.page, 1280, 720, 30);
    await rig.seed([{ media: "card.png", track: "V1", at: 0, len: 90 }]);
    const dialog = await openExportDialog(qa.page);
    await expect(estimate(dialog)).toHaveText(line);
  });

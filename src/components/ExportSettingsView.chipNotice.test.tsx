// #608: the line on the Export dialog's front, under the closed "Advanced settings" door, that says a saved Off with one click back to Auto, or that this PC's NVIDIA driver is too old for the
// graphics-chip path. Through the real Graphics chip row behind the door and the real chip test on a scripted PC; the dialog's own look at the encoder is a stand-in, and the encoder the export
// itself would choose is asked of the real choice. This file holds:
//  - Off saved: the line is on the front with the door closed (the region still hidden). It says that exports use the processor, and that they take longer exactly where the row's Off note says
//    what Off costs (the chip passed its test on this PC); elsewhere it says nothing of speed. Nothing is tested to say it, and the server's switches do not take it away;
//  - an NVIDIA chip that did not pass on a driver below 610, on Auto: the line is the row's driver hint word for word, with nothing to click. Off saved on that PC: one line, the Off one;
//  - no line: Auto with a chip that passed, a chip still being tested, an NVIDIA chip that failed on a newer driver, Off saved on a PC with no chip or with no project;
//  - one click on "Turn it back on": Auto is saved (the key is gone) and a view mounted again opens on it, the chip is tested on this PC (never while it was Off), the dialog asks its look again,
//    Export sends what asks for the chip path, the export's own choice is the chip, and focus is on the door. A chip that then fails its test is still not used;
//  - the line is not drawn while the door is open (the row says the same there) and is back when it closes; switching Off behind the door and closing it draws it;
//  - the Off choice says "(slower)" exactly where the row's Off note says what Off costs: still named "Off", described by the mark; never beside Auto.
// Mutants this file must kill: the line only with the door open, or with it open too; a line on Auto with no hint; two lines (Off and the driver); the click not saving Auto, or saving it without the
// chip being tested; "take longer" where the chip never passed; the mark inside the choice's name, beside Auto, or where Off costs nothing.
import { act, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import {
  processorName,
  resolveExportResources,
  runCapabilityProbe,
  type GraphicsAdapter,
} from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { amd, harness, nvidia, type Behaviour } from "../test/chipHarness";
import { __resetChipTests, markChipSuspect } from "../timeline/chipTest";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import type { RenderWorkload } from "../timeline/renderPlan";
import type { ExportSettings } from "./ExportDialog";
import ExportSettingsView from "./ExportSettingsView";

vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  runCapabilityProbe: vi.fn(),
  resolveExportResources: vi.fn(),
  processorName: vi.fn(),
}));
vi.mock("../tools/dataRoot", () => ({ appCacheRoot: async () => "C:/cache" }));
vi.mock("../tools/tauri", () => ({
  TauriFs: class {
    async mkdir(): Promise<void> {}
    async remove(): Promise<void> {}
  },
}));

// The row's first look runs the real chip test, whose modules load on first use: a wait ends as soon as the page says what it should; this bounds only one that never does.
configure({ asyncUtilTimeout: 10_000 });

const FLAGS: readonly ExportFlagName[] = [
  "chip_amd",
  "chip_nvidia",
  "chip_intel",
  "chip_default",
  "quick_export",
];
/** The per-PC switch's key, written out: a rename would orphan every person's stored Off. */
const CHIP_PREF = "artdaddy.chipPref.v1";

/** The line's words, written out here (drafts the owner approves at review), not read from chipNotice.ts. */
const LINE = {
  off: "Graphics chip is off, so exports use the processor.",
  offTakesLonger: "Graphics chip is off, so exports use the processor and take longer.",
  turnOn: "Turn it back on",
  /** The row's own hint for an NVIDIA driver 560.94, word for word (ChipRow.test.tsx has the same words). */
  driver:
    "Your NVIDIA graphics driver is 560.94. ArtDaddy's graphics-chip path needs 610 or newer. If a newer driver exists for your card, updating it can make exports faster. If not, ArtDaddy keeps using the processor.",
} as const;
/** The mark beside Off. */
const SLOWER = "(slower)";
/** The chip row's note in the states used here (ExportSettingsView.chip.test.tsx has them all). */
const NOTES = {
  checking: "Checking this PC's graphics chip\u2026",
  passed: "Auto: used on this PC. The file is usually larger.",
  notPassed:
    "Auto: not used. The graphics chip did not pass ArtDaddy's test on this PC, so exports use the processor.",
  setAside:
    "The graphics chip stopped an export on this PC, so it is set aside for a day. Try it again now",
  off: "Off: the graphics chip is not tested, offered or used on this PC. Everything runs on the processor.",
  offSlower:
    "Off: the graphics chip is not tested, offered or used on this PC. Everything runs on the processor. Without the graphics chip, exports are usually slower.",
} as const;

const OLD_DRIVER = "32.0.15.6094"; // NVIDIA 560.94, below the chip path's 610
const NEW_DRIVER = "32.0.16.1012"; // NVIDIA 610.12
const nvidiaWith = (driver: string): GraphicsAdapter => ({ ...nvidia, driver });

type Resources = Awaited<ReturnType<typeof resolveExportResources>>;
const resourcesWith = (adapters: GraphicsAdapter[]): Resources => ({
  total_memory_bytes: null,
  available_memory_bytes: null,
  scratch_free_bytes: null,
  destination_free_bytes: null,
  budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
  adapters,
});

/** A PC with these chips. `behaviour`: how the scripted ffmpeg behaves (a chip that fails its test, ...); `probeGate`: the chip's test waits until it opens. */
function pcWith(
  adapters: GraphicsAdapter[],
  options: { behaviour?: Behaviour; probeGate?: Promise<void> } = {},
): void {
  const scripted = harness(adapters, options.behaviour ?? {});
  vi.mocked(runCapabilityProbe).mockReset();
  vi.mocked(runCapabilityProbe).mockImplementation(async (args, probeOptions) => {
    if (options.probeGate) await options.probeGate;
    return scripted.deps.probe(args, probeOptions);
  });
  vi.mocked(resolveExportResources).mockReset();
  vi.mocked(resolveExportResources).mockResolvedValue(resourcesWith(adapters));
  vi.mocked(processorName).mockReset();
  vi.mocked(processorName).mockResolvedValue(null);
}

/** The dialog's look at the encoder, a stand-in: the processor, and no Mode row. */
const LOOK: ExportEncoderDecision = {
  mode: "quality",
  reason: "none",
  showRow: false,
  defaultMode: "quality",
  fullSeconds: 40,
  fastSeconds: null,
  fullGuessed: true,
  tests: [],
  facts: { encoder: "x264", reason: "none", tests: [] },
};

const PROJECT: RenderWorkload = {
  width: 1080,
  height: 1920,
  fps: 30,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
};
/** What an untouched Export sends once the dialog's look has answered: `mode` null, which the export reads as "auto" (render.ts), the request on which the chip is chosen. */
const SENT: ExportSettings = { resolution: "source", quality: "medium", fps: null, mode: null };

const noop = (): void => undefined;
const settleAll = () =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));
const line = () => screen.getByTestId("chip-notice");
const expectNoLine = () => expect(screen.queryByTestId("chip-notice")).toBeNull();
const note = () => screen.getByTestId("chip-row-note");
const door = () => screen.getByRole("button", { name: "Advanced settings" });
const region = () => screen.getByTestId("export-advanced");
const turnOnButton = () => screen.getByRole("button", { name: LINE.turnOn });
const exportButton = () => screen.getByRole("button", { name: "Export" });
/** The chip's own test commands (as opposed to the PC's other probes). */
const chipCalls = () =>
  vi
    .mocked(runCapabilityProbe)
    .mock.calls.filter(([, options]) => options.kind.startsWith("chip-test"));
const lastSent = (onStart: { mock: { calls: unknown[][] } }): ExportSettings => {
  const calls = onStart.mock.calls;
  return calls[calls.length - 1][0] as ExportSettings;
};

/** The encoder the export itself chooses on this PC now, asked of the real choice as an export started from this view asks it ("auto"). With `allowRun` false it may not test the chip
 *  itself, so it can only use what this PC's test has already said. */
async function exportEncoder(allowRun: boolean): Promise<ExportEncoderDecision> {
  const real = await vi.importActual<typeof import("../timeline/exportChoice")>(
    "../timeline/exportChoice",
  );
  return real.decideExportEncoder({
    request: "auto",
    workload: PROJECT,
    settings: {},
    history: [],
    allowRun,
  });
}
const encoderOf = (decision: ExportEncoderDecision) => ({
  encoder: decision.facts.encoder,
  mode: decision.mode,
  chip: decision.chip ?? null,
});

/** A clean PC state and clean stores: every test starts from an opening with nothing remembered. */
function resetWorld(): void {
  for (const flag of FLAGS) __setExportFlag(flag, true);
  localStorage.clear();
  __resetChipTests();
  useEditor.setState({ timeline: null });
  useExportJob.getState().reset();
  useExportJob.getState().setEngine("auto");
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockImplementation(async () => LOOK);
}

beforeEach(() => {
  resetWorld();
  pcWith([]);
});

const mount = (
  workload: RenderWorkload | null = PROJECT,
  onStart = vi.fn<(settings: ExportSettings) => void>(),
) => {
  const view = render(<ExportSettingsView workload={workload} onCancel={noop} onStart={onStart} />);
  return { ...view, onStart, user: userEvent.setup() };
};

/** The chip passed its test on this PC on an earlier opening, and Off was saved since: what a person who picked Off after a pass opens the dialog on. */
async function offAfterAPass(): Promise<void> {
  pcWith([amd]);
  const first = mount();
  await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
  first.unmount();
  localStorage.setItem(CHIP_PREF, "off");
}

describe("#608: with Off saved, the front says so while the door is closed", () => {
  it("says it under the closed door, with the region still hidden, and that exports take longer where the chip passed its test on this PC; nothing is tested to say it", async () => {
    await offAfterAPass();
    const tested = chipCalls().length;
    mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.offTakesLonger} ${LINE.turnOn}`));
    expect(line()).toBeVisible();
    expect(within(line()).getByRole("button", { name: LINE.turnOn })).toBeVisible();
    expect(door()).toHaveAttribute("aria-expanded", "false");
    expect(region()).toHaveAttribute("hidden");
    expect(screen.getAllByTestId("chip-notice")).toHaveLength(1);
    // the row behind the door says the same cost in its own note
    expect(note().textContent).toBe(NOTES.offSlower);
    await settleAll();
    expect(chipCalls()).toHaveLength(tested);
  });

  it("says only that exports use the processor where the chip has not passed on this PC (never tested, did not pass, set aside), as the row's Off note says nothing of speed there", async () => {
    // Off saved before anything was tested
    pcWith([amd]);
    localStorage.setItem(CHIP_PREF, "off");
    const never = mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`));
    expect(note().textContent).toBe(NOTES.off);
    await settleAll();
    expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`);
    expect(chipCalls()).toHaveLength(0);
    never.unmount();

    // a chip that failed its test, then Off
    resetWorld();
    pcWith([amd], { behaviour: { chip: "fail" } });
    const failed = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.notPassed));
    failed.unmount();
    localStorage.setItem(CHIP_PREF, "off");
    const failedOff = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.off));
    await settleAll();
    expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`);
    failedOff.unmount();

    // a chip that passed, then stopped an export and was set aside, with Off saved
    resetWorld();
    await offAfterAPass();
    markChipSuspect(amd);
    mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.off));
    await settleAll();
    expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`);
  });

  it("is there even where the server's switches keep the chip from Auto: the person's own Off can always be undone from the front", async () => {
    pcWith([amd]);
    __setExportFlag("quick_export", false);
    __setExportFlag("chip_default", false);
    localStorage.setItem(CHIP_PREF, "off");
    const { user } = mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`));
    await user.click(turnOnButton());
    expect(localStorage.getItem(CHIP_PREF)).toBeNull();
    await settleAll();
    expectNoLine();
  });
});

describe("#608: the NVIDIA driver hint on the front", () => {
  it("is the line on Auto where an NVIDIA chip did not pass on a driver below 610: the row's hint word for word, with nothing to click", async () => {
    pcWith([nvidiaWith(OLD_DRIVER)], { behaviour: { chip: "fail" } });
    mount();
    await waitFor(() => expect(line().textContent).toBe(LINE.driver));
    expect(line()).toBeVisible();
    expect(region()).toHaveAttribute("hidden");
    expect(screen.getByTestId("chip-row-hint").textContent).toBe(LINE.driver);
    expect(within(line()).queryByRole("button")).toBeNull();
    expect(screen.getAllByTestId("chip-notice")).toHaveLength(1);
  });

  it("gives way to the Off line while Off is saved on that PC (one line, not two), and takes its place after the click, still one line", async () => {
    pcWith([nvidiaWith(OLD_DRIVER)], { behaviour: { chip: "fail" } });
    localStorage.setItem(CHIP_PREF, "off");
    const { user } = mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`));
    expect(screen.getAllByTestId("chip-notice")).toHaveLength(1);

    await user.click(turnOnButton());
    await waitFor(() => expect(line().textContent).toBe(LINE.driver));
    expect(screen.getAllByTestId("chip-notice")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: LINE.turnOn })).toBeNull();
    expect(localStorage.getItem(CHIP_PREF)).toBeNull();
    expect(chipCalls().length).toBeGreaterThan(0);
    expect(door()).toHaveFocus();
  });
});

describe("#608: no line in the normal case", () => {
  it("draws none on Auto where the chip passed, while it is being tested, or where an NVIDIA chip failed on a driver of 610 or newer", async () => {
    pcWith([amd]);
    const passed = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    await settleAll();
    expectNoLine();
    passed.unmount();

    resetWorld();
    pcWith([amd], { probeGate: new Promise<void>(() => undefined) });
    const testing = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.checking));
    await settleAll();
    expectNoLine();
    testing.unmount();

    resetWorld();
    pcWith([nvidiaWith(NEW_DRIVER)], { behaviour: { chip: "fail" } });
    mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.notPassed));
    await settleAll();
    expect(screen.queryByTestId("chip-row-hint")).toBeNull();
    expectNoLine();
  });

  it("draws none where there is no chip to turn back on, and none without a project, Off saved or not", async () => {
    for (const saved of [false, true]) {
      resetWorld();
      if (saved) localStorage.setItem(CHIP_PREF, "off");
      pcWith([]);
      const noChip = mount();
      await settleAll();
      expect(screen.queryByTestId("chip-row")).toBeNull();
      expectNoLine();
      noChip.unmount();

      resetWorld();
      if (saved) localStorage.setItem(CHIP_PREF, "off");
      pcWith([amd]);
      const noProject = mount(null);
      await settleAll();
      expectNoLine();
      noProject.unmount();
    }
  });
});

describe("#608: one click on the line turns the chip back on", () => {
  it("saves Auto, has this PC's chip tested before anything uses it, and leaves the next export on the chip path; the line goes and focus is on the door", async () => {
    pcWith([amd]);
    localStorage.setItem(CHIP_PREF, "off");
    const { user, onStart, unmount } = mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`));
    await settleAll();
    // the control: with Off the chip is never tested, and the export's own choice is the processor even where it may test
    expect(chipCalls()).toHaveLength(0);
    expect(encoderOf(await exportEncoder(true))).toEqual({
      encoder: "x264",
      mode: "quality",
      chip: null,
    });
    expect(chipCalls()).toHaveLength(0);
    const asked = vi.mocked(decideExportEncoder).mock.calls.length;

    await user.click(turnOnButton());
    expect(localStorage.getItem(CHIP_PREF)).toBeNull();
    expect(door()).toHaveFocus();
    // the row tests the chip on this PC, as Auto does, and the line goes
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    expect(chipCalls().length).toBeGreaterThan(0);
    expectNoLine();
    // the dialog asks its look again, and Export sends the request on which the chip is chosen
    await waitFor(() =>
      expect(vi.mocked(decideExportEncoder).mock.calls.length).toBeGreaterThan(asked),
    );
    await settleAll();
    await user.click(exportButton());
    expect(lastSent(onStart)).toStrictEqual(SENT);
    // the export's own choice, which may not test anything itself here: the chip, on the strength of this PC's test
    expect(encoderOf(await exportEncoder(false))).toEqual({
      encoder: "amd",
      mode: "fast",
      chip: "amd",
    });

    await user.click(door());
    expect(screen.getByRole("radio", { name: "Auto" })).toBeChecked();
    unmount();

    // a view mounted again opens on the saved Auto, with no line
    mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    await settleAll();
    expectNoLine();
    expect(screen.getByRole("radio", { name: "Auto", hidden: true })).toBeChecked();
  });

  it("does not make a chip that fails its test used: the click asks for the test, the chip fails it, and the export's own choice stays on the processor", async () => {
    pcWith([amd], { behaviour: { chip: "fail" } });
    localStorage.setItem(CHIP_PREF, "off");
    const { user } = mount();
    await waitFor(() => expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`));
    await user.click(turnOnButton());
    await waitFor(() => expect(note().textContent).toBe(NOTES.notPassed));
    expect(chipCalls().length).toBeGreaterThan(0);
    expect(localStorage.getItem(CHIP_PREF)).toBeNull();
    // an AMD chip that did not pass: nothing on the front for the person to act on
    expectNoLine();
    expect(encoderOf(await exportEncoder(true))).toEqual({
      encoder: "x264",
      mode: "quality",
      chip: null,
    });
  });
});

describe("#608: the line and the door", () => {
  it("is not drawn while the door is open, where the chip row says the same, and is back when the door closes", async () => {
    pcWith([amd]);
    localStorage.setItem(CHIP_PREF, "off");
    const { user } = mount();
    await waitFor(() => expect(line()).toBeVisible());
    await user.click(door());
    expectNoLine();
    expect(note()).toBeVisible();
    expect(screen.getByRole("radio", { name: "Off" })).toBeChecked();
    await user.click(door());
    expect(line()).toBeVisible();
    expect(line().textContent).toBe(`${LINE.off} ${LINE.turnOn}`);
  });

  it("is drawn once the person switches Off behind the door and closes it, and says what Off costs after a pass", async () => {
    pcWith([amd]);
    const { user } = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    expectNoLine();
    await user.click(door());
    await user.click(screen.getByRole("radio", { name: "Off" }));
    expect(localStorage.getItem(CHIP_PREF)).toBe("off");
    expectNoLine();
    await user.click(door());
    await waitFor(() => expect(line().textContent).toBe(`${LINE.offTakesLonger} ${LINE.turnOn}`));
  });
});

describe("#608: the Off choice says it is slower", () => {
  it("beside Off where the chip passed its test on this PC, Auto or Off: the choice keeps its name and is described by the mark; Auto has none", async () => {
    pcWith([amd]);
    const { user } = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    await user.click(door());
    expect(screen.getByRole("radio", { name: "Off" })).toHaveAccessibleDescription(SLOWER);
    expect(screen.getByRole("radio", { name: "Auto" })).not.toHaveAccessibleDescription();
    expect(screen.getAllByText(SLOWER)).toHaveLength(1);
    expect(screen.getByText(SLOWER)).toBeVisible();

    await user.click(screen.getByRole("radio", { name: "Off" }));
    await waitFor(() => expect(note().textContent).toBe(NOTES.offSlower));
    expect(screen.getByRole("radio", { name: "Off" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Off" })).toHaveAccessibleDescription(SLOWER);
    expect(screen.getAllByText(SLOWER)).toHaveLength(1);
  });

  it("nowhere Off costs nothing: the chip did not pass, was never tested, or is set aside", async () => {
    const plainOff = async (user: ReturnType<typeof userEvent.setup>) => {
      await settleAll();
      await user.click(door());
      expect(screen.getByRole("radio", { name: "Off" })).not.toHaveAccessibleDescription();
      expect(screen.queryByText(SLOWER)).toBeNull();
    };

    pcWith([amd], { behaviour: { chip: "fail" } });
    const failed = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.notPassed));
    await plainOff(failed.user);
    failed.unmount();

    resetWorld();
    pcWith([amd]);
    localStorage.setItem(CHIP_PREF, "off");
    const never = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.off));
    await plainOff(never.user);
    never.unmount();

    resetWorld();
    pcWith([amd]);
    const first = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.passed));
    first.unmount();
    markChipSuspect(amd);
    const aside = mount();
    await waitFor(() => expect(note().textContent).toBe(NOTES.setAside));
    await plainOff(aside.user);
  });
});

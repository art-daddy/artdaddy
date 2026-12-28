// Where the Export window's Quality | Fast choice starts, through the real window and the real hook (components/useExportEstimates.ts): the rule of timeline/exportStart.ts as a person meets it.
// This PC's two estimates are set here (`choiceEstimates`, the one boundary added to the two the other window tests mock: the app's look at the encoder and the PC the Graphics chip row asks).
// The table walks its borders: Quality at 59, 60 and 61 s and at 299 and 300 s; 1080p against 1440p and 4K; a vertical 1080 x 1920 project and a 1081 x 1921 one; Fast's time or Quality's
// missing; no estimate at all (the look answers nothing, the look fails, no workload). Then the window around it: the line of both times word for word, a window where nothing is picked (Export
// waits for a click), the times line going once a setting behind the door changes, the first answer deciding while later ones do not move it, and the size alone while the first is awaited.
// Every expected value is written out here (an oracle), never computed by the rule under test.
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { processorName, resolveExportResources, runCapabilityProbe } from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { harness } from "../test/chipHarness";
import { __resetChipTests } from "../timeline/chipTest";
import * as exportAsk from "../timeline/exportAsk";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import type { Choice } from "../timeline/exportChoiceView";
import { choiceEstimates, type ChoiceEstimates } from "../timeline/exportEstimates";
import { emptyTimeline } from "../timeline/model";
import type { RenderWorkload } from "../timeline/renderPlan";
import type { ExportSettings } from "./ExportDialog";
import ExportSettingsView from "./ExportSettingsView";

vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
vi.mock("../timeline/exportEstimates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportEstimates")>()),
  choiceEstimates: vi.fn(),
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

const decision = (): ExportEncoderDecision => ({
  mode: "quality",
  reason: "none",
  showRow: false,
  defaultMode: "quality",
  fullSeconds: 40,
  fastSeconds: null,
  fullGuessed: true,
  tests: [],
  facts: { encoder: "x264", reason: "none", tests: [] },
});

/** This PC's two estimates for the project, as `choiceEstimates` gives them. */
const estimatesOf = (
  quality: number | null,
  fast: number | null,
  guessed = false,
): ChoiceEstimates => ({
  quality: { seconds: quality, guessed, finalBytes: null },
  fast: { seconds: fast, guessed, finalBytes: null },
});
/** What every ask of the estimates answers from now on. */
const answer = (next: () => Promise<ChoiceEstimates | null>) =>
  vi.mocked(choiceEstimates).mockImplementation(next);
const answerWith = (estimates: ChoiceEstimates | null) => answer(async () => estimates);

// The real hold lets go after 30 s: in a long file that would end the hold of a later test under it. Every hold the view makes is let go at the end of its own test.
const realHold = exportAsk.holdExportAsk;
const holds: (() => void)[] = [];

beforeEach(() => {
  vi.spyOn(exportAsk, "holdExportAsk").mockImplementation((ms) => {
    const release = realHold(ms);
    holds.push(release);
    return release;
  });
  localStorage.clear();
  __resetChipTests();
  __setExportFlag("quick_export", true);
  useExportJob.getState().reset();
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  useEditor.setState({ timeline: null });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockImplementation(async () => decision());
  vi.mocked(choiceEstimates).mockReset();
  const scripted = harness([]);
  vi.mocked(runCapabilityProbe).mockReset();
  vi.mocked(runCapabilityProbe).mockImplementation((args, options) =>
    scripted.deps.probe(args, options),
  );
  vi.mocked(resolveExportResources).mockReset();
  vi.mocked(resolveExportResources).mockResolvedValue({
    total_memory_bytes: null,
    available_memory_bytes: null,
    scratch_free_bytes: null,
    destination_free_bytes: null,
    budgets: { memoryBytes: null, temporaryBytes: null, executionSeconds: null },
    adapters: [],
  });
  vi.mocked(processorName).mockReset();
  vi.mocked(processorName).mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  for (const release of holds.splice(0)) release();
  exportAsk.__resetExportAsk();
  __resetExportFlags();
  useEditor.setState({ timeline: null });
});

interface Project {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}
const HD: Project = { name: "1920 x 1080", width: 1920, height: 1080 };
const VERTICAL: Project = { name: "1080 x 1920", width: 1080, height: 1920 };
const QHD: Project = { name: "2560 x 1440", width: 2560, height: 1440 };
const UHD: Project = { name: "3840 x 2160", width: 3840, height: 2160 };
const ODD_BIG: Project = { name: "1081 x 1921", width: 1081, height: 1921 };
/** 1080p or smaller: never started on Fast. */
const SMALL = [HD, VERTICAL];
/** Bigger than 1080p (the shorter side over 1080): Fast is still at least 1080p. */
const BIG = [QHD, UHD, ODD_BIG];

const workloadOf = (p: Project): RenderWorkload => ({
  width: p.width,
  height: p.height,
  fps: 30,
  durationSeconds: 600,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
});

const settle = () =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

/** The window as the dialog opens it on this project: the open project's canvas and the snapshot the dialog took (none: `withWorkload` false). */
function mount(p: Project, { withWorkload = true, fastChoice = true } = {}) {
  useEditor.setState({
    timeline: { ...emptyTimeline(), canvas: { width: p.width, height: p.height, fps: 30 } },
  });
  const onStart = vi.fn<(settings: ExportSettings) => void>();
  const user = userEvent.setup();
  const view = render(
    <ExportSettingsView
      workload={withWorkload ? workloadOf(p) : null}
      onCancel={vi.fn()}
      onStart={onStart}
      fastChoice={fastChoice}
    />,
  );
  return { ...view, onStart, user };
}
type Mounted = ReturnType<typeof mount>;

const radio = (name: "Quality" | "Fast") => screen.getByRole<HTMLInputElement>("radio", { name });
/** The checked choice, or null where nothing is. */
const checked = (): Choice | null =>
  radio("Quality").checked ? "quality" : radio("Fast").checked ? "fast" : null;
const timesLine = () => screen.queryByTestId("export-choice-times")?.textContent ?? null;
const whiteLine = () => screen.queryByTestId("export-choice-line");
const exportButton = () => screen.getByRole("button", { name: "Export" });
async function pickBehindTheDoor(view: Mounted, name: string, entry: string) {
  const door = screen.getByRole("button", { name: "Advanced settings" });
  if (door.getAttribute("aria-expanded") !== "true") await view.user.click(door);
  await view.user.selectOptions(screen.getByRole("combobox", { name }), entry);
}

interface Row {
  readonly name: string;
  readonly quality: number | null;
  readonly fast: number | null;
  /** Where a project of 1080p or smaller starts (null: nothing is picked). */
  readonly small: Choice | null;
  /** Where a bigger project starts. */
  readonly big: Choice;
  readonly times: boolean;
}
// The rule's table at its borders, written out.
const TABLE: Row[] = [
  { name: "Quality 59 s", quality: 59, fast: 30, small: "quality", big: "quality", times: false },
  { name: "Quality 60 s", quality: 60, fast: 30, small: "quality", big: "quality", times: false },
  { name: "Quality 61 s", quality: 61, fast: 30, small: "quality", big: "fast", times: true },
  { name: "Quality 299 s", quality: 299, fast: 150, small: "quality", big: "fast", times: true },
  { name: "Quality 300 s", quality: 300, fast: 150, small: null, big: "fast", times: true },
  { name: "Quality 15 min", quality: 900, fast: 420, small: null, big: "fast", times: true },
  {
    name: "Fast's time missing",
    quality: 900,
    fast: null,
    small: "quality",
    big: "fast",
    times: false,
  },
  {
    name: "Quality's time missing",
    quality: null,
    fast: 20,
    small: "quality",
    big: "fast",
    times: false,
  },
];

describe("the window opens where the rule says", () => {
  const CASES = TABLE.flatMap((row) => [
    ...SMALL.map((project) => ({ row, project, start: row.small })),
    ...BIG.map((project) => ({ row, project, start: row.big })),
  ]);

  it.each(CASES)("$row.name, $project.name", async ({ row, project, start }) => {
    answerWith(estimatesOf(row.quality, row.fast));
    mount(project);
    await settle();
    expect(checked()).toBe(start);
    expect(timesLine() !== null).toBe(row.times);
    // nothing picked: Export waits for a click, the line says so, and the white line of what would be sent is not drawn
    expect(exportButton()).toHaveProperty("disabled", start === null);
    expect(timesLine()?.endsWith("Pick one to export.") ?? false).toBe(start === null);
    expect(whiteLine() === null).toBe(start === null);
  });

  it.each<[string, () => void]>([
    ["the look answers nothing", () => answerWith(null)],
    ["the look fails", () => answer(() => Promise.reject(new Error("no look")))],
  ])("with no estimate (%s): the size alone, and no number", async (_name, set) => {
    for (const [project, start] of [
      [HD, "quality"],
      [VERTICAL, "quality"],
      [QHD, "fast"],
      [UHD, "fast"],
      [ODD_BIG, "fast"],
    ] as const) {
      set();
      const view = mount(project);
      await settle();
      expect(checked(), project.name).toBe(start);
      expect(timesLine(), project.name).toBeNull();
      expect(exportButton()).toHaveProperty("disabled", false);
      view.unmount();
    }
  });

  it("with no workload: the size alone, and nothing is asked", async () => {
    answerWith(estimatesOf(900, 420));
    for (const [project, start] of [
      [HD, "quality"],
      [UHD, "fast"],
    ] as const) {
      const view = mount(project, { withWorkload: false });
      await settle();
      expect(checked(), project.name).toBe(start);
      expect(timesLine(), project.name).toBeNull();
      view.unmount();
    }
    expect(choiceEstimates).not.toHaveBeenCalled();
  });

  it("without the choice (fastChoice false): Quality and no times, whatever the estimates", async () => {
    answerWith(estimatesOf(900, 420));
    const view = mount(UHD, { fastChoice: false });
    await settle();
    expect(screen.queryByRole("radiogroup", { name: "export choice" })).toBeNull();
    expect(timesLine()).toBeNull();
    await view.user.click(exportButton());
    expect(view.onStart.mock.calls[0][0]).not.toHaveProperty("route");
    expect(choiceEstimates).not.toHaveBeenCalled();
  });
});

describe("the line of both times", () => {
  it("names both times, Fast's picture, where the times come from and, where nothing is picked, that the person picks", async () => {
    answerWith(estimatesOf(720, 360));
    const measured = mount(HD);
    await settle();
    expect(timesLine()).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC. Pick one to export.",
    );
    measured.unmount();

    answerWith(estimatesOf(720, 360, true));
    const guessed = mount(HD);
    await settle();
    expect(timesLine()).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. A rough guess: nothing like this has been exported on this PC yet. Pick one to export.",
    );
    guessed.unmount();
  });

  it("names Quality's picture too for a project bigger than 1080p, which starts on Fast", async () => {
    answerWith(estimatesOf(900, 420));
    mount(UHD);
    await settle();
    expect(checked()).toBe("fast");
    expect(timesLine()).toBe(
      "Quality about 15 min in 4K, Fast about 7 min in 1080p. From earlier exports on this PC.",
    );
  });

  it("goes once a setting behind the door is changed, and the choice it was made under stays", async () => {
    answerWith(estimatesOf(120, 60));
    const view = mount(UHD);
    await settle();
    expect(checked()).toBe("fast");
    expect(timesLine()).not.toBeNull();
    await pickBehindTheDoor(view, "resolution", "720p");
    expect(timesLine()).toBeNull();
    expect(checked()).toBe("fast");
    // a click on the choice puts its own settings back, and the line with them
    await view.user.click(radio("Fast"));
    expect(timesLine()).toBe(
      "Quality about 2 min in 4K, Fast about 1 min in 1080p. From earlier exports on this PC.",
    );
  });
});

describe("a window where nothing is picked (a 1080p project whose Quality export takes 5 minutes or more)", () => {
  it("starts nothing until a click, keeps waiting through a change behind the door, and sends what is clicked", async () => {
    answerWith(estimatesOf(720, 360));
    const fast = mount(HD);
    await settle();
    expect(checked()).toBeNull();
    await fast.user.click(exportButton());
    expect(fast.onStart).not.toHaveBeenCalled();
    // a change behind the door picks nothing, and the line still asks for a pick
    await pickBehindTheDoor(fast, "file size", "Smaller");
    expect(checked()).toBeNull();
    expect(timesLine()).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC. Pick one to export.",
    );
    expect(exportButton()).toHaveProperty("disabled", true);
    await fast.user.click(radio("Fast"));
    expect(exportButton()).toHaveProperty("disabled", false);
    expect(timesLine()).toBe(
      "Quality about 12 min, Fast about 6 min in 720p. From earlier exports on this PC.",
    );
    expect(whiteLine()).not.toBeNull();
    await fast.user.click(exportButton());
    expect(fast.onStart).toHaveBeenCalledTimes(1);
    expect(fast.onStart.mock.calls[0][0]).toMatchObject({
      resolution: "720p",
      route: { route: "quick" },
    });
    fast.unmount();

    const quality = mount(HD);
    await settle();
    await quality.user.click(radio("Quality"));
    await quality.user.click(exportButton());
    const sent = quality.onStart.mock.calls[0][0];
    expect(sent).toMatchObject({ resolution: "source" });
    expect(sent).not.toHaveProperty("route");
  });
});

describe("the first answer decides", () => {
  it("and a later one (the history or the chip changed) does not move the choice; its times are shown", async () => {
    answerWith(estimatesOf(120, 60));
    mount(UHD);
    await settle();
    expect(checked()).toBe("fast");
    const asked = vi.mocked(choiceEstimates).mock.calls.length;
    answerWith(estimatesOf(40, 20));
    act(() => useExportJob.setState({ calibrations: [] }));
    await settle();
    expect(vi.mocked(choiceEstimates).mock.calls.length).toBeGreaterThan(asked);
    expect(checked()).toBe("fast");
    expect(timesLine()).toBe(
      "Quality under a minute in 4K, Fast under a minute in 1080p. From earlier exports on this PC.",
    );
  });

  it("while it is awaited the size alone decides, then the answer does", async () => {
    for (const [project, before, after, estimates] of [
      [UHD, "fast", "quality", estimatesOf(40, 20)],
      [HD, "quality", null, estimatesOf(720, 360)],
    ] as const) {
      let release!: (value: ChoiceEstimates) => void;
      const pending = new Promise<ChoiceEstimates>((resolve) => {
        release = resolve;
      });
      answer(() => pending);
      const view = mount(project);
      await settle();
      expect(checked(), project.name).toBe(before);
      expect(timesLine(), project.name).toBeNull();
      await act(async () => release(estimates));
      await settle();
      expect(checked(), project.name).toBe(after);
      view.unmount();
    }
  });
});

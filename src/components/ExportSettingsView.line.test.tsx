// The one white line under the Quality | Fast toggle (the owner's pick for art-daddy/backlog#609, variant (ii)), as an OUTCOME against what Export hands over: for every combination of the choice
// and the picks (every entry of the Resolution list, of the Frame rate list and the three file sizes) on six project shapes, the line is read, Export is pressed, and the line must be TRUE of the
// object `onStart` received. The truth is written here from the owner's two lines ("Full 4K (3840 x 2160) at the project's 30 frames a second." and "1080p, up to 30 frames a second, about 3x
// faster."), not from the code under test: the picture the export delivers (the project's own, "Full ...", or the preset sent, by its short name), the rate ("up to 30" where Fast sends its own rate,
// "at the project's N" where no rate is sent, "at N" otherwise), and Fast's speed figure only where this PC measured both presets and Fast sends its own size and rate. Under Fast the File size list
// is locked: Export always hands over Balanced.
// Mutants this file must kill: a line built from the choice's own values instead of the shown ones; a size or rate clause that is always, or never, written; the figure on Quality, on changed settings
// or from an unmeasured estimate; a figure rounded up; a File size pick sent under Fast; a line written for no project or without the toggle (fastChoice false); a word about the encoder.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { processorName, resolveExportResources, runCapabilityProbe } from "../platform/host";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { harness } from "../test/chipHarness";
import { __resetChipTests } from "../timeline/chipTest";
import { __resetExportAsk } from "../timeline/exportAsk";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import { fastSpeedRatio } from "../timeline/fastFigure";
import { emptyTimeline } from "../timeline/model";
import type { RenderWorkload } from "../timeline/renderPlan";
import type { ExportSettings } from "./ExportDialog";
import ExportSettingsView from "./ExportSettingsView";

vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
vi.mock("../timeline/fastFigure", () => ({ fastSpeedRatio: vi.fn() }));
vi.mock("../platform/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/host")>()),
  runCapabilityProbe: vi.fn(),
  resolveExportResources: vi.fn(),
  processorName: vi.fn(),
}));
vi.mock("../tools/dataRoot", () => ({ appCacheRoot: async () => "C:/cache" }));
// Where the window starts is timeline/exportStart.ts's rule: here a PC that exports everything in well under a minute, so it opens on Quality (the rest: ExportSettingsView.start.test.tsx).
vi.mock("./useExportEstimates", () => import("../test/quickEstimates"));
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

beforeEach(() => {
  localStorage.clear();
  __resetChipTests();
  __setExportFlag("quick_export", true);
  useExportJob.getState().reset();
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  useEditor.setState({ timeline: null });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockImplementation(async () => decision());
  vi.mocked(fastSpeedRatio).mockReset();
  vi.mocked(fastSpeedRatio).mockResolvedValue(null);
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
  __resetExportAsk();
  __resetExportFlags();
  useEditor.setState({ timeline: null });
});

interface Shape {
  name: string;
  width: number;
  height: number;
  fps: number;
  /** The values of the Resolution list's entries (the first is the project's own size); empty where the row is not drawn. */
  sizes: string[];
  /** The values of the Frame rate list's entries as Quality shows them (the first, "", is the project's own rate); empty where the row is not drawn. */
  rates: string[];
  /** Fast's own rate where it is not in that list: the entry Fast's list adds. */
  fastRate?: string;
}
const SHAPES: Shape[] = [
  {
    name: "3840 x 2160 at 60",
    width: 3840,
    height: 2160,
    fps: 60,
    sizes: ["source", "1440p", "1080p", "720p", "480p"],
    rates: ["", "50", "30", "25", "24"],
  },
  {
    name: "1080 x 1920 at 30",
    width: 1080,
    height: 1920,
    fps: 30,
    sizes: ["source", "720p", "480p"],
    rates: ["", "25", "24"],
  },
  {
    name: "1920 x 1080 at 24",
    width: 1920,
    height: 1080,
    fps: 24,
    sizes: ["source", "720p", "480p"],
    rates: [],
  },
  {
    name: "854 x 480 at 30",
    width: 854,
    height: 480,
    fps: 30,
    sizes: [],
    rates: ["", "25", "24"],
  },
  {
    name: "1920 x 1080 at 72",
    width: 1920,
    height: 1080,
    fps: 72,
    sizes: ["source", "720p", "480p"],
    rates: ["", "60", "50", "30", "25", "24"],
    fastRate: "18",
  },
  {
    name: "1366 x 768 at 30",
    width: 1366,
    height: 768,
    fps: 30,
    sizes: ["source", "720p", "480p"],
    rates: ["", "25", "24"],
  },
];
/** The owner's example project: 4K at 30 frames a second. */
const UHD30: Shape = {
  name: "3840 x 2160 at 30",
  width: 3840,
  height: 2160,
  fps: 30,
  sizes: ["source", "1440p", "1080p", "720p", "480p"],
  rates: ["", "25", "24"],
};

type Choice = "quality" | "fast";
interface Picks {
  size?: string;
  rate?: string;
  fileSize?: string;
}

const setCanvas = (width: number, height: number, fps: number) =>
  useEditor.setState({ timeline: { ...emptyTimeline(), canvas: { width, height, fps } } });
const workloadOf = (shape: Shape): RenderWorkload => ({
  width: shape.width,
  height: shape.height,
  fps: shape.fps,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
});
const region = () => screen.getByTestId("export-advanced");
const lineUnderToggle = (): string | null =>
  screen.queryByTestId("export-choice-line")?.textContent ?? null;
const select = (name: "resolution" | "frame rate" | "file size") =>
  screen.getByRole<HTMLSelectElement>("combobox", { name, hidden: true });
const change = (name: "resolution" | "frame rate" | "file size", value: string) =>
  fireEvent.change(select(name), { target: { value } });

function mount(shape: Shape, fastChoice = true) {
  setCanvas(shape.width, shape.height, shape.fps);
  const onStart = vi.fn<(settings: ExportSettings) => void>();
  const view = render(
    <ExportSettingsView
      workload={workloadOf(shape)}
      onCancel={vi.fn()}
      onStart={onStart}
      fastChoice={fastChoice}
    />,
  );
  return { onStart, view };
}

interface Played {
  line: string | null;
  sent: ExportSettings;
  fileSizeShown: string | null;
}
/** One opening of the view: the choice, the door opened, the picks, the line read, Export pressed once. */
function play(shape: Shape, choice: Choice, picks: Picks = {}): Played {
  const { onStart, view } = mount(shape);
  if (choice === "fast") fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
  fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
  if (picks.size !== undefined) change("resolution", picks.size);
  if (picks.rate !== undefined) change("frame rate", picks.rate);
  if (picks.fileSize !== undefined) change("file size", picks.fileSize);
  const line = lineUnderToggle();
  const fileSizeShown = select("file size").value;
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  expect(onStart).toHaveBeenCalledTimes(1);
  const sent = onStart.mock.calls[0][0];
  view.unmount();
  return { line, sent, fileSizeShown };
}

// ---- The truth of the line, written from the owner's two lines ----
/** The standard sizes by their short side, as the owner names them. */
const NAMED: Record<number, string> = {
  2160: "4K",
  1440: "1440p",
  1080: "1080p",
  720: "720p",
  480: "480p",
};
const PRESET_SHORT: Record<string, number> = {
  "2160p": 2160,
  "1440p": 1440,
  "1080p": 1080,
  "720p": 720,
  "480p": 480,
};

/** The line as the owner writes it, for what was received: the picture, then the rate, then (Fast only) the figure. */
function truthLine(shape: Shape, choice: Choice, sent: ExportSettings, figure = ""): string {
  const short = Math.min(shape.width, shape.height);
  const size =
    sent.resolution === "source"
      ? `Full ${NAMED[short] ?? "size"} (${shape.width} x ${shape.height})`
      : NAMED[PRESET_SHORT[sent.resolution]];
  // Fast's own rate: the project's where it is at most 30, else the one Fast's list adds or 30.
  const fastOwn = shape.fps <= 30 ? null : shape.fastRate ? Number(shape.fastRate) : 30;
  const rate =
    choice === "fast" && sent.fps === fastOwn
      ? ", up to 30 frames a second"
      : sent.fps === null
        ? ` at the project's ${shape.fps} frames a second`
        : ` at ${sent.fps} frames a second`;
  return `${size}${rate}${figure}.`;
}

function expectTrue(shape: Shape, choice: Choice, picks: Picks, played: Played): void {
  const { line, sent } = played;
  expect(line, "a line is drawn under the toggle").not.toBeNull();
  expect(line).toBe(truthLine(shape, choice, sent));
  // never a word about the encoder, and no figure without this PC's two estimates
  expect(line).not.toMatch(/compression|chip|graphics|processor|faster|quick|quality|\dx\b/i);
  // Fast keeps its own File size, shown and sent; Quality sends the pick
  if (choice === "fast") {
    expect(sent.quality).toBe("medium");
    expect(played.fileSizeShown).toBe("medium");
    expect(sent.route?.route).toBe("quick");
    expect(sent.route?.explicit?.quality).toBe(false);
  } else {
    expect(sent.quality).toBe(picks.fileSize ?? "medium");
    expect(sent.route).toBeUndefined();
  }
}

/** Every entry of a lever, and "untouched" (undefined). */
const entries = (values: string[]): (string | undefined)[] => [undefined, ...values];

describe("the line is true of what Export hands over: every pick of every lever, for both choices", () => {
  describe.each(SHAPES)("$name", (shape) => {
    describe.each<Choice>(["quality", "fast"])("%s", (choice) => {
      const rates = shape.fastRate ? [...shape.rates, shape.fastRate] : shape.rates;

      it("over every Resolution entry and every Frame rate entry", () => {
        for (const size of entries(shape.sizes))
          for (const rate of entries(rates)) {
            const picks = { size, rate };
            const played = play(shape, choice, picks);
            try {
              expectTrue(shape, choice, picks, played);
            } catch (error) {
              throw new Error(
                `${choice} on ${shape.name} with size ${size} and rate ${rate} sent ${JSON.stringify(played.sent)} and said "${played.line}": ${String(error)}`,
              );
            }
          }
      });

      it("over every File size, with every Resolution entry and with every Frame rate entry", () => {
        for (const fileSize of entries(["high", "medium", "low"])) {
          for (const size of entries(shape.sizes))
            expectTrue(shape, choice, { size, fileSize }, play(shape, choice, { size, fileSize }));
          for (const rate of entries(rates))
            expectTrue(shape, choice, { rate, fileSize }, play(shape, choice, { rate, fileSize }));
        }
      });
    });
  });
});

describe("the owner's lines, word for word", () => {
  it("4K at 30, Quality: Full 4K (3840 x 2160) at the project's 30 frames a second.", () => {
    expect(play(UHD30, "quality").line).toBe(
      "Full 4K (3840 x 2160) at the project's 30 frames a second.",
    );
  });
  it("4K at 30, Fast, before this PC has measured both: 1080p, up to 30 frames a second.", () => {
    const played = play(UHD30, "fast");
    expect(played.line).toBe("1080p, up to 30 frames a second.");
    expect(played.sent).toMatchObject({ resolution: "1080p", fps: null, quality: "medium" });
  });
  it("4K at 60, Fast: 1080p at Fast's 30, and the line still says up to 30", () => {
    const played = play(SHAPES[0], "fast");
    expect(played.line).toBe("1080p, up to 30 frames a second.");
    expect(played.sent).toMatchObject({ resolution: "1080p", fps: 30 });
  });
  it("Fast with its rate set back to the project's own: the cap clause goes (the shown values, not the choice's, are described)", () => {
    const played = play(SHAPES[0], "fast", { rate: "" });
    expect(played.line).toBe("1080p at the project's 60 frames a second.");
    expect(played.sent).toMatchObject({ resolution: "1080p", fps: null });
  });
  it("a size that is not a standard one is named by its numbers", () => {
    expect(play(SHAPES[5], "quality").line).toBe(
      "Full size (1366 x 768) at the project's 30 frames a second.",
    );
  });
});

describe("Fast's speed figure on the line: this PC's Quality estimate over its Fast estimate", () => {
  /** Lets every asked estimate answer and the window draw the answer. */
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

  it.each([
    { ratio: 3.7, says: "1080p, up to 30 frames a second, about 3x faster." },
    { ratio: 3, says: "1080p, up to 30 frames a second, about 3x faster." },
    { ratio: 2, says: "1080p, up to 30 frames a second, about 2x faster." },
    { ratio: 1.99, says: "1080p, up to 30 frames a second, about 1.5x faster." },
    { ratio: 1.5, says: "1080p, up to 30 frames a second, about 1.5x faster." },
    { ratio: 1.49, says: "1080p, up to 30 frames a second." },
    { ratio: null, says: "1080p, up to 30 frames a second." },
  ])("a ratio of $ratio: $says", async ({ ratio, says }) => {
    vi.mocked(fastSpeedRatio).mockResolvedValue(ratio);
    mount(UHD30);
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    await settle();
    expect(fastSpeedRatio).toHaveBeenCalled();
    await waitFor(() => expect(lineUnderToggle()).toBe(says));
  });

  it("is asked for the project on screen with this PC's history", async () => {
    const history = useExportJob.getState().calibrations;
    vi.mocked(fastSpeedRatio).mockResolvedValue(3.7);
    mount(UHD30);
    await settle();
    const [workload, asked] = vi.mocked(fastSpeedRatio).mock.calls[0];
    expect(workload).toMatchObject({ width: 3840, height: 2160, fps: 30, durationSeconds: 120 });
    expect(asked).toBe(history);
  });

  it("is never on Quality's line", async () => {
    vi.mocked(fastSpeedRatio).mockResolvedValue(3.7);
    mount(UHD30);
    await settle();
    expect(fastSpeedRatio).toHaveBeenCalled();
    expect(lineUnderToggle()).toBe("Full 4K (3840 x 2160) at the project's 30 frames a second.");
  });

  it("is withdrawn when Resolution or Frame rate moves away from Fast's own, and comes back with them", async () => {
    vi.mocked(fastSpeedRatio).mockResolvedValue(3.7);
    mount(UHD30);
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    await settle();
    await waitFor(() =>
      expect(lineUnderToggle()).toBe("1080p, up to 30 frames a second, about 3x faster."),
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
    change("resolution", "720p");
    expect(lineUnderToggle()).toBe("720p, up to 30 frames a second.");
    change("resolution", "1080p");
    expect(lineUnderToggle()).toBe("1080p, up to 30 frames a second, about 3x faster.");
    change("frame rate", "24");
    expect(lineUnderToggle()).toBe("1080p at 24 frames a second.");
    change("frame rate", "");
    expect(lineUnderToggle()).toBe("1080p, up to 30 frames a second, about 3x faster.");
  });
});

describe("where the line is and is not", () => {
  it("is in front, under the toggle: visible while the door is closed and not behind the door", () => {
    mount(UHD30);
    const line = screen.getByTestId("export-choice-line");
    expect(line).toBeVisible();
    expect(region()).not.toContainElement(line);
    expect(screen.getByTestId("export-choice").parentElement).toContainElement(line);
  });

  it("opens where the rule says every time (Quality, on a PC this quick), never on the last pick, and follows the choice and the picks live", () => {
    const first = mount(SHAPES[0]);
    expect(screen.getByRole("radio", { name: "Quality" })).toBeChecked();
    const seen = [lineUnderToggle()];
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    seen.push(lineUnderToggle());
    fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
    change("resolution", "source");
    seen.push(lineUnderToggle());
    fireEvent.click(screen.getByRole("radio", { name: "Quality" }));
    seen.push(lineUnderToggle());
    expect(seen).toEqual([
      "Full 4K (3840 x 2160) at the project's 60 frames a second.",
      "1080p, up to 30 frames a second.",
      "Full 4K (3840 x 2160), up to 30 frames a second.",
      "Full 4K (3840 x 2160) at the project's 60 frames a second.",
    ]);
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    first.view.unmount();
    mount(SHAPES[0]);
    expect(screen.getByRole("radio", { name: "Quality" })).toBeChecked();
    expect(lineUnderToggle()).toBe("Full 4K (3840 x 2160) at the project's 60 frames a second.");
  });

  it("is not drawn for no project (nothing to describe), with either choice", () => {
    render(<ExportSettingsView workload={null} onCancel={vi.fn()} onStart={vi.fn()} fastChoice />);
    expect(lineUnderToggle()).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    expect(lineUnderToggle()).toBeNull();
  });

  it("is not drawn without the toggle (fastChoice false), whatever is picked", () => {
    mount(SHAPES[0], false);
    expect(screen.queryByRole("radiogroup", { name: "export choice" })).toBeNull();
    change("resolution", "720p");
    fireEvent.click(screen.getByRole("button", { name: "Advanced settings" }));
    change("file size", "high");
    expect(lineUnderToggle()).toBeNull();
    expect(fastSpeedRatio).not.toHaveBeenCalled();
  });
});

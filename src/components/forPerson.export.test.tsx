// The export screens' sentences for the person are drawn in the reply's normal white letters (backlog#922): the Export
// dialog's estimate, its status and its failure, the slow banner, the questions asked before and during an export, the
// graphics chip's lines, and why an export failed in the export list and in the chat's card. Each check reads the style the
// words are drawn in, with the app's real stylesheet (test/renderedStyle.ts); the pace figures and the failure's own text keep
// their small grey beside them.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { __resetExportQuestions, askQuestion } from "../store/exportQuestionHost";
import { useEditor } from "../store/editor";
import { useExportJob } from "../store/exportJob";
import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import { CHIP_PREF_KEY } from "../timeline/chipPref";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import { exportHelp } from "../timeline/exportHelp";
import { EXPORT_SPEED_REVISION } from "../timeline/exportOptions";
import { planQuestions } from "../timeline/exportQuestions";
import type { ExportRecord } from "../timeline/exportQueue";
import { describeFailureHere, SAVE_ELSEWHERE_LINE } from "../timeline/exportWords";
import type { ProjectStoreAccess } from "../tools/store";
import { CHIP_TURNED_OFF_LINE } from "./ChipLine";
import ChipNotice from "./ChipNotice";
import type { ChipRowReport } from "./chipRowReport";
import ExportCard from "./ExportCard";
import ExportDialog from "./ExportDialog";
import ExportQuestionDialog from "./ExportQuestionDialog";
import ExportQueuePane from "./ExportQueuePane";
import SlowBanner from "./SlowBanner";

vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
vi.mock("../lib/attention", () => ({ askForAttention: vi.fn(async () => undefined) }));
const made = vi.hoisted(() => ({ rows: null as ExportRecord[] | null }));
vi.mock("../timeline/exportQueue", async (importOriginal) => {
  const real = await importOriginal<typeof import("../timeline/exportQueue")>();
  return { ...real, listExportRecords: () => made.rows ?? real.listExportRecords() };
});

const NO_ROW: ExportEncoderDecision = {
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
const PROJECT = {
  width: 1920,
  height: 1080,
  fps: 30,
  durationSeconds: 120,
  visualClips: 6,
  captionClips: 1,
  audioClips: 1,
  peakVisualLayers: 2,
  peakMediaLayers: 2,
};
const MEASURED = {
  workload: PROJECT,
  output: { width: 1920, height: 1080, fps: 30 },
  quality: "medium",
  engine: "file-sequence-v1" as const,
  encoder: "x264-crf" as const,
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds: 150,
  finalBytes: 48_000_000,
  memoryBytes: null,
  temporaryBytes: null,
};
const openDialog = (workload: typeof PROJECT | null = null) =>
  render(<ExportDialog open onCancel={() => {}} onStart={() => {}} workload={workload} />);

beforeEach(() => {
  localStorage.clear();
  useExportJob.getState().reset();
  useExportJob.getState().setEngine("auto");
  useExportJob.setState({ calibrations: [] });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockResolvedValue(NO_ROW);
  __resetExportQuestions();
  made.rows = null;
});
afterEach(() => {
  cleanup();
  __resetExportFlags();
  __resetExportQuestions();
  useExportJob.getState().reset();
  useEditor.setState({ store: null });
});

describe("the export screens: a sentence for the person is drawn like the reply", () => {
  it("the Export dialog's estimate", async () => {
    __setExportFlag("estimate_v2", false);
    useExportJob.setState({ calibrations: [MEASURED] });
    openDialog(PROJECT);
    await act(async () => undefined);
    await applyAppStyles();
    expectNormalWhite(screen.getByLabelText("export estimate"));
  });

  it("the Export dialog's status while it renders, beside pace figures that stay small and grey", async () => {
    useExportJob.getState().begin(null);
    useExportJob
      .getState()
      .update({ phase: "rendering", fraction: 0.42, etaSec: 90, speed: 2, frame: 100 });
    openDialog();
    await applyAppStyles();
    expectNormalWhite(screen.getByTestId("export-status"));
    expectSmallGrey(screen.getByTestId("export-pace"));
  });

  it("the Export dialog's failure, beside the failure's own text that stays small and grey", async () => {
    useExportJob.getState().begin(null);
    openDialog();
    await act(async () => {
      useExportJob.getState().finish({ phase: "failed", error: "no clips to render" });
    });
    await applyAppStyles();
    expectNormalWhite(screen.getByTestId("export-error"));
    expectSmallGrey(screen.getByText("no clips to render"));
  });

  it("the slow banner's headline and lines", async () => {
    const view = exportHelp({
      elapsedSeconds: 600,
      producedFraction: 0.15,
      renderEtaSeconds: 3360,
      expectedSeconds: 1260,
      expectedBasis: "pc_check",
      quickSeconds: 540,
      quietSeconds: 0,
      verdict: "busy",
      canSwitch: false,
      shown: { slowShown: 0, silencedAtProjection: null, quietShown: false },
      flagOn: true,
    });
    render(<SlowBanner view={view} onKeepGoing={vi.fn()} onCancel={vi.fn()} />);
    await applyAppStyles();
    const group = screen.getByRole("group", { name: "slow export" });
    expectNormalWhite(within(group).getByText(/^This PC is slower than expected/));
    expectNormalWhite(within(group).getByText("It was expected to take about 21 min."));
  });

  it("the question asked before an export starts", async () => {
    const [question] = planQuestions({
      via: "chat",
      count: 1,
      reasons: new Set(["disk_shortage"]),
      spaceNeededBytes: 3.4e9,
      destinationFreeBytes: 1.2e9,
      scratchFreeBytes: 2e9,
      destinationShort: false,
      scratchShort: true,
      drive: "D:",
      movable: false,
      seconds: 1500,
      secondsGuessed: false,
      executionLimitSeconds: 28_800,
    });
    render(<ExportQuestionDialog />);
    void askQuestion(question, { projectDir: "p" });
    const dialog = await screen.findByRole("dialog", { name: "Not enough working space" });
    await applyAppStyles();
    expectNormalWhite(within(dialog).getByText(/keeps temporary files while it exports/));
    expectNormalWhite(within(dialog).getByText(/Free up some space on the drive/));
  });

  it("the question asked when an export makes no progress, and the line for a chip turned off, in the chat's export card", async () => {
    __setExportFlag("quick_export", true);
    localStorage.setItem(CHIP_PREF_KEY, "off");
    made.rows = [
      {
        job_id: "job-1",
        filename: "film.mp4",
        destPath: "/out/film.mp4",
        projectDir: "/proj",
        state: "running",
        startedAt: 1_000_000,
        encoder: "amd",
      },
    ];
    useEditor.setState({ store: { projectDir: "/proj" } as unknown as ProjectStoreAccess });
    act(() => {
      useExportJob.getState().beginLive("job-1");
      useExportJob.getState().setLiveAsking("job-1", true);
    });
    render(<ExportCard />);
    await applyAppStyles();
    const group = screen.getByRole("group", { name: "export made no progress" });
    expectNormalWhite(group.firstElementChild!);
    expectNormalWhite(screen.getByText(CHIP_TURNED_OFF_LINE));
    // What the export runs on is a detail of the card, not a sentence to the person: it keeps the card's small grey.
    expectSmallGrey(screen.getByText(/^Using your graphics chip/));
  });

  it("why an export stopped and what can be done, in the chat's export card, beside how long another took, which stays small and grey", async () => {
    const row = {
      destPath: "/out/film.mp4",
      projectDir: "/proj",
      state: "failed" as const,
      startedAt: 1_000_000,
      canRetry: true as const,
    };
    made.rows = [
      {
        ...row,
        job_id: "job-1",
        filename: "one.mp4",
        error: "Error while filtering: Cannot allocate memory",
      },
      {
        ...row,
        job_id: "job-2",
        filename: "two.mp4",
        error: "ENOSPC: no space left on device",
        note: "Could not start again: an export to two.mp4 is already queued or running",
      },
      {
        ...row,
        job_id: "job-3",
        filename: "three.mp4",
        state: "done",
        startedAt: Date.now() - 252_000,
        endedAt: Date.now(),
      },
    ];
    useEditor.setState({ store: { projectDir: "/proj" } as unknown as ProjectStoreAccess });
    render(<ExportCard />);
    await applyAppStyles();
    for (const failure of screen.getAllByTestId("export-card-failure")) expectNormalWhite(failure);
    expectNormalWhite(screen.getByText(/^Try again uses a gentler setting/));
    expectNormalWhite(screen.getByTestId("export-card-lower"));
    expectNormalWhite(screen.getByText(SAVE_ELSEWHERE_LINE));
    expectNormalWhite(screen.getByText(/^Could not start again:/));
    expectSmallGrey(screen.getByText(/^Took 4 min/));
  });

  it("the graphics chip's notice in the Export dialog", async () => {
    const report = {
      facts: { found: true, pref: "off" },
      turnOn: vi.fn(),
    } as unknown as ChipRowReport;
    render(<ChipNotice report={report} />);
    await applyAppStyles();
    expectNormalWhite(screen.getByTestId("chip-notice"));
  });

  it("the export list's reason for a failure", async () => {
    made.rows = [
      {
        job_id: "made-1",
        filename: "made.mp4",
        destPath: "/out/made.mp4",
        projectDir: "/proj",
        state: "failed",
        startedAt: 1_000_000,
        error: "ENOSPC: no space left on device",
      },
    ];
    render(<ExportQueuePane />);
    await applyAppStyles();
    expectNormalWhite(
      screen.getByText(describeFailureHere("ENOSPC: no space left on device", false)),
    );
  });
});

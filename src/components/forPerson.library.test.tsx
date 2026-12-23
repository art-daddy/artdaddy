// The project screen's sentences for the person are drawn in the reply's normal white letters (backlog#922): the empty
// stage, what the stage says while a preview copy is made or a file is offline, the source monitor that cannot show a
// file, the inspector and timeline with nothing in them, the library with no project, the speech model's download and
// failure, and the speech job's notes. Each check reads the style the words are drawn in, with the app's real
// stylesheet (test/renderedStyle.ts), inside the stage that holds them where the app puts them there; the counter and
// the labels beside them keep their small grey.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

// The real compositor needs WebGL; the stand-in keeps what the stage lays over it.
vi.mock("./PreviewCanvas", () => ({
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("./StageOverlay", () => ({ default: () => null }));
vi.mock("../preview/h264Support", () => ({ highH264DecodesCorrectly: vi.fn(async () => false) }));

import { clearSourceUrlCache, setAssetAccessGrant, setAssetUrlConverter } from "../preview/resolve";
import { useEditor } from "../store/editor";
import {
  clearModelDownload,
  reportModelDownload,
  setModelDownloadFailure,
  setModelNextAttemptAt,
} from "../store/modelDownload";
import { useProxyJobs } from "../store/proxyJobs";
import { __resetSpeechJobs, useSpeechJobs, type SpeechJob } from "../store/speechJobs";
import { applyAppStyles, expectNormalWhite, expectSmallGrey } from "../test/renderedStyle";
import { MemFs } from "../test/timelineKit";
import type { Timeline } from "../timeline/model";
import { CANCEL_NOTE } from "../tools/slowNote";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { WHISPER_MODELS } from "../tools/transcribe";
import ImportProgress from "./ImportProgress";
import Inspector from "./Inspector";
import ProjectSidebar from "./ProjectSidebar";
import SpeechChip from "./SpeechChip";
import StagePanel from "./StagePanel";
import TimelineEditor from "./TimelineEditor";

const INITIAL_EDITOR = useEditor.getState();

// Two clips meeting at frame 60 of a 30 fps timeline.
const cut = {
  units: "frames",
  canvas: { width: 160, height: 90, fps: 30 },
  tracks: [
    {
      id: "v1",
      kind: "video",
      z: 0,
      clips: [
        {
          id: "a",
          kind: "video",
          media_ref: "a.mp4",
          source_in: 0,
          source_out: 600,
          timeline_in: 0,
          timeline_out: 60,
        },
        {
          id: "b",
          kind: "video",
          media_ref: "b.mp4",
          source_in: 0,
          source_out: 600,
          timeline_in: 60,
          timeline_out: 90,
        },
      ],
    },
  ],
} as unknown as Timeline;

beforeEach(() => {
  localStorage.clear();
  useProxyJobs.setState({ jobs: [] });
  __resetSpeechJobs();
});
afterEach(() => {
  cleanup();
  useEditor.setState(INITIAL_EDITOR, true);
  useProxyJobs.setState({ jobs: [] });
  __resetSpeechJobs();
  clearModelDownload();
  setModelDownloadFailure(null);
  setModelNextAttemptAt(null);
});

describe("the project screen: a sentence for the person is drawn like the reply", () => {
  it("the empty stage of a new project", async () => {
    render(<StagePanel projectId="p1" />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Click to browse, or drop a file here"));
    expectNormalWhite(screen.getByText("Or ask the agent to build something."));
  });

  it("the stage while a preview copy is made and a file is offline, beside the copy's counter", async () => {
    act(() => {
      useProxyJobs.getState().begin("library/a.mov", "first.mov", ["a.mp4"], 0);
      useProxyJobs.getState().begin("library/b.mov", "second.mov", ["b.mp4"], 0);
    });
    useEditor.setState({ timeline: cut, playhead: 0, mediaOffline: ["a.mp4"] });
    render(<StagePanel projectId="p1" />);
    await applyAppStyles();
    expectNormalWhite(screen.getByTitle("first.mov"));
    expectNormalWhite(screen.getByText("You can keep editing."));
    expectNormalWhite(screen.getByText(/Media offline: a\.mp4/));
    // Which of the copies this is: a detail beside the sentence, kept small and grey.
    expectSmallGrey(screen.getByText(/\(1 of 2\)/));
  });

  it("the stage while imported media is processed", async () => {
    useEditor.setState({ timeline: cut, playhead: 0, importing: true });
    render(<StagePanel projectId="p1" />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Processing imported media…"));
  });

  it("the source monitor over the stage when it cannot show a file", async () => {
    const dir = "C:/qa/white-text";
    const fs = new MemFs();
    await fs.writeTextFile(joinPath(dir, "library/source.mp4"), "original media");
    await fs.writeTextFile(
      joinPath(dir, "internals", "library.json"),
      JSON.stringify({
        clips: [{ id: "media_source", kind: "video", path: "library/source.mp4" }],
      }),
    );
    clearSourceUrlCache();
    setAssetAccessGrant(async () => {});
    setAssetUrlConverter((file) => `asset://${file}`);
    useEditor.setState({
      store: new ProjectStoreAccess(dir, fs),
      mediaTabs: [{ ref: "media_source", transient: false }],
      activeMediaTab: "media_source",
    });
    render(<StagePanel projectId="p1" />);
    const line = await screen.findByText("Couldn't resolve this file.");
    await applyAppStyles();
    expectNormalWhite(line);
  });

  it("the inspector with no timeline, and a clip that has no clip before it for a transition", async () => {
    const view = render(<Inspector />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("No clip selected."));
    view.unmount();
    const one = {
      canvas: { width: 1080, height: 1920, fps: 30 },
      tracks: [
        {
          id: "v1",
          kind: "video",
          clips: [{ id: "c1", source: "a.mp4", timeline_in: 0, timeline_out: 60 }],
        },
      ],
    } as unknown as Timeline;
    useEditor.setState({ timeline: one, selection: "c1" });
    render(<Inspector />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Needs a clip before it on the same track."));
  });

  it("the timeline with no timeline, and with no tracks", async () => {
    const view = render(<TimelineEditor />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^No timeline yet/));
    view.unmount();
    useEditor.setState({ timeline: { ...cut, tracks: [] } as Timeline });
    render(<TimelineEditor />);
    await applyAppStyles();
    expectNormalWhite(screen.getByText("Empty — no tracks."));
  });

  it("the library with no project open", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <ProjectSidebar />
      </MemoryRouter>,
    );
    await applyAppStyles();
    expectNormalWhite(screen.getByText(/^No project open/));
  });

  it("the speech model's download, and its failure", async () => {
    const total = WHISPER_MODELS.small.bytes;
    reportModelDownload(Math.round(total * 0.4), total);
    const view = render(<ImportProgress />);
    await applyAppStyles();
    const download = screen.getByTestId("model-download");
    expectNormalWhite(within(download).getByText(/^Downloading the speech model/));
    expectNormalWhite(within(download).getByText(/only happens when you start the app/));
    view.unmount();
    clearModelDownload();
    setModelDownloadFailure("server_busy");
    render(<ImportProgress />);
    await applyAppStyles();
    const failure = screen.getByTestId("model-failure");
    for (const words of [
      "Could not download the speech model.",
      "The download site is busy.",
      "Speech features wait until the model is downloaded.",
    ]) {
      expectNormalWhite(within(failure).getByText(words));
    }
  });
});

describe("the speech job's chip: what it says to the person", () => {
  // A run of a 20-minute file that has been going for 20 s, as the chip's own tests build it.
  function job(id: string, over: Partial<SpeechJob> = {}): SpeechJob {
    const now = Date.now();
    return {
      id,
      purpose: "index",
      label: "Interview 2.mp4",
      work: [],
      spanS: 1200,
      phase: "running",
      stop: null,
      enqueuedAt: now - 20_000,
      startedAt: now - 20_000,
      firstWordsAt: now - 15_000,
      endedAt: null,
      doneS: 0,
      rate: null,
      etaS: null,
      facts: {
        backend: "gpu",
        gpuHeld: false,
        noGpu: false,
        cores: 4,
        threads: 2,
        exportsBusy: false,
      },
      ...over,
    } as SpeechJob;
  }
  const openPopover = () => {
    fireEvent.click(screen.getByTestId("speech-chip"));
    return within(screen.getByTestId("speech-popover"));
  };

  it("a run that was stopped", async () => {
    act(() =>
      useSpeechJobs
        .getState()
        .add(job("gone", { phase: "stopped", stop: "cancelled", endedAt: Date.now() })),
    );
    render(<SpeechChip />);
    const popover = openPopover();
    await applyAppStyles();
    const head = popover.getByText("Stopped transcribing Interview 2.mp4.");
    expectNormalWhite(head);
    expectNormalWhite(head.nextElementSibling!);
  });

  it("a slow run's note and how to cancel it, beside the labels of its facts", async () => {
    const doneS = 1200 * 0.48;
    act(() =>
      useSpeechJobs.getState().add(
        job("a", {
          doneS,
          rate: 1 / 0.3,
          etaS: (1200 - doneS) / 0.3,
          facts: {
            backend: "cpu",
            gpuHeld: false,
            noGpu: false,
            cores: 4,
            threads: 2,
            exportsBusy: false,
          },
        }),
      ),
    );
    render(<SpeechChip />);
    const popover = openPopover();
    await waitFor(() => popover.getByText(/^Slow: this will take a while/));
    await applyAppStyles();
    expectNormalWhite(popover.getByText(/^Slow: this will take a while/));
    expectNormalWhite(popover.getByText(CANCEL_NOTE));
    expectSmallGrey(popover.getByText("Speed"));
  });
});

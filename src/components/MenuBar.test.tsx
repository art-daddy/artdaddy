import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ed = {
  selection: null as string | null,
  clipboard: null as unknown,
  dirty: false as boolean,
  zoom: 40,
  playhead: 2,
  timeline: { canvas: { width: 1920, height: 1080, fps: 30 } },
  undo: vi.fn(),
  redo: vi.fn(),
  copyClip: vi.fn(),
  pasteClip: vi.fn(),
  deleteClips: vi.fn(),
  duplicateClip: vi.fn(),
  splitClip: vi.fn(),
  setZoom: vi.fn(),
};
vi.mock("../store/editor", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useEditor: Object.assign((sel: any) => sel(ed), { getState: () => ed }),
}));

const proj = {
  projects: [{ id: "p1", name: "Alpha", path: "" }],
  create: vi.fn(),
  refresh: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  removePermanently: vi.fn(),
};
vi.mock("../store/projects", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useProjects: (sel?: any) => (sel ? sel(proj) : proj),
}));

// Clerk cannot run in this webview at all; MenuBar drives sign-in through the desktop-auth
// flow instead (system browser + deep-link handoff), gated on the same auth store ChatView uses.
const authState = vi.hoisted(() => ({
  status: "locked" as "locked" | "unlocked",
  markLocked: vi.fn(),
  profile: null as {
    display_name: string;
    email: string;
    image_url: string;
    user_id: string;
  } | null,
}));
vi.mock("../store/auth", () => ({
  useAuth: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sel: any) => sel(authState),
    { getState: () => authState },
  ),
}));
const startDesktopSignIn = vi.hoisted(() => vi.fn());
const signOutDesktop = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../api/desktopAuth", () => ({ startDesktopSignIn, signOutDesktop }));

import MenuBar from "./MenuBar";
import { usePanes } from "../store/panes";
import { BRAND } from "../brand";
import { useExportJob } from "../store/exportJob";
import { __resetSpeechJobs, useSpeechJobs } from "../store/speechJobs";
import { useMcpPanel } from "../store/mcpPanel";
import { useProjectNotice } from "../store/projectNotice";
import { unknownParams } from "../contract/params";
import { plainFailure } from "../timeline/exportWords";
import { __setExportFlag } from "../api/exportFlags";
import { SECTIONS, SHORTCUTS, shortcutLabels } from "../timeline/shortcuts";
import { useChat } from "../store/chat";
import { creditWallFromBody } from "../api/creditWall";
import { identityEpoch } from "../api/identity";
import { clearUsage, refreshUsage } from "../api/usage";
import BillingNavigator from "../billing/BillingNavigator";
import { __resetBillingRequests } from "../billing/returnLink";
import { useBilling } from "../billing/store";
import { samples } from "../test/billingKit";

type ToolReply = {
  ok: boolean;
  error?: string;
  saved_to?: string;
  job_id?: string;
  declined?: boolean;
};
const runTool = vi.fn(async (name: string, args: Record<string, unknown>): Promise<ToolReply> => {
  const unknown = unknownParams(name, args);
  return unknown.length
    ? { ok: false, error: `${name}: unknown param(s) ${unknown.join(", ")}` }
    : { ok: true, saved_to: "alpha.mp4" };
});
vi.mock("../tools/host", () => ({ openToolHost: () => ({ run: runTool }) }));

const whenExportEnds = vi.fn();
const cancelExport = vi.fn();
vi.mock("../timeline/exportQueue", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  whenExportEnds: (id: string) => whenExportEnds(id),
  cancelExport: (id: string) => cancelExport(id),
}));

function Loc() {
  const l = useLocation();
  return <div data-testid="loc">{l.pathname}</div>;
}

function renderBar(path = "/p/test") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <MenuBar />
      <Loc />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  ed.selection = null;
  ed.clipboard = null;
  ed.dirty = false;
  authState.status = "locked";
  useExportJob.getState().reset(); // a module-level job would leak a finished render between tests
  __setExportFlag("quick_route", false); // the cases here mean the 0.28.0 dialog; MenuBar.quickRoute.test.tsx has the new view's
  __resetSpeechJobs();
  proj.create.mockResolvedValue({ id: "pNew" });
});

describe("MenuBar", () => {
  it("renders the top-level menus", () => {
    renderBar();
    for (const m of ["File", "Edit", "View", "Window", "Help"]) {
      expect(screen.getByRole("button", { name: m })).toBeInTheDocument();
    }
  });

  it("shows an Unsaved badge when the editor is dirty with a project open", () => {
    ed.dirty = true;
    renderBar("/p/test");
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });

  it("hides the Unsaved badge when the timeline is clean", () => {
    ed.dirty = false;
    renderBar("/p/test");
    expect(screen.queryByText("Unsaved")).not.toBeInTheDocument();
  });

  // The chip moved from this bar to the status bar at the bottom (20 Nov 2026): what it showed is StatusBar.test.tsx's.
  it("does not draw the speech chip: the status bar at the bottom does", () => {
    useSpeechJobs.getState().add({
      id: "a",
      purpose: "index",
      label: "Interview 2.mp4",
      work: [],
      spanS: 1200,
      phase: "running",
      stop: null,
      enqueuedAt: Date.now() - 60_000,
      startedAt: Date.now() - 60_000,
      firstWordsAt: Date.now() - 50_000,
      endedAt: null,
      doneS: 576,
      rate: 1 / 0.3,
      etaS: 2080,
      facts: {
        backend: "cpu",
        gpuHeld: false,
        noGpu: true,
        cores: 4,
        threads: 2,
        exportsBusy: true,
      },
    });
    renderBar("/p/test");
    expect(screen.queryByTestId("speech-chip")).not.toBeInTheDocument();
  });

  it("creates a project via File → New, with the canvas left to the first clip (Auto)", async () => {
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("New Project…"));
    fireEvent.change(screen.getByPlaceholderText(/Project name/), { target: { value: "Reel" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(proj.create).toHaveBeenCalledWith("Reel", "auto", undefined, undefined),
    );
    await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/p/pNew"));
  });

  it.each(["9:16", "16:9", "1:1"])(
    "File → New keeps an aspect that was chosen: %s",
    async (shape) => {
      renderBar("/");
      fireEvent.click(screen.getByRole("button", { name: "File" }));
      fireEvent.click(screen.getByText("New Project…"));
      fireEvent.change(screen.getByPlaceholderText(/Project name/), { target: { value: "Reel" } });
      fireEvent.change(screen.getByLabelText("Aspect"), { target: { value: shape } });
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() =>
        expect(proj.create).toHaveBeenCalledWith("Reel", shape, undefined, undefined),
      );
    },
  );

  it("cancels the New dialog", () => {
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("New Project…"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByPlaceholderText(/Project name/)).not.toBeInTheDocument();
  });

  it("File → Export Video tells the person roughly how long it will take, from the open project", async () => {
    const { emptyTimeline } = await import("../timeline/model");
    const { summarizeRenderWorkload } = await import("../timeline/renderPlan");
    const { EXPORT_SPEED_REVISION } = await import("../timeline/exportOptions");
    const timeline = emptyTimeline(1920, 1080, 30);
    timeline.tracks = [
      {
        id: "video",
        kind: "video",
        z: 0,
        clips: [
          {
            id: "a",
            kind: "video",
            media_ref: "media_a",
            source_in: 0,
            source_out: 3600,
            timeline_in: 0,
            timeline_out: 3600,
          },
        ],
      },
    ];
    const before = ed.timeline;
    ed.timeline = timeline as never;
    try {
      useExportJob.setState({
        calibrations: [
          {
            workload: summarizeRenderWorkload(timeline),
            output: { width: 1920, height: 1080, fps: 30 },
            quality: "medium",
            engine: "file-sequence-v1",
            encoder: "x264-crf",
            revision: EXPORT_SPEED_REVISION,
            elapsedSeconds: 240,
            finalBytes: 90_000_000,
            memoryBytes: null,
            temporaryBytes: null,
          },
        ],
      });
      renderBar("/p/test");
      fireEvent.click(screen.getByRole("button", { name: "File" }));
      fireEvent.click(screen.getByText("Export Video (.mp4)…"));
      expect(screen.getByLabelText("export estimate")).toHaveTextContent(
        "Expected: about 4 min, a file of about 90 MB, from earlier exports on this PC.",
      );
    } finally {
      ed.timeline = before;
      useExportJob.setState({ calibrations: [] });
    }
  });

  it("File → Export Video renders through the SAME `export` tool the agent uses", async () => {
    // The point of the assertion is the delegation: a second, menu-only renderer
    // would drift from the agent's. Asserting the menu item exists would not catch that.
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Export Video (.mp4)…"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() =>
      expect(runTool).toHaveBeenCalledWith(
        "export",
        { advanced: { resolution: "source", file_size: "balanced" } },
        expect.anything(),
      ),
    );
    await waitFor(() => expect(screen.getByText(/Saved alpha\.mp4/)).toBeInTheDocument());
  });

  describe("a queued render is followed to its real end", () => {
    // `export` returns as soon as the render is QUEUED. Reading that as the outcome put the bar
    // at 100% and said "Saved" while ffmpeg was still encoding — and told the user their file
    // was ready even when the render went on to fail.
    const startExport = async () => {
      renderBar("/p/test");
      fireEvent.click(screen.getByRole("button", { name: "File" }));
      fireEvent.click(screen.getByText("Export Video (.mp4)…"));
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
    };

    beforeEach(() => {
      runTool.mockResolvedValue({ ok: true, job_id: "j1", saved_to: "alpha.mp4" });
    });

    it("does not claim the file is saved while the render is still going", async () => {
      let settle: (r: unknown) => void = () => {};
      whenExportEnds.mockReturnValue(new Promise((r) => (settle = r)));
      await startExport();

      await waitFor(() => expect(whenExportEnds).toHaveBeenCalledWith("j1"));
      expect(screen.queryByText(/Saved alpha\.mp4/)).not.toBeInTheDocument();
      expect(useExportJob.getState().phase).not.toBe("done");

      settle({ state: "done", destPath: "C:/out/alpha.mp4" });
      await waitFor(() => expect(useExportJob.getState().phase).toBe("done"));
    });

    it("reports a render that failed AFTER it was queued", async () => {
      whenExportEnds.mockResolvedValue({ state: "failed", error: "no such encoder" });
      await startExport();

      await waitFor(() => expect(useExportJob.getState().phase).toBe("failed"));
      expect(useExportJob.getState().error).toMatch(/no such encoder/);
      expect(screen.queryByText(/Saved alpha\.mp4/)).not.toBeInTheDocument();
    });

    it("reports a render cancelled from the queue as cancelled, not delivered", async () => {
      whenExportEnds.mockResolvedValue({ state: "cancelled" });
      await startExport();

      await waitFor(() => expect(useExportJob.getState().phase).toBe("cancelled"));
      expect(screen.queryByText(/Saved alpha\.mp4/)).not.toBeInTheDocument();
    });

    // The render belongs to the export queue (UJ-022), so the dialog's Cancel has to reach it there.
    it("Cancel in the dialog stops the queued render", async () => {
      cancelExport.mockClear();
      whenExportEnds.mockReturnValue(new Promise(() => {}));
      await startExport();
      await waitFor(() => expect(whenExportEnds).toHaveBeenCalledWith("j1"));

      useExportJob.getState().abort?.();

      await waitFor(() => expect(cancelExport).toHaveBeenCalledWith("j1"));
    });

    it("prefers the queue's real destination over the tool's bare filename", async () => {
      whenExportEnds.mockResolvedValue({ state: "done", destPath: "D:/films/alpha.mp4" });
      await startExport();

      await waitFor(() => expect(useExportJob.getState().savedTo).toBe("D:\\films\\alpha.mp4"));
    });

    // Between the Save As and the tool's answer the queue holds nothing, yet the export is under way: a quit asks first, and its Quit stops the
    // export here (review round 1 of art-daddy/artdaddy#295). One the queue admitted as it stopped is the quit's to cancel, not the dialog's too.
    it("holds the export as preparing until the tool answers, and a quit's stop reaches the tool's call", async () => {
      const { exportsInFlight } = await import("../timeline/exportQueue");
      const { stopPreparations } = await import("../timeline/exportPreparation");
      cancelExport.mockClear();
      let answer: (reply: ToolReply) => void = () => undefined;
      let signal: AbortSignal | undefined;
      runTool.mockImplementationOnce(
        (_name: string, _args: Record<string, unknown>, ctx?: { signal?: AbortSignal }) => {
          signal = ctx?.signal;
          return new Promise<ToolReply>((resolve) => (answer = resolve));
        },
      );
      await startExport();
      await waitFor(() => expect(signal).toBeDefined());
      expect(exportsInFlight()).toBe(true);
      const stopped = stopPreparations();
      expect(signal?.aborted).toBe(true);
      answer({ ok: true, job_id: "j1", saved_to: "alpha.mp4" });
      await stopped;
      expect(exportsInFlight()).toBe(false);
      await waitFor(() => expect(useExportJob.getState().phase).toBe("cancelled"));
      expect(cancelExport).not.toHaveBeenCalled();
    });
  });

  // An Export pressed before the app's look at the graphics chip has answered waits for that look (art-daddy/backlog#750). With the
  // dialog closed, the top bar is what is left of the export: it says what the export is waiting for, and goes back to the
  // export's own progress once the look has answered.
  it("with the dialog closed, the top bar says the export is waiting for the chip look, then goes back to its progress (art-daddy/backlog#750)", () => {
    renderBar("/p/test");
    act(() => {
      useExportJob.getState().begin(() => {});
      useExportJob.getState().setCheckingChip(true);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    const badge = screen.getByRole("button", { name: "export progress" });
    expect(badge).toHaveTextContent("Checking this PC's graphics chip\u2026");

    act(() => useExportJob.getState().setCheckingChip(false));
    expect(badge).toHaveTextContent("Exporting\u2026");
    expect(badge).not.toHaveTextContent("graphics chip");
  });

  it("with the dialog closed, the top bar says the export is waiting for the sign-in check, then goes back to its progress (art-daddy/backlog#1143)", () => {
    renderBar("/p/test");
    act(() => {
      useExportJob.getState().begin(() => {});
      useExportJob.getState().setCheckingSignIn(true);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    const badge = screen.getByRole("button", { name: "export progress" });
    expect(badge).toHaveTextContent("Checking your sign-in\u2026");

    act(() => useExportJob.getState().setCheckingSignIn(false));
    expect(badge).toHaveTextContent("Exporting\u2026");
    expect(badge).not.toHaveTextContent("sign-in");
  });

  it("sends the chosen delivery settings, not the defaults", async () => {
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Export Video (.mp4)…"));
    fireEvent.change(screen.getByLabelText("resolution"), { target: { value: "720p" } });
    fireEvent.change(screen.getByLabelText("quality"), { target: { value: "low" } });
    fireEvent.change(screen.getByLabelText("frame rate"), { target: { value: "24" } });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() =>
      expect(runTool).toHaveBeenCalledWith(
        "export",
        expect.objectContaining({
          advanced: { resolution: "720p", file_size: "smaller", frame_rate: 24 },
        }),
        expect.anything(),
      ),
    );
  });

  // The Resolution list is for the open project: Same as project and only the sizes smaller than it (here the editor is the mock above, read through the dialog's own selectors).
  it("File → Export Video lists Same as project and only the sizes smaller than the open project", () => {
    const before = ed.timeline;
    ed.timeline = { canvas: { width: 1280, height: 720, fps: 30 } };
    try {
      renderBar("/p/test");
      fireEvent.click(screen.getByRole("button", { name: "File" }));
      fireEvent.click(screen.getByText("Export Video (.mp4)…"));
      const listed = Array.from((screen.getByLabelText("resolution") as HTMLSelectElement).options);
      expect(listed.map((option) => option.value)).toEqual(["source", "480p"]);
      expect(screen.queryByText(/never upscales/i)).not.toBeInTheDocument();
    } finally {
      ed.timeline = before;
    }
  });

  it("omits the frame rate entirely when the project's own rate is kept", async () => {
    // Sending `frame_rate: null` would fail the contract's integer type; the setting must be absent.
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Export Video (.mp4)…"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
    const [name, call] = runTool.mock.calls[0];
    expect(name).toBe("export");
    expect(call).toEqual({ advanced: { resolution: "source", file_size: "balanced" } });
    expect("frame_rate" in (call.advanced as object)).toBe(false);
    expect("fps" in call).toBe(false);
  });

  it("surfaces an export failure instead of reporting success", async () => {
    runTool.mockResolvedValueOnce({ ok: false, error: "no clips to render" } as never);
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Export Video (.mp4)…"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() =>
      expect(screen.getByTestId("export-error").textContent).toBe(plainFailure("render_failed")),
    );
    expect(screen.getByTestId("export-error")).toBeVisible();
    // the text the tool answered with is one click away, under Show details, and not on the face of the dialog
    expect(screen.getByText("no clips to render")).not.toBeVisible();
    expect(screen.queryByText(/Saved to/)).not.toBeInTheDocument();
  });

  // Pressing Cancel on a question (not enough memory, say) is the person's own choice: the export
  // dialog says Cancelled, not Failed with an error nobody caused.
  it("says Cancelled, not Failed, when the person declined the question the export asked", async () => {
    runTool.mockResolvedValueOnce({
      ok: false,
      error: "export cancelled before submission",
      declined: true,
    } as never);
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Export Video (.mp4)…"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(useExportJob.getState().phase).toBe("cancelled"));
    expect(useExportJob.getState().error).toBeNull();
    expect(screen.queryByText(/cancelled before submission/)).not.toBeInTheDocument();
  });

  it("export is disabled with no project open", () => {
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(screen.getByText("Export Video (.mp4)…").closest("button")).toBeDisabled();
  });

  it("opens an existing project, and renames/deletes from the Open dialog", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("Beta");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Open Project…"));
    expect(proj.refresh).toHaveBeenCalled();
    fireEvent.click(screen.getByTitle("Rename"));
    // The rename box opens once the system has been asked to call the person (lib/confirm.ts), a moment later.
    await waitFor(() => expect(proj.rename).toHaveBeenCalledWith("p1", "Beta"));
    fireEvent.click(screen.getByTitle("Delete"));
    await waitFor(() => expect(proj.remove).toHaveBeenCalledWith("p1"));
    fireEvent.click(screen.getByText("Alpha"));
    expect(screen.getByTestId("loc").textContent).toBe("/p/p1");
  });

  it("offers an explicit permanent delete when trashing fails (R12)", async () => {
    proj.remove.mockResolvedValueOnce({ trashFailed: true, error: "nope" });
    vi.spyOn(window, "confirm").mockReturnValue(true); // confirm BOTH the trash + permanent prompts
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Open Project…"));
    fireEvent.click(screen.getByTitle("Delete"));
    await waitFor(() => expect(proj.removePermanently).toHaveBeenCalledWith("p1"));
  });

  it("Edit menu runs the editor actions", () => {
    ed.selection = "c1";
    ed.clipboard = { clip: {} };
    renderBar("/p/test");
    const openEdit = () => fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    openEdit();
    fireEvent.click(screen.getByText("Undo"));
    expect(ed.undo).toHaveBeenCalled();
    openEdit();
    fireEvent.click(screen.getByText("Redo"));
    expect(ed.redo).toHaveBeenCalled();
    openEdit();
    fireEvent.click(screen.getByText("Copy"));
    expect(ed.copyClip).toHaveBeenCalledWith("c1");
    openEdit();
    fireEvent.click(screen.getByText("Paste"));
    expect(ed.pasteClip).toHaveBeenCalled();
    openEdit();
    fireEvent.click(screen.getByText("Delete"));
    expect(ed.deleteClips).toHaveBeenCalledWith(["c1"]);
    openEdit();
    fireEvent.click(screen.getByText("Duplicate"));
    expect(ed.duplicateClip).toHaveBeenCalledWith("c1");
    openEdit();
    fireEvent.click(screen.getByText("Split at Playhead"));
    expect(ed.splitClip).toHaveBeenCalledWith("c1", 60);
    openEdit();
    fireEvent.click(screen.getByText("Cut"));
    expect(ed.deleteClips).toHaveBeenCalledWith(["c1"]);
  });

  it("View menu zooms in and out", () => {
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByText("Zoom In"));
    expect(ed.setZoom).toHaveBeenCalledWith(40 * 1.3);
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    fireEvent.click(screen.getByText("Zoom Out"));
    expect(ed.setZoom).toHaveBeenCalledWith(40 / 1.3);
  });

  // It reloaded the page, which killed the agent's turn and every job the page owns; release
  // builds now refuse reloads, so it resets the panels in place (Shell.resetLayout.test.tsx).
  it("Reset Panel Layout resets the panels in place", () => {
    renderBar("/p/test");
    const reset = vi.spyOn(usePanes.getState(), "resetLayout");
    fireEvent.click(screen.getByRole("button", { name: "Window" }));
    fireEvent.click(screen.getByText("Reset Panel Layout"));
    expect(reset).toHaveBeenCalledTimes(1);
    reset.mockRestore();
  });

  it("Help → About opens and closes", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText(`About ${BRAND.displayName}`));
    expect(screen.getByText(/AI video editor/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText(/AI video editor/)).not.toBeInTheDocument();
  });

  it("Help → About → Open-source licenses shows the licenses in place of About, and Close leaves both", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText(`About ${BRAND.displayName}`));
    fireEvent.click(screen.getByRole("button", { name: "Open-source licenses" }));
    expect(screen.getByRole("heading", { name: "Open-source licenses" })).toBeInTheDocument();
    expect(screen.queryByText(/AI video editor/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("heading", { name: "Open-source licenses" })).not.toBeInTheDocument();
  });

  // The MCP panel's own Close used to clear another dialog's flag and do nothing: only Esc or a click outside closed it.
  it("the Connect an AI agent dialog's Close button closes it", async () => {
    useMcpPanel.setState({ open: true });
    renderBar();
    expect(await screen.findByText("Connect an AI agent")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText("Connect an AI agent")).not.toBeInTheDocument());
    expect(useMcpPanel.getState().open).toBe(false);
  });

  // The server-override control used to live in the (now-deleted) legacy SignInDialog;
  // it moved into About so the capability survives Clerk becoming the only auth door.
  it("About → Server lets you point the app at a different backend", () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText(`About ${BRAND.displayName}`));
    fireEvent.click(screen.getByText("Server"));
    fireEvent.change(screen.getByLabelText("Server address"), {
      target: { value: "https://staging.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use this server" }));
    expect(screen.getByText(/Now using https:\/\/staging\.example\.com/)).toBeInTheDocument();
  });

  it("About has no Server box in the testers' app, which keeps to the server it was built for", () => {
    vi.stubGlobal("__ARTDADDY_BUILD__", { production: false, tester: true });
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText(`About ${BRAND.displayName}`));
    expect(screen.getByText(/Timeline contract/)).toBeInTheDocument();
    expect(screen.queryByText("Server")).not.toBeInTheDocument();
  });

  it("offers the profile and the way out from the account menu", () => {
    // Signing IN is no longer reachable from here: the app is gated, so a signed-out user
    // never sees the menu bar at all.
    authState.status = "unlocked";
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: /account/i }));
    expect(screen.getByRole("menuitem", { name: "Profile" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeInTheDocument();
  });

  it("shows a Sign out control that clears the session when signed in", async () => {
    authState.status = "unlocked";
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: /account/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(signOutDesktop).toHaveBeenCalledOnce());
    expect(authState.markLocked).toHaveBeenCalledOnce();
  });

  // The menu stays mounted under the sign-in screen (KeptUnderSignIn), so its state outlives the sign-out.
  it("offers Sign out again after signing back in", async () => {
    authState.status = "unlocked";
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: /account/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /account/i }));
    expect(screen.getByRole("menuitem", { name: "Sign out" })).toBeEnabled();
  });

  it("File → Close Project closes then navigates home", async () => {
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    fireEvent.click(screen.getByText("Close Project"));
    // Close Project now goes through the controlled switch (close the current project first, then
    // navigate), so the home navigation lands a tick later.
    await waitFor(() => expect(screen.getByTestId("loc").textContent).toBe("/"));
  });
});

// Driving the shipped app on macOS showed Cmd+0 toggling the library while Cmd+Alt+A and
// Cmd+Alt+0 did nothing at all. Option is a TEXT modifier there, so the browser reports
// e.key as "å"/"º" and matching on it could never fire. These press what macOS really sends.
describe("View shortcuts, on the keys each platform really sends", () => {
  const press = (init: KeyboardEventInit) =>
    window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  const ALL = { library: true, inspector: true, chat: true };

  beforeEach(() => usePanes.setState({ visible: { ...ALL } }));

  it("toggles the library on Ctrl+0, and back on Cmd+0", () => {
    renderBar();
    press({ ctrlKey: true, key: "0", code: "Digit0" });
    expect(usePanes.getState().visible.library).toBe(false);
    press({ metaKey: true, key: "0", code: "Digit0" });
    expect(usePanes.getState().visible.library).toBe(true);
  });

  it("toggles chat on Cmd+Alt+A although macOS reports the key as 'å'", () => {
    renderBar();
    press({ metaKey: true, altKey: true, key: "å", code: "KeyA" });
    expect(usePanes.getState().visible.chat).toBe(false);
    expect(usePanes.getState().visible.library).toBe(true);
  });

  it("toggles the inspector on Cmd+Alt+0 although macOS reports the key as 'º'", () => {
    renderBar();
    press({ metaKey: true, altKey: true, key: "º", code: "Digit0" });
    expect(usePanes.getState().visible.inspector).toBe(false);
    expect(usePanes.getState().visible.library).toBe(true); // Alt picks the inspector, not the library
  });

  it("does nothing without Ctrl or Cmd", () => {
    renderBar();
    press({ key: "0", code: "Digit0" });
    press({ altKey: true, key: "å", code: "KeyA" });
    expect(usePanes.getState().visible).toEqual(ALL);
  });
});

// The sheet claims "a key listed on this sheet is the key that fires"; TimelineEditor.shortcuts.test.tsx proves each
// key acts. This proves the person can find every one: an entry whose section the sheet does not draw, or whose keys it
// leaves out, is a shortcut nobody learns.
describe("Edit → Keyboard Shortcuts…", () => {
  const open = () => {
    renderBar();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.click(screen.getByText("Keyboard Shortcuts…"));
    return screen.getByText(/Shortcuts work while the timeline has focus/).parentElement!;
  };

  it("lists every shortcut once, under its own section, with every key that fires it and its note", () => {
    const sheet = open();
    expect(
      within(sheet)
        .getAllByRole("heading")
        .map((h) => h.textContent),
    ).toEqual([...SECTIONS]);
    for (const s of SHORTCUTS) {
      const row = within(sheet).getByText(s.label).closest("li")!;
      expect(row.closest("section")!.querySelector("h3")!.textContent, s.id).toBe(s.section);
      const keys = [...row.querySelectorAll("kbd")].map((k) => k.textContent);
      expect(keys, s.id).toEqual(shortcutLabels(s.id));
      expect(keys.length, s.id).toBe(s.combos.length);
      if (s.note) expect(row.textContent, s.id).toContain(s.note);
    }
    expect(within(sheet).getAllByRole("listitem")).toHaveLength(SHORTCUTS.length);
  });

  it("goes away on Close", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(
      screen.queryByText(/Shortcuts work while the timeline has focus/),
    ).not.toBeInTheDocument();
  });
});

describe("Help → Report a Problem…", () => {
  const sendFeedback = vi.fn();
  const real = useChat.getState().sendFeedback;
  beforeEach(() => {
    sendFeedback.mockReset();
    useChat.setState({ sendFeedback } as never);
  });
  afterEach(() => useChat.setState({ sendFeedback: real }));
  const report = (note: string) => {
    renderBar("/p/test");
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    fireEvent.click(screen.getByText("Report a Problem…"));
    fireEvent.change(screen.getByRole("textbox", { name: "What went wrong?" }), {
      target: { value: note },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
  };

  it("sends what the person typed, closes, and says it was sent", async () => {
    sendFeedback.mockResolvedValue(true);
    report("  The export stopped at 80%.  ");
    await waitFor(() => expect(screen.getByText("Report sent — thank you")).toBeInTheDocument());
    expect(sendFeedback).toHaveBeenCalledWith("report", { note: "The export stopped at 80%." });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the dialog and the words when the report could not be sent", async () => {
    sendFeedback.mockResolvedValue(false);
    report("The export stopped at 80%.");
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "What went wrong?" })).toHaveValue(
      "The export stopped at 80%.",
    );
    expect(screen.queryByText("Report sent — thank you")).not.toBeInTheDocument();
  });

  it("cannot be opened with no project open, since there is nothing to report on", () => {
    renderBar("/");
    fireEvent.click(screen.getByRole("button", { name: "Help" }));
    expect(screen.getByText("Report a Problem…").closest("button")).toBeDisabled();
  });
});

// The way to more credits beside the profile button (art-daddy/backlog#846). The owner's words of 19 Dec (round 4): "if a
// user doesn't have an active subscription, then the "Get more credits" button stays permanently on the top right bar. If
// there is an active subscription, then the button only shows up if the user runs out of credits". An active subscription
// is what the account says (`can_topup`: a plan that is active, or whose renewal is being retried); running out is the
// credits used up, free AI paused, or a request refused for needing more than is left, until the credits rise again. Never
// while paid plans are closed. Through the REAL balance as /usage sets it and the REAL account as /billing/state says it,
// from the payloads the server produced.
describe("Get more credits beside the profile button", () => {
  const OFFER = { name: "Get more credits" };
  const FREE = samples.usage_free_account;
  const USED_UP = { ...FREE, used: 750, remaining: 0, over: true, pause_scope: "user" };
  const PAUSED = { ...FREE, used: 120, remaining: 630, over: true, pause_scope: "global" };
  const SOME_LEFT = { ...FREE, used: 710, remaining: 40 };
  const SUBSCRIBER = samples.usage_subscriber;
  const NO_PAID = { frozen: false, plan: 0, spendable: 0, topup: 0 };
  // A paid account's limit is its free credits and what its wallet can spend, so it falls as paid credits are used.
  const SUB_USED_UP = {
    ...SUBSCRIBER,
    used: 750,
    limit: 750,
    remaining: 0,
    over: true,
    pause_scope: "user",
    wallet: NO_PAID,
  };
  const SUB_SOME_LEFT = {
    ...SUBSCRIBER,
    used: 750,
    limit: 790,
    remaining: 40,
    wallet: { frozen: false, plan: 40, spendable: 40, topup: 0 },
  };

  /** The account /billing/state answers with; null answers with an error. */
  let account: Record<string, unknown> | null = null;
  let reply: Record<string, unknown> = FREE;
  const asked: string[] = [];

  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    account = null;
    asked.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        asked.push(url);
        if (url.endsWith("/billing/state"))
          return account === null ? new Response("{}", { status: 503 }) : json(account);
        return json(reply);
      }),
    );
  });

  afterEach(() => {
    act(() => clearUsage());
    useBilling.getState().reset();
    __resetBillingRequests();
    vi.unstubAllGlobals();
    authState.profile = null;
  });

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

  async function balance(next: Record<string, unknown>): Promise<void> {
    reply = next;
    await act(async () => {
      await refreshUsage();
    });
    await settle();
  }

  /** The server refuses one request for needing 200 credits with `remaining` left. */
  function refuse(used: number, limit: number, remaining: number): void {
    act(
      () =>
        void creditWallFromBody(
          JSON.stringify({
            detail: {
              error: "credit_limit_reached",
              scope: "user",
              used,
              limit,
              remaining,
              requested: 200,
            },
          }),
          identityEpoch(),
        ),
    );
  }

  const accountReads = () => asked.filter((url) => url.includes("/billing")).length;

  it.each([
    ["no plan, with credits", FREE, samples.state_new, null, true],
    ["no plan, its credits used up", USED_UP, samples.state_new, null, true],
    [
      "no plan, refused a request for needing more than is left",
      SOME_LEFT,
      samples.state_new,
      [710, 750, 40],
      true,
    ],
    ["free AI paused for everyone", PAUSED, samples.state_new, null, true],
    ["a plan, with credits", SUBSCRIBER, samples.state_subscribed, null, false],
    ["a plan, its credits used up", SUB_USED_UP, samples.state_subscribed, null, true],
    [
      "a plan, refused a request for needing more than is left",
      SUB_SOME_LEFT,
      samples.state_subscribed,
      [750, 790, 40],
      true,
    ],
    [
      "a plan whose renewal is being retried, with credits",
      SUBSCRIBER,
      samples.state_past_due,
      null,
      false,
    ],
    ["paid plans closed", samples.usage_billing_off, samples.state_new, null, false],
  ] as const)("%s: shown is %s", async (_, usage, state, refused, shown) => {
    account = state;
    await balance(usage);
    renderBar();
    await settle();
    if (refused) refuse(refused[0], refused[1], refused[2]);
    expect(screen.queryByRole("button", OFFER) !== null).toBe(shown);
    // Signed out: nothing of it stays.
    act(() => clearUsage());
    expect(screen.queryByRole("button", OFFER)).toBeNull();
  });

  it("sits left of the profile button and opens the plans screen", async () => {
    authState.status = "unlocked";
    authState.profile = {
      display_name: "QA Person",
      email: "qa@example.com",
      image_url: "",
      user_id: "u1",
    };
    account = samples.state_new;
    await balance(FREE);
    render(
      <MemoryRouter initialEntries={["/p/test"]}>
        <MenuBar />
        <BillingNavigator />
        <Loc />
      </MemoryRouter>,
    );
    const offer = await screen.findByRole("button", OFFER);
    expect(offer.nextElementSibling).toContainElement(
      screen.getByRole("button", { name: /QA Person/ }),
    );
    fireEvent.click(offer);
    await waitFor(() => expect(screen.getByTestId("loc")).toHaveTextContent("/billing"));
  });

  it("never with paid plans closed, for every balance the server sends, and the account is never asked for", async () => {
    account = samples.state_new;
    const replies = {
      ...Object.fromEntries(Object.entries(samples).filter(([name]) => name.startsWith("usage_"))),
      used_up: USED_UP,
      paused: PAUSED,
      some_left: SOME_LEFT,
    };
    for (const [name, open] of Object.entries(replies)) {
      const closed = Object.fromEntries(
        Object.entries(open).filter(([key]) => !["billing", "wallet", "free_grant"].includes(key)),
      );
      await balance(closed);
      const top = renderBar();
      await settle();
      expect(screen.queryByRole("button", OFFER), name).toBeNull();
      top.unmount();
    }
    expect(accountReads()).toBe(0);
  });

  it("a plan's refusal for needing more than is left keeps it there until the credits rise", async () => {
    account = samples.state_subscribed;
    await balance(SUB_SOME_LEFT);
    renderBar();
    await settle();
    expect(screen.queryByRole("button", OFFER)).toBeNull();
    refuse(750, 790, 40);
    expect(screen.getByRole("button", OFFER)).toBeInTheDocument();
    await balance({ ...SUB_SOME_LEFT, used: 760, remaining: 30 }); // a little more spent: still short
    expect(screen.getByRole("button", OFFER)).toBeInTheDocument();
    await balance({ ...SUB_SOME_LEFT, limit: 1290, remaining: 540 }); // credits bought: more than before
    expect(screen.queryByRole("button", OFFER)).toBeNull();
  });

  it("follows the account: a plan bought hides it, and a plan that ended brings it back", async () => {
    account = samples.state_new;
    await balance(FREE);
    renderBar();
    expect(await screen.findByRole("button", OFFER)).toBeInTheDocument();
    account = samples.state_subscribed; // paid for in the browser: the balance shows the plan's credits
    await balance(SUBSCRIBER);
    expect(screen.queryByRole("button", OFFER)).toBeNull();
    account = samples.state_returning; // the plan ended: its credits went with it
    await balance({ ...SUBSCRIBER, limit: 750, remaining: 750, wallet: NO_PAID });
    expect(screen.getByRole("button", OFFER)).toBeInTheDocument();
  });

  it("is not shown before the account is known, and a read that failed is tried again with the next balance", async () => {
    account = null;
    await balance(FREE);
    renderBar();
    await settle();
    expect(accountReads()).toBe(1);
    expect(screen.queryByRole("button", OFFER)).toBeNull();
    account = samples.state_new;
    await balance({ ...FREE, used: 1, remaining: 749 });
    expect(accountReads()).toBe(2);
    expect(screen.getByRole("button", OFFER)).toBeInTheDocument();
  });
});

describe("what the app did by itself", () => {
  const DID = "Project changed to 1920x1080 at 24 fps to match the clip.";
  const AGAIN = "Project changed to 1080x1920 at 30 fps to match the clip.";
  const say = (line: string) => act(() => useProjectNotice.getState().notifyPassing(line));
  const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    act(() => useProjectNotice.getState().clear());
    vi.useRealTimers();
  });

  it("is said aloud and goes away by itself, and a second one has its whole time", () => {
    renderBar();
    say(DID);
    expect(screen.getByRole("status")).toHaveTextContent(DID);
    wait(3000);
    say(AGAIN);
    wait(3000);
    expect(screen.getByRole("status")).toHaveTextContent(AGAIN);
    wait(1000);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("leaves a warning standing, and goes with the project", () => {
    renderBar();
    act(() => useProjectNotice.getState().notify("A warning."));
    say(DID);
    expect(screen.getByText(DID)).toBeInTheDocument();
    wait(10_000);
    expect(screen.queryByText(DID)).toBeNull();
    expect(screen.getByText("A warning.")).toBeInTheDocument();
    say(AGAIN);
    act(() => useProjectNotice.getState().clear()); // what opening another project does
    expect(screen.queryByText(AGAIN)).toBeNull();
    // The next project's line has its whole time: the one that was taken away does not end it early.
    wait(3000);
    say(DID);
    wait(3000);
    expect(screen.getByText(DID)).toBeInTheDocument();
  });
});

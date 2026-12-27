// Save As for a video export — the desktop path only.
//
// This lives in its own file because the behaviour is gated on `platform.name === "tauri"`,
// and the existing MenuBar suite runs as "web" (jsdom has no __TAURI_INTERNALS__). Every one
// of those tests passes without ever opening a save dialog, so none of them can see this
// feature break. Mocking the platform here is the whole point of the separation.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ed = {
  selection: null as string | null,
  clipboard: null as unknown,
  dirty: false,
  zoom: 40,
  playhead: 2,
  timeline: { canvas: { fps: 30 } },
  store: {
    projectDir: "C:/Users/me/AppData/Akaru/projects/Alpha Cut",
    downloadDir: async () => "C:/Users/test/Downloads",
  },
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
  projects: [],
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

// The desktop shell. Without this the whole feature is skipped.
vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: {}, apiBaseUrl: "http://x" },
}));

const save = vi.fn(async () => "D:/Client Work/hero cut.mp4" as string | null);
vi.mock("@tauri-apps/plugin-dialog", () => ({ save }));

const runTool = vi.fn(
  async () => ({ ok: true, saved_to: "hero cut.mp4" }) as Record<string, unknown>,
);
vi.mock("../tools/host", () => ({ openToolHost: () => ({ run: runTool }) }));

// The queue is the real one. The tool host is a fake, so a test that needs a job to exist puts a real export in the
// queue itself (`startedExport`) and has the fake tool answer with its id.
vi.mock("../tools/genJobs", () => ({
  openProjectJobs: async () => ({
    begin: async () => `job-${Math.random().toString(36).slice(2, 8)}`,
    settle: async () => undefined,
  }),
}));
vi.mock("../store/jobNotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/jobNotes")>()),
  notifyJobSettled: () => undefined,
}));

// Unrelated to Save As — just satisfies MenuBar's Clerk imports so it can mount.
import MenuBar from "./MenuBar";
import { __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { __resetExportQueue, submitExport, whenExportsSettle } from "../timeline/exportQueue";
import { plainFailure } from "../timeline/exportWords";
import { onMachine } from "../test/machine";
import { ExportMemFs } from "../test/timelineKit";
import { ProjectStoreAccess } from "../tools/store";

function renderBar() {
  return render(
    <MemoryRouter initialEntries={["/p/test"]}>
      <MenuBar />
    </MemoryRouter>,
  );
}

function openExport() {
  fireEvent.click(screen.getByRole("button", { name: "File" }));
  fireEvent.click(screen.getByText("Export Video (.mp4)\u2026"));
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
}

function startExport() {
  renderBar();
  openExport();
}

/** Tear the bar down and mount a fresh one — a second export in a NEW app session, which
 *  is the only way to prove the folder was persisted rather than held in component state. */
function restartExport() {
  cleanup();
  renderBar();
  openExport();
}

// The first Export click loads the renderer on demand, which on a busy PC outlasts the one second a `waitFor` allows.
beforeAll(async () => {
  await import("../timeline/render");
});

beforeEach(() => {
  onMachine("windows"); // the folders here are Windows ones, unless a case says otherwise
  vi.clearAllMocks();
  localStorage.clear();
  useExportJob.getState().reset();
  __setExportFlag("quick_route", false); // the cases here mean the 0.28.0 dialog; MenuBar.quickRoute.test.tsx has the new view's
  __resetExportQueue();
  save.mockResolvedValue("D:/Client Work/hero cut.mp4");
  runTool.mockResolvedValue({ ok: true, saved_to: "hero cut.mp4" });
});
afterEach(async () => {
  await whenExportsSettle();
  __resetExportQueue();
});

describe("Export Video → Save As", () => {
  it("renders to the folder the user picked, through the same export tool", async () => {
    startExport();
    await waitFor(() =>
      expect(runTool).toHaveBeenCalledWith(
        "export",
        expect.objectContaining({ output_path: "D:/Client Work/hero cut.mp4" }),
        expect.anything(),
      ),
    );
    // And the result names where it actually went. The old copy said "to Downloads"
    // unconditionally, which becomes a lie the moment the user chooses anywhere else.
    await waitFor(() =>
      expect(screen.getByText(/Saved to D:\\Client Work\\hero cut\.mp4/)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Downloads/)).not.toBeInTheDocument();
  });

  it("cancelling the save dialog starts NO render and leaves no job behind", async () => {
    // The failure direction. `job.begin()` used to run before anything could refuse, so a
    // cancel here would strand the dialog in "preparing" with no ffmpeg attached to it and
    // no way to reach "done" — and `exportRunning()` would then refuse every later export.
    save.mockResolvedValue(null);
    startExport();
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(runTool).not.toHaveBeenCalled();
    expect(useExportJob.getState().phase).toBe("idle");
    // Still usable: a second attempt that goes through is not blocked by the cancelled one.
    save.mockResolvedValue("D:/Client Work/second.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
  });

  it("pre-fills the project's name, then re-opens in the folder used last time", async () => {
    startExport();
    // First time: no memory, so the tool's own default (Downloads) with the project name.
    // The stem comes from the REAL rule in render.ts, not a copy — a local copy here would
    // agree with itself while drifting from what the agent produces.
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultPath: "C:\\Users\\test\\Downloads\\Alpha Cut.mp4",
        }),
      ),
    );
    await waitFor(() => expect(runTool).toHaveBeenCalled());

    // Second time: opens where the last export landed, not back at Downloads.
    save.mockClear();
    restartExport();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: "D:\\Client Work\\Alpha Cut.mp4" }),
      ),
    );
  });

  it("pre-fills the project's TITLE, not its folder name, once the project has one", async () => {
    // The folder of a real project is an id-like slug (`summer_reel_final_ab12cd`); the title is what the person typed and sees in the
    // header. The rule is the tool's own (`defaultExportStemOf`), so the dialog and the agent cannot name the same file two ways.
    const store = ed.store as Record<string, unknown>;
    const before = { dir: store.projectDir, readJson: store.readJson };
    store.projectDir = "C:/Users/me/AppData/Akaru/projects/summer_reel_final_ab12cd";
    store.readJson = async (_path: string, fallback: unknown) => ({
      ...(fallback as object),
      name: "Summer Reel (final)",
    });
    try {
      startExport();
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({
            defaultPath: "C:\\Users\\test\\Downloads\\Summer Reel (final).mp4",
          }),
        ),
      );
    } finally {
      store.projectDir = before.dir;
      if (before.readJson === undefined) delete store.readJson;
      else store.readJson = before.readJson;
    }
  });

  it("does not remember a folder for an export the user cancelled", async () => {
    save.mockResolvedValue(null);
    startExport();
    await waitFor(() => expect(save).toHaveBeenCalled());
    save.mockClear();
    save.mockResolvedValue("D:/Client Work/x.mp4");
    restartExport();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: "C:\\Users\\test\\Downloads\\Alpha Cut.mp4" }),
      ),
    );
  });

  it("offers a Linux folder spelled with // as it is, so accepting it exports into that folder", async () => {
    onMachine("linux");
    const downloadDir = ed.store.downloadDir;
    ed.store.downloadDir = async () => "//mnt/Deliverables";
    // The person accepts what the dialog offers.
    save.mockImplementation(async (o?: { defaultPath?: string }) => o?.defaultPath ?? null);
    try {
      startExport();
      await waitFor(() =>
        expect(runTool).toHaveBeenCalledWith(
          "export",
          expect.objectContaining({ output_path: "//mnt/Deliverables/Alpha Cut.mp4" }),
          expect.anything(),
        ),
      );
    } finally {
      ed.store.downloadDir = downloadDir;
    }
  });

  it("starts Save As on a Windows share with backslashes, which is all the Windows dialog takes", async () => {
    const downloadDir = ed.store.downloadDir;
    ed.store.downloadDir = async () => "\\\\nas\\media\\Exports";
    try {
      startExport();
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ defaultPath: "\\\\nas\\media\\Exports\\Alpha Cut.mp4" }),
        ),
      );
      await waitFor(() => expect(runTool).toHaveBeenCalled());
    } finally {
      ed.store.downloadDir = downloadDir;
    }
  });

  it("reports a save-dialog failure instead of silently exporting somewhere else", async () => {
    save.mockRejectedValue(new Error("dialog unavailable"));
    startExport();
    // said in the card's plain words; the dialog's own text for it is one click away
    await waitFor(() =>
      expect(screen.getByTestId("export-error").textContent).toBe(plainFailure("unknown")),
    );
    expect(screen.getByText("dialog unavailable")).not.toBeVisible();
    expect(runTool).not.toHaveBeenCalled();
  });
});

// The export asked where to save, and the person, answering the question about the room for the file, chose
// another folder (the Save to box). The tool starts the export again there, so what Save As said is no longer
// where the file is: the dialog must say where it really went, and the next Save As must open there.
describe("Export Video → Save As: an export moved to another folder", () => {
  const movedTo = "E:/Elsewhere/hero cut.mp4";
  /** A REAL export in the real queue, that the fake tool then answers with: the menu follows it to its end, and reads
   *  from the queue's own record where it went. It finishes once the test lets it. */
  const startedExport = async (destPath: string, ends: "done" | "failed" = "done") => {
    const fs = new ExportMemFs();
    const store = new ProjectStoreAccess("/proj", fs);
    const stage = destPath.replace(/([^/]+)$/, ".$1.partial");
    const sub = await submitExport({
      store,
      dependencies: [],
      destPath,
      stagePath: stage,
      filename: destPath.split("/").pop()!,
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (ends === "failed") throw new Error("Permission denied");
        await fs.writeTextFile(stage, "video");
        return {};
      },
    });
    runTool.mockResolvedValue({ ok: true, job_id: sub.job_id, saved_to: "hero cut.mp4" });
    return sub;
  };

  it("says it was saved where it really went, not where Save As first pointed", async () => {
    await startedExport(movedTo);
    startExport();
    await waitFor(() =>
      expect(screen.getByText("Saved to E:\\Elsewhere\\hero cut.mp4")).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Client Work/)).not.toBeInTheDocument();
  });

  it("opens the next Save As in the folder it really went to, not in the one that had no room", async () => {
    await startedExport(movedTo);
    startExport();
    await waitFor(() => expect(screen.getByText(/Saved to E:/)).toBeInTheDocument());
    save.mockClear();
    restartExport();
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: "E:\\Elsewhere\\Alpha Cut.mp4" }),
      ),
    );
  });

  it("says it was numbered past a file that was already in that folder", async () => {
    await startedExport("E:/Elsewhere/hero cut 2.mp4");
    startExport();
    await waitFor(() =>
      expect(screen.getByText("Saved to E:\\Elsewhere\\hero cut 2.mp4")).toBeInTheDocument(),
    );
  });

  it("still says what the person chose, the way their system wrote it, when the export went there", async () => {
    save.mockResolvedValue("D:\\Client Work\\hero cut.mp4");
    await startedExport("D:/Client Work/hero cut.mp4");
    startExport();
    await waitFor(() =>
      expect(screen.getByText("Saved to D:\\Client Work\\hero cut.mp4")).toBeInTheDocument(),
    );
  });

  it("does not say it was saved anywhere when the export failed, wherever it was going", async () => {
    await startedExport(movedTo, "failed");
    startExport();
    await waitFor(() =>
      expect(screen.getByTestId("export-error").textContent).toBe(
        plainFailure("storage_unavailable"),
      ),
    );
    expect(screen.queryByText(/Saved to/)).not.toBeInTheDocument();
  });

  it("falls back to what the person chose when the queue has no record of the job", async () => {
    runTool.mockResolvedValue({ ok: true, job_id: "job-gone", saved_to: "hero cut.mp4" });
    startExport();
    await waitFor(() =>
      expect(screen.getByText(/Saved to D:\\Client Work\\hero cut\.mp4/)).toBeInTheDocument(),
    );
  });
});

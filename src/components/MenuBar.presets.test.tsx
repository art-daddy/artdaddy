// The one-click Quality and Fast (the owner's pick for art-daddy/backlog#609): the arrow beside the top bar's Export opens a menu "Quality · <size>" and "Fast · <N>x · <size>", and the File menu
// has "Export Fast · <N>x · <size>…" under Export Video. A pick asks where to save and starts that export at once on the preset's own settings, with no window; while an export runs it opens the
// window instead. The figure is this PC's own (timeline/fastFigure.ts, faked here) written the owner's way. The desktop shell is mocked in, as in MenuBar.saveAs.test.tsx, so the Save As box is real
// to the menu bar; the tool host is a fake, so what is checked is what the export tool is handed.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const ed = {
  selection: null as string | null,
  clipboard: null as unknown,
  dirty: false,
  zoom: 40,
  playhead: 2,
  timeline: null as unknown,
  store: {
    projectDir: "C:/Users/user/AppData/Akaru/projects/Alpha Cut",
    downloadDir: async () => "C:/Users/user/Downloads",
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

vi.mock("../platform", () => ({
  platform: { name: "tauri", capabilities: {}, apiBaseUrl: "http://x" },
}));

const save = vi.hoisted(() => vi.fn(async () => "D:/Client Work/alpha.mp4" as string | null));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save }));

type ToolCall = [name: string, args: Record<string, unknown>, options: Record<string, unknown>];
const runTool = vi.hoisted(() =>
  vi.fn<(...call: ToolCall) => Promise<{ ok: boolean; saved_to?: string }>>(),
);
vi.mock("../tools/host", () => ({ openToolHost: () => ({ run: runTool }) }));
vi.mock("../timeline/exportChoice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/exportChoice")>()),
  decideExportEncoder: vi.fn(),
}));
const ratio = vi.hoisted(() => vi.fn<() => Promise<number | null>>());
vi.mock("../timeline/fastFigure", () => ({ fastSpeedRatio: ratio }));

import MenuBar from "./MenuBar";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { useExportJob } from "../store/exportJob";
import { decideExportEncoder, type ExportEncoderDecision } from "../timeline/exportChoice";
import { emptyTimeline } from "../timeline/model";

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

/** A real timeline of the given canvas with one clip on it, so that the menu bar reads its workload as it does in the app. */
function projectOf(width: number, height: number, fps: number) {
  const timeline = emptyTimeline(width, height, fps);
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
  return timeline;
}

// A pick loads the exporter's modules on first use (MenuBar.tsx imports them when clicked). Loaded once here, so the first pick's wait
// is for the pick and not for a cold load of render.ts, which took over a second when this file ran alone.
beforeAll(async () => {
  await Promise.all([
    import("../timeline/render"),
    import("../tools/store"),
    import("../timeline/exportQueue"),
  ]);
}, 120_000);

beforeEach(() => {
  ed.timeline = projectOf(1920, 1080, 30) as never;
  localStorage.clear();
  __resetExportFlags();
  __setExportFlag("quick_route", true);
  useExportJob.getState().reset();
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  vi.mocked(decideExportEncoder).mockReset();
  vi.mocked(decideExportEncoder).mockResolvedValue(decision());
  ratio.mockReset();
  ratio.mockResolvedValue(null);
  save.mockReset();
  save.mockResolvedValue("D:/Client Work/alpha.mp4");
  runTool.mockReset();
  runTool.mockResolvedValue({ ok: true, saved_to: "alpha.mp4" });
});
afterEach(() => {
  cleanup();
  __resetExportFlags();
  useExportJob.getState().reset();
});

function renderBar(path = "/p/test") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <MenuBar />
    </MemoryRouter>,
  );
}

/** The top bar's preset menu, opened as a person opens it; its lines once the figure has had its chance to answer. */
async function openPresets(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "Export choices" }));
  return await screen.findByRole("menu", { name: "Export choices" });
}
const linesOf = (menu: HTMLElement): string[] =>
  within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent ?? "");

/** The File menu's entries, in order, as it is drawn. */
function fileMenu(): string[] {
  fireEvent.click(screen.getByRole("button", { name: "File" }));
  return screen.getAllByRole("button").map((button) => button.textContent ?? "");
}

/** The Fast route slot of an export no setting of which the person set. */
const FAST_ROUTE = { route: "quick", explicit: { size: false, fps: false, quality: false } };

// Where they are drawn with the switch on is MenuBar.shipped.test.tsx's last describe (the shipped build state); here, where they are not.
describe("where the presets are not drawn", () => {
  it("draws neither while the switch for Fast is off", () => {
    __setExportFlag("quick_route", false);
    renderBar();
    expect(screen.queryByRole("button", { name: "Export choices" })).toBeNull();
    expect(fileMenu().some((label) => label.startsWith("Export Fast"))).toBe(false);
  });

  it("draws no arrow without a project", () => {
    renderBar("/");
    expect(screen.queryByRole("button", { name: "Export choices" })).toBeNull();
  });
});

describe("the words: each preset's own size, and Fast's figure from this PC's two estimates", () => {
  it.each<[number | null, string, string]>([
    [3.2, "Fast · 3x · 720p", "Export Fast · 3x · 720p\u2026"],
    [2, "Fast · 2x · 720p", "Export Fast · 2x · 720p\u2026"],
    [1.7, "Fast · 1.5x · 720p", "Export Fast · 1.5x · 720p\u2026"],
    [1.49, "Fast · 720p", "Export Fast · 720p\u2026"],
    [null, "Fast · 720p", "Export Fast · 720p\u2026"],
  ])("a ratio of %s reads %s", async (answer, fast, fileFast) => {
    ratio.mockResolvedValue(answer);
    renderBar();
    const menu = await openPresets();
    await waitFor(() => expect(linesOf(menu)).toEqual(["Quality · 1080p", fast]));
    fireEvent.click(screen.getByRole("button", { name: "Export choices" })); // closes it
    fileMenu();
    await waitFor(() => {
      const labels = screen.getAllByRole("button").map((button) => button.textContent ?? "");
      expect(labels[labels.indexOf("Export Video (.mp4)\u2026") + 1]).toBe(fileFast);
    });
  });

  it("names a 4K project's presets 4K and 1080p", async () => {
    ed.timeline = projectOf(3840, 2160, 60) as never;
    renderBar();
    expect(linesOf(await openPresets())).toEqual(["Quality · 4K", "Fast · 1080p"]);
  });
});

describe("a pick: Save As, then that export at once, with no window", () => {
  it("Fast: the Save As box, then the export tool with Fast's own settings and the route slot, and no window", async () => {
    renderBar();
    fireEvent.click(within(await openPresets()).getByRole("menuitem", { name: "Fast · 720p" }));
    await waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledTimes(1);
    const [name, args, options] = runTool.mock.calls[0];
    expect(name).toBe("export");
    expect(args).toEqual({
      mode: "fast",
      advanced: { resolution: "720p", file_size: "balanced" },
      output_path: "D:/Client Work/alpha.mp4",
    });
    expect(options.exportRoute).toEqual(FAST_ROUTE);
    expect(options.exportMode).toBeUndefined();
    expect(screen.queryByRole("dialog", { name: "export video" })).toBeNull();
    expect(screen.queryByRole("menu", { name: "Export choices" })).toBeNull();
    await waitFor(() => expect(useExportJob.getState().phase).toBe("done"));
  });

  it("Quality: the Save As box, then the export tool with the project's own size and no route slot", async () => {
    renderBar();
    fireEvent.click(within(await openPresets()).getByRole("menuitem", { name: "Quality · 1080p" }));
    await waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
    const [, args, options] = runTool.mock.calls[0];
    expect(args).toEqual({
      advanced: { resolution: "source", file_size: "balanced" },
      output_path: "D:/Client Work/alpha.mp4",
    });
    expect(options.exportRoute).toBeUndefined();
    expect(options.exportMode).toBeUndefined();
    expect(screen.queryByRole("dialog", { name: "export video" })).toBeNull();
    await waitFor(() => expect(useExportJob.getState().phase).toBe("done"));
  });

  it("starts nothing when the Save As box is cancelled", async () => {
    save.mockResolvedValue(null);
    renderBar();
    fireEvent.click(within(await openPresets()).getByRole("menuitem", { name: "Fast · 720p" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runTool).not.toHaveBeenCalled();
    expect(useExportJob.getState().phase).toBe("idle");
  });

  it("the File menu's Export Fast exports Fast in one click", async () => {
    renderBar();
    fileMenu();
    fireEvent.click(await screen.findByText("Export Fast · 720p\u2026"));
    await waitFor(() => expect(runTool).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledTimes(1);
    const [, args, options] = runTool.mock.calls[0];
    expect(args).toMatchObject({
      mode: "fast",
      advanced: { resolution: "720p", file_size: "balanced" },
    });
    expect(options.exportRoute).toEqual(FAST_ROUTE);
    expect(screen.queryByRole("dialog", { name: "export video" })).toBeNull();
    await waitFor(() => expect(useExportJob.getState().phase).toBe("done"));
  });

  it("opens the window on the running export instead of starting a second one", async () => {
    renderBar();
    const menu = await openPresets();
    useExportJob.getState().begin(() => {});
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Fast · 720p" }));
    expect(await screen.findByRole("dialog", { name: "export video" })).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
    expect(runTool).not.toHaveBeenCalled();
  });
});

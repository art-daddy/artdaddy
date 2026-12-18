import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockAddMention } = vi.hoisted(() => ({ mockAddMention: vi.fn() }));
vi.mock("../lib/files", () => ({ listProjectFiles: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../lib/mediaLink", async (io) => ({
  ...(await io<typeof import("../lib/mediaLink")>()),
  relinkMedia: vi.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
vi.mock("../store/chat", () => ({
  useChat: (sel: any) => sel({ session: null, addMention: mockAddMention }),
}));
let platformName = "web";
vi.mock("../platform", () => ({
  get platform() {
    return { name: platformName, capabilities: { localTools: true, fileSystem: true } };
  },
}));
vi.mock("../lib/upload", async (io) => {
  const actual = await io<typeof import("../lib/upload")>();
  return { ...actual, uploadFiles: vi.fn(async () => []), importPaths: vi.fn(async () => []) };
});
// Passed through, and counted: a tile asks it each time it is drawn.
vi.mock("../media/formats", async (io) => {
  const actual = await io<typeof import("../media/formats")>();
  return { ...actual, kindOf: vi.fn(actual.kindOf) };
});

import { activeDrag } from "../lib/dragSource";
import { listProjectFiles } from "../lib/files";
import { relinkMedia } from "../lib/mediaLink";
import { importPaths, uploadFiles } from "../lib/upload";
import { kindOf } from "../media/formats";
import { useEditor } from "../store/editor";
import { useProjectNotice } from "../store/projectNotice";
import { useProxyJobs } from "../store/proxyJobs";
import { useCompatibility } from "../update/compatibility";
import { open } from "@tauri-apps/plugin-dialog";
import FileTree from "./FileTree";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getFiles = listProjectFiles as any;

const tree = [
  {
    name: "library",
    path: "library",
    type: "dir",
    children: [{ name: "clip.mp4", path: "library/clip.mp4", type: "file", size: 2048 }],
  },
  { name: "timeline.json", path: "timeline.json", type: "file", size: 512 },
];

// Switch the library panel from the default thumbnail grid to the list view via
// the right-click context menu.
async function openListView(container: HTMLElement) {
  fireEvent.contextMenu(container.firstChild as Element);
  fireEvent.click(await screen.findByText("List"));
}

describe("FileTree", () => {
  beforeEach(() => {
    platformName = "web";
    useCompatibility.setState({ status: "allowed" });
    vi.mocked(uploadFiles).mockClear();
    vi.mocked(importPaths).mockClear();
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  });

  it("shows library media as thumbnail tiles by default", async () => {
    getFiles.mockResolvedValue(tree);
    render(<FileTree projectId="p1" />);
    expect(await screen.findByText("clip.mp4")).toBeInTheDocument();
    expect(screen.queryByText("library")).not.toBeInTheDocument(); // folders hidden in the grid
    expect(screen.queryByText("timeline.json")).not.toBeInTheDocument();
  });

  it("says the library's note about a file on its tile, on hover, and nothing on a tile without one", async () => {
    getFiles.mockResolvedValue([
      {
        name: "final 2.mp4",
        path: "media_beside",
        type: "file",
        offline: false,
        note: "Saved beside.",
      },
      { name: "plain.mp4", path: "media_plain", type: "file", offline: false },
    ]);
    render(<FileTree projectId="p1" />);
    const tile = (await screen.findByText("final 2.mp4")).closest("button")!;
    expect(tile.getAttribute("title")).toBe("final 2.mp4\nSaved beside.");
    expect(screen.getByText("plain.mp4").closest("button")!.getAttribute("title")).toBe(
      "plain.mp4",
    );
  });

  // UJ-091: the library tile says what is being made for it, with the same percent the stage shows.
  describe("a preview copy being built shows on the tile of its file (UJ-091)", () => {
    beforeEach(() => useProxyJobs.setState({ jobs: [] }));

    it("shows 'Preparing preview' and the percent on that tile only, and clears it when the copy is done", async () => {
      getFiles.mockResolvedValue([
        {
          name: "library",
          path: "library",
          type: "dir",
          children: [
            { name: "clip.mp4", path: "library/clip.mp4", type: "file" },
            { name: "other.mp4", path: "library/other.mp4", type: "file" },
          ],
        },
      ]);
      render(<FileTree projectId="p1" />);
      await screen.findByText("clip.mp4");
      expect(screen.queryByTestId("tile-preparing")).not.toBeInTheDocument();
      act(() => {
        useProxyJobs.getState().begin("library/clip.mp4", "clip.mp4", [], 0);
        useProxyJobs
          .getState()
          .progress("library/clip.mp4", { outMs: 42_000, totalMs: 100_000, speed: 2 }, 1_000);
      });
      const tiles = screen.getAllByTestId("tile-preparing");
      expect(tiles).toHaveLength(1);
      expect(tiles[0]).toHaveTextContent("Preparing preview · 42%");
      expect(within(screen.getByTitle("clip.mp4")).getByTestId("tile-preparing")).toBe(tiles[0]);
      expect(within(screen.getByTitle("other.mp4")).queryByTestId("tile-preparing")).toBeNull();
      act(() => useProxyJobs.getState().finish("library/clip.mp4"));
      expect(screen.queryByTestId("tile-preparing")).not.toBeInTheDocument();
    });

    it("finds the tile of a file referenced in place, which the tree names by its media id", async () => {
      getFiles.mockResolvedValue([
        { name: "holiday.mp4", path: "media_abc", type: "file", offline: false },
      ]);
      render(<FileTree projectId="p1" />);
      await screen.findByText("holiday.mp4");
      // the copy is keyed by the file's own (external) path and knows the id that names it
      act(() =>
        useProxyJobs.getState().begin("D:/footage/holiday.mp4", "holiday.mp4", ["media_abc"], 0),
      );
      expect(screen.getByTestId("tile-preparing")).toHaveTextContent("Preparing preview");
    });

    it("says no percent before the copy has reported, and nothing at all on an offline tile", async () => {
      getFiles.mockResolvedValue([
        { name: "gone.mp4", path: "media_gone", type: "file", offline: true },
        { name: "here.mp4", path: "media_here", type: "file", offline: false },
      ]);
      render(<FileTree projectId="p1" />);
      await screen.findByText("here.mp4");
      act(() => {
        useProxyJobs.getState().begin("D:/x/gone.mp4", "gone.mp4", ["media_gone"], 0);
        useProxyJobs.getState().begin("D:/x/here.mp4", "here.mp4", ["media_here"], 0);
      });
      const tiles = screen.getAllByTestId("tile-preparing");
      expect(tiles).toHaveLength(1);
      expect(tiles[0].textContent).toBe("Preparing preview");
    });
  });

  // A failed read used to render as an EMPTY library, which is indistinguishable from a project
  // with no media: reported as "library pane empty while the agent could see all 27 assets", with
  // nothing to do about it but restart the app.
  describe("a failed listing is not an empty library", () => {
    it("says it could not read, not that there is nothing there", async () => {
      getFiles.mockRejectedValue(new Error("scope: path not allowed"));
      render(<FileTree projectId="p1" />);
      expect(await screen.findByText(/Couldn’t read/i)).toBeInTheDocument();
      expect(screen.queryByText("No files yet.")).not.toBeInTheDocument();
      expect(screen.getByText(/scope: path not allowed/)).toBeInTheDocument();
    });

    it("offers a retry that actually re-reads, and recovers", async () => {
      getFiles.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(tree);
      render(<FileTree projectId="p1" />);
      fireEvent.click(await screen.findByText("Try again"));
      expect(await screen.findByText("clip.mp4")).toBeInTheDocument();
      expect(screen.queryByText(/Couldn’t read/i)).not.toBeInTheDocument();
    });

    it("keeps the last good listing rather than blanking the panel", async () => {
      getFiles.mockResolvedValueOnce(tree).mockRejectedValue(new Error("boom"));
      render(<FileTree projectId="p1" />);
      await screen.findByText("clip.mp4");
      fireEvent.click(screen.getByLabelText("refresh files"));
      // The media the user could see a moment ago must not vanish because one read failed.
      await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(2));
      expect(screen.getByText("clip.mp4")).toBeInTheDocument();
    });

    // The direction that keeps the message honest: an genuinely empty project still says so.
    it("still says 'No files yet' when the read succeeds and returns nothing", async () => {
      getFiles.mockResolvedValue([]);
      render(<FileTree projectId="p1" />);
      expect(await screen.findByText("No files yet.")).toBeInTheDocument();
    });
  });

  it("renders folders + files and collapses a folder (list view)", async () => {
    getFiles.mockResolvedValue(tree);
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText("clip.mp4");
    await openListView(container);
    expect(screen.getByText("library")).toBeInTheDocument();
    expect(screen.getByText("timeline.json")).toBeInTheDocument();
    expect(screen.getByText("clip.mp4")).toBeInTheDocument(); // top-level folder open by default
    fireEvent.click(screen.getByText("library"));
    await waitFor(() => expect(screen.queryByText("clip.mp4")).not.toBeInTheDocument());
  });

  it("shows an empty state when there are no files", async () => {
    getFiles.mockResolvedValue([]);
    render(<FileTree projectId="p1" />);
    expect(await screen.findByText(/No files yet/)).toBeInTheDocument();
  });

  // Was "recovers to empty on a fetch error" — it asserted the defect: a failed read renders as an
  // empty library. That is what made "the library pane is empty" unreadable to the person looking
  // at it, and there was nothing to click.
  it("does not report a fetch error as an empty library", async () => {
    getFiles.mockRejectedValue(new Error("boom"));
    render(<FileTree projectId="p1" />);
    expect(await screen.findByText(/Couldn’t read/i)).toBeInTheDocument();
    expect(screen.queryByText(/No files yet/)).not.toBeInTheDocument();
  });

  // Tauri owns the drag handler now, so the gesture is pointer-based. What matters is what the
  // drag CARRIES to the timeline, not which attribute the element has.
  it("dragging a media tile offers it to the timeline as its library ref", async () => {
    getFiles.mockResolvedValue(tree);
    render(<FileTree projectId="p1" />);
    const tile = (await screen.findByText("clip.mp4")).closest("button")!;
    fireEvent.pointerDown(tile, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 60, clientY: 60 }); // past the 5px threshold
    expect(activeDrag()).toEqual({ ref: "library/clip.mp4", name: "clip.mp4" });
    fireEvent.pointerUp(window, { clientX: 60, clientY: 60 });
    expect(activeDrag()).toBeNull();
  });

  it("a click on a tile is not a drag", async () => {
    // The threshold is what keeps selecting a clip from starting a drag; without it every
    // click would spawn a ghost and the panel would be unusable.
    getFiles.mockResolvedValue(tree);
    render(<FileTree projectId="p1" />);
    const tile = (await screen.findByText("clip.mp4")).closest("button")!;
    fireEvent.pointerDown(tile, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 12, clientY: 12 });
    expect(activeDrag()).toBeNull();
    fireEvent.pointerUp(window, { clientX: 12, clientY: 12 });
  });

  it("a non-media file cannot be dragged to the timeline (list view)", async () => {
    getFiles.mockResolvedValue(tree);
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText("clip.mp4");
    await openListView(container);
    const json = screen.getByText("timeline.json").closest("div")!;
    fireEvent.pointerDown(json, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 60, clientY: 60 });
    expect(activeDrag()).toBeNull();
    fireEvent.pointerUp(window, { clientX: 60, clientY: 60 });
  });

  it("refresh re-reads the file list", async () => {
    getFiles.mockResolvedValue([]);
    render(<FileTree projectId="p1" />);
    await screen.findByText(/No files yet/);
    getFiles.mockResolvedValue(tree);
    fireEvent.click(screen.getByLabelText("refresh files"));
    expect(await screen.findByText("clip.mp4")).toBeInTheDocument();
  });

  it("highlights on drag-over and imports dropped media", async () => {
    getFiles.mockResolvedValue([]);
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText(/No files yet/);
    const root = container.firstChild as Element;
    fireEvent.dragOver(root, { dataTransfer: { types: ["Files"], dropEffect: "" } });
    expect(await screen.findByText("Drop to import")).toBeInTheDocument();
    const file = new File(["x"], "drop.mp4", { type: "video/mp4" });
    fireEvent.drop(root, { dataTransfer: { files: [file], types: ["Files"] } });
    await waitFor(() => expect(uploadFiles).toHaveBeenCalled());
  });

  // On desktop the page must NOT take the drop: claiming it is what made macOS hand the webview
  // a QuickLook still of the dropped video instead of handing Tauri the file, so the library
  // filled up with `.jpeg` copies of videos.
  it("ignores an HTML5 file drop on desktop and takes the routed PATHS instead", async () => {
    platformName = "tauri";
    getFiles.mockResolvedValue([]);
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText(/No files yet/);
    const root = container.firstChild as Element;

    fireEvent.drop(root, {
      dataTransfer: {
        files: [new File(["x"], "preview.jpeg", { type: "image/jpeg" })],
        types: ["Files"],
      },
    });
    await waitFor(() => expect(uploadFiles).not.toHaveBeenCalled());

    window.dispatchEvent(
      new CustomEvent("artdaddy:os-drop", {
        detail: { paths: ["/Users/me/real.mov"], target: "library", element: null, x: 0, y: 0 },
      }),
    );
    await waitFor(() => expect(importPaths).toHaveBeenCalledWith("p1", ["/Users/me/real.mov"]));
  });

  it("offers Import media in the panel context menu", async () => {
    getFiles.mockResolvedValue(tree);
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText("clip.mp4");
    fireEvent.contextMenu(container.firstChild as Element);
    expect(await screen.findByText("Import media\u2026")).toBeInTheDocument();
  });

  it("'Add to chat' stages a media mention for the clip", async () => {
    getFiles.mockResolvedValue(tree);
    render(<FileTree projectId="p1" />);
    const tile = (await screen.findByText("clip.mp4")).closest("button")!;
    fireEvent.contextMenu(tile);
    fireEvent.click(await screen.findByText("Add to chat"));
    expect(mockAddMention).toHaveBeenCalled();
  });

  // UJ-014: a linked file that is gone says so on its tile, and its menu is where the user fixes it,
  // under the name the stage banner, the open notice and the agent all tell them to look for.
  describe("offline media", () => {
    const offlineTree = [
      { name: "New Jeans.mp3", path: "media_gone", type: "file", offline: true },
      { name: "kept.mp3", path: "media_kept", type: "file", offline: false },
    ];

    it("marks the tile and offers Relink… on it, and only on it", async () => {
      getFiles.mockResolvedValue(offlineTree);
      render(<FileTree projectId="p1" />);
      const gone = (await screen.findByText("New Jeans.mp3")).closest("button")!;
      const kept = screen.getByText("kept.mp3").closest("button")!;
      expect(within(gone).getByText("Media Offline")).toBeInTheDocument();
      expect(within(kept).queryByText("Media Offline")).not.toBeInTheDocument();
      fireEvent.contextMenu(gone);
      expect(await screen.findByText("Relink\u2026")).toBeInTheDocument();
      fireEvent.contextMenu(kept);
      await screen.findByText("Add to chat");
      expect(screen.queryByText("Relink\u2026")).not.toBeInTheDocument();
    });

    it("says why a relink was refused, instead of claiming it relinked", async () => {
      getFiles.mockResolvedValue(offlineTree);
      vi.mocked(open).mockResolvedValue("E:/moved/New Jeans.jpg");
      vi.mocked(relinkMedia).mockResolvedValue({
        ok: false,
        error: "'New Jeans.jpg' is not an audio file, so it cannot stand in for 'New Jeans.mp3'.",
      });
      useEditor.setState({ store: {} as never });
      try {
        render(<FileTree projectId="p1" />);
        fireEvent.contextMenu((await screen.findByText("New Jeans.mp3")).closest("button")!);
        fireEvent.click(await screen.findByText("Relink\u2026"));
        expect(await screen.findByText(/is not an audio file/)).toBeInTheDocument();
        expect(screen.queryByText(/^Relinked/)).not.toBeInTheDocument();
        expect(relinkMedia).toHaveBeenCalledWith({}, "media_gone", "E:/moved/New Jeans.jpg");
      } finally {
        useEditor.setState({ store: null });
      }
    });
  });

  // review-230 of backlog#740: the panel read the whole project again on every file a folder import
  // added, 1 + 2 + ... + N rows over the folder. The rows an announcement carries go into the tree
  // shown; only a change the announcement cannot describe reads the project again.
  describe("following the library while an import adds to it", () => {
    const DIR = "/root/projects/p1";
    const added = (dir: string, n: number) =>
      new CustomEvent("artdaddy:files-changed", {
        detail: {
          full: false,
          changes: [
            {
              dir,
              rows: [
                {
                  id: `media_${n}`,
                  filename: `take-${n}.mp4`,
                  path: `D:/footage/take-${n}.mp4`,
                  kind: "video",
                  external: true,
                },
              ],
            },
          ],
        },
      });

    it("shows each file the import adds without reading the project again, and reads it on any other change", async () => {
      const before = useEditor.getState();
      // take-2's file is gone: its tile must say so, like a full read would.
      const offlineIds = vi.fn(
        async (rows: { id: string }[]) =>
          new Set(rows.filter((r) => r.id === "media_2").map((r) => r.id)),
      );
      useEditor.setState({
        projectId: "p1",
        store: { projectDir: DIR, offlineIds, resolveRef: vi.fn(async () => null) } as never,
      });
      try {
        getFiles.mockResolvedValue(tree);
        render(<FileTree projectId="p1" />);
        await screen.findByText("clip.mp4");
        const reads = getFiles.mock.calls.length;
        for (const n of [1, 2, 3]) {
          act(() => {
            window.dispatchEvent(added(DIR, n));
          });
          expect(await screen.findByText(`take-${n}.mp4`)).toBeInTheDocument();
        }
        expect(getFiles).toHaveBeenCalledTimes(reads);
        expect(screen.getByText("clip.mp4")).toBeInTheDocument();
        const tile = (name: string) => screen.getByText(name).closest("button")!;
        expect(within(tile("take-2.mp4")).getByText("Media Offline")).toBeInTheDocument();
        expect(within(tile("take-3.mp4")).queryByText("Media Offline")).not.toBeInTheDocument();
        // Only the new row is asked about each time, never the whole library.
        expect(offlineIds.mock.calls.map(([rows]) => rows.map((r) => r.id))).toEqual([
          ["media_1"],
          ["media_2"],
          ["media_3"],
        ]);

        // Another project's rows are not this one's.
        await act(async () => {
          window.dispatchEvent(added("/root/projects/p2", 9));
          await new Promise((r) => setTimeout(r, 20));
        });
        expect(screen.queryByText("take-9.mp4")).not.toBeInTheDocument();
        expect(getFiles).toHaveBeenCalledTimes(reads);

        // A change it cannot describe (a removal, a relink) reads the project again.
        act(() => {
          window.dispatchEvent(new Event("artdaddy:files-changed"));
        });
        await waitFor(() => expect(getFiles).toHaveBeenCalledTimes(reads + 1));
      } finally {
        useEditor.setState({ projectId: before.projectId, store: before.store });
      }
    });

    // review-230 r3, finding 1: told the whole tree again for each file, the panel drew every tile of the library
    // again for each film a folder linked. Only the block the file went into is drawn again.
    it("draws again only the tiles beside a file the import adds, not every tile of the library", async () => {
      const before = useEditor.getState();
      useEditor.setState({
        projectId: "p1",
        store: {
          projectDir: DIR,
          offlineIds: vi.fn(async () => new Set<string>()),
          resolveRef: vi.fn(async () => null),
        } as never,
      });
      try {
        getFiles.mockResolvedValue(
          Array.from({ length: 300 }, (_, i) => ({
            name: `old-${String(i).padStart(3, "0")}.mp4`,
            path: `media_old_${i}`,
            type: "file",
          })),
        );
        render(<FileTree projectId="p1" />);
        await screen.findByText("old-299.mp4");
        // A tile asks what kind its file is each time it is drawn.
        vi.mocked(kindOf).mockClear();
        for (const n of [1, 2, 3, 4, 5]) {
          act(() => {
            window.dispatchEvent(added(DIR, n));
          });
          expect(await screen.findByText(`take-${n}.mp4`)).toBeInTheDocument();
        }
        // At most a block of 2 x 32 tiles and the new one for each file; drawn whole, it was 301 to 305 tiles a file.
        expect(vi.mocked(kindOf).mock.calls.length).toBeLessThanOrEqual(5 * 65);
        expect(screen.getByText("old-000.mp4")).toBeInTheDocument();
        expect(screen.getByText("old-299.mp4")).toBeInTheDocument();
      } finally {
        useEditor.setState({ projectId: before.projectId, store: before.store });
      }
    });
  });
});

// The doors into the library the tests above do not open: pasting, the + button where there is no system dialog (the
// page's own picker), and what the person is told when an import through them fails.
describe("bringing media in from the library panel", () => {
  const clip = new File(["x"], "clip.mov", { type: "video/quicktime" });
  const fileItem = (file: File) => ({ kind: "file", type: file.type, getAsFile: () => file });
  const textItem = { kind: "string", type: "text/plain", getAsFile: () => null };
  /** A paste of `items` on the panel; true when the panel took it (cancelled the browser's own paste). */
  const paste = (root: Element, items: unknown[]): boolean => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(event, { clipboardData: { items } });
    root.dispatchEvent(event);
    return event.defaultPrevented;
  };
  async function panel(): Promise<Element> {
    const { container } = render(<FileTree projectId="p1" />);
    await screen.findByText(/No files yet/);
    return container.firstChild as Element;
  }

  beforeEach(() => {
    platformName = "web";
    useCompatibility.setState({ status: "allowed" });
    getFiles.mockResolvedValue([]);
    vi.mocked(uploadFiles).mockReset().mockResolvedValue([]);
    vi.mocked(importPaths).mockReset().mockResolvedValue([]);
    useProjectNotice.getState().clear();
  });

  it("imports media pasted into it, and leaves a paste of text to the page", async () => {
    const root = await panel();
    expect(paste(root, [textItem])).toBe(false);
    expect(paste(root, [textItem, fileItem(clip)])).toBe(true);
    await waitFor(() => expect(uploadFiles).toHaveBeenCalledWith("p1", [clip]));
    expect(uploadFiles).toHaveBeenCalledTimes(1);
  });

  it("says why a paste could not be imported", async () => {
    vi.mocked(uploadFiles).mockRejectedValue(new Error("the disk is full"));
    paste(await panel(), [fileItem(clip)]);
    await waitFor(() =>
      expect(useProjectNotice.getState().message).toBe("Couldn't import: the disk is full"),
    );
  });

  it("the + button opens the page's own picker on the web, and imports what it returns", async () => {
    const root = await panel();
    const input = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    const opened = vi.spyOn(input, "click");
    fireEvent.click(screen.getByRole("button", { name: "import media" }));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { files: [clip] } });
    await waitFor(() => expect(uploadFiles).toHaveBeenCalledWith("p1", [clip]));
  });

  it("says why the + button's import failed", async () => {
    platformName = "tauri";
    vi.mocked(open).mockRejectedValue(new Error("the dialog could not open"));
    await panel();
    fireEvent.click(screen.getByRole("button", { name: "import media" }));
    await waitFor(() =>
      expect(useProjectNotice.getState().message).toBe(
        "Couldn't import: the dialog could not open",
      ),
    );
  });
});

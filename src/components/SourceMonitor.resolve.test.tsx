import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SourceMonitor from "./SourceMonitor";
import { highH264DecodesCorrectly } from "../preview/h264Support";
import { announceMediaDerived } from "../preview/mediaDerived";
import { proxyRel } from "../preview/proxyPaths";
import { clearSourceUrlCache, setAssetAccessGrant, setAssetUrlConverter } from "../preview/resolve";
import { MemFs } from "../test/timelineKit";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { beginSessionActivity, installCrashWatch } from "../observability/crashWatch";

const editor = vi.hoisted(() => ({ store: null as ProjectStoreAccess | null }));
vi.mock("../store/editor", () => ({
  useEditor: (selector: (state: typeof editor) => unknown) => selector(editor),
}));
vi.mock("../preview/h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));

const DIR = "C:/qa/source-monitor";
const SOURCE = "library/source.mp4";
const LIBRARY = joinPath(DIR, "internals", "library.json");
const PROXY = joinPath(DIR, proxyRel(SOURCE));

beforeEach(() => {
  clearSourceUrlCache();
  setAssetAccessGrant(async () => {});
  setAssetUrlConverter((file) => `asset://${file}`);
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
});
afterEach(() => {
  cleanup();
  editor.store = null;
});

async function project(): Promise<MemFs> {
  const fs = new MemFs();
  await fs.writeTextFile(joinPath(DIR, SOURCE), "original media");
  await fs.writeTextFile(
    LIBRARY,
    JSON.stringify({ clips: [{ id: "media_source", kind: "video", path: SOURCE }] }),
  );
  editor.store = new ProjectStoreAccess(DIR, fs);
  return fs;
}

describe("Source Monitor runtime normalization", () => {
  it.each(["video", "audio"])(
    "records source %s playback and clears it on end and unmount",
    async (kind) => {
      const fs = await project();
      if (kind === "video") await fs.writeTextFile(PROXY, "normalized media");
      else {
        await fs.writeTextFile(joinPath(DIR, "library/source.wav"), "audio media");
        await fs.writeTextFile(
          LIBRARY,
          JSON.stringify({
            clips: [{ id: "media_source", kind: "audio", path: "library/source.wav" }],
          }),
        );
      }
      const before = await fs.readTextFile(LIBRARY);
      const { container, unmount } = render(<SourceMonitor mediaRef="media_source" />);
      await waitFor(() =>
        expect(container.querySelector(kind === "video" ? "video" : "audio")).not.toBeNull(),
      );
      vi.useFakeTimers();
      localStorage.clear();
      const stop = installCrashWatch();
      const finishExport = beginSessionActivity("export");
      try {
        const player = container.querySelector(kind === "video" ? "video" : "audio")!;
        fireEvent.play(player);
        vi.advanceTimersByTime(5_000);
        expect(JSON.parse(localStorage.getItem("artdaddy.session")!).activity).toBe(
          "source-playback",
        );
        fireEvent.ended(player);
        vi.advanceTimersByTime(5_000);
        expect(JSON.parse(localStorage.getItem("artdaddy.session")!).activity).toBe("export");
        fireEvent.play(player);
        unmount();
        vi.advanceTimersByTime(5_000);
        expect(JSON.parse(localStorage.getItem("artdaddy.session")!).activity).toBe("export");
        expect(await fs.readTextFile(LIBRARY)).toBe(before);
      } finally {
        unmount();
        finishExport();
        stop();
        vi.useRealTimers();
      }
    },
  );

  it("uses a completed proxy on first open without presenting the invalid original", async () => {
    const fs = await project();
    await fs.writeTextFile(PROXY, "normalized media");
    const { container } = render(<SourceMonitor mediaRef="media_source" />);
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
    );
  });

  it("picks up a late proxy through the real resolver without changing library or source", async () => {
    const fs = await project();
    const libraryBefore = await fs.readTextFile(LIBRARY);
    const { container } = render(<SourceMonitor mediaRef="media_source" />);
    await screen.findByText("Couldn't resolve this file.");
    expect(container.querySelector("video")).toBeNull();

    await fs.writeTextFile(PROXY, "normalized media");
    act(() => announceMediaDerived(SOURCE));
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
    );
    expect(await fs.readTextFile(LIBRARY)).toBe(libraryBefore);
    expect(await fs.readTextFile(joinPath(DIR, SOURCE))).toBe("original media");
  });

  it("plays a film whose file was gone when it was opened, once the library says it is back", async () => {
    const fs = await project();
    fs.files.delete(joinPath(DIR, SOURCE));
    const { container } = render(<SourceMonitor mediaRef="media_source" />);
    await screen.findByText("Couldn't resolve this file.");

    await fs.writeTextFile(joinPath(DIR, SOURCE), "original media");
    await fs.writeTextFile(PROXY, "normalized media");
    act(() => announceMediaDerived(SOURCE, ["media_source"]));
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
    );
  });

  it("asks the disk nothing, and keeps playing, when another film's picture is made", async () => {
    const fs = await project();
    await fs.writeTextFile(PROXY, "normalized media");
    const { container } = render(<SourceMonitor mediaRef="media_source" />);
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
    );
    const player = container.querySelector("video");
    const asked = vi.spyOn(fs, "exists");
    act(() => announceMediaDerived("library/other.mp4"));
    await act(() => new Promise<void>((done) => setImmediate(done)));
    expect(asked).not.toHaveBeenCalled();
    expect(container.querySelector("video")).toBe(player);
  });

  it.each([
    ["its library path", SOURCE],
    ["its file name", "source.mp4"],
  ])(
    "plays a film reopened by %s whose preview copy lands before the tab has found its file",
    async (_how, ref) => {
      const fs = await project();
      const original = joinPath(DIR, SOURCE);
      const first = render(<SourceMonitor mediaRef={ref} />);
      await screen.findByText("Couldn't resolve this file.");
      first.unmount();

      // Reopened, the tab shows the kept "no preview yet" at once, while its own look for the file is held.
      let release = () => {};
      const held = new Promise<void>((done) => (release = done));
      const exists = fs.exists.bind(fs);
      const asked = vi.spyOn(fs, "exists").mockImplementation(async (path) => {
        if (path === original) await held;
        return exists(path);
      });
      const { container } = render(<SourceMonitor mediaRef={ref} />);
      await waitFor(() => expect(asked).toHaveBeenCalledWith(original));
      await screen.findByText("Couldn't resolve this file.");

      await fs.writeTextFile(PROXY, "normalized media");
      await act(async () => {
        announceMediaDerived(SOURCE, ["media_source"]);
        release();
      });
      await waitFor(() =>
        expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
      );
    },
  );

  it("re-resolves an already-open source when its logical ref is relinked", async () => {
    const fs = await project();
    await fs.writeTextFile(PROXY, "normalized media");
    const { container } = render(<SourceMonitor mediaRef="media_source" />);
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${PROXY}`),
    );
    const nextSource = "library/relinked.mp4";
    const nextProxy = joinPath(DIR, proxyRel(nextSource));
    await fs.writeTextFile(joinPath(DIR, nextSource), "relinked media");
    await fs.writeTextFile(nextProxy, "relinked proxy");
    await fs.writeTextFile(
      LIBRARY,
      JSON.stringify({ clips: [{ id: "media_source", kind: "video", path: nextSource }] }),
    );
    act(() => clearSourceUrlCache());
    await waitFor(() =>
      expect(container.querySelector("video")?.getAttribute("src")).toBe(`asset://${nextProxy}`),
    );
    const player = container.querySelector("video");
    act(() => clearSourceUrlCache());
    await waitFor(() => expect(container.querySelector("video")).toBe(player));
  });
});

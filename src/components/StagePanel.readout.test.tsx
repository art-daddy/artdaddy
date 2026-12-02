// The transport's time readout, held to the picture on the stage. A Pause leaves the playhead wherever the last
// animation frame put it, usually between two frames, and the stage shows the nearest one. The readout must name that
// frame: going to the time it reads shows the same picture. It printed the raw time instead, so paused at 1.9834 s
// it read "1.98s", a moment on the first clip's side of a cut at 2 s, while the next clip was on the stage
// (art-daddy/backlog#341).
import { render, screen } from "@testing-library/react";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  timeline: null as any,
  playhead: 0,
  mediaOffline: [] as string[],
}));

// The picture itself is the compositor's (judged below through buildScene, its draw list). The real canvas needs
// WebGL, so it is a stand-in that keeps what the stage lays over it, the offline notice among them.
vi.mock("./PreviewCanvas", () => ({
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("./StageOverlay", () => ({ default: () => null }));
vi.mock("./SourceMonitor", () => ({ default: () => null }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
vi.mock("../store/chat", () => ({ useChat: (sel: any) => sel({ session: null }) }));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
vi.mock("../store/projects", () => ({
  useProjects: (sel: any) => sel({ active: { name: "Cut" } }),
}));
vi.mock("../store/editor", () => ({
  useEditor: Object.assign(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (sel: any) =>
      sel({
        timeline: h.timeline,
        playhead: h.playhead,
        setPlayhead: vi.fn(),
        mediaTabs: [],
        activeMediaTab: null,
        mediaOffline: h.mediaOffline,
        mediaNames: {},
        setActiveMediaTab: vi.fn(),
        openMediaTab: vi.fn(),
        closeMediaTab: vi.fn(),
      }),
    { getState: () => ({ playhead: h.playhead }) },
  ),
}));

import StagePanel from "./StagePanel";
import { buildScene } from "../preview/scene";
import type { Timeline } from "../timeline/model";

// Two clips meeting at frame 60 (2 s) of a 30 fps timeline, so the clip on the stage says which side of the cut the
// picture is on, and the moment of its file says which frame.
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

/** What the stage draws at `t`: each layer's file and the moment of it. */
const picture = (t: number): string[] =>
  buildScene(cut, t, new Map()).layers.map((l) => `${l.source}@${l.sourceTime}`);

/** The seconds the readout names ("2.00s / 3.00s" -> 2). */
const readout = (): number =>
  Number(
    screen
      .getByText(/^\d+\.\d\ds \/ \d+\.\d\ds$/)
      .textContent!.split("s")[0]
      .trim(),
  );

/** A moment a Pause can leave the playhead at: anywhere within half a frame of one of the timeline's 90 frames,
 *  often right by the middle between two frames, where the picture changes. */
const pausedAt = (fps: number) =>
  fc
    .tuple(fc.integer({ min: 0, max: 89 }), fc.double({ min: -0.4999, max: 0.4999, noNaN: true }))
    .map(([n, off]) => Math.max(0, (n + off) / fps));

beforeEach(() => {
  h.timeline = cut;
  h.playhead = 0;
  h.mediaOffline = [];
});

describe("the time readout under the stage", () => {
  it("names the frame on the stage wherever a Pause leaves the playhead, just past the middle of a frame too", () => {
    const { rerender } = render(<StagePanel projectId="p1" />);
    const show = (t: number) => {
      h.playhead = t;
      rerender(<StagePanel projectId="p1" />);
      const reads = readout();
      expect(picture(reads), `paused at ${t} s, the readout says ${reads} s`).toEqual(picture(t));
    };
    // Each side of the middle of frames 59/60 (1.98333 s, at the cut) and 29/30 (0.98333 s), where the raw time read
    // as the frame before the one on the stage; just before the middle of frames 1/2 (0.05 s), where it read as the
    // frame after; the cut itself and both ends.
    for (const t of [1.9834, 1.9832, 1.99, 1.995, 0.9834, 0.9832, 0.047, 0.0499, 2, 0, 3]) show(t);
    fc.assert(
      fc.property(pausedAt(30), (t) => show(t)),
      { numRuns: 300 },
    );
  });

  it("names the frame on the stage at 24 and 29.97 fps too", () => {
    for (const fps of [24, 29.97]) {
      const timeline = { ...cut, canvas: { ...cut.canvas, fps } } as Timeline;
      h.timeline = timeline;
      const { rerender, unmount } = render(<StagePanel projectId="p1" />);
      const shown = (t: number) =>
        buildScene(timeline, t, new Map()).layers.map((l) => `${l.source}@${l.sourceTime}`);
      fc.assert(
        fc.property(pausedAt(fps), (t) => {
          h.playhead = t;
          rerender(<StagePanel projectId="p1" />);
          expect(shown(readout()), `${fps} fps, paused at ${t} s`).toEqual(shown(t));
        }),
        { numRuns: 200 },
      );
      unmount();
    }
  });

  it("says a clip is offline only when it is the clip on the stage", () => {
    h.mediaOffline = ["a.mp4"];
    // Just past the middle of frame 59: the stage shows b, the clip after the cut, whose file is there.
    h.playhead = 1.9834;
    const { rerender } = render(<StagePanel projectId="p1" />);
    expect(picture(1.9834)[0]).toMatch(/^b\.mp4@/);
    expect(screen.queryByText(/Media offline/)).toBeNull();
    // Just before it the stage still shows a, whose file is gone, and says so.
    h.playhead = 1.9832;
    rerender(<StagePanel projectId="p1" />);
    expect(picture(1.9832)[0]).toMatch(/^a\.mp4@/);
    expect(screen.getByText(/Media offline: a\.mp4/)).toBeInTheDocument();
  });
});

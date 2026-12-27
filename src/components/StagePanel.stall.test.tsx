// art-daddy/backlog#1152: the preview's sound dropped out for about 40 ms while playing. A picture frame a few
// milliseconds late held the clock, which stopped the sound and started it again 30 ms later.
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  playhead: 0,
  stalled: null as ((v: boolean) => void) | null,
  timeline: {
    canvas: { width: 1080, height: 1920, fps: 30 },
    tracks: [
      {
        id: "v1",
        kind: "video",
        clips: [{ id: "c1", source: "a.mp4", timeline_in: 0, timeline_out: 150 }],
      },
    ],
  },
}));

vi.mock("./PreviewCanvas", () => ({
  default: ({ onStalled }: { onStalled: (v: boolean) => void }) => {
    h.stalled = onStalled;
    return null;
  },
}));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
vi.mock("../store/chat", () => ({ useChat: (sel: any) => sel({ session: null }) }));
vi.mock("../store/projects", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  useProjects: (sel: any) => sel({ active: { name: "My Reel" } }),
}));
vi.mock("../store/editor", () => {
  const setPlayhead = (t: number) => {
    h.playhead = t;
  };
  const state = () => ({
    timeline: h.timeline,
    playhead: h.playhead,
    setPlayhead,
    mediaTabs: [],
    activeMediaTab: null,
    mediaNames: {},
    setActiveMediaTab: () => {},
    openMediaTab: () => {},
    closeMediaTab: () => {},
  });
  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    useEditor: Object.assign((sel: any) => sel(state()), { getState: state }),
  };
});

import StagePanel from "./StagePanel";
import { previewAudio } from "../preview/audioEngine";

let due: FrameRequestCallback[] = [];
let now = 0;

/** `n` display frames, 16 ms apart. */
function frames(n: number): void {
  for (let i = 0; i < n; i++) {
    const run = due;
    due = [];
    now += 16;
    act(() => run.forEach((cb) => cb(now)));
  }
}

/** Presses Play and lets the picture keep up for a while, then watches what the sound is asked to do. */
function playing() {
  render(<StagePanel projectId="p1" />);
  const audio = previewAudio()!;
  act(() => void window.dispatchEvent(new Event("artdaddy:toggle-play")));
  frames(10);
  return { play: vi.spyOn(audio, "play"), pause: vi.spyOn(audio, "pause") };
}

beforeEach(() => {
  h.playhead = 0;
  due = [];
  now = 1000;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => due.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("StagePanel: sound while the picture is late", () => {
  it("plays on through a picture a frame or two late", () => {
    const { play, pause } = playing();
    const before = h.playhead;
    act(() => h.stalled!(true));
    frames(2);
    act(() => h.stalled!(false));
    frames(1);
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(h.playhead).toBeGreaterThan(before);
  });

  it("still waits, sound and all, for a picture that stays late", () => {
    const { play, pause } = playing();
    act(() => h.stalled!(true));
    frames(10);
    expect(pause).toHaveBeenCalledTimes(1);
    act(() => h.stalled!(false));
    frames(1);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("waits at once for the new picture after a jump while playing", () => {
    const { pause } = playing();
    h.playhead = 4;
    frames(1);
    act(() => h.stalled!(true));
    frames(1);
    expect(pause).toHaveBeenCalled();
  });
});

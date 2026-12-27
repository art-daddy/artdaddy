// art-daddy/backlog#1152: the preview's sound dropped out for about 40 ms while playing. A picture frame a few
// milliseconds late held the clock, which stopped the sound and started it again 30 ms later. A late picture is
// let pass instead only once one has been drawn and kept up, only briefly, and never across a jump.
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the page hears from the preview worker. */
type Heard = { onStalled?: (stalled: boolean) => void; onDrawn?: (atSec: number) => void };

const h = vi.hoisted(() => ({
  playhead: 0,
  client: null as Heard | null,
  // A worker still starting up draws nothing and names nothing; one that draws reports each picture it draws.
  draws: true,
  starved: false,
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

vi.mock("../preview/previewClient", () => ({
  createPreviewClient: (_canvas: unknown, deps: Heard) => {
    h.client = deps;
    return { render() {}, setStore() {}, capture: async () => null, dispose() {} };
  },
}));
vi.mock("./StageOverlay", () => ({ default: () => null }));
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

const oneClip = h.timeline;
/** A video track cut at these frames, from 0 to the end of the last shot. */
const cutAt = (frames: number[]) => ({
  canvas: oneClip.canvas,
  tracks: [
    {
      id: "v1",
      kind: "video",
      clips: frames.slice(1).map((end, i) => ({
        id: `c${i}`,
        kind: "video",
        source: "a.mp4",
        timeline_in: frames[i],
        timeline_out: end,
      })),
    },
  ],
});

let due: FrameRequestCallback[] = [];
let now = 0;
/** Where the sound engine was last told to play from, and when; null while it is paused. */
let sound: { from: number; at: number } | null = null;

const drawn = (): void => {
  if (h.draws && !h.starved) act(() => h.client!.onDrawn?.(h.playhead));
};

/** `n` display frames, `ms` apart, the picture drawn after each while there is one. */
function frames(n: number, ms = 16): void {
  for (let i = 0; i < n; i++) {
    const run = due;
    due = [];
    now += ms;
    act(() => run.forEach((cb) => cb(now)));
    drawn();
  }
}

/** The worker names a missing picture, or its arrival, which it draws. */
function starve(v: boolean): void {
  h.starved = v;
  if (!v) h.draws = true;
  act(() => h.client!.onStalled!(v));
  drawn();
}

/** Presses Play and runs ten frames, then watches what the sound is asked to do. */
function playing() {
  render(<StagePanel projectId="p1" />);
  const audio = previewAudio()!;
  const play = vi.spyOn(audio, "play").mockImplementation((from) => {
    sound = { from, at: now };
  });
  const pause = vi.spyOn(audio, "pause").mockImplementation(() => {
    sound = null;
  });
  vi.spyOn(audio, "seek").mockImplementation((to) => {
    if (sound) sound = { from: to, at: now };
  });
  act(() => void window.dispatchEvent(new Event("artdaddy:toggle-play")));
  frames(10);
  play.mockClear();
  pause.mockClear();
  return { play, pause };
}

beforeEach(() => {
  h.timeline = oneClip;
  h.playhead = 0;
  h.draws = true;
  h.starved = false;
  sound = null;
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
    starve(true);
    frames(2);
    starve(false);
    frames(1);
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(h.playhead).toBeGreaterThan(before);
  });

  it("still waits, sound and all, for a picture that stays late", () => {
    const { play, pause } = playing();
    starve(true);
    frames(10);
    expect(pause).toHaveBeenCalledTimes(1);
    starve(false);
    frames(1);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("lets a delayed display tick run no further than a late picture is let pass", () => {
    const { pause } = playing();
    const before = h.playhead;
    starve(true);
    frames(1, 280);
    expect(h.playhead - before).toBeLessThanOrEqual(0.1001);
    expect(pause).toHaveBeenCalled();
  });

  // A short last shot: the picture before it runs out a little before the end of the 5 s timeline.
  it.each([
    ["a late display tick", [280]],
    ["ticks the grace covers", [40, 60]],
  ])("does not end playback while it waits for a late picture: %s", (_, ticks) => {
    h.playhead = 143 / 30;
    playing();
    starve(true);
    for (const ms of ticks) frames(1, ms);
    expect(screen.getByRole("button", { name: "pause" })).toBeInTheDocument();
    starve(false);
    frames(1, 30);
    expect(h.playhead).toBeGreaterThanOrEqual(148 / 30);
    expect(h.playhead).toBeLessThan(5);
  });

  // At a cut the new shot is read from another place in the file, which can take longer than the grace: run through
  // on it, a shot of three frames was never drawn.
  it.each([
    ["last", [0, 147, 150]],
    ["in the middle", [0, 90, 93, 150]],
  ])("waits for a three-frame shot %s until its picture is there", (_, cuts) => {
    const [, from, to] = cuts;
    h.timeline = cutAt(cuts);
    h.playhead = (from - 20) / 30;
    playing();
    let reached: number | undefined;
    let seen = false;
    for (let i = 0; i < 60; i++) {
      const frame = Math.round(h.playhead * 30);
      const inShot = frame >= from && frame < to;
      if (inShot) reached ??= now;
      // The worker names the missing picture two display frames after the playhead gets there, and has it at 150 ms.
      const waited = now - (reached ?? now);
      const lacking = inShot && waited >= 32 && waited < 150;
      if (lacking !== h.starved) starve(lacking);
      seen ||= inShot && waited >= 150;
      frames(1);
    }
    expect(seen).toBe(true);
    expect(h.playhead).toBeGreaterThanOrEqual(to / 30);
  });

  it("waits for the new picture after a jump, on the very tick that sees the jump", () => {
    const { pause } = playing();
    h.playhead = 149 / 30; // the last frame, which the worker already says it lacks
    starve(true);
    frames(1, 40);
    expect(h.playhead).toBe(149 / 30);
    expect(pause).toHaveBeenCalled();
  });

  it("waits at once for the new picture when its lack is named after the jump", () => {
    const { pause } = playing();
    h.playhead = 4;
    frames(1);
    starve(true);
    frames(1);
    expect(pause).toHaveBeenCalled();
  });

  it("keeps the sound with the picture through small steps back", () => {
    h.playhead = 2;
    playing();
    for (let i = 0; i < 12; i++) {
      h.playhead -= 1 / 30;
      starve(true);
      frames(2);
      starve(false);
      frames(1);
    }
    frames(10);
    expect(Math.abs(sound!.from + (now - sound!.at) / 1000 - h.playhead)).toBeLessThanOrEqual(0.1);
  });

  it("waits at once for the first picture of a worker still starting up", () => {
    h.draws = false;
    playing();
    frames(4);
    const before = h.playhead;
    starve(true);
    frames(6);
    expect(h.playhead).toBe(before);
  });
});

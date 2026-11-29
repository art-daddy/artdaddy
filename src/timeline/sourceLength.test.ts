// How long each clip's source is, in project frames: the bound both trim doors (set_clip_properties
// and the editor's drag) hold a clip to, so a clip cannot be stretched past its own footage. A wrong
// length either lets the export run out of frames or refuses an edit the footage allows.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { makeRunner, resetTestDocuments, seededCtx } from "../test/timelineKit";
import type { CommandResult } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { replaceTimeline } from "./engine";
import { emptyTimeline, type Clip } from "./model";
import { clearDurationCache } from "./placement";
import { maxSpanFrames, sourceLengths } from "./sourceLength";

beforeEach(() => clearDurationCache());
afterEach(async () => {
  clearDurationCache();
  await resetTestDocuments();
});

/** ffprobe that knows each file's duration (a number, a failure, or nothing), counting the asks. */
function durations(known: Record<string, number | "fail" | "none" | "throw">) {
  const asked: string[] = [];
  const runner = makeRunner((p, a): CommandResult => {
    if (p !== "ffprobe" || !a.includes("format=duration"))
      return { code: 0, stdout: "", stderr: "" };
    const file = a[a.length - 1];
    asked.push(file);
    const d = known[file];
    if (d === "throw") throw new Error("spawn ffprobe ENOENT");
    if (d === "fail" || d === undefined)
      return { code: 1, stdout: "", stderr: "Invalid data found" };
    if (d === "none") return { code: 0, stdout: "N/A\n", stderr: "" };
    return { code: 0, stdout: `${d}\n`, stderr: "" };
  });
  return { runner, asked };
}

async function withClips(
  runner: ReturnType<typeof makeRunner>,
  clips: Partial<Clip>[],
  fps = 30,
): Promise<ClientToolContext> {
  const { ctx, store } = await seededCtx(runner);
  const placed = await replaceTimeline(store, {
    ...emptyTimeline(1920, 1080, fps),
    tracks: [{ id: "v", kind: "video", z: 0, clips: clips as Clip[] }],
  });
  expect(placed).toBe(true);
  return ctx;
}

const clip = (id: string, kind: string, media_ref: unknown, at = 0): Partial<Clip> =>
  ({ id, kind, media_ref, timeline_in: at, timeline_out: at + 30 }) as Partial<Clip>;

describe("sourceLengths", () => {
  it("is the source's duration in project frames, rounded to the nearest frame", async () => {
    const f = durations({ "a.mp4": 10.5, "b.mp4": 10.01, "c.mp4": 10.02, "m.wav": 2 });
    const ctx = await withClips(f.runner, [
      clip("a", "video", "a.mp4"),
      clip("b", "video", "b.mp4", 30),
      clip("c", "video", "c.mp4", 60),
      clip("m", "audio", "m.wav", 90),
    ]);
    const got = await sourceLengths(ctx, ["a", "b", "c", "m"]);
    expect([...got.entries()]).toEqual([
      ["a", 315],
      ["b", 300],
      ["c", 301],
      ["m", 60],
    ]);
  });

  it("counts frames at the project's own frame rate", async () => {
    const f = durations({ "a.mp4": 10.5 });
    const ctx = await withClips(f.runner, [clip("a", "video", "a.mp4")], 24);
    expect((await sourceLengths(ctx, ["a"])).get("a")).toBe(252);
  });

  it("has no length for a still or a caption, and does not probe them", async () => {
    const f = durations({ "s.png": 5, "t.mp4": 5 });
    const ctx = await withClips(f.runner, [
      clip("s", "image", "s.png"),
      {
        id: "t",
        kind: "text",
        text: "hi",
        media_ref: "t.mp4",
        timeline_in: 30,
        timeline_out: 60,
      } as Partial<Clip>,
    ]);
    const got = await sourceLengths(ctx, ["s", "t"]);
    expect([...got.entries()]).toEqual([
      ["s", null],
      ["t", null],
    ]);
    expect(f.asked).toEqual([]);
  });

  it("has no length for a clip that is not there, an id that is not one, or a ref that is not a name", async () => {
    const f = durations({});
    const ctx = await withClips(f.runner, [clip("odd", "video", 42)]);
    const got = await sourceLengths(ctx, ["missing", null, "odd"]);
    expect([...got.entries()]).toEqual([
      ["missing", null],
      ["", null],
      ["odd", null],
    ]);
    expect(f.asked).toEqual([]);
  });

  it("has no length, rather than a short one, when the probe fails, cannot run or finds none", async () => {
    const f = durations({ "x.mp4": "fail", "y.mp4": "throw", "z.mp4": "none", "w.mp4": 0 });
    const ctx = await withClips(f.runner, [
      clip("x", "video", "x.mp4"),
      clip("y", "video", "y.mp4", 30),
      clip("z", "video", "z.mp4", 60),
      clip("w", "video", "w.mp4", 90),
    ]);
    const got = await sourceLengths(ctx, ["x", "y", "z", "w"]);
    expect([...got.values()]).toEqual([null, null, null, null]);
  });

  it("measures a clip asked for twice once", async () => {
    const f = durations({ "a.mp4": 4 });
    const ctx = await withClips(f.runner, [clip("a", "video", "a.mp4")]);
    const got = await sourceLengths(ctx, ["a", "a"]);
    expect([...got.entries()]).toEqual([["a", 120]]);
    expect(f.asked).toEqual(["a.mp4"]);
  });

  it("answers nothing when there is no timeline to read", async () => {
    const broken = { store: {}, runner: makeRunner() } as unknown as ClientToolContext;
    expect((await sourceLengths(broken, ["a"])).size).toBe(0);
  });
});

describe("maxSpanFrames", () => {
  it("is the source left after the in point, at the clip's speed", () => {
    expect(maxSpanFrames(300, 0, 1)).toBe(300);
    expect(maxSpanFrames(300, 100, 1)).toBe(200);
    expect(maxSpanFrames(300, 100, 2)).toBe(100);
    expect(maxSpanFrames(300, 0, 0.5)).toBe(600);
    expect(maxSpanFrames(10, 0, 3)).toBe(3); // whole frames only
  });

  it("is unbounded when the source has no known length", () => {
    for (const total of [null, 0, -5, Number.NaN]) expect(maxSpanFrames(total, 0, 1)).toBeNull();
  });

  it("reads a speed that is not positive as normal speed, and an in point before the start as the start", () => {
    expect(maxSpanFrames(300, 0, 0)).toBe(300);
    expect(maxSpanFrames(300, 0, -2)).toBe(300);
    expect(maxSpanFrames(300, 0, Number.NaN)).toBe(300);
    expect(maxSpanFrames(300, -50, 1)).toBe(300);
  });

  it("always leaves at least one frame", () => {
    expect(maxSpanFrames(300, 299.5, 1)).toBe(1);
    expect(maxSpanFrames(300, 400, 1)).toBe(1);
    expect(maxSpanFrames(300, 0, 1000)).toBe(1);
  });

  it("never asks for more source than there is, and shrinks as the in point or the speed grows", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.double({ min: 0.1, max: 16, noNaN: true }),
        fc.integer({ min: 1, max: 1000 }),
        (total, sourceIn, speed, more) => {
          const span = maxSpanFrames(total, sourceIn, speed)!;
          expect(Number.isInteger(span)).toBe(true);
          expect(span).toBeGreaterThanOrEqual(1);
          if (total - sourceIn >= speed)
            expect(sourceIn + span * speed).toBeLessThanOrEqual(total + 1e-6);
          // One more frame would run past the source.
          if (span > 1) expect(sourceIn + (span + 1) * speed).toBeGreaterThan(total - 1e-6);
          expect(maxSpanFrames(total, sourceIn + more, speed)!).toBeLessThanOrEqual(span);
          expect(maxSpanFrames(total, sourceIn, speed * 2)!).toBeLessThanOrEqual(span);
        },
      ),
    );
  });
});

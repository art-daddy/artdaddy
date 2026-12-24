// A seek made while the preview is still looking up a changed timeline's files is not undone when that timeline
// reaches the renderer (art-daddy/backlog#458).
//
// A changed timeline (a clip just placed, say) goes to the renderer only once its files are looked up, while a seek
// goes at once. The render used to carry the playhead from when the timeline changed, so a seek made during the
// look-up was overwritten when the render arrived, and the stage showed the old moment until the next seek or Play.
// In the real app a seek into a just-placed 1.5 GB film kept showing the film before it
// (e2e/desktop/media-library/bigOutput.mjs, row play-raw).
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { createPreviewClient } from "./previewClient";
import { createMainThreadPreview } from "./previewRuntime";
import type { PreviewEndpoint } from "./protocol";
import type { Scene } from "./scene";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";
import type { ProjectStoreAccess } from "../tools/store";

const drawn = vi.hoisted(() => ({ scenes: [] as unknown[] }));
// The renderer keeps every scene it is asked to draw: the last one is what the stage shows.
vi.mock("./renderer", () => ({
  PreviewRenderer: class {
    render = vi.fn((scene: unknown) => drawn.scenes.push(scene));
    setTexture = vi.fn();
    hasTexture = vi.fn(() => false);
    dropTextures = vi.fn();
    captureJpeg = vi.fn(async () => new ArrayBuffer(0));
    dispose = vi.fn();
  },
}));
// Every film opens, an hour long; no frame is ever decoded, which the scene does not need.
vi.mock("./videoSource", () => ({
  VideoSource: class {
    dims = { w: 1920, h: 1080 };
    end = 3600;
    codecFamily = "avc1";
    orientation = 0;
    whenReady = vi.fn(async () => undefined);
    pump = vi.fn();
    nearestFrame = vi.fn(() => null);
    idle = vi.fn();
    close = vi.fn();
  },
}));
vi.mock("./fonts", () => ({ loadBundledFonts: vi.fn(async () => undefined) }));

const FPS = 30;

/** A film on the video track, from `timelineIn` to `timelineOut` in project frames. */
const film = (ref: string, timelineIn: number, timelineOut: number): Clip => ({
  id: ref,
  kind: "video",
  media_ref: ref,
  source_in: 0,
  source_out: timelineOut - timelineIn,
  timeline_in: timelineIn,
  timeline_out: timelineOut,
});

const timeline = (...clips: Clip[]): Timeline => ({
  ...emptyTimeline(1920, 1080, FPS),
  tracks: [{ id: "v1", kind: "video", z: 0, clips }],
});

/** A project whose files are all on disk, none with a poster yet. */
const projectAt = (dir: string): ProjectStoreAccess =>
  ({
    projectDir: dir,
    resolveRef: async (ref: string) => `${dir}/library/${ref}`,
    exists: async () => false,
    byteSize: async () => 1024,
  }) as unknown as ProjectStoreAccess;

const canvas = (): HTMLCanvasElement =>
  ({ transferControlToOffscreen: () => ({}) }) as unknown as HTMLCanvasElement;

/** Notes each time-bearing message the page sends, as "render@7.8" or "seek@20.8", before it is delivered. */
function noting(endpoint: PreviewEndpoint, sent: string[]): PreviewEndpoint {
  const deliver = endpoint.postMessage.bind(endpoint);
  endpoint.postMessage = (message, transfer) => {
    if (message.type === "render" || message.type === "seek")
      sent.push(`${message.type}@${message.time}`);
    deliver(message, transfer);
  };
  return endpoint;
}

/** What the stage shows: the moment drawn last, and each film in it at its own time. */
function stage(): { at: number | undefined; films: string[] } {
  const scene = drawn.scenes.at(-1) as Scene | undefined;
  return {
    at: scene?.time,
    films: (scene?.layers ?? [])
      .filter((layer) => layer.kind === "video")
      .map((layer) => `${layer.source} at ${layer.sourceTime?.toFixed(1)} s`),
  };
}

describe("a seek made while a changed timeline's files are looked up", () => {
  it("is what the stage shows once that timeline arrives", async () => {
    vi.useFakeTimers();
    drawn.scenes.length = 0;
    const sent: string[] = [];
    let rawFound!: () => void;
    const rawLookedUp = new Promise<void>((resolve) => (rawFound = resolve));
    const client = createPreviewClient(canvas(), {
      // No worker here: the runtime a worker runs (previewRuntime) runs on this thread instead.
      createWorker: () => {
        throw new Error("no worker in this test");
      },
      createFallback: () => noting(createMainThreadPreview(), sent),
      resolve: async (_store, ref) => {
        if (ref === "raw.mov") await rawLookedUp; // the just-placed 1.5 GB film is found late
        return `asset://${ref}`;
      },
      resolveAnimation: async () => null,
      report: () => undefined,
    });
    try {
      client.setStore(projectAt("C:/projects/seek-while-loading"));
      const first = film("film.mp4", 0, 18 * FPS);
      client.render(timeline(first), 7.8);
      await vi.advanceTimersByTimeAsync(100);
      expect(stage()).toEqual({ at: 7.8, films: ["film.mp4 at 7.8 s"] });

      const placed = timeline(first, film("raw.mov", 18 * FPS, 36 * FPS)); // placed after the first
      client.render(placed, 7.8); // the timeline changed; the playhead is where it was
      await vi.advanceTimersByTimeAsync(100);
      client.render(placed, 20.8); // a seek into the new film while its file is looked up
      await vi.advanceTimersByTimeAsync(100);
      rawFound();
      await vi.advanceTimersByTimeAsync(100);

      expect(stage(), `the preview was sent ${sent.join(", ")}`).toEqual({
        at: 20.8,
        films: ["raw.mov at 2.8 s"],
      });
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
});

/** A worker that keeps what it is sent. Like previewRuntime, it draws the last timeline it was sent, at the last
 *  time it was sent: a render brings both, a seek only the time. */
class KeepingWorker {
  posted: Array<{ type: string; timeline?: Timeline; time?: number }> = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage(message: { type: string; timeline?: Timeline; time?: number }): void {
    this.posted.push(message);
    if (message.type === "probe")
      this.onmessage?.({ data: { type: "capabilities", webgl2: true } } as MessageEvent);
  }
  terminate(): void {}
  holds(): { timeline: Timeline | null; time: number | null } {
    let timeline: Timeline | null = null;
    let time: number | null = null;
    for (const message of this.posted) {
      if (message.type === "render") timeline = message.timeline ?? null;
      if (message.type === "render" || message.type === "seek") time = message.time ?? null;
    }
    return { timeline, time };
  }
  timelines(): Timeline[] {
    return this.posted.flatMap((m) => (m.type === "render" && m.timeline ? [m.timeline] : []));
  }
}

// One turn of the event loop: every look-up that can finish has finished, and its render is sent. (setImmediate, not
// setTimeout: a timer on Windows waits for the system clock's tick, about 15 ms.)
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const moment = fc.integer({ min: 0, max: 600 }).map((tenths) => tenths / 10);
// What the page can do: change the timeline (moving the playhead too, or not) in this project or after opening
// another, seek, or let one of the look-ups still running finish. A slow look-up waits for its own "land".
const step = fc.oneof(
  fc.record({ op: fc.constant("edit" as const), slow: fc.boolean(), to: fc.option(moment) }),
  fc.record({ op: fc.constant("switch" as const), slow: fc.boolean(), to: fc.option(moment) }),
  fc.record({ op: fc.constant("seek" as const), to: moment }),
  fc.record({ op: fc.constant("land" as const), pick: fc.nat() }),
);

describe("the moment the preview draws", () => {
  it("is the page's latest playhead whenever it draws the page's timeline, whatever the order of edits, seeks and look-ups", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
        const worker = new KeepingWorker();
        const slow = new Set<string>();
        const running = new Map<string, () => void>();
        const client = createPreviewClient(canvas(), {
          createWorker: () => worker as unknown as Worker,
          resolve: (_store, ref) =>
            slow.has(ref)
              ? new Promise<string>((resolve) => running.set(ref, () => resolve(`asset://${ref}`)))
              : Promise.resolve(`asset://${ref}`),
          resolveAnimation: async () => null,
          report: () => undefined,
        });
        let projects = 0;
        client.setStore(projectAt(`C:/projects/p${projects}`));
        const made: Timeline[] = [];
        const page: { timeline: Timeline | null; time: number } = { timeline: null, time: 0 };
        const check = (when: string): void => {
          const held = worker.holds();
          if (held.timeline !== null && held.timeline === page.timeline)
            expect(held.time, `the moment drawn ${when}`).toBe(page.time);
          const order = worker.timelines().map((t) => made.indexOf(t));
          expect(order, "an older timeline is never sent after a newer one").toEqual(
            [...order].sort((a, b) => a - b),
          );
        };
        try {
          for (const [i, s] of steps.entries()) {
            if (s.op === "edit" || s.op === "switch") {
              if (s.op === "switch") client.setStore(projectAt(`C:/projects/p${++projects}`));
              const ref = `clip${made.length}.mp4`;
              if (s.slow) slow.add(ref);
              const next = timeline(film(ref, 0, 60 * FPS));
              made.push(next);
              page.timeline = next;
              if (s.to !== null) page.time = s.to;
              client.render(next, page.time);
            } else if (s.op === "seek") {
              page.time = s.to;
              client.render(page.timeline, s.to);
            } else {
              const refs = [...running.keys()];
              if (refs.length > 0) {
                const ref = refs[s.pick % refs.length];
                running.get(ref)?.();
                running.delete(ref);
              }
            }
            await flush();
            check(`after step ${i + 1}`);
          }
          for (const finish of running.values()) finish();
          running.clear();
          await flush();
          check("once every look-up has finished");
          expect(worker.holds().timeline, "the timeline drawn in the end").toBe(page.timeline);
        } finally {
          client.dispose();
        }
      }),
    );
  });
});

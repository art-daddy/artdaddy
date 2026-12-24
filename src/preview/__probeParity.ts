// Dev-only probe for e2e/ui/parity.spec.ts (art-daddy/backlog#83). Draws a parity case of
// __parityCases.ts, on demand (window.__parityDraw), or a timeline the spec built
// (window.__parityDrawTimeline), with the preview's OWN client -
// createPreviewClient: the real source resolution (resolvePreviewUrl, with its H.264 calibration), the
// runtime the preview worker runs (startPreviewRuntime, here on the main thread, which is where the app
// runs it when the worker has no WebGL2), the main thread's text rasteriser and the bundled fonts - at
// one compared frame, and reports what the canvas SHOWS, pooled into the same block means the export's
// references hold. Nothing is read back from the code under test: the answer is read off the pixels.
// Not part of the production build.
import {
  ALL_PARITY_CASES,
  PARITY_BLOCK,
  PARITY_DIR,
  PARITY_MEDIA,
  type ParityCase,
} from "./__parityCases";
import { createPreviewClient } from "./previewClient";
import { createMainThreadPreview } from "./previewRuntime";
import {
  type PreviewEndpoint,
  type PreviewInbound,
  type PreviewOutbound,
  timelineSources,
} from "./protocol";
import { setAssetAccessGrant, setAssetUrlConverter } from "./resolve";
import { fromRgba, pool } from "../test/frameParity";
import type { Timeline } from "../timeline/model";
import type { ProjectStoreAccess } from "../tools/store";

export interface ParityShot {
  case: string;
  frame: number;
  /** The block grid, PARITY_BLOCK times smaller than the canvas each way. */
  w: number;
  h: number;
  /** RGB block means, row by row. */
  blocks: number[];
  /** The whole frame as a PNG data URL: kept as evidence when its test fails. */
  png: string;
  /** How many times the runtime drew, and how long the picture took to settle. */
  renders: number;
  settledMs: number;
  /** Anything the preview reported going wrong (a source it could not show, a render error). */
  errors: string[];
}

const SETTLE_MS = 400; // no new picture for this long, with nothing outstanding: the frame is final
const SHOT_LIMIT_MS = 30_000;
const LIBRARY = "/parity-probe/library/";

const stage = (what: string): void => {
  (window as unknown as { __parityStage: string }).__parityStage = what;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The library the app would resolve a ref through: here a ref is the media file's own name, and its
// file is served by the dev server from the fixtures folder.
setAssetUrlConverter(
  (abs) => new URL(`/${PARITY_DIR}/${abs.slice(abs.lastIndexOf("/") + 1)}`, location.href).href,
);
setAssetAccessGrant(async () => {});
const store = {
  projectDir: "/parity-probe",
  resolveRef: async (ref: string) => `${LIBRARY}${ref}`,
  exists: async () => false,
  resolveWritable: () => null,
  linksFile: async () => false,
  readText: async () => "",
} as unknown as ProjectStoreAccess;

/** The runtime's endpoint, with every message in and out shown to the probe first. */
function tapped(
  inner: PreviewEndpoint,
  out: (message: PreviewOutbound) => void,
  into: (message: PreviewInbound) => void,
): PreviewEndpoint {
  const outer: PreviewEndpoint = {
    onmessage: null,
    postMessage(message, transfer) {
      into(message);
      inner.postMessage(message, transfer);
    },
    terminate() {
      inner.terminate();
    },
  };
  inner.onmessage = (event) => {
    out(event.data);
    outer.onmessage?.(event);
  };
  return outer;
}

/** A case open in a preview client of its own: `rest` puts the playhead on a frame, as a person who pauses there
 *  does, and answers the settled picture. */
interface Stage {
  rest(frame: number, quietMs?: number): Promise<ImageData>;
  /** Since the last `rest` began: how many times the runtime drew, and how long the picture took to settle. */
  renders(): number;
  settledMs(): number;
  png(): string;
  /** Anything the preview reported going wrong (a source it could not show, a render error). */
  errors: string[];
  close(): void;
}

function openCase(c: ParityCase): Stage {
  const timeline = c.timeline((media) => PARITY_MEDIA[media]);
  const fps = timeline.canvas.fps;
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const snapshot = document.createElement("canvas");
  snapshot.width = timeline.canvas.width;
  snapshot.height = timeline.canvas.height;
  const pen = snapshot.getContext("2d", { willReadFrequently: true })!;
  const errors: string[] = [];
  const sized = new Set<string>();
  let renders = 0;
  let lastRender = 0;
  let stalled = false;
  let textOut = 0;
  let started = performance.now();
  const client = createPreviewClient(canvas, {
    createWorker: () => {
      throw new Error("the parity probe draws with the main-thread runtime");
    },
    createFallback: () =>
      tapped(
        createMainThreadPreview(),
        (message) => {
          if (message.type === "rendered") {
            // The SAME task as the draw: the WebGL context does not preserve its drawing buffer.
            pen.drawImage(canvas, 0, 0);
            renders += 1;
            lastRender = performance.now();
          } else if (message.type === "stalled") stalled = message.stalled;
          else if (message.type === "needText") textOut += 1;
          else if (message.type === "dims") sized.add(message.source);
          else if (message.type === "failure")
            errors.push(`${message.source}: ${message.reason} ${message.codec}`.trim());
          else if (message.type === "error") errors.push(message.message);
        },
        (message) => {
          if (message.type === "textBitmap") textOut -= 1;
        },
      ),
    resolveAnimation: async () => null,
    report: () => undefined,
    onError: (message) => errors.push(message),
  });
  client.setStore(store);
  const sources = timelineSources(timeline).length;
  return {
    errors,
    renders: () => renders,
    settledMs: () => Math.round(lastRender - started),
    png: () => snapshot.toDataURL("image/png"),
    async rest(frame, quietMs = SETTLE_MS) {
      renders = 0;
      started = performance.now();
      client.render(timeline, frame / fps);
      for (;;) {
        await sleep(50);
        const now = performance.now();
        const settled =
          renders > 0 &&
          !stalled &&
          textOut === 0 &&
          sized.size >= sources &&
          now - lastRender >= quietMs;
        if (settled || errors.length) break;
        if (now - started > SHOT_LIMIT_MS) {
          errors.push(
            `did not settle in ${SHOT_LIMIT_MS} ms (renders ${renders}, stalled ${stalled}, text outstanding ${textOut}, sources sized ${sized.size}/${sources})`,
          );
          break;
        }
      }
      return pen.getImageData(0, 0, snapshot.width, snapshot.height);
    },
    close() {
      client.dispose();
      // Release the context now rather than at garbage collection: a page holds only a few.
      canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
    },
  };
}

async function shoot(c: ParityCase, frame: number): Promise<ParityShot> {
  const at = openCase(c);
  try {
    const pixels = await at.rest(frame);
    const blocks = pool(fromRgba(pixels.data, pixels.width, pixels.height), PARITY_BLOCK);
    return {
      case: c.name,
      frame,
      w: blocks.w,
      h: blocks.h,
      blocks: Array.from(blocks.rgb),
      png: at.png(),
      renders: at.renders(),
      settledMs: at.settledMs(),
      errors: at.errors,
    };
  } finally {
    at.close();
  }
}

/** What a person sees who rests on each of `frames` in turn, in ONE client, whose decoder goes on from where it
 *  was: line `y` of the settled picture (RGB, left to right). It stops at the first frame that does not come. */
export interface ParityWalk {
  lines: number[][];
  errors: string[];
}

async function walk(name: string, frames: readonly number[], y: number): Promise<ParityWalk> {
  const c = ALL_PARITY_CASES.find((p) => p.name === name);
  if (!c) throw new Error(`no parity case named ${name}`);
  stage(`${name}, ${frames.length} frames in turn`);
  const at = openCase(c);
  const lines: number[][] = [];
  try {
    for (const frame of frames) {
      const { data, width } = await at.rest(frame, 100);
      if (at.errors.length) break;
      const line = data.subarray(y * width * 4, (y + 1) * width * 4);
      lines.push(Array.from(line).filter((_, i) => i % 4 !== 3));
    }
    return { lines, errors: at.errors };
  } finally {
    at.close();
    stage("idle");
  }
}

/** What the spec calls: draw one case at one frame, on demand, so a failed test costs one picture. */
async function draw(name: string, frame: number): Promise<ParityShot> {
  const c = ALL_PARITY_CASES.find((p) => p.name === name);
  if (!c) throw new Error(`no parity case named ${name}`);
  stage(`${name}@${frame}`);
  try {
    return await shoot(c, frame);
  } finally {
    stage("idle");
  }
}

/** Draw a timeline the spec built (one with no media: a caption on the bare canvas) at one frame, for a test that
 *  holds the preview to another picture the preview draws. */
async function drawTimeline(timeline: Timeline, frame: number): Promise<ParityShot> {
  stage(`timeline@${frame}`);
  try {
    return await shoot(
      { name: "timeline", what: "", frames: [frame], timeline: () => timeline },
      frame,
    );
  } finally {
    stage("idle");
  }
}

Object.assign(window, {
  __parityDraw: draw,
  __parityDrawTimeline: drawTimeline,
  __parityWalk: walk,
  __parityReady: true,
});

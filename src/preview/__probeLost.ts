// Dev-only browser probe for a LOST graphics context (e2e/ui/lostContext.spec.ts).
//
// Runs the preview itself (previewRuntime.ts) on one stage that has everything it puts on the graphics chip: a photo,
// an animated still, a tone curve, a blended layer, a title, a video, and a video that has only its poster. Then it
// takes the context away, truly (WEBGL_lose_context), and gives it back. The page says what the preview
// said meanwhile and which colours were on the stage; whether that is right is the spec's to say.
//
// Loaded twice: by the page, and as the worker the page starts, because the app draws in one.
import type { Timeline } from "../timeline/model";
import { type PreviewScope, startPreviewRuntime } from "./previewRuntime";
import type { PreviewInbound, PreviewRenderMsg } from "./protocol";
import { rasterizeText } from "./text";

/** The context goes before the preview starts, before it has drawn anything, or while its picture is on the stage. */
export type When = "start" | "first" | "shown";
type RGB = [number, number, number];

export interface LostTile {
  name: string;
  at: [number, number];
  want: RGB;
  within: number;
}
export interface LostRun {
  tiles: LostTile[];
  /** What the preview told the page, in order, up to the loss, while the context was away, and from its return on. */
  said: { before: string[]; away: string[]; after: string[] };
  /** What was on the stage at the end, tile by tile. */
  colours: Record<string, number[]>;
  /** How far the picture after the return is from the one before the loss: the largest difference in any pixel. */
  apart: number | null;
}

const LIMIT_MS = 15_000;
const TILE = 100;
const STAGE = { width: 4 * TILE, height: 2 * TILE, fps: 30 };
/** The fixture is one flat red up to its first second. */
const FILM = "/e2e/ui/fixtures/mac-recording-preview.mp4";

const middle = (column: number, row: number): [number, number] => [
  column * TILE + TILE / 2,
  row * TILE + TILE / 2,
];
const TILES: LostTile[] = [
  { name: "photo", at: middle(0, 0), want: [200, 60, 40], within: 3 },
  { name: "animated still", at: middle(1, 0), want: [40, 170, 90], within: 3 },
  { name: "tone curve", at: middle(2, 0), want: [217, 217, 217], within: 4 }, // 153 without it
  { name: "multiply", at: middle(3, 0), want: [107, 107, 107], within: 3 }, // 153 over 179
  { name: "title", at: [150, 128], want: [30, 60, 200], within: 3 }, // its box, above the letters
  { name: "film", at: middle(2, 1), want: [200, 8, 28], within: 40 },
  { name: "poster", at: middle(3, 1), want: [160, 90, 200], within: 3 },
];

async function flat([r, g, b]: RGB): Promise<string> {
  const canvas = new OffscreenCanvas(8, 8);
  const context = canvas.getContext("2d")!;
  context.fillStyle = `rgb(${r} ${g} ${b})`;
  context.fillRect(0, 0, 8, 8);
  return URL.createObjectURL(await canvas.convertToBlob({ type: "image/png" }));
}

/** The stage as the page would send it. */
async function stage(): Promise<PreviewRenderMsg> {
  const clip = (kind: "image" | "video", media_ref: string, [x, y]: number[], extra = {}) => ({
    id: media_ref,
    kind,
    media_ref,
    timeline_in: 0,
    timeline_out: 30,
    source_in: 0,
    source_out: 30,
    transform: {
      position: { x: x / STAGE.width, y: y / STAGE.height },
      scale_x: TILE / STAGE.width,
      scale_y: TILE / STAGE.height,
    },
    ...extra,
  });
  const clips = [
    clip("image", "photo", middle(0, 0)),
    clip("image", "gif", middle(1, 0)),
    clip("image", "light", middle(2, 0), {
      color: {
        masterCurve: [
          [0, 0.05],
          [0.4, 0.15],
          [0.6, 0.85],
          [1, 0.95],
        ],
      },
    }),
    clip("image", "lighter", middle(3, 0)),
    clip("image", "light", middle(3, 0), { id: "over", blend: "multiply" }),
    clip("video", "film", middle(2, 1)),
    clip("video", "uncopied", middle(3, 1)),
    {
      id: "title",
      kind: "text",
      text: "title",
      timeline_in: 0,
      timeline_out: 30,
      style: { size: 16, box: { color: "#1e3cc8", opacity: 1, padding: 25 } },
      transform: { position: { x: 150 / STAGE.width, y: 150 / STAGE.height } },
    },
  ];
  return {
    type: "render",
    time: 0.4,
    timeline: {
      units: "frames",
      canvas: STAGE,
      tracks: clips.map((one, z) => ({
        id: `v${z}`,
        kind: one.kind === "text" ? "text" : "video",
        z,
        clips: [one],
      })),
    } as unknown as Timeline,
    urls: {
      photo: await flat([200, 60, 40]),
      gif: await flat([90, 90, 90]), // drawn unmoving until its frames are there: not the colour asked for
      light: await flat([153, 153, 153]),
      lighter: await flat([179, 179, 179]),
      film: new URL(FILM, location.href).href,
    },
    posters: { uncopied: await flat([160, 90, 200]) },
    animations: {
      gif: {
        url: await flat([40, 170, 90]),
        timing: { den: 100, pts: [0], period: 100, passes: 1 },
      },
    },
  };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(come: () => boolean): Promise<void> {
  const end = performance.now() + LIMIT_MS;
  while (!come() && performance.now() < end) await sleep(20);
}

async function run(canvas: HTMLCanvasElement | OffscreenCanvas, when: When): Promise<LostRun> {
  // A canvas has one context, whoever asks for it: this is the one the preview is going to draw with.
  const gl = (canvas as HTMLCanvasElement).getContext("webgl2", {
    alpha: false,
    premultipliedAlpha: false,
  });
  if (!gl) throw new Error("no WebGL2 context");
  const context = gl.getExtension("WEBGL_lose_context")!;
  const gone = new Promise((heard) => canvas.addEventListener("webglcontextlost", heard));
  const said: LostRun["said"] = { before: [], away: [], after: [] };
  let now: keyof LostRun["said"] = "before";
  let picture: Uint8Array | null = null;
  const onStage = (): Uint8Array | null => picture;

  const colour = ([x, y]: [number, number]): number[] => {
    const from = ((STAGE.height - 1 - y) * STAGE.width + x) * 4; // the first row read is the lowest
    return [...(picture?.subarray(from, from + 3) ?? [])];
  };
  const shown = (): boolean =>
    TILES.every(({ at, want, within }) => {
      const levels = colour(at);
      return want.every((level, i) => Math.abs(level - levels[i]) <= within);
    });
  const lose = (): void => {
    context.loseContext();
    now = "away";
  };

  const send = (message: PreviewInbound) =>
    scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  const scope: PreviewScope = {
    onmessage: null,
    postMessage(message) {
      if (message.type === "needText")
        void rasterizeText(message.layer).then((bitmap) =>
          send({ type: "textBitmap", key: message.key, bitmap: bitmap ?? undefined }),
        );
      if (message.type === "rendered") {
        // In the same task as the draw: the context does not keep its picture.
        picture = new Uint8Array(STAGE.width * STAGE.height * 4);
        gl.readPixels(0, 0, STAGE.width, STAGE.height, gl.RGBA, gl.UNSIGNED_BYTE, picture);
      }
      if (message.type === "picture") said[now].push(`${message.source}: ${message.step}`);
      else if (message.type === "captured")
        said[now].push(message.bytes ? "captured" : "captured nothing");
      else said[now].push(message.type);
    },
  };
  const project = await stage();
  const dispose = startPreviewRuntime(scope);
  try {
    if (when === "start") lose();
    send({ type: "init", canvas });
    if (when === "first") lose();
    send(project);
    let before: Uint8Array | null = null;
    if (when === "shown") {
      await until(shown);
      before = onStage();
      lose();
      send({ type: "seek", time: 0.2 }); // another picture of the same red: something to upload and to draw
    } else await until(() => said.away.includes("film: draw") || said.away.includes("error"));
    await gone;
    await sleep(500); // time enough to say what is not so
    send({ type: "capture", requestId: 1 });
    await sleep(100);

    now = "after";
    picture = null;
    context.restoreContext();
    await until(shown);
    const after = onStage();
    return {
      tiles: TILES,
      said,
      colours: Object.fromEntries(TILES.map(({ name, at }) => [name, colour(at)])),
      apart:
        before &&
        before.reduce((most, level, i) => Math.max(most, Math.abs(level - (after?.[i] ?? 0))), 0),
    };
  } finally {
    dispose();
  }
}

if (typeof document === "undefined") {
  const worker = self as unknown as Worker;
  worker.onmessage = ({ data }: MessageEvent<When>) =>
    void run(new OffscreenCanvas(STAGE.width, STAGE.height), data).then(
      (seen) => worker.postMessage(seen),
      (error) => worker.postMessage(String(error)),
    );
} else {
  const asked = new URLSearchParams(location.search);
  const when = asked.get("when") as When;
  const tell = (seen: LostRun | string): void => {
    (window as unknown as { __lost: LostRun | string }).__lost = seen;
  };
  if (asked.get("where") === "worker") {
    const worker = new Worker(new URL("./__probeLost.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<LostRun | string>) => tell(data);
    worker.onerror = (event) => tell(`the worker failed: ${event.message}`);
    worker.postMessage(when);
  } else {
    const canvas = document.body.appendChild(document.createElement("canvas"));
    run(canvas, when).then(tell, (error) => tell(String(error)));
  }
}

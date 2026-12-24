// Dev-only browser probe for TRANSPARENCY in the real shader (e2e/ui/alpha.spec.ts).
//
// Every way something see-through reaches the screen, each on its own 100x100 tile over one flat
// colour: a half-transparent PNG as a still and as a frame of an animated still, a title's coloured
// box and its soft-edged letters, each blend mode, and what fades, keys, dips or is graded to white.
// The page draws and says what each tile was made from; what it should look like is the spec's to say.
import type { Timeline } from "../timeline/model";
import type { BlendKind } from "../timeline/renderPlan";
import { loadImage } from "./loader";
import { PreviewRenderer } from "./renderer";
import { type AssetDims, buildScene, type TextLayer, textLayerToImageLayer } from "./scene";
import { AnimatedStill } from "./stillAnimation";
import { rasterizeText } from "./text";

type RGB = [number, number, number];

/** What one tile was made from: the picture's own colour, how much of it shows, how it blends, and how
 *  many of it lie on each other. */
export interface AlphaTile {
  name: string;
  blend: BlendKind;
  colour: RGB;
  alpha: number;
  times: number;
  /** The tile's middle, in canvas px. */
  at: [number, number];
}
export interface AlphaProbe {
  base: RGB;
  tiles: AlphaTile[];
  /** Where the white letters are: x, y, w, h. */
  letters: [number, number, number, number];
}

const TILE = 100;
const COLUMNS = 6;
const CANVAS = { width: 600, height: 600, fps: 30 };
const BASE: RGB = [96, 160, 224];
/** Added to the base it stays below white in every channel. */
const PICTURE: RGB = [120, 60, 30];
/** Added to the base it goes past white in two. */
const LIGHT: RGB = [153, 153, 153];
const WHITE: RGB = [255, 255, 255];
const GREEN: RGB = [0, 255, 0];

const be32 = (n: number): number[] => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function crc32(bytes: number[]): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}
const chunk = (type: string, data: number[]): number[] => {
  const body = [...new TextEncoder().encode(type), ...data];
  return [...be32(data.length), ...body, ...be32(crc32(body))];
};

/** A PNG file of one straight colour, written byte by byte: a canvas could not make it (it stores
 *  the colour already multiplied, and forgets what is under alpha 0, as a drawing program does not). */
function png([r, g, b]: RGB, alpha: number, size = 8): string {
  const row = [0, ...Array.from({ length: size }, () => [r, g, b, alpha]).flat()];
  const raw = Array.from({ length: size }, () => row).flat();
  let s1 = 1;
  let s2 = 0;
  for (const byte of raw) {
    s1 = (s1 + byte) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const n = raw.length;
  // zlib: its header, one stored (uncompressed) block, the adler32 of the data.
  const data = [
    0x78,
    1,
    1,
    n & 255,
    n >> 8,
    ~n & 255,
    (~n >> 8) & 255,
    ...raw,
    ...be32(s2 * 65536 + s1),
  ];
  const bytes = [
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...chunk("IHDR", [...be32(size), ...be32(size), 8, 6, 0, 0, 0]),
    ...chunk("IDAT", data),
    ...chunk("IEND", []),
  ];
  return URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
}

const title = (over: Partial<TextLayer>): TextLayer => ({
  kind: "text",
  text: "",
  z: 99,
  opacity: 1,
  box: { x: 0, y: 0, w: TILE, h: TILE },
  fontPx: 36,
  color: "#ffffff",
  align: "center",
  anchorV: "middle",
  font: "sans-serif",
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  weight: null,
  letterSpacingPx: 0,
  outline: null,
  shadow: null,
  bgBox: null,
  karaoke: null,
  ...over,
});

async function draw(canvas: HTMLCanvasElement): Promise<AlphaProbe> {
  const renderer = new PreviewRenderer(canvas);
  const upload = async (key: string, colour: RGB, alpha: number): Promise<string> => {
    const { bitmap } = await loadImage(png(colour, alpha));
    renderer.setTexture(key, bitmap);
    return key;
  };
  const base = await upload("base", BASE, 255);
  const half = await upload("half", PICTURE, 128);
  const full = await upload("full", PICTURE, 255);
  const light = await upload("light", LIGHT, 255);
  const bright = await upload("bright", [200, 180, 160], 255);
  const green = await upload("green", GREEN, 255);
  // Colour hidden under alpha 0, as drawing programs leave it: it must never show.
  const clear = await upload("clear", WHITE, 0);

  let arrived = (): void => {};
  const timing = { den: 100, pts: [0], period: 100, passes: 1 };
  const still = new AnimatedStill(
    "gif",
    png(PICTURE, 128),
    timing,
    () => renderer,
    () => arrived(),
  );
  let frame: string | null = null;
  for (let tries = 0; !(frame = still.keyFor(30, { k: 0, len: 30, speed: 1 })); tries++) {
    if (tries > 50) throw new Error("the animated still never put a frame on the GPU");
    await new Promise<void>((go) => {
      arrived = go;
      setTimeout(go, 200);
    });
  }

  const tiles: AlphaTile[] = [];
  const clips: unknown[] = [];
  const next = (): [number, number] => [
    (tiles.length % COLUMNS) * TILE + TILE / 2,
    Math.floor(tiles.length / COLUMNS) * TILE + TILE / 2,
  ];
  const tile = (
    name: string,
    source: string,
    colour: RGB,
    alpha: number,
    extra: { blend?: BlendKind } & Record<string, unknown> = {},
    times = 1,
  ): void => {
    const at = next();
    tiles.push({ name, blend: extra.blend ?? "normal", colour, alpha, times, at });
    const clip = {
      kind: "image",
      media_ref: source,
      timeline_in: 0,
      timeline_out: 30,
      transform: {
        position: { x: at[0] / CANVAS.width, y: at[1] / CANVAS.height },
        scale_x: TILE / CANVAS.width,
        scale_y: TILE / CANVAS.height,
      },
      ...extra,
    };
    for (let n = 0; n < times; n++) clips.push(clip);
  };
  const HALF = 128 / 255;
  const keyed = [{ type: "chroma", params: { color: "#00FF00", similarity: 0.42, blend: 0 } }];
  tile("a still", half, PICTURE, HALF);
  tile("a frame of an animated still", frame, PICTURE, HALF);
  tile("a still at half opacity", half, PICTURE, HALF / 2, { opacity: 0.5 });
  tile("colour under alpha 0", clear, WHITE, 0);
  tile("graded past white, at half opacity", bright, WHITE, 0.5, {
    opacity: 0.5,
    color: { exposure: 3 },
  });
  for (const blend of ["add", "multiply", "screen", "overlay"] as const) {
    tile(`${blend}: a half-transparent still`, half, PICTURE, HALF, { blend });
    tile(`${blend}: colour under alpha 0`, clear, WHITE, 0, { blend });
    tile(`${blend}: an opaque still at half opacity`, full, PICTURE, 0.5, { blend, opacity: 0.5 });
    tile(`${blend}: a light still at half opacity`, light, LIGHT, 0.5, { blend, opacity: 0.5 });
    tile(`${blend}: what the chroma key removed`, green, GREEN, 0, { blend, effects: keyed });
  }
  // Each of the three has the ones before it below it, not only the base.
  for (const blend of ["add", "overlay"] as const)
    tile(`${blend}: three on each other`, full, PICTURE, 0.5, { blend, opacity: 0.5 }, 3);

  const dims = new Map<string, AssetDims>(
    [base, half, full, light, bright, green, clear, frame].map((key) => [key, { w: 8, h: 8 }]),
  );
  const under = {
    kind: "image",
    media_ref: base,
    timeline_in: 0,
    timeline_out: 30,
    fit: "stretch",
  };
  const timeline = {
    units: "frames",
    canvas: CANVAS,
    tracks: [under, ...clips].map((clip, z) => ({ id: `v${z}`, kind: "video", z, clips: [clip] })),
  } as unknown as Timeline;
  const scene = buildScene(timeline, 0, dims);

  /** What the scene draws without a clip of its own: a title, a dip's colour. */
  const boxAt = ([x, y]: [number, number]) => ({
    x: x - TILE / 2,
    y: y - TILE / 2,
    w: TILE,
    h: TILE,
  });
  const write = async (key: string, layer: TextLayer): Promise<void> => {
    const bitmap = await rasterizeText(layer);
    if (!bitmap) throw new Error("no 2D canvas to draw the title with");
    renderer.setTexture(key, bitmap);
    scene.layers.push(textLayerToImageLayer(layer, key));
  };
  const boxed = next();
  tiles.push({
    name: "a title's box",
    blend: "normal",
    colour: PICTURE,
    alpha: 0.5,
    times: 1,
    at: boxed,
  });
  await write(
    "box",
    title({ box: boxAt(boxed), bgBox: { color: "#783c1e", opacity: 0.5, paddingPx: 40 } }),
  );
  const dip = next();
  tiles.push({
    name: "a dip through white",
    blend: "normal",
    colour: WHITE,
    alpha: 0.5,
    times: 1,
    at: dip,
  });
  scene.layers.push({
    ...scene.layers[0],
    source: "",
    solid: [1, 1, 1],
    opacity: 0.5,
    dst: boxAt(dip),
    clipBox: boxAt(dip),
  });
  const letters: AlphaProbe["letters"] = [4 * TILE, 5 * TILE, 2 * TILE, TILE];
  await write(
    "letters",
    title({
      text: "Soft edges",
      box: { x: letters[0], y: letters[1], w: letters[2], h: letters[3] },
    }),
  );

  renderer.render(scene);
  // In the same task as the draw: the context does not keep its picture (see preview.spec.ts).
  const snap = document.createElement("canvas");
  snap.id = "probe-snapshot";
  snap.width = canvas.width;
  snap.height = canvas.height;
  (snap.getContext("2d") as CanvasRenderingContext2D).drawImage(canvas, 0, 0);
  document.body.appendChild(snap);
  return { base: BASE, tiles, letters };
}

const page = window as unknown as { __probe: string; __alpha: AlphaProbe };
draw(document.getElementById("probe") as HTMLCanvasElement).then(
  (drawn) => {
    page.__alpha = drawn;
    page.__probe = "ok";
  },
  (e) => {
    page.__probe = `error: ${String(e)}`;
  },
);

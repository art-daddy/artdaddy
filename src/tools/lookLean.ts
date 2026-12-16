// The look switch (art-daddy/backlog#273), both speed-ups ON as it ships (decided 15 Dec 2026): a timeline look draws its
// frame at the size the model is sent (768 px on its long side, tools/inspect.ts) instead of the canvas's, and reads a
// layer from the preview copy the app keeps of its file (720p, a keyframe every 15 frames: preview/mediaProxy.ts) instead of
// the original. Either one makes a look cheaper, and neither changes what is on screen, or where: the size draws each layer
// once at the look's size instead of at the canvas's and then fitting the frame (a line 1 px wide at 1080p is about 0.4 px
// at 768), and the copy is a 720p encode of the same frames.
//
// What never changes: the renderer is the export's own graph (timeline/render.ts) in every case, and an export never reads
// this switch. The switch changes only the files that graph reads and the size it composites at; the preview's renderer
// (preview/scene.ts) is never used. A layer whose copy cannot stand for its original (more than 8 bits, an HDR transfer, a
// wide gamut, or no copy at all) keeps the original whatever the switch says.
//
// Kept in the webview's storage under `artdaddy-look-lean-v1`: "off" switches both off, "size" or "copy" keeps one of
// them. Anything else, nothing, or a storage that cannot be read: both, as it ships.

/** Where the switch is kept. */
export const LOOK_LEAN_KEY = "artdaddy-look-lean-v1";

export interface LookLean {
  /** Composite the look's frame at the look's own size instead of the canvas's. */
  readonly size: boolean;
  /** Read a layer from its preview copy where one exists and can stand for the original ({@link copyStandsFor}). */
  readonly copy: boolean;
}

/** The switch off: the frame drawn at the canvas's size from the originals, as an export draws it. */
export const LOOK_LEAN_OFF: LookLean = Object.freeze({ size: false, copy: false });
/** The switch as it ships: both on. */
export const LOOK_LEAN_BOTH: LookLean = Object.freeze({ size: true, copy: true });

type Store = Pick<Storage, "getItem">;

function appStorage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The switch as this PC has it: its word, or both on as it ships. */
export function lookLean(storage: Store | null = appStorage()): LookLean {
  let value: string | null = null;
  try {
    value = storage?.getItem(LOOK_LEAN_KEY) ?? null;
  } catch {
    return LOOK_LEAN_BOTH;
  }
  switch (value) {
    case "off":
      return LOOK_LEAN_OFF;
    case "size":
      return { size: true, copy: false };
    case "copy":
      return { size: false, copy: true };
    case "both":
    default:
      return LOOK_LEAN_BOTH;
  }
}

/** The mode a frame was drawn in, for the name it is kept under (tools/inspect.ts): nothing for off, whose frames are the
 *  ones every look drew before the switch existed, and a word of its own for each other mode, so that a frame drawn in
 *  one mode never answers a look in another. */
export function lookLeanTag(lean: LookLean): string {
  return lean.size && lean.copy ? "both" : lean.size ? "size" : lean.copy ? "copy" : "";
}

/** The 8-bit pixel formats a copy (8-bit 4:2:0, made without tone mapping) can stand for. Any other is kept original. */
const EIGHT_BIT = new Set([
  "yuv420p",
  "yuvj420p",
  "yuv422p",
  "yuvj422p",
  "yuv444p",
  "yuvj444p",
  "yuv440p",
  "yuvj440p",
  "yuv411p",
  "yuv410p",
  "nv12",
  "nv21",
  "nv16",
  "gray",
  "yuva420p",
  "yuva422p",
  "yuva444p",
  "rgb24",
  "bgr24",
  "rgba",
  "bgra",
  "argb",
  "abgr",
  "0rgb",
  "rgb0",
  "0bgr",
  "bgr0",
  "gbrp",
  "pal8",
]);
/** Transfers of an HDR picture: the copy is made without tone mapping, so it would not show what the export shows. */
const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67", "smpte428"]);
/** Primaries of the standard gamut (and none said, as most SDR files say none). Any other (BT.2020, P3) is wide. */
const STANDARD_PRIMARIES = new Set([
  "",
  "unknown",
  "bt709",
  "bt470bg",
  "bt470m",
  "smpte170m",
  "smpte240m",
]);

/** Whether a source's preview copy can stand for it in a look, from its probe (tools/media.ts `probePath`, with the
 *  decode facts): an 8-bit picture of an SDR transfer in the standard gamut. Unknown facts keep the original. */
export function copyStandsFor(video: Record<string, unknown> | null | undefined): boolean {
  if (!video) return false;
  const word = (key: string): string =>
    typeof video[key] === "string" ? (video[key] as string).trim().toLowerCase() : "";
  if (!EIGHT_BIT.has(word("pix_fmt"))) return false;
  if (HDR_TRANSFERS.has(word("color_transfer"))) return false;
  return STANDARD_PRIMARIES.has(word("color_primaries"));
}

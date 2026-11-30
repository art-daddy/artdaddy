// What media this app accepts, and what the PREVIEW can decode without help.
//
// This is the ONE list. There were nine, and they disagreed: `avi` was a video to the chat
// composer but unimportable; `tiff` was inspectable but not importable; `opus` was known to
// exactly one module; and the proxy/transcript passes matched only paths containing
// `library/`, so media imported BY REFERENCE got neither. Every one of those is invisible in
// use — the file just quietly does nothing — which is why they are enumerated here instead of
// in each consumer.
//
// Coverage is a superset of other NLEs' ClipType(fileExtension:) — mov/mp4/m4v,
// mp3/wav/aac/m4a/aiff/aif/aifc/caf/flac, png/jpg/jpeg/tiff/heic/webp — plus the containers
// ffmpeg gives us for free (webm, mkv, avi, ogg/opus, gif/bmp/avif). Lottie (.json/.lottie) is
// a other NLEs FEATURE, not merely a format, and is deliberately absent rather than half-accepted.
//
// Subtitles (.srt/.vtt) ARE accepted, but they are not PLAYABLE: a subtitle asset can never
// become a timeline clip. `isPlaceable` is the rule, and it is enforced where clips are made
// (placement) and where they are dropped — not left to each consumer to remember.

export type MediaKind = "video" | "image" | "audio" | "subtitle";

/** Kinds that can be placed on the timeline as a clip. A subtitle is read into CAPTIONS by
 *  add_captions; it has no picture and no sound, so anything that probes, draws or renders a
 *  clip would fail on one. */
export function isPlaceable(kind: MediaKind | null | undefined): boolean {
  return kind === "video" || kind === "image" || kind === "audio";
}

/** Containers ffmpeg can read for us; export and inspection handle all of them. */
export const VIDEO_EXTS = ["mp4", "m4v", "mov", "webm", "mkv", "avi"] as const;
export const IMAGE_EXTS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "tif",
  "tiff",
  "heic",
  "heif",
] as const;
export const AUDIO_EXTS = [
  "mp3",
  "wav",
  "m4a",
  "aac",
  "flac",
  "ogg",
  "oga",
  "opus",
  "aiff",
  "aif",
  "aifc",
  "caf",
] as const;
/** Subtitle sidecars. Accepted into the library, never placed as clips. */
export const SUBTITLE_EXTS = ["srt", "vtt"] as const;

/** Video the preview can demux itself: mp4box reads ISOBMFF only. Anything else needs the
 *  H.264 proxy — which is also why proxying must not be limited to media inside the project. */
const PREVIEW_NATIVE_VIDEO = new Set(["mp4", "m4v", "mov"]);
/** The HEIF family: stills ffmpeg opens with its MP4 reader, one stream per image ITEM. Their
 *  picture is decoded once, whole and upright, by media/stillPicture.ts, and every consumer reads
 *  that instead of the file. */
export const HEIF_EXTS = [
  "heic",
  "heif",
  "avif",
] as const satisfies readonly (typeof IMAGE_EXTS)[number][];
/** Stills the export plays with `-stream_loop -1` rather than the image reader's `-loop 1`, which
 *  their own readers refuse ("Option loop not found"): GIF has a reader of its own, and the HEIF
 *  family is MP4. A HEIF still normally reaches the export as its decoded PNG; this is for the one
 *  that could not be decoded, which the render then refuses by name. */
export const REPLAYED_STILL_EXTS = [
  "gif",
  ...HEIF_EXTS,
] as const satisfies readonly (typeof IMAGE_EXTS)[number][];
/** Images `createImageBitmap` decodes. TIFF and the HEIF family are importable but drawn from a
 *  decoded PNG stand-in: TIFF because the WebView has no decoder, and HEIF because a tiled iPhone
 *  photo, a thumbnail stored first or an alpha plane all need the decode the export uses, or the
 *  preview and the export would show different pictures. */
const PREVIEW_NATIVE_IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"]);

const KIND_BY_EXT = new Map<string, MediaKind>([
  ...VIDEO_EXTS.map((e) => [e, "video"] as const),
  ...IMAGE_EXTS.map((e) => [e, "image"] as const),
  ...AUDIO_EXTS.map((e) => [e, "audio"] as const),
  ...SUBTITLE_EXTS.map((e) => [e, "subtitle"] as const),
]);

/** Lower-case extension without the dot, or "" when there is none. */
export function extOf(nameOrPath: string): string {
  const tail = String(nameOrPath).split(/[\\/]/).pop() ?? "";
  const dot = tail.lastIndexOf(".");
  return dot > 0 ? tail.slice(dot + 1).toLowerCase() : "";
}

/** The kind of media this FILENAME or PATH holds, or null when it is not media we accept.
 *  Never pass a clip's `media_ref` — that is a bare library id with no extension. */
export function kindOf(nameOrPath: string): MediaKind | null {
  return KIND_BY_EXT.get(extOf(nameOrPath)) ?? null;
}

export function isMediaFile(nameOrPath: string): boolean {
  return kindOf(nameOrPath) !== null;
}

/** True when the preview must be given a generated stand-in instead of the original. */
export function needsPreviewProxy(nameOrPath: string): boolean {
  const ext = extOf(nameOrPath);
  const kind = KIND_BY_EXT.get(ext);
  if (kind === "video") return !PREVIEW_NATIVE_VIDEO.has(ext);
  if (kind === "image") return !PREVIEW_NATIVE_IMAGE.has(ext);
  return false; // audio is conformed per clip window, so any container plays
}

/** `(mp4|mov|...)` for the rare consumer that genuinely needs a regex (never for classifying
 *  a clip ref — see mediaKind.guard.test.ts). */
export function extAlternation(kind: MediaKind): string {
  const exts = kind === "video" ? VIDEO_EXTS : kind === "image" ? IMAGE_EXTS : AUDIO_EXTS;
  return exts.join("|");
}

/** What the importer accepts, as one line for a person or a model to read. Built from the lists above, so what a
 *  message says is accepted can never drift from what is. */
export function acceptedMediaSummary(): string {
  return (
    `video: ${VIDEO_EXTS.join(", ")}; images: ${IMAGE_EXTS.join(", ")}; ` +
    `audio: ${AUDIO_EXTS.join(", ")}; subtitles: ${SUBTITLE_EXTS.join(", ")}`
  );
}

/** Files that were asked for by name often enough to deserve one sentence on why they are not accepted. A Map, so a file
 *  named `x.constructor` is not given one of Object's own members as its reason. */
const KNOWN_NOT_IMPORTABLE: ReadonlyMap<string, string> = new Map([
  ["cube", "It is a colour lookup table (LUT), not footage, and LUTs cannot be imported yet."],
  ["svg", "SVG vector images are not supported; convert it to PNG first."],
  ["lottie", "Lottie animations are not supported."],
  ["md", "It is a text document, not media."],
  ["txt", "It is a text document, not media."],
  ["pdf", "It is a document, not media; export the pages you need as images."],
]);

/** Camera raw video that can be told by its extension, by the name its maker gives it. Only the maker's own software
 *  develops it, so the way in is a copy exported from there. */
const CAMERA_RAW: ReadonlyMap<string, string> = new Map([
  ["braw", "Blackmagic RAW"],
  ["r3d", "REDCODE RAW"],
  ["crm", "Canon Cinema RAW Light"],
  ["ari", "ARRIRAW"],
]);

const CAMERA_RAW_HINT =
  "Export a ProRes or H.264 (MP4) copy with your camera maker's free software, then import that copy.";
const OTHER_HINT =
  "Save or export a copy in one of those formats with the app or device that made it, then import that copy.";
const NO_EXTENSION =
  "Folders and files with no extension can't be brought in this way: pick or drop the media files themselves.";
/** How many file types a refusal names before it counts the rest. */
const TYPES_NAMED = 4;

/** "a", "a or b", "a, b or c". */
function inWords(items: readonly string[], last: "and" | "or"): string {
  return items.length < 2
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`;
}

/** What a person or an agent is told about files of a type ArtDaddy does not import: that the type is not supported yet,
 *  which video it does take (read from VIDEO_EXTS, so the words cannot drift from the list) and how to get a copy it
 *  takes. Camera raw it can tell by the extension gets the camera maker's way; any other type the general one. The
 *  person who dropped or picked the files and the agent that called import_media read these same words. */
export function unsupportedTypeText(names: string | readonly string[]): string {
  const exts = [...new Set((typeof names === "string" ? [names] : names).map(extOf))];
  const typed = exts.filter((e) => e !== "");
  const named = typed
    .slice(0, TYPES_NAMED)
    .map((e) => (CAMERA_RAW.has(e) ? `${CAMERA_RAW.get(e)} (.${e})` : `.${e}`));
  const others = typed.length - named.length;
  const notYet = !typed.length
    ? ""
    : others
      ? `${named.join(", ")} and ${others} other file type${others === 1 ? "" : "s"} are not supported yet.`
      : `${inWords(named, "and")} files are not supported yet.`;
  const how = typed.some((e) => CAMERA_RAW.has(e))
    ? CAMERA_RAW_HINT
    : typed.some((e) => !KNOWN_NOT_IMPORTABLE.has(e))
      ? OTHER_HINT
      : "";
  return [
    notYet,
    typed.length === 1 ? KNOWN_NOT_IMPORTABLE.get(typed[0]) : "",
    typed.length < exts.length ? NO_EXTENSION : "",
    `ArtDaddy takes video in ${inWords(
      VIDEO_EXTS.map((e) => `.${e}`),
      "or",
    )} files, plus the usual picture, sound and subtitle files.`,
    how,
  ]
    .filter(Boolean)
    .join(" ");
}

/** "a.braw", "2 files (a.braw, b.braw)", "5 files (a, b, c and 2 more)": which files a refusal is about, kept short. */
export function filesInWords(names: readonly string[]): string {
  if (names.length === 1) return names[0];
  const shown = names.slice(0, 3);
  const more = names.length - shown.length;
  return `${names.length} files (${shown.join(", ")}${more ? ` and ${more} more` : ""})`;
}

/** What import_media says when it cannot import a file: the words a person is given (unsupportedTypeText), then
 *  everything that IS accepted, from the same lists the importer checks. "couldn't infer a supported media type" left
 *  an agent to guess both. */
export function unsupportedMediaMessage(filename: string): string {
  if (!extOf(filename))
    return (
      `'${filename}' has no file extension, so its type can't be told. Give it one (for example clip.mp4) ` +
      `or set source.mimeType. ArtDaddy imports ${acceptedMediaSummary()}.`
    );
  return (
    `'${filename}' can't be imported. ${unsupportedTypeText(filename)} ` +
    `Everything ArtDaddy imports: ${acceptedMediaSummary()}.`
  );
}

/** A type ArtDaddy knows by its name that it cannot use (camera raw, a document, a LUT), so a door refuses it at once. */
export function isKnownUnsupported(nameOrPath: string): boolean {
  const ext = extOf(nameOrPath);
  return CAMERA_RAW.has(ext) || KNOWN_NOT_IMPORTABLE.has(ext);
}

/** ISO base media brands that are a still or a run of stills (HEIF, AVIF), sound alone, or a camera's raw photo. */
const STILL_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "avif",
  "avis",
]);
const SOUND_BRANDS = new Set(["m4a", "m4b", "m4p"]);
const RAW_PHOTO_BRANDS = new Set(["crx"]);
/** Top-level boxes a QuickTime movie can open with when it has no ftyp (media/mp4Index.ts reads the same chain). */
const MOVIE_FIRST_BOX = new Set(["moov", "mdat", "free", "skip", "wide", "pnot"]);
/** Second bytes of an MP3 (MPEG audio layer III) or ADTS AAC frame, after its 0xFF: never 0xFE, a UTF-16 text's mark. */
const SOUND_FRAME = new Set([0xfb, 0xfa, 0xf3, 0xf2, 0xe3, 0xe2, 0xf1, 0xf9]);

/** The kind of media a file is by its own first bytes (the head the import's probe reads), or null when they are no
 *  format ArtDaddy takes. For a file whose name does not say: a name is only a label, and ffmpeg goes by content too. */
export function kindFromContent(head: Uint8Array): MediaKind | null {
  const text = (at: number, n: number): string => String.fromCharCode(...head.subarray(at, at + n));
  const is = (at: number, s: string): boolean => text(at, s.length) === s;
  const bytes = (at: number, ...v: number[]): boolean => v.every((x, i) => head[at + i] === x);
  const boxSize =
    head.length >= 4 ? ((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0 : -1;
  if (is(4, "ftyp")) {
    const brand = text(8, 4).trim().toLowerCase();
    if (RAW_PHOTO_BRANDS.has(brand)) return null;
    return STILL_BRANDS.has(brand) ? "image" : SOUND_BRANDS.has(brand) ? "audio" : "video";
  }
  if (MOVIE_FIRST_BOX.has(text(4, 4)) && (boxSize === 0 || boxSize === 1 || boxSize >= 8))
    return "video";
  if (bytes(0, 0x1a, 0x45, 0xdf, 0xa3)) return "video"; // Matroska, WebM
  if (is(0, "RIFF")) {
    const form = text(8, 4);
    return form === "AVI " ? "video" : form === "WAVE" ? "audio" : form === "WEBP" ? "image" : null;
  }
  if (
    bytes(0, 0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11) || // ASF (WMV)
    (is(0, "FLV") && head[3] === 1) ||
    bytes(0, 0x06, 0x0e, 0x2b, 0x34) || // MXF
    bytes(0, 0x00, 0x00, 0x01, 0xba) // MPEG program stream
  )
    return "video";
  // MPEG transport stream (an .mts or .m2ts): a sync byte every 188 bytes, or every 192 after a 4-byte stamp.
  if ([0, 4].some((o) => [0, 1, 2].every((k) => head[o + k * (188 + o)] === 0x47))) return "video";
  if (bytes(0, 0x47, 0x49, 0x46, 0x38) || bytes(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return "image"; // GIF, PNG
  if (bytes(0, 0xff, 0xd8, 0xff) || is(0, "II*\0") || is(0, "MM\0*")) return "image"; // JPEG, TIFF
  if (is(0, "BM") && bytes(6, 0, 0, 0, 0)) return "image"; // BMP, whose reserved bytes are zero
  if (is(0, "FORM") && (is(8, "AIFF") || is(8, "AIFC"))) return "audio";
  if (is(0, "caff") || is(0, "fLaC") || is(0, "OggS") || is(0, "ID3")) return "audio";
  if (head[0] === 0xff && SOUND_FRAME.has(head[1])) return "audio";
  const lead = text(0, 64).replace(/^(\uFEFF|\xEF\xBB\xBF)/, "");
  if (/^WEBVTT/.test(lead) || /^\d+\r?\n\d\d:\d\d:\d\d[,.]\d{3} --> /.test(lead)) return "subtitle";
  return null;
}

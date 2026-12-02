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
// ffmpeg gives us for free (webm, mkv, avi, ogg/opus, gif/bmp/avif), and SVG, which the web view
// draws into a PNG at import (media/svgPicture.ts). Lottie (.json/.lottie) is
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
  "svg",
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
/** Images `createImageBitmap` decodes. TIFF, the HEIF family and SVG are importable but drawn from a
 *  decoded PNG stand-in: TIFF because the WebView has no decoder, HEIF because a tiled iPhone
 *  photo, a thumbnail stored first or an alpha plane all need the decode the export uses, or the
 *  preview and the export would show different pictures, and SVG because its picture is drawn once,
 *  into a PNG every consumer reads (media/stillPicture.ts): ffmpeg on a Mac cannot read SVG at all. */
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
  ["lottie", "Lottie animations are not supported."],
  ["md", "It is a text document, not media."],
  ["txt", "It is a text document, not media."],
  ["pdf", "It is a document, not media; export the pages you need as images."],
]);

/** Camera raw video that can be told by its extension, by the name its maker gives it. */
const CAMERA_RAW: ReadonlyMap<string, string> = new Map([
  ["braw", "Blackmagic RAW"],
  ["r3d", "REDCODE RAW"],
  ["crm", "Canon Cinema RAW Light"],
  ["ari", "ARRIRAW"],
]);

/** Each video type the importer takes, named the way a person knows it: its extension in plain capitals. Typed over
 *  VIDEO_EXTS, so a video type cannot be added without its name. */
export const VIDEO_FORMAT_NAMES: Readonly<Record<(typeof VIDEO_EXTS)[number], string>> = {
  mp4: "MP4",
  m4v: "M4V",
  mov: "MOV",
  webm: "WebM",
  mkv: "MKV",
  avi: "AVI",
};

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

/** What a person or an agent is told about files of a type ArtDaddy does not import: that the type is not supported yet
 *  (camera raw by its maker's name), then what ArtDaddy takes, read from VIDEO_EXTS by their names in VIDEO_FORMAT_NAMES
 *  so the words cannot drift from the list. Where the files may be footage (camera raw, or a type it does not know) that
 *  list is the way forward, MP4 first; how to get a file of those types is the person's own business, so no codec,
 *  app or tool is named. The person who dropped or picked the files and the agent that called import_media read these
 *  same words. */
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
  const takes = `video as ${inWords(
    VIDEO_EXTS.map((e) => VIDEO_FORMAT_NAMES[e]),
    "or",
  )} files, plus the usual picture, sound and subtitle files.`;
  // A document, a LUT or an animation file is not footage: "use MP4" would be no answer for it.
  const footage = typed.some((e) => !KNOWN_NOT_IMPORTABLE.has(e));
  return [
    notYet,
    typed.length === 1 ? KNOWN_NOT_IMPORTABLE.get(typed[0]) : "",
    typed.length < exts.length ? NO_EXTENSION : "",
    footage ? `Use MP4 or another type ArtDaddy takes: ${takes}` : `ArtDaddy takes ${takes}`,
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

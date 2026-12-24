// What the text of a failed export looks like when it reaches a screen: one real-looking text for each reason the rule
// (api/exportReason.ts) can read off a text, and the long log an encoder leaves behind. Shared by the tests that say what a
// failure looks like to the person, so none of them invents its own reading of a failure.
import type { ExportReasonCode } from "../api/exportReason";

/** One text for each reason `reasonOfError` can say. It never says none, cancelled or declined: those are states an export is in,
 *  and they carry no text to read. A test that uses the table asserts first that the rule reads each text as its key, so a text
 *  cannot drift from the rule unseen. */
export const FAILURE_TEXTS: Readonly<Partial<Record<ExportReasonCode, string>>> = {
  storage_full:
    "ffmpeg render failed (code=-28): av_interleaved_write_frame(): No space left on device",
  source_unavailable: "ENOENT: no such file or directory, open 'C:\\Users\\mia\\Videos\\beach.mp4'",
  storage_unavailable: "EACCES: permission denied, open 'D:\\Exports\\film.mp4.partial'",
  memory_limit: "ffmpeg render failed (code=1): Error while filtering: Cannot allocate memory",
  time_limit: "export deadline exceeded after 28800 s",
  verification_failed:
    "the finished file did not pass its check: duration mismatch (expected 120.04 s, found 87.3 s)",
  interrupted: "the export was interrupted: the app restarted",
  render_failed:
    "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder",
  unknown: "something odd",
  helper_blocked:
    "ffmpeg render failed (code=-1): Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file: " +
    "do not retry, and do not ask for another copy of it.",
  too_many_clips:
    "ffmpeg render failed (code=-1): render command exceeds the safe process command-line limit",
  picture_unreadable:
    "ffmpeg render failed (code=-1): render aborted: 'holiday.heic' could not be decoded into a picture. It may be damaged or " +
    "not fully downloaded; replace it, or convert it to JPEG or PNG and import that.",
  source_changed: "ffmpeg render failed (code=-1): export source changed; recovery refused",
  size_limit:
    "ffmpeg render failed (code=-1): export workspace allocation budget exceeded before write",
  not_at_destination: "the finished file is not at its destination",
  destination_unread:
    "the destination could not be read [windows 21]: Das Gerät ist nicht bereit. (os error 21)",
};

/** The table as rows: the reason, and a text that means it. */
export const FAILURE_TEXT_ROWS = Object.entries(FAILURE_TEXTS) as [ExportReasonCode, string][];

/** Names the person's files can have that say what stops an export (review of art-daddy/backlog#85). */
export const NAMES_LIKE_REASONS: readonly string[] = [
  "disk is full.mp4",
  "No space left on device.mov",
  "Cannot allocate memory.mov",
  "memory limit exceeded.mp4",
  "too many clips to render in one pass.mp4",
  "this timeline has too many clips to render in one pass.mp4",
  "permission denied.mp4",
  "No such file or directory.mp4",
  "an export source changed.mp4",
  "the finished file could not be saved.mp4",
  "the deadline.mp4",
  "crash, then restart.mp4",
  "render aborted.mp4",
  "take (os error 112).mp4",
  "take [windows 112].mp4",
  "mia's disk is full.mp4",
  "'the disk is full'.mp4",
  "Veo failed to generate.mp4",
  "the clip is offline.mp4",
  "still being generated.mp4",
  "is not in the library.mp4",
];

/** The same, with the signs a file's name can only have on a Mac or on Linux: a colon, a bar and a quote. The first two open as the
 *  app process's own accounts of a failure do (second review of art-daddy/backlog#85). */
export const NAMES_ONLY_A_MAC_ALLOWS: readonly string[] = [
  "native render failed: no space left on device.mp4",
  "native streaming render failed: disk is full.mp4",
  "take 2: disk is full.mp4",
  "Talk | crash.mov",
  "a | disk is full.mp4",
  'the "disk is full".mp4',
];

/** A name as a worker's last words keep it: the app process joins a worker's lines with " | ", so it writes one inside a line as "|"
 *  (src-tauri/src/jobs/stream.rs `Tail::keep`). */
const asKept = (name: string): string =>
  name
    .split("|")
    .map((part) => part.trim())
    .join("|");

/** What the app process says when a worker does not find an input, on a Mac. */
export const lostOnAMac = (name: string): string =>
  "native render failed: worker exited with exit status: 254; stderr: [in#0 @ 0x14f] Error opening input: No such file or directory | " +
  `Error opening input file /Users/mia/${asKept(name)}. | Error opening input files: No such file or directory`;

/** Every way a file's or a folder's name gets into a failure's text (ffmpeg's lines, the page's sentences, the system's words), and
 *  the reason the text means. The reason is what the words around the name say, whatever the name is. */
export const TEXTS_WITH_A_NAME: ReadonlyArray<
  readonly [what: string, reason: ExportReasonCode, text: (name: string) => string]
> = [
  [
    "ffmpeg lost an input",
    "source_unavailable",
    (name) =>
      "ffmpeg render failed (code=-2): [in#0 @ 0000021] Error opening input: No such file or directory\n" +
      `Error opening input file C:/media/${name}.\nError opening input files: No such file or directory`,
  ],
  [
    "a worker of the app process lost an input, on a Mac",
    "source_unavailable",
    (name) =>
      "native streaming render failed: producer 1 failed: worker exited with exit status: 254; stderr: [in#0 @ 0x14f] Error opening " +
      `input: No such file or directory | Error opening input file /Users/mia/Movies/${name}. | Error opening input files: No such ` +
      "file or directory",
  ],
  [
    "ffmpeg may not read an input",
    "source_unavailable",
    (name) =>
      "ffmpeg render failed (code=-13): [in#0 @ 0000021] Error opening input: Permission denied\n" +
      `Error opening input file C:/media/${name}.\nError opening input files: Permission denied`,
  ],
  [
    "an input is damaged",
    "render_failed",
    (name) =>
      "ffmpeg render failed (code=-1094995529): [in#0 @ 0000021] Error opening input: Invalid data found when processing input\n" +
      `Error opening input file C:/media/${name}.\nError opening input files: Invalid data found when processing input`,
  ],
  [
    "a look's file is gone",
    "source_unavailable",
    (name) =>
      `ffmpeg render failed (code=-2): [Parsed_lut3d_3 @ 0000021] C:/looks/${name}: No such file or directory`,
  ],
  [
    "the folder of the finished file is gone",
    "storage_unavailable",
    (name) =>
      `ffmpeg render failed (code=-2): [out#0/mp4 @ 0000021] Error opening output D:/Exports/${name}.partial: No such file or ` +
      `directory\nError opening output file D:/Exports/${name}.partial.\nError opening output files: No such file or directory`,
  ],
  [
    "the drive filled up, and a clip's file was then found gone",
    "storage_full",
    (name) =>
      "ffmpeg render failed (code=-28): av_interleaved_write_frame(): No space left on device\n" +
      `media offline: clip v1c uses '${name}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`,
  ],
  [
    "the memory ran out, and two clips' files were then found gone",
    "memory_limit",
    (name) =>
      "native render failed: Error while filtering: Cannot allocate memory\n" +
      `media offline: clip v1c uses '${name}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.\n` +
      `media offline: clip v2c uses '2 ${name}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`,
  ],
  [
    "the encoder failed, and a clip's file was then found gone",
    "render_failed",
    (name) =>
      `${FAILURE_TEXTS.render_failed}\n` +
      `media offline: clip v1c uses '${name}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`,
  ],
  [
    "the same, in a long text cut inside the name",
    "render_failed",
    (name) =>
      `${FAILURE_TEXTS.render_failed}\n…[412 chars elided]…\n${name}', which is not on disk (moved, deleted, or still in the cloud). ` +
      "Relink it in the library.",
  ],
  [
    "ffmpeg lost an input, in a long text cut inside the name",
    "source_unavailable",
    (name) =>
      `native render failed: [h264 @ 0000021] mmco: unref short failure\n…[412 chars elided]…\n${name}: No such file or directory`,
  ],
  [
    "the folder of the finished file could not be made",
    "storage_unavailable",
    (name) =>
      `could not make the folder D:\\Exports\\${name}: Das System kann den angegebenen Pfad nicht finden. (os error 3)`,
  ],
  [
    "the folder of the finished file could not be made for want of room",
    "storage_full",
    (name) =>
      `could not make the folder D:\\Exports\\${name}: Es steht nicht genug Speicherplatz auf dem Datenträger zur Verfügung. ` +
      "(os error 112)",
  ],
  [
    "the page's own file system refuses the folder",
    "storage_unavailable",
    (name) => `EACCES: permission denied, open 'D:\\Exports\\${name}.partial'`,
  ],
  [
    "the page's own file system does not find the clip",
    "source_unavailable",
    (name) => `ENOENT: no such file or directory, open 'C:\\Users\\mia\\Videos\\${name}'`,
  ],
  [
    "the finished file is gone at its check",
    "verification_failed",
    (name) =>
      `rendered video failed validation (ffprobe failed (code=1): D:/Exports/.${name}.k3v9.partial: No such file or directory)`,
  ],
  [
    "the app process counts what it wrote",
    "render_failed",
    (name) =>
      `native render failed: worker exited with exit code: 1\nwrote 41943040 of 1887436800 bytes to D:\\Exports\\${name}.partial`,
  ],
  [
    "a picture cannot be decoded",
    "picture_unreadable",
    (name) =>
      `ffmpeg render failed (code=-1): render aborted: '${name}' could not be decoded into a picture. It may be damaged or not fully ` +
      "downloaded; replace it, or convert it to JPEG or PNG and import that.",
  ],
  [
    "a picture is too large to decode",
    "picture_unreadable",
    (name) =>
      `render aborted: '${name}' 20000x20000 is past the video renderer's decode limit (~268 megapixels)`,
  ],
  [
    "a clip's file is offline",
    "source_unavailable",
    (name) =>
      `'${name}' is offline: its file was moved or deleted on the user's computer. Ask the user to relink it.`,
  ],
  [
    "two clips' files are offline",
    "source_unavailable",
    (name) =>
      `2 media files are offline (${name}, b.mp4). Relink them in the library, then export again.`,
  ],
  [
    "a file is not in the library",
    "source_unavailable",
    (name) =>
      `${name} is not in the library. media_refs take library ids (media_...); import a file first.`,
  ],
  [
    "a clip is still being generated",
    "source_unavailable",
    (name) =>
      `'${name}' is still being generated, so there is nothing to export yet. The ref is correct.`,
  ],
  [
    "an export with that name is under way",
    "unknown",
    (name) =>
      `an export to ${name} is already queued or running; wait for it or choose another name.`,
  ],
];

/** One of these texts as a Mac says it: its paths start at "/", and a full disk has the Mac's own number. */
export function onAMac(text: (name: string) => string, name: string): string {
  const said = text("\u0000")
    .replace(/\b[A-Z]:[\\/]/g, "/Volumes/")
    .replaceAll("\\", "/")
    .replaceAll("(os error 112)", "(os error 28)");
  return said.replaceAll("\u0000", () => (said.includes("; stderr: ") ? asKept(name) : name));
}

/** What AMD's encoder warns at the start of an encode when it cannot read the chip's B-frame capability, and then encodes on without
 *  B-frames to a good end: FFmpeg's libavcodec/amfenc_h264.c at e0c94b2d, lines 523-524 (review 187-r3). A warning with a word of
 *  a failure in it, from an encode that did not fail. */
export const AMF_B_FRAME_WARNING =
  "[h264_amf @ 0000028ecfad03c0] Unable to get H.264 B-frame capability.\n" +
  "[h264_amf @ 0000028ecfad03c0] There will be no B-frame in bitstream.\n";

/** What FFmpeg's H.264 decoder warns, and decodes on, when a source has more slices in a picture than it was built for: FFmpeg's
 *  libavcodec/h264_slice.c at e0c94b2d, lines 2023-2033 (review 187-r3, round 7). A warning from a step that ends well, whose
 *  "artifacts" are not the app's word for the finished file. */
export const H264_SLICES_WARNING =
  "[h264 @ 000001f2a3b4c6e0] Possibly too many slices (32 >= 32), increase MAX_SLICES and recompile if there are artifacts\n";

/** The reasons with no text in the table, which are the states an export is in rather than ways it stopped. */
export const REASONS_WITHOUT_TEXT: readonly ExportReasonCode[] = ["none", "cancelled", "declined"];

/** A failure as it arrives from the app process: the encoder's own log, then the app's diagnostics, byte counts and an operating
 *  system error number (about 1,100 characters, in lines). The rule reads it as `render_failed`. */
export const ENCODER_FAILURE_LOG = [
  "native render failed: ffmpeg render failed (code=-22)",
  "Input #0, rawvideo, from 'pipe:': Duration: N/A, start: 0.000000, bitrate: 1990656 kb/s",
  "  Stream #0:0: Video: rawvideo (BGRA / 0x41524742), bgra, 1920x1080, 1990656 kb/s, 30 tbr, 30 tbn",
  "Stream mapping: Stream #0:0 -> #0:0 (rawvideo (native) -> h264 (h264_amf))",
  "[h264_amf @ 0000028f3c1d5a40] SubmitInput() failed with error 6",
  "[h264_amf @ 0000028f3c1d5a40] Error submitting video frame to the encoder",
  "[vost#0:0/h264_amf @ 0000028f3a8e1c00] Error while encoding stream 0:0: Generic error in an external library",
  "[vf#0:0 @ 0000028f3a8e2d40] Error sending frames to consumers: Generic error in an external library",
  "[out#0/mp4 @ 0000028f3a8d9e80] Nothing was written into output file, because at least one of its streams received no packets.",
  "frame=    0 fps=0.0 q=0.0 Lsize=       0KiB time=N/A bitrate=N/A speed=N/A",
  "Conversion failed!",
  'native render resident: {"limit":8589934592,"sampled_peak":2147483648,"workers_at_peak":[1,2,3,4]}',
  "wrote 41943040 of 1887436800 bytes to D:\\Exports\\film.mp4.partial",
  "The process cannot access the file because it is being used by another process. (os error 32)",
].join("\n");

/** Pieces of that log that no screen of the app says to the person: the encoder's name and error, the app's own diagnostics, a byte
 *  count and the operating system's error number. Each is a single line's worth, so a match is a match of one piece. */
export const ENCODER_FAILURE_PIECES: readonly string[] = [
  "[h264_amf @ 0000028f3c1d5a40] SubmitInput() failed with error 6",
  'native render resident: {"limit":8589934592',
  "Conversion failed!",
  "wrote 41943040 of 1887436800 bytes",
  "(os error 32)",
];

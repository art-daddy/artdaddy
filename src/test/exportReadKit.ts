// The reads an export's preparation waits on before it is handed to the app process (timeline/exportReads.ts), as the export tests play them:
// which read a command is, an answer to each as ffmpeg or the file would give it, a read that fails, and the clips and files that make one
// export ask every one of them. Each answer changes the export when it is taken (but the decoded frame's, which only a memory ceiling reads),
// so a test can see an answer that came after its deadline being taken.
import type { CommandResult } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { joinPath } from "../tools/store";
import { brandRatio, endcardFile, watermarkFile } from "../timeline/branding";
import { ctxApplyOp } from "../timeline/engine";
import { AS_STORED_ENTRIES } from "../timeline/decodedFrames";
import { MAKE_DEADLINE_MS, READ_DEADLINE_MS } from "../timeline/exportReads";
import type { MemFs } from "./timelineKit";

export const READ_KINDS = [
  "lean",
  "source",
  "frames",
  "changes",
  "audio",
  "loop",
  "bytes",
  "heif",
  "endcard",
] as const;
export type ReadKind = (typeof READ_KINDS)[number];

/** Each read in words, for a test's name. */
export const READ_NAMES: Readonly<Record<ReadKind, string>> = {
  lean: "the lean paths' one-frame probe",
  source: "fix 4's read of a source",
  frames: "the read of what a source decodes to",
  changes: "the read of where a source's picture changes",
  audio: "the read of whether an audio clip's file has sound",
  loop: "an animated GIF's loop count",
  bytes: "an animated still's own bytes",
  heif: "a HEIF photo's decode",
  endcard: "the brand end card's length",
};

/** How long each read may take before the export goes on without it (exportReads.ts). */
export const deadlineOf = (kind: ReadKind): number =>
  kind === "heif" ? MAKE_DEADLINE_MS : READ_DEADLINE_MS;

/** What a read does in a test: answers at once, fails at once, never answers whatever its signal says (the worst case: a runner that drops
 *  the signal), or gives its answer a second after its deadline. */
export type Way = "answer" | "fail" | "hang" | "late";

/** Which read of the preparation a command is, or null when it is none (the check of a finished export's file, which the test answers). */
export function readKindOf(
  program: string,
  args: readonly string[],
): Exclude<ReadKind, "bytes"> | null {
  const has = (text: string): boolean => args.some((arg) => arg.includes(text));
  // A file's key frames, and the two questions round them (timeline/pictureChanges.ts).
  if (["-discard:v", "-skip_frame", "-read_intervals"].some((arg) => args.includes(arg)))
    return "changes";
  if (program === "ffmpeg") {
    if (args.includes("-frames:v") && args.at(-2) === "null") return "lean";
    // The decode of a HEIF photo into its picture (media/stillPicture.ts `stillDecodeArgs`).
    if (args.includes("-update")) return "heif";
    return null;
  }
  if (program !== "ffprobe") return null;
  if (has("stream_group=")) return "heif";
  if (has("stream=width,height,pix_fmt") || args.includes(AS_STORED_ENTRIES)) return "frames";
  if (has("format=nb_streams")) return "loop";
  if (has("format=duration") && has("csv=p=0")) return "endcard";
  const select = args.indexOf("-select_streams");
  if (select >= 0 && args[select + 1] === "a") return "audio";
  if (args.includes("-show_streams") || has("frame_side_data")) return "source";
  return null;
}

export const FAILED_READ: Readonly<CommandResult> = Object.freeze({
  code: 1,
  stdout: "",
  stderr: "Invalid data found when processing input",
});

const showinfo = (instance: number, size: string): string =>
  `[Parsed_showinfo_${instance} @ 000001ff1b7ae080] n:   0 pts:      0 pts_time:0       duration:    256 duration_time:0.0166667 fmt:yuv420p cl:left sar:1/1 s:${size} i:P iskey:1 type:I checksum:3D5BDD03 plane_checksum:[674E12E6 148E3791 D420928C] mean:[126 127 126] stdev:[55.9 79.5 83.8]`;

/** A 2 s opaque H.264 picture, 1920x1080 at 30 fps: what ffprobe says of a source. */
export const SOURCE_ANSWER: Readonly<CommandResult> = Object.freeze({
  code: 0,
  stdout: JSON.stringify({
    streams: [
      {
        codec_type: "video",
        codec_name: "h264",
        pix_fmt: "yuv420p",
        width: 1920,
        height: 1080,
        avg_frame_rate: "30/1",
        nb_read_frames: "60",
        duration: "2",
      },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "2" },
  }),
  stderr: "",
});

/** What the commands about a file's key frames say: 1920x1080 at 30 fps, and in b.mp4 another picture size from 1 s on. */
function pictureChangeAnswer(args: readonly string[]): CommandResult {
  const answer = (stdout: string, stderr = ""): CommandResult => ({ code: 0, stdout, stderr });
  const changing = String(args.at(args.indexOf("-i") + 1)).endsWith("b.mp4");
  if (args.includes("-discard:v")) {
    const hash = (first: string): string => first.padEnd(32, "0");
    return answer(
      [
        "#tb 0: 1/1200000",
        "#codec_id 0: h264",
        `0,          0,          0,    40000,       27, ${hash("3a")}`,
        `0,    1200000,    1200000,    40000,       27, ${hash(changing ? "9c" : "3a")}`,
      ].join("\n"),
    );
  }
  if (args.includes("-skip_frame")) {
    const decoded = (at: number, size: string): string =>
      `[Parsed_showinfo_0 @ 000001ff1b7ae080] n:   0 pts:      0 pts_time:${at} fmt:yuv420p s:${size} i:P`;
    return answer("", [decoded(0, "1920x1080"), decoded(1, "1080x1920")].join("\n"));
  }
  if (args.some((arg) => arg.startsWith("packet=pts_time")))
    return answer(
      JSON.stringify({
        packets: ["1.000000", "1.966667", "2.500000"].map((at) => ({ pts_time: at, flags: "___" })),
      }),
    );
  return answer(
    JSON.stringify({
      packets: [{ flags: "K__" }, { flags: "___" }, { flags: "___" }, { flags: "___" }],
      streams: [{ codec_name: "h264", r_frame_rate: "30/1" }],
      format: { start_time: "0.000000" },
    }),
  );
}

/** The answer to a read's command, as ffmpeg gives it. A HEIF photo's decode writes its picture, as ffmpeg does. */
export async function answerRead(
  fs: MemFs,
  kind: Exclude<ReadKind, "bytes">,
  program: string,
  args: readonly string[],
): Promise<CommandResult> {
  switch (kind) {
    case "lean":
      // The zooming picture arrives as 1920x1080 and is 2304x1296 after the graph's own pre-scale.
      return {
        code: 0,
        stdout: "",
        stderr: [showinfo(1, "1920x1080"), showinfo(3, "2304x1296")].join("\n"),
      };
    case "source":
      return { ...SOURCE_ANSWER };
    case "frames":
      return {
        code: 0,
        stdout: JSON.stringify({
          streams: [{ width: 1920, height: 1080, pix_fmt: "yuv420p" }],
          frames: [{ width: 1920 }],
        }),
        stderr: "",
      };
    case "changes":
      return pictureChangeAnswer(args);
    case "audio":
      // The music clip's file has no sound in it, so the export leaves the clip out, with a warning; every other file has sound.
      return args.at(-1) === EVERY_READ_FILES.audio
        ? { code: 0, stdout: "", stderr: "" }
        : { code: 0, stdout: "0\n", stderr: "" };
    case "loop":
      return { code: 0, stdout: "1\n", stderr: "[gif @ 000001ff1b7ae080] Loop count is 3\n" };
    case "heif":
      if (program === "ffmpeg") {
        await fs.writeTextFile(String(args.at(-1)), "the photo's picture");
        return { code: 0, stdout: "", stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          streams: [{ index: 0, id: "0x1", disposition: { default: 1 } }],
          stream_groups: [],
        }),
        stderr: "",
      };
    case "endcard":
      return { code: 0, stdout: "2.000000\n", stderr: "" };
  }
}

/** Whether a test's way for `kind` rules this command: one read of each kind is the one a test makes answer late or never. The check of whether
 *  a file has sound is the music clip's (a video clip's sound is checked too, and answers at once); every other kind's way rules all of its
 *  commands, as one deadline covers them or as there is one. */
export const followsWay = (kind: ReadKind, args: readonly string[]): boolean =>
  kind !== "audio" || args.at(-1) === EVERY_READ_FILES.audio;

export const BRAND_DIR = "/res/brand";
const LIBRARY = "C:/proj/library";
/** The files of the clips `placeEveryRead` adds. */
export const EVERY_READ_FILES = {
  audio: `${LIBRARY}/music.wav`,
  gif: `${LIBRARY}/c.gif`,
  heif: `${LIBRARY}/d.heic`,
} as const;
/** An animated GIF's first bytes, as its reader is told from them (media/stillReader.ts). */
export const GIF_TEXT = "GIF89a, an animated picture";

/** Adds what makes an export ask every read but the lean paths', fix 4's and the decoded frame's (a video clip asks those): a GIF and a HEIF
 *  photo after `at` (frames) on the first video track, a music clip under the whole of it, and the brand's files in `BRAND_DIR` (the test
 *  mocks the app's resource folder to it). The canvas becomes 1920x1080: the shape of the brand's files and of the lean answer above. */
export async function placeEveryRead(ctx: ClientToolContext, fs: MemFs, at: number): Promise<void> {
  await fs.writeTextFile(EVERY_READ_FILES.gif, GIF_TEXT);
  await fs.writeTextFile(EVERY_READ_FILES.heif, "....ftypheic, a photo");
  await fs.writeTextFile(EVERY_READ_FILES.audio, "RIFF....WAVE, a song");
  const canvas = { width: 1920, height: 1080 };
  const ratio = brandRatio(canvas.width, canvas.height);
  await fs.writeTextFile(joinPath(BRAND_DIR, endcardFile(ratio)), "the end card");
  await fs.writeTextFile(joinPath(BRAND_DIR, watermarkFile(ratio)), "the watermark");
  const placed = (await ctxApplyOp(ctx, "place a clip for every read", (timeline) => {
    timeline.canvas = { ...timeline.canvas, ...canvas };
    const main = timeline.tracks.find((track) => track.kind === "video");
    if (!main) throw new Error("no video track to place the stills on");
    main.clips = [
      ...(main.clips ?? []),
      ...(["c.gif", "d.heic"] as const).map((ref, index) => ({
        id: `still-${index}`,
        kind: "image" as const,
        media_ref: ref,
        source_in: 0,
        source_out: 60,
        timeline_in: at + index * 60,
        timeline_out: at + (index + 1) * 60,
      })),
    ];
    timeline.tracks.push({
      id: "music",
      kind: "audio",
      z: 0,
      clips: [
        {
          id: "music",
          kind: "audio",
          media_ref: "music.wav",
          source_in: 0,
          source_out: at + 120,
          timeline_in: 0,
          timeline_out: at + 120,
        },
      ],
    });
    return {};
  })) as { ok?: boolean };
  if (placed.ok !== true) throw new Error(`could not place the clips: ${JSON.stringify(placed)}`);
}

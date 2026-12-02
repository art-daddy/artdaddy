// Every kind of H.264 stream the preview's decode approval is asked about (preview/decodeKinds.ts), with what the
// shipped ffprobe says of it, what the approval decides and what the preview's reader does with the file itself.
// The files under __fixtures__/h264kinds are 1 s of the four-colour check picture at 320x240, made by the shipped
// ffmpeg (src-tauri/binaries, N-127021-ge0c94b2d1c) from lavfi colour sources:
//   ffmpeg -f lavfi -i "<four colour sources, hstack, vstack, fps=30>" -t 1 -c:v libx264 <made> <file>
// h264Kinds.smoke.e2e.ts holds this table to what the shipped ffprobe says of each file.
import path from "node:path";

import type { StreamFacts } from "../preview/decodeKinds";

export interface H264Kind {
  /** The file, from the repository's root, or null for a kind no encoder here makes (its facts are FFmpeg's names). */
  file: string | null;
  /** How the file was made: libx264's arguments, or where it came from. */
  made: string;
  facts: Omit<StreamFacts, "codec">;
  /** Of the kind the H.264 check clip proves: plays from its original where the check passed. */
  proven: boolean;
  /** What the preview's reader does with the file before it has been looked at: refuses a profile no check proves;
   *  plays any other, the kinds it cannot tell from the file's description included (they get a copy once looked at). */
  reader: "plays" | "refuses";
}

const KINDS = "src/test/__fixtures__/h264kinds";
const progressive420 = {
  pix_fmt: "yuv420p",
  field_order: "progressive",
  color_range: null,
} as const;

export const H264_KINDS: readonly H264Kind[] = [
  {
    file: "src/preview/h264Calibration.mp4",
    made: "the H.264 check clip itself",
    facts: { profile: "High", ...progressive420 },
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/baseline_420.mp4`,
    made: "-profile:v baseline -pix_fmt yuv420p",
    facts: { profile: "Constrained Baseline", ...progressive420 },
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/main_420.mp4`,
    made: "-profile:v main -pix_fmt yuv420p",
    facts: { profile: "Main", ...progressive420 },
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/high_420.mov`,
    made: "-profile:v high -pix_fmt yuv420p, in QuickTime",
    facts: { profile: "High", ...progressive420 },
    proven: true,
    reader: "plays",
  },
  {
    file: null,
    made: "profile_idc 66 without constraint_set1 (x264 always sets it)",
    facts: { profile: "Baseline", ...progressive420 },
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/high10.mp4`,
    made: "-pix_fmt yuv420p10le",
    facts: { ...progressive420, profile: "High 10", pix_fmt: "yuv420p10le" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/high422.mp4`,
    made: "-pix_fmt yuv422p",
    facts: { ...progressive420, profile: "High 4:2:2", pix_fmt: "yuv422p" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/high444.mp4`,
    made: "-pix_fmt yuv444p",
    facts: { ...progressive420, profile: "High 4:4:4 Predictive", pix_fmt: "yuv444p" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/full_yuvj420p.mp4`,
    made: "-pix_fmt yuvj420p",
    facts: { ...progressive420, profile: "High", pix_fmt: "yuvj420p", color_range: "pc" },
    proven: false,
    reader: "plays",
  },
  {
    file: "e2e/ui/fixtures/mac-recording-preview.mp4",
    made: "a Mac screen recording: full range said only by its container",
    facts: { ...progressive420, profile: "Constrained Baseline", color_range: "pc" },
    proven: false,
    reader: "plays",
  },
  {
    file: `${KINDS}/interlaced_tff.mp4`,
    made: "-pix_fmt yuv420p -x264-params interlaced=1:tff=1",
    facts: { ...progressive420, profile: "High", field_order: "tt" },
    proven: false,
    reader: "plays",
  },
  {
    file: null,
    made: "an interlaced stream ffprobe cannot place (no field order said)",
    facts: { ...progressive420, profile: "High", field_order: null },
    proven: false,
    reader: "plays",
  },
  {
    file: null,
    made: "profile_idc 88",
    facts: { ...progressive420, profile: "Extended" },
    proven: false,
    reader: "refuses",
  },
];

/** The absolute path of a kind's file. */
export const h264KindPath = (file: string): string => path.resolve(file);

/** The ffprobe JSON of a one-stream file of `kind`, as the shipped ffprobe writes it (fields it does not say left out). */
export function h264KindProbe(kind: H264Kind, format = "mov,mp4,m4a,3gp,3g2,mj2"): string {
  const said = Object.fromEntries(Object.entries(kind.facts).filter(([, v]) => v !== null));
  return JSON.stringify({
    format: { format_name: format, duration: "5", size: "52428800" },
    streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080, ...said }],
  });
}

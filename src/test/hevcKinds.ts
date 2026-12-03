// Every kind of HEVC stream the preview's decode approval is asked about (preview/decodeKinds.ts), with what the
// shipped ffprobe says of it, what the approval decides where the HEVC check passed, and what the preview's reader does
// with the file itself. The files under __fixtures__/hevckinds are two frames of the four-colour check picture at
// 160x96, made by the shipped ffmpeg (src-tauri/binaries, N-127021-ge0c94b2d1c) from lavfi colour sources:
//   ffmpeg -f lavfi -i "<four colour sources, hstack, vstack, fps=30>" -frames:v 2 -c:v libx265
//          -x265-params log-level=none:info=0[:<more>] <made> <file>
// hevcKinds.smoke.e2e.ts holds this table to what the shipped ffprobe says of each file.
import path from "node:path";

import type { StreamFacts } from "../preview/decodeKinds";

export interface HevcKind {
  /** The file, from the repository's root, or null for a kind made of ffprobe's words alone. */
  file: string | null;
  /** How the file was made: libx265's arguments, or where it came from. */
  made: string;
  facts: Required<Omit<StreamFacts, "codec">>;
  /** Of the kind the HEVC check clip proves: plays from its original where the check passed. */
  proven: boolean;
  /** What the preview's reader does with the file before it has been looked at: refuses what its hvcC or entry says
   *  no check proves; plays any other, the kinds it cannot tell from them included (they get a copy once looked at). */
  reader: "plays" | "refuses";
}

const KINDS = "src/test/__fixtures__/hevckinds";
const main8 = {
  profile: "Main",
  pix_fmt: "yuv420p",
  field_order: "progressive",
  color_range: "tv",
  codec_tag: "hvc1",
  color_transfer: null,
  color_primaries: null,
} as const;

export const HEVC_KINDS: readonly HevcKind[] = [
  {
    file: "src/preview/hevcCheck.mp4",
    made: "the HEVC check clip itself: -pix_fmt yuv420p -tag:v hvc1",
    facts: main8,
    proven: true,
    reader: "plays",
  },
  {
    file: "e2e/ui/media-library/fixtures/media/rgb_3s.hevc.mp4",
    made: "the browser lane's phone clip (3 s red, green, blue)",
    facts: main8,
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/main.mov`,
    made: "-pix_fmt yuv420p -tag:v hvc1, in QuickTime",
    facts: main8,
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/main_rot90.mov`,
    made: "main.mov turned a quarter, as a phone held upright (-display_rotation 90 -c copy)",
    facts: main8,
    proven: true,
    reader: "plays",
  },
  {
    file: `${KINDS}/main_hev1.mp4`,
    made: "-pix_fmt yuv420p -tag:v hev1",
    facts: { ...main8, codec_tag: "hev1" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/main10.mp4`,
    made: "-pix_fmt yuv420p10le -tag:v hvc1",
    facts: { ...main8, profile: "Main 10", pix_fmt: "yuv420p10le" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/rext422.mp4`,
    made: "-pix_fmt yuv422p -tag:v hvc1",
    facts: { ...main8, profile: "Rext", pix_fmt: "yuv422p" },
    proven: false,
    reader: "refuses",
  },
  {
    file: `${KINDS}/full_pc.mp4`,
    made: "-pix_fmt yuvj420p -tag:v hvc1",
    facts: { ...main8, pix_fmt: "yuvj420p", color_range: "pc" },
    proven: false,
    reader: "plays",
  },
  {
    file: `${KINDS}/hlg8.mp4`,
    made: "-pix_fmt yuv420p -tag:v hvc1, colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
    facts: { ...main8, color_transfer: "arib-std-b67", color_primaries: "bt2020" },
    proven: false,
    reader: "plays",
  },
  {
    file: `${KINDS}/iphone_hlg10.mov`,
    made: "-pix_fmt yuv420p10le -tag:v hvc1, HLG in BT.2020, in QuickTime: what an iPhone records by default",
    facts: {
      ...main8,
      profile: "Main 10",
      pix_fmt: "yuv420p10le",
      color_transfer: "arib-std-b67",
      color_primaries: "bt2020",
    },
    proven: false,
    reader: "refuses",
  },
  {
    file: null,
    made: "HDR10: PQ in BT.2020",
    facts: {
      ...main8,
      profile: "Main 10",
      pix_fmt: "yuv420p10le",
      color_transfer: "smpte2084",
      color_primaries: "bt2020",
    },
    proven: false,
    reader: "refuses",
  },
  {
    file: null,
    made: "8-bit BT.2020 with no HDR transfer",
    facts: { ...main8, color_transfer: "bt2020-10", color_primaries: "bt2020" },
    proven: false,
    reader: "plays",
  },
];

/** The absolute path of a kind's file. */
export const hevcKindPath = (file: string): string => path.resolve(file);

/** The ffprobe JSON of a one-stream file of `kind`, as the shipped ffprobe writes it (fields it does not say left out). */
export function hevcKindProbe(kind: HevcKind, format = "mov,mp4,m4a,3gp,3g2,mj2"): string {
  const { codec_tag, ...rest } = kind.facts;
  const said = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
  return JSON.stringify({
    format: { format_name: format, duration: "5", size: "52428800" },
    streams: [
      {
        codec_type: "video",
        codec_name: "hevc",
        codec_tag_string: codec_tag,
        width: 1920,
        height: 1080,
        ...said,
      },
    ],
  });
}

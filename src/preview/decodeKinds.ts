// The kind of stream a decode check proves (nativeDecode.ts), and only that kind. A check clip proves that this web
// view decodes ITS kind of stream in its true colours; the H.264 clip (h264Calibration.mp4) is 8-bit 4:2:0 in limited
// range, High profile, progressive. So an H.264 plays from its original only when it is of that kind: Constrained
// Baseline, Baseline, Main or High, `yuv420p` and not full range, progressive. Any other H.264 (High 10, 4:2:2,
// 4:4:4, full range, interlaced) keeps its preview copy, as every H.264 did while the check failed in release builds
// (art-daddy/backlog#294). Proving another kind is another check, with its own clip.

/** What ffprobe says of a video stream, as far as its kind goes (tools/media.ts, `decodeFacts`). Null where it does
 *  not say. */
export interface StreamFacts {
  codec: string;
  profile: string | null;
  pix_fmt: string | null;
  field_order: string | null;
  color_range: string | null;
}

/** ffprobe's names for the H.264 profiles the check clip proves, each with its profile_idc: the SPS byte the name is
 *  read from, which the preview's reader reads too (videoSource.ts). Constrained Baseline is Baseline with
 *  constraint_set1, the same 66. */
const PROVEN_H264_PROFILES = new Map<string, number>([
  ["Constrained Baseline", 66],
  ["Baseline", 66],
  ["Main", 77],
  ["High", 100],
]);
const PROVEN_H264_IDC = new Set(PROVEN_H264_PROFILES.values());

/** Whether ffprobe's facts make an H.264 stream the kind the H.264 check clip proves. */
export function provenH264(stream: StreamFacts): boolean {
  return (
    stream.pix_fmt === "yuv420p" &&
    // ffprobe says yuv420p for a full-range stream whose range only its container gives (a Mac screen recording).
    stream.color_range !== "pc" &&
    stream.profile !== null &&
    PROVEN_H264_PROFILES.has(stream.profile) &&
    stream.field_order === "progressive"
  );
}

/** The profile_idc of an H.264 stream from its avcC record: its first SPS's own, where ffprobe reads the profile's
 *  name, else the record's AVCProfileIndication. Null when the record is too short to say. */
export function avcProfileIdc(avcC: Uint8Array): number | null {
  // [0] version, [1] AVCProfileIndication, [2] compatibility, [3] level, [4] NAL length size, [5] SPS count,
  // [6..7] the first SPS's length, [8] its NAL header, [9] its profile_idc.
  if (avcC.length > 9 && (avcC[5] & 0x1f) > 0 && ((avcC[6] << 8) | avcC[7]) >= 2) return avcC[9];
  return avcC.length > 1 ? avcC[1] : null;
}

/** What the preview's reader can tell of a stream's kind before decoding it, from its codec string and its decoder
 *  description: false for an H.264 of a profile the H.264 check does not prove (High 10, 4:2:2, 4:4:4...). A file not
 *  looked at yet is tried from its original (resolve.ts), and this keeps such a one from showing colours nobody
 *  checked meanwhile. It never refuses a stream provenH264 approves: that one's profile is one of these. True for any
 *  other codec. */
export function provenToReader(codec: string, description: Uint8Array | undefined): boolean {
  if (!/^avc[13]\./i.test(codec)) return true;
  const idc = description ? avcProfileIdc(description) : null;
  return idc !== null && PROVEN_H264_IDC.has(idc);
}

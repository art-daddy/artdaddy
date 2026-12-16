// MP4 files by where their sample index lies, for the preview's approval of originals (preview/mp4Fragments.ts,
// preview/mediaProxy.ts). The files under __fixtures__/fragmented are 2 s of testsrc2 at 160x96 and 30 fps, a keyframe
// a second, made by the shipped ffmpeg (src-tauri/binaries/artdaddy-ffmpeg, N-127021-ge0c94b2d1c):
//   ffmpeg -f lavfi -i testsrc2=s=160x96:r=30:d=2 <codec> -g 30 [-movflags <flags>] <file>
// with <codec> `-c:v libx264 -pix_fmt yuv420p`, or `-c:v libx265 -x265-params log-level=error -tag:v hvc1 -pix_fmt
// yuv420p`. Fragmented files larger than the first megabyte the preview's reader reads are made at run time by
// fragmentedMp4.smoke.e2e.ts.

export interface Mp4Layout {
  /** The file, from the repository's root. */
  file: string;
  /** How it was made, or where it came from. */
  made: string;
  codec: "h264" | "hevc";
  /** Its sample index is in movie fragments through the file (its moov has an `mvex`), not wholly in its moov. */
  fragmented: boolean;
}

const DIR = "src/test/__fixtures__/fragmented";

export const MP4_LAYOUTS: readonly Mp4Layout[] = [
  {
    file: `${DIR}/h264.mp4`,
    made: "libx264, -movflags +empty_moov+frag_keyframe: an empty moov, then a fragment a second",
    codec: "h264",
    fragmented: true,
  },
  {
    file: `${DIR}/h264_moov.mp4`,
    made: "libx264, -movflags frag_keyframe: the first fragment's samples in the moov, the rest in fragments",
    codec: "h264",
    fragmented: true,
  },
  {
    file: `${DIR}/hevc.mp4`,
    made: "libx265 Main in hvc1, -movflags +empty_moov+frag_keyframe",
    codec: "hevc",
    fragmented: true,
  },
  {
    file: "e2e/ui/fixtures/mac-recording-preview.mp4",
    made: "a Mac's camera recording: MediaRecorder's MP4, which the app keeps as it is (media/recorder.ts)",
    codec: "h264",
    fragmented: true,
  },
  {
    file: `${DIR}/h264_tail.mp4`,
    made: "libx264, no -movflags: the moov after the media",
    codec: "h264",
    fragmented: false,
  },
  {
    file: "e2e/ui/media-library/fixtures/media/rgb_3s.mp4",
    made: "the browser lane's clip, -movflags +faststart: the moov before the media",
    codec: "h264",
    fragmented: false,
  },
  {
    file: "e2e/ui/media-library/fixtures/media/rgb_3s.hevc.mp4",
    made: "the browser lane's HEVC phone clip",
    codec: "hevc",
    fragmented: false,
  },
  {
    file: "src/preview/h264Calibration.mp4",
    made: "the H.264 check clip",
    codec: "h264",
    fragmented: false,
  },
  {
    file: "src/preview/hevcCheck.mp4",
    made: "the HEVC check clip",
    codec: "hevc",
    fragmented: false,
  },
];

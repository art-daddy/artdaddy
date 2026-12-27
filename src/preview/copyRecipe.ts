// How the picture of a copy made for the screen is encoded: the copy of a video the preview cannot play (mediaProxy.ts)
// and the lighter copy of one too large to play smoothly (lighterMaker.ts). An H.264 every web view decodes, with a whole
// picture every 15 frames, so that a jump decodes a few frames and not a few hundred.
//
// A change here makes every copy of either kind out of date: raise PROXY_REV (proxyPaths.ts) and LIGHTER_REVISION
// (lighterCopy.ts) with it.
export const COPY_PICTURE: readonly string[] = [
  "-c:v",
  "libx264",
  "-profile:v",
  "baseline",
  "-preset",
  "veryfast",
  "-crf",
  "24",
  "-pix_fmt",
  "yuv420p",
  "-g",
  "15", // ~0.5s keyframe interval so a seek/play only decodes a few frames (x264 default is ~250)
];

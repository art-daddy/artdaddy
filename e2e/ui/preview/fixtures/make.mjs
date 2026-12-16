// Makes the frame-numbered videos the preview's readout QA spec (e2e/ui/preview/readout.spec.ts) places, with the
// shipped ffmpeg, so each file is what a real encoder writes and never bytes drawn by hand (test-authoring rule 9).
//
//   node e2e/ui/preview/fixtures/make.mjs
//
// It needs src-tauri/binaries (`node scripts/fetch-sidecars.mjs --only ffmpeg,ffprobe`). The outputs are committed:
// run it again only to change a fixture, and say why in the commit.
//
// Every frame carries its own number, so a picture of the stage says WHICH frame is on screen, not only which second
// (rgb_3s.mp4 tells seconds apart, and two frames of one second look the same). The picture is a grid of 5 x 2 cells;
// cell c (left to right, top row first) is white when bit c of the frame number is set and grey when it is not. No
// cell is ever black, so a black cell means nothing was drawn there.
//
//   frames_<rate>.mp4   3 s, 320x180, <rate> fps (24, 25, 30, 60 and 120), H.264 Constrained Baseline, a keyframe every
//                       second, no sound. Placed first in an Auto project, it sets the project to its own rate.
//   frames_2997.mp4     the same at 30000/1001 fps (29.97): the app makes a project of it at a whole rate.
//   frames_<rate>.hevc10.mp4  frames_<rate> in 10-bit HEVC (Main 10, hvc1), at 24, 25, 30 and 60 fps: a kind of file
//                       every web view gets a preview copy of, as no check proves its colours (four different files,
//                       so four clips wait for four copies). 8-bit HEVC no longer is one: it plays from its original
//                       where the web view passes the HEVC check (art-daddy/backlog#294).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "media");
const root = path.resolve(here, "../../../..");

function triple() {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}
const ffmpeg = path.join(
  root,
  "src-tauri",
  "binaries",
  `ffmpeg-${triple()}${process.platform === "win32" ? ".exe" : ""}`,
);
if (!existsSync(ffmpeg)) throw new Error(`no ffmpeg at ${ffmpeg}: stage the sidecars first`);
mkdirSync(out, { recursive: true });

const run = (args) =>
  execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });

/** The numbered picture at `rate` (an ffmpeg rate: "30", "30000/1001"), 3 s long. Grey is luma 96, white 235. */
const numbered = (rate) => [
  "-f",
  "lavfi",
  "-i",
  `color=c=black:s=320x180:r=${rate}:d=3,format=yuv420p,` +
    "geq=lum='if(mod(floor(N/pow(2,floor(X*5/W)+5*floor(Y*2/H))),2),235,96)':cb=128:cr=128",
];

const h264 = (gop) => [
  ...["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p"],
  ...["-g", String(gop), "-crf", "18", "-movflags", "+faststart"],
];

for (const fps of [24, 25, 30, 60, 120])
  run([...numbered(String(fps)), ...h264(fps), path.join(out, `frames_${fps}.mp4`)]);

run([...numbered("30000/1001"), ...h264(30), path.join(out, "frames_2997.mp4")]);

for (const fps of [24, 25, 30, 60])
  run([
    ...numbered(String(fps)),
    ...["-c:v", "libx265", "-tag:v", "hvc1", "-pix_fmt", "yuv420p10le", "-profile:v", "main10"],
    ...[
      "-x265-params",
      "log-level=error",
      "-crf",
      "20",
      "-g",
      String(fps),
      "-movflags",
      "+faststart",
    ],
    path.join(out, `frames_${fps}.hevc10.mp4`),
  ]);
console.log(`fixtures written to ${out}`);

// Helpers of the video-understanding lane: find the pictures the app sent the model, measure their
// colour with the shipped ffmpeg (no image library), and answer the paid vision proxy with a
// pre-written reply in the server's own shape (`{result: {ok, text}}`), so no vendor is ever reached.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FakeArtDaddy } from "../../agent-and-models/lib/fakeServer";

/** How long one decode of a picture, or one probe of a short clip, may take. It takes well under a
 *  second; the limit only matters when the sidecar never finishes. */
export const SIDECAR_LIMIT_MS = 30_000;

/** Run `program` on `input` to its end, or throw once it has run for `limitMs`. spawnSync holds the
 *  Playwright worker's event loop while it waits, so the test's own timeout cannot fire: with no limit,
 *  an ffmpeg that never finished here left five macOS runs of 3 to 5 Dec 2026 silent for 1.4 to 5.6
 *  hours, until each was cancelled (art-daddy/backlog#380). SIGKILL, because spawnSync waits for the
 *  child to exit after its kill signal, and a stuck sidecar need not act on the SIGTERM it sends by
 *  default. */
export function runSidecar(
  program: string,
  args: string[],
  input: Buffer,
  limitMs = SIDECAR_LIMIT_MS,
): SpawnSyncReturns<Buffer> {
  const r = spawnSync(program, args, {
    input,
    maxBuffer: 1 << 20,
    timeout: limitMs,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new Error(
      `${path.basename(program)} did not finish in ${limitMs / 1000} s and was killed: ` +
        String(r.stderr ?? "").slice(0, 300),
    );
  return r;
}

function triple(): string {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

function sidecar(name: string): string {
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const prefix of ["", "artdaddy-"]) {
    const p = path.resolve("src-tauri/binaries", `${prefix}${name}-${triple()}${ext}`);
    if (existsSync(p)) return p;
  }
  throw new Error(`${name} is not staged in src-tauri/binaries`);
}

/** Every JPEG or PNG carried in `value` as base64 (a data URL or bare), in order. */
export function picturesIn(value: unknown): Buffer[] {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  const out: Buffer[] = [];
  for (const m of text.matchAll(
    /(\/9j\/[A-Za-z0-9+/]{200,}={0,2}|iVBORw0KGgo[A-Za-z0-9+/]{200,}={0,2})/g,
  ))
    out.push(Buffer.from(m[1], "base64"));
  return out;
}

/** The picture's mean colour, as the shipped ffmpeg decodes it. */
export function meanColour(picture: Buffer): [number, number, number] {
  const r = runSidecar(
    sidecar("ffmpeg"),
    [
      "-v",
      "error",
      "-i",
      "pipe:0",
      "-vf",
      "scale=1:1:flags=area",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    picture,
  );
  if (r.status !== 0 || r.stdout.length < 3)
    throw new Error(`ffmpeg could not decode the picture: ${String(r.stderr).slice(0, 300)}`);
  return [r.stdout[0], r.stdout[1], r.stdout[2]];
}

/** What a person would call the colour: the strongest channel, or grey when they are within `grey` levels. */
export function colourName(
  [r, g, b]: [number, number, number],
  grey = 24,
): "red" | "green" | "blue" | "grey" {
  if (Math.max(r, g, b) - Math.min(r, g, b) < grey) return "grey";
  if (r >= g && r >= b) return "red";
  return g >= b ? "green" : "blue";
}

/** Answer `/ai/vision_video` with `text` (what the vision model would have written), and refuse any
 *  other paid route as the fake server does. Returns the requests it answered. */
export function visionAnswers(
  server: FakeArtDaddy,
  text: string | ((body: unknown) => { status: number; body: unknown }),
): Array<{ name: string; body: unknown }> {
  const seen: Array<{ name: string; body: unknown }> = [];
  server.aiAnswer = (name, body) => {
    seen.push({ name, body });
    if (name !== "vision_video")
      return { status: 503, body: { detail: { error: "internal_error" } } };
    if (typeof text === "function") return text(body);
    return { status: 200, body: { result: { ok: true, text } } };
  };
  return seen;
}

/** The clip a vision call sent inline (`media.video.b64`), probed with the shipped ffprobe: its
 *  length and where its time starts. */
export function sentClip(body: unknown): { duration: number; start: number } {
  const b64 = (body as { media?: { video?: { b64?: string } } } | null)?.media?.video?.b64;
  if (!b64) throw new Error("the vision call carried no inline clip");
  const r = runSidecar(
    sidecar("ffprobe"),
    ["-v", "error", "-show_entries", "format=duration,start_time", "-of", "json", "pipe:0"],
    Buffer.from(b64, "base64"),
  );
  const f =
    (JSON.parse(String(r.stdout)) as { format?: { duration?: string; start_time?: string } })
      .format ?? {};
  return { duration: Number(f.duration), start: Number(f.start_time ?? 0) };
}

/** The shipped ffmpeg can encode with `encoder` (a build may leave one out). */
export function canEncode(encoder: string): boolean {
  const r = runSidecar(sidecar("ffmpeg"), ["-hide_banner", "-encoders"], Buffer.alloc(0));
  return new RegExp(`\\s${encoder}\\s`).test(String(r.stdout));
}

/** A clip shaped like a phone's 4K video (art-daddy/backlog#273: the looks that took 13 s in the field): 3840x2160 at
 *  29.97 fps, HEVC Main10, a keyframe every 60 frames (2 s) and no B-frames, at a camera's bitrate (a moving pattern
 *  under grain), 4.2 s long, so a look of four frames decodes from a keyframe to each of them as on a phone clip. No
 *  sound: the timed wait is the frames, not the background measuring of sound it would start. `take` picks one of
 *  several such clips (a different grain each, so four looks side by side read four files). Made once with the shipped
 *  ffmpeg and kept in the OS temp folder between runs (it takes a while to encode); written under a name of its own first,
 *  so a run stopped half way never leaves a short file behind. */
export function phoneClip4k(take = 0): string {
  const dir = path.join(os.tmpdir(), "artdaddy-e2e-fixtures");
  const file = path.join(dir, `phone4k_hevc10_g60_v1_${take}.mp4`);
  if (existsSync(file)) return file;
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.part.mp4`;
  const r = runSidecar(
    sidecar("ffmpeg"),
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=3840x2160:rate=30000/1001",
      "-t",
      "4.2",
      "-vf",
      `noise=alls=14:allf=t:all_seed=${1000 + take}`,
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p10le",
      "-b:v",
      "50M",
      "-x265-params",
      "keyint=60:min-keyint=60:bframes=0:scenecut=0:log-level=error",
      "-tag:v",
      "hvc1",
      tmp,
    ],
    Buffer.alloc(0),
    // Encoding 4.2 s of 4K HEVC takes seconds; the limit only matters when ffmpeg never finishes (backlog#380).
    10 * 60_000,
  );
  if (r.status !== 0 || !existsSync(tmp)) {
    rmSync(tmp, { force: true });
    throw new Error(`could not make the 4K clip: ${String(r.stderr).slice(-400)}`);
  }
  if (existsSync(file)) rmSync(tmp, { force: true });
  else renameSync(tmp, file);
  return file;
}

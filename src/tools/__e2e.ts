// Shared harness for the opt-in e2e lane (vitest.smoke.config.ts, `*.e2e.ts`).
// Real child-process CommandRunner + real fs, driving the actual tools against
// real ffmpeg/ffprobe. NOT a test file itself (no `.e2e.ts` suffix), so it is
// imported, never run as a suite. Measurement helpers assert RENDERED output by
// NUMBERS (average RGB / luma via inspect_color, dB via volumedetect) so the
// goldens stay stable across ffmpeg builds instead of pinning exact pixels.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, promises as fsp, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { CommandResult, CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import type { JobSpec } from "./jobSupervisor";
import { useFontDirOutsideTauri } from "./assScratch";
import { ffmpegPolicy } from "./ffmpegPolicy";
import { kindOf, type MediaKind } from "../media/formats";
import { inspectColorTool } from "./inspect";
import { registerLibraryClip } from "./import";
import { ProjectStoreAccess, joinPath, type FsLike } from "./store";
import { renderTimelineTool } from "../timeline/render";
import { ProjectDocument } from "../project/ProjectDocument";
import { setOpenDocumentResolver } from "../project/openDocuments";
import { asProjectId } from "../project/types";
import { NATIVE_RENDER_PROGRAM, nativeRenderCargoArgs } from "../test/nativeRenderCommand";
import { shippedFontsDir, shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { SIDECAR_BINS } from "./sidecar";

type Rec = Record<string, unknown>;

// Every libass render in the harness (captions, titles, the inspect grid) draws with the fonts the
// app SHIPS, as the app does through Tauri. Without this they fell back to system fonts and the
// caption tests passed on Windows and macOS while testing nothing about the bundled fonts.
useFontDirOutsideTauri(shippedFontsDir());

// Since Phase 5.5 every timeline commit requires an OPEN ProjectDocument (openDocumentByDir -> the
// injected resolver). The e2e lane drives the REAL tools against real dirs, so back EVERY project
// dir with a fresh ephemeral open document, keyed (exactly like openDocumentByDir) by the dir's last
// path segment. Install once per e2e file (beforeAll) and clear in afterAll.
const e2eDocs = new Map<string, ProjectDocument>();
const e2eCloseFailures: string[] = [];
function segOf(dir: string): string {
  return dir.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";
}
/** Install the leaf resolver as a pure LOOKUP — a document is exposed only AFTER openE2EDoc() has
 *  awaited its real open(), so tools never run against a half-open (still "opening") document. */
export function installE2EDocuments(): void {
  e2eCloseFailures.length = 0;
  setOpenDocumentResolver((id) => e2eDocs.get(String(id)));
}
/** Create + AWAIT-open a ProjectDocument for `dir`, then expose it in the resolver. Idempotent per
 *  dir. Drives the real phase machine (opening -> open) and refuses to expose a failed open. */
export async function openE2EDoc(dir: string): Promise<ProjectDocument> {
  const seg = segOf(dir);
  let doc = e2eDocs.get(seg);
  if (!doc) {
    doc = new ProjectDocument(
      asProjectId(seg),
      { open: async () => "loaded", dispose: async () => {} },
      { onCloseSaveFailed: (id) => e2eCloseFailures.push(String(id)) },
    );
    const outcome = await doc.open();
    if (outcome !== "loaded") throw new Error(`e2e: ProjectDocument.open() failed for ${dir}`);
    e2eDocs.set(seg, doc); // expose ONLY after a successful awaited open
  }
  return doc;
}
/** Land the in-memory autosave for `dir`'s document so a subsequent RAW disk read sees the edits
 *  (edits are in-memory + async-persisted since Phase 5.4). */
export async function flushE2EDoc(dir: string): Promise<void> {
  await e2eDocs.get(segOf(dir))?.autosave.flush();
}
/** Close every open document through the REAL close() transition (drain gate + jobs, flush autosave,
 *  dispose) and SURFACE any failure: a thrown close OR a persistent final-save failure on close fails
 *  the suite instead of being swallowed. */
export async function resetE2EDocuments(): Promise<void> {
  const errors: string[] = [];
  for (const doc of e2eDocs.values()) {
    try {
      await doc.close();
    } catch (e) {
      errors.push(String(e));
    }
  }
  e2eDocs.clear();
  setOpenDocumentResolver(() => undefined);
  const failures = [
    ...errors,
    ...e2eCloseFailures.map((id) => `final save failed on close: ${id}`),
  ];
  e2eCloseFailures.length = 0;
  if (failures.length) throw new Error(`e2e document close failures: ${failures.join("; ")}`);
}

function kindFromExt(name: string): MediaKind {
  return kindOf(name) ?? "video";
}
/** Register an existing on-disk file as an EXTERNAL (link-in-place) library asset and return its
 *  media_ref. Agent tools (add_clips / inspect_*) take library ids, not raw system paths (agent
 *  absolute-path hardening, Round 20), so the harness registers its synthesized files first — the
 *  same content-addressed door the human import flow uses. */
export async function libRef(
  ctx: ClientToolContext,
  absPath: string,
  kind?: MediaKind,
): Promise<string> {
  const bytes = await nodeFs.readBytes!(absPath); // nodeFs defines readBytes concretely (FsLike marks it optional)
  const name = absPath.replace(/\\/g, "/").split("/").pop() || "src";
  const entry = await registerLibraryClip(
    ctx.store,
    bytes,
    name,
    kind ?? kindFromExt(name),
    undefined,
    absPath,
  );
  return entry.id;
}

/** Resolve a bare sidecar name to the bundled binary, as the app's Tauri shell does. Without this
 *  the harness only ever finds tools that happen to be on PATH — ffmpeg usually is, whisper-cli
 *  never is, so the transcription path reported ENOENT and looked like a product failure.
 *
 *  Only the SHIPPED name counts (shippedSidecar); the unprefixed builds left in src-tauri/binaries
 *  are older binaries. Outside CI an unstaged sidecar falls back to PATH; under CI it fails. */
function sidecar(program: string): string {
  if (!SIDECAR_BINS.has(program)) return program;
  return shippedSidecar(program) ?? program;
}

export const nodeRunner: CommandRunner = {
  // `cwd` is honoured because runRenderPlan relies on it: the caption .ass files are staged into a
  // scratch dir and referenced by BARE name. A runner that drops it renders every text clip as
  // "ass_read_file: fopen failed", which is a harness lie about a feature that works.
  //
  // `signal` kills the child, as the app's runner does on Stop. It was ignored, so a test could
  // only bound a hung ffmpeg by its own timeout, and the process outlived the test.
  run(program, args, signal, cwd): Promise<CommandResult> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ code: -1, stdout: "", stderr: "cancelled" });
        return;
      }
      // Mirrors TauriCommandRunner.build: whisper.cpp's Windows build is DYNAMIC, and ggml
      // resolves its CPU backend by scanning the process's own directory, so putting the DLL
      // dir on PATH is NOT enough — the exe loads and then dies on GGML_ASSERT(device). The app
      // runs whisper-cli with that dir as its CWD; a harness that does anything else reports a
      // product failure that does not exist.
      const dllDir = path.resolve(process.cwd(), "src-tauri/resources/whisper");
      const runCwd = program === "whisper-cli" && existsSync(dllDir) ? dllDir : cwd;
      // The same rules TauriCommandRunner applies, so the suites run what users run.
      const child = spawn(sidecar(program), ffmpegPolicy(program, args), {
        cwd: runCwd,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let killed = false;
      const onAbort = () => {
        killed = true;
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (d) => (stdout += d.toString()));
      child.stderr?.on("data", (d) => (stderr += d.toString()));
      child.on("error", (e) => resolve({ code: -1, stdout, stderr: String(e) }));
      child.on("close", (code) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(killed ? { code: -1, stdout, stderr: "cancelled" } : { code, stdout, stderr });
      });
    });
  },
};

/** How long a rename refused because something else has the destination open is tried again. */
const COMMIT_PATIENCE_MS = 10_000;
const HELD_OPEN = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Move `src` onto `dst`, replacing it, as the app's own commit does. The app renames with Rust's
 *  std::fs::rename, which on Windows replaces a file another handle still has open (it falls back
 *  to POSIX rename semantics). Node's fs.rename refuses with EPERM while anything reads the
 *  destination, and ProjectStoreAccess then writes the file in place, so a reader at that moment
 *  finds it empty: in a parallel smoke run the library catalog read empty while an export entered
 *  itself in the library, and the next export found its clip's media "not on disk"
 *  (exportRungs.smoke.e2e.ts). A refusal is tried again until the reader has let go, which is the
 *  same end the app reaches; any other error, or a refusal that outlasts the patience, still throws. */
export async function commitRename(src: string, dst: string): Promise<void> {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  const deadline = Date.now() + COMMIT_PATIENCE_MS;
  for (let wait = 1; ; wait = Math.min(wait * 2, 50)) {
    try {
      await fsp.rename(src, dst);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      const retry = process.platform === "win32" && HELD_OPEN.has(code) && Date.now() < deadline;
      if (!retry) throw e;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

export const nodeFs: FsLike = {
  async exists(p) {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  },
  readTextFile: (p) => fsp.readFile(p, "utf8"),
  async writeTextFile(p, c) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, c);
  },
  async readBytes(p) {
    const b = await fsp.readFile(p);
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  },
  async writeBytes(p, bytes) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, bytes);
  },
  async appendBytes(p, bytes) {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.appendFile(p, bytes);
  },
  async stat(p) {
    const s = await fsp.stat(p);
    return { isDirectory: s.isDirectory(), size: s.size, mtimeMs: s.mtimeMs };
  },
  // As the app's `file_record` (src-tauri/src/jobs.rs): another after any write, even one that puts the
  // write time back.
  async fileRecord(p) {
    const s = await fsp.stat(p, { bigint: true });
    if (!s.isFile()) throw new Error(`not a file: ${p}`);
    return `${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.dev}:${s.ino}`;
  },
  async probeMedia(p, headBytes) {
    const hash = createHash("sha256");
    const head = new Uint8Array(headBytes);
    let headLength = 0;
    let size = 0;
    for await (const raw of createReadStream(p)) {
      const chunk = raw as Buffer;
      hash.update(chunk);
      size += chunk.length;
      if (headLength < headBytes) {
        const take = Math.min(headBytes - headLength, chunk.length);
        head.set(chunk.subarray(0, take), headLength);
        headLength += take;
      }
    }
    const sha256 = hash.digest("hex");
    return { id12: sha256.slice(0, 12), sha256, size, head: head.slice(0, headLength) };
  },
  async readHead(p, maxBytes) {
    return nodeFs.readRange!(p, 0, maxBytes);
  },
  async readRange(p, offset, maxBytes) {
    const fh = await fsp.open(p, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, offset);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } finally {
      await fh.close();
    }
  },
  rename: commitRename,
  async readDir(p) {
    const entries = await fsp.readdir(p, { withFileTypes: true });
    return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  },
  async remove(p) {
    await fsp.rm(p, { recursive: true, force: true });
  },
  async copyFile(src, dst) {
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(src, dst);
  },
  async mkdir(p) {
    await fsp.mkdir(p, { recursive: true });
  },
  // The app cache, in its own folder per test file (each file loads this module afresh): a run
  // sees only what this file's tests made, as a fresh install would.
  cacheDir: () => (e2eCacheDir ??= freshCacheDir()),
  // ...and the work folder whisper's scratch goes to, outside every project (4i), likewise.
  workDir: () => (e2eWorkDir ??= freshDir("artdaddy-e2e-work-")),
};

let e2eCacheDir: Promise<string> | null = null;
let e2eWorkDir: Promise<string> | null = null;
function freshCacheDir(): Promise<string> {
  return freshDir("artdaddy-e2e-cache-");
}
async function freshDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** True if a binary answers its version flag (ffmpeg/ffprobe -version). */
export async function have(program: string): Promise<boolean> {
  const flag = program === "yt-dlp" ? "--version" : "-version";
  const r = await nodeRunner.run(program, [flag]);
  return r.code === 0;
}

/** A fresh project context rooted at `dir` (real fs + real runner). */
export function mkCtx(dir: string): ClientToolContext {
  return { store: new ProjectStoreAccess(dir, nodeFs), runner: nodeRunner };
}

/** Run a streamed or sequenced export, or a one-command export, through the native render program (`cargo test`, so its test-only
 *  seams apply; one command runs as the app runs it, through the native worker): `env` adds to its environment, for example
 *  `ARTDADDY_QA_RENDER_WAIT_MS` to wait longer than two minutes for it to end. */
export async function runNativeRenderSequence(
  spec: JobSpec,
  env: Record<string, string> = {},
): Promise<{ code: number | null; stderr: string }> {
  // A sequence brings its scratch (its parts, graphs and captions); one command with none has no folder of its own, as in the app.
  if (!spec.cwd && spec.steps?.length)
    throw new Error("native render fixture requires a private working directory");
  const file = path.join(spec.cwd ?? (await freshDir("artdaddy-native-spec-")), "native-spec.json");
  await fsp.writeFile(file, JSON.stringify(spec));
  return new Promise((resolve, reject) => {
    const child = spawn(NATIVE_RENDER_PROGRAM, nativeRenderCargoArgs("run"), {
      cwd: path.resolve(process.cwd(), "src-tauri"),
      env: {
        ...process.env,
        ...env,
        ARTDADDY_QA_RENDER_SPEC: file,
        ARTDADDY_QA_FFMPEG: shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg"),
      },
      windowsHide: true,
    });
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

/** Run ffmpeg, throwing (with stderr) on a non-zero exit. */
export async function ff(args: string[]): Promise<void> {
  const r = await nodeRunner.run("ffmpeg", args);
  if (r.code !== 0) throw new Error(`ffmpeg failed (${r.code}): ${r.stderr.slice(-800)}`);
}

/** `gif` (written without a loop extension) with a NETSCAPE loop count of `count` added at its END,
 *  just before the trailer: Chromium honours it there, and ffmpeg holds the last picture through it. */
export async function gifLoopAtEnd(gif: string, out: string, count: number): Promise<void> {
  const b = new Uint8Array(await fsp.readFile(gif));
  const block = [
    0x21,
    0xff,
    0x0b,
    ...Buffer.from("NETSCAPE2.0"),
    0x03,
    0x01,
    count & 0xff,
    count >> 8,
    0x00,
  ];
  await fsp.writeFile(
    out,
    Buffer.concat([b.subarray(0, b.length - 1), new Uint8Array(block), b.subarray(b.length - 1)]),
  );
}

/** `webp` with a colour profile of `size` bytes between VP8X and ANIM, so its loop count lies far past
 *  any head read. */
export async function webpWithBigProfile(webp: string, out: string, size: number): Promise<void> {
  const b = new Uint8Array(await fsp.readFile(webp));
  const iccp = new Uint8Array(8 + size);
  iccp.set(Buffer.from("ICCP"));
  new DataView(iccp.buffer).setUint32(4, size, true);
  const vp8xEnd = 12 + 8 + 10;
  const file = Buffer.concat([b.subarray(0, vp8xEnd), iccp, b.subarray(vp8xEnd)]);
  file[20] |= 0x20; // VP8X: a colour profile is present
  file.writeUInt32LE(file.length - 8, 4);
  await fsp.writeFile(out, file);
}

/** A long 1080p H.264 source for cost tests (a keyframe every `gop` frames, as OBS and phones
 *  write), made once and kept between runs in the OS temp dir: 14 minutes takes ~45 s to encode.
 *  Written under a temporary name first, so a run killed half way never leaves a short file that a
 *  later run would reuse. The temporary name is this BUILD's own: e2e files run in parallel, and on
 *  a cold cache (CI) several build the same fixture at once. With one shared `.part` name, the first
 *  to finish renamed the others' file out from under them (ENOENT on macOS CI, 2026-10-04). */
export async function longFixture(o: {
  seconds: number;
  fps: number;
  gop: number;
}): Promise<string> {
  const dir = path.join(os.tmpdir(), "artdaddy-e2e-fixtures");
  const file = path.join(dir, `long${o.seconds}_1080p${o.fps}_g${o.gop}.mp4`);
  if (existsSync(file)) return file;
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.part.mp4`;
  await ff([
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=1920x1080:rate=${o.fps}:duration=${o.seconds}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "46",
    "-g",
    String(o.gop),
    "-pix_fmt",
    "yuv420p",
    tmp,
  ]);
  // Another build may have finished first; theirs is the same bytes, so keep it and drop ours.
  if (existsSync(file)) await fsp.rm(tmp, { force: true });
  else
    await fsp.rename(tmp, file).catch(async (e) => {
      await fsp.rm(tmp, { force: true });
      if (!existsSync(file)) throw e;
    });
  return file;
}

/** A runner that runs the tool's own commands with ffmpeg's log level raised, so ffmpeg reports how
 *  many frames it decoded; `decoded` gets one total per render (a command with a filter graph). */
export function decodeCountingRunner(decoded: number[]): CommandRunner {
  return {
    async run(program, args, signal, cwd, onStdout) {
      if (program !== "ffmpeg" || !args.includes("-filter_complex"))
        return nodeRunner.run(program, args, signal, cwd, onStdout);
      const loud = args.map((a, i) => (args[i - 1] === "-loglevel" ? "verbose" : a));
      const r = await nodeRunner.run(program, loud, signal, cwd, onStdout);
      decoded.push(
        [...r.stderr.matchAll(/(\d+) frames decoded/g)].reduce((n, m) => n + Number(m[1]), 0),
      );
      return r;
    },
  };
}

/** Synthesize a solid-colour clip (optionally carrying a sine tone) at `out`. */
export async function srcSolid(
  out: string,
  o: { color: string; w?: number; h?: number; dur?: number; freq?: number },
): Promise<string> {
  const w = o.w ?? 320;
  const h = o.h ?? 240;
  const dur = o.dur ?? 2;
  const args = [
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${o.color}:size=${w}x${h}:rate=30:duration=${dur}`,
  ];
  if (o.freq) args.push("-f", "lavfi", "-i", `sine=frequency=${o.freq}:duration=${dur}`);
  args.push("-shortest", "-pix_fmt", "yuv420p", out);
  await ff(args);
  return out;
}

/** Synthesize an AUDIO-ONLY sine tone at `out` (e.g. a .wav) for audio-track clips. */
export async function srcTone(out: string, o: { freq: number; dur?: number }): Promise<string> {
  await ff(["-y", "-f", "lavfi", "-i", `sine=frequency=${o.freq}:duration=${o.dur ?? 1}`, out]);
  return out;
}

/** Synthesize a left|right split-colour clip (hstack of two solids) at `out`. */
export async function srcSplit(
  out: string,
  o: { left: string; right: string; w?: number; h?: number; dur?: number },
): Promise<string> {
  const w = o.w ?? 120;
  const h = o.h ?? 120;
  const dur = o.dur ?? 1;
  const hw = Math.round(w / 2);
  await ff([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${o.left}:size=${hw}x${h}:rate=30:duration=${dur}`,
    "-f",
    "lavfi",
    "-i",
    `color=c=${o.right}:size=${w - hw}x${h}:rate=30:duration=${dur}`,
    "-filter_complex",
    "[0][1]hstack",
    "-pix_fmt",
    "yuv420p",
    out,
  ]);
  return out;
}

/** Pull one frame from `src` (a video at `atSec`, or an image) to a PNG at `out`,
 *  optionally through a `vf` filter chain (e.g. a crop to measure one region).
 *  `-ss` is placed AFTER `-i` so the seek is frame-accurate (needed to land on a
 *  precise transition/keyframe frame, not the nearest keyframe). */
export async function framePng(
  src: string,
  out: string,
  o?: { atSec?: number; vf?: string },
): Promise<string> {
  const seek = o?.atSec ? ["-ss", String(o.atSec)] : [];
  const vf = o?.vf ? ["-vf", o.vf] : [];
  await ff(["-y", "-i", src, ...seek, "-frames:v", "1", ...vf, out]);
  return out;
}

export interface Scopes {
  mean: [number, number, number]; // average R,G,B in 0..1
  luma: number; // average luma in 0..1
  saturation: number;
  warmCool: number; // meanR - meanB
  hue: number[]; // 12-bin normalized hue histogram
}

/** Average colour scopes of a PNG via the real inspect_color tool. */
export async function measureColor(ctx: ClientToolContext, pngAbsPath: string): Promise<Scopes> {
  const ref = await libRef(ctx, pngAbsPath, "image"); // inspect_color takes a library ref, not a system path
  const r = (await inspectColorTool({ media_ref: ref }, ctx)) as Rec;
  if (!r.ok) throw new Error(`inspect_color failed: ${JSON.stringify(r)}`);
  const s = r.scopes as Rec;
  return {
    mean: s.mean as [number, number, number],
    luma: s.mean_luma as number,
    saturation: s.saturation as number,
    warmCool: s.warm_cool as number,
    hue: s.hue_histogram as number[],
  };
}

/** Convenience: extract a frame (optionally cropped) and measure its scopes. */
export async function regionScopes(
  ctx: ClientToolContext,
  src: string,
  out: string,
  o?: { atSec?: number; vf?: string },
): Promise<Scopes> {
  await framePng(src, out, o);
  return measureColor(ctx, out);
}

/** mean_volume (dB) over the whole file, or a [ssSec, durSec] window. */
export async function meanVolumeDb(
  mp4: string,
  win?: { ss: number; dur: number },
): Promise<number> {
  const pre = win ? ["-ss", String(win.ss), "-t", String(win.dur)] : [];
  const r = await nodeRunner.run("ffmpeg", [
    ...pre,
    "-i",
    mp4,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const m = r.stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?) dB/);
  if (!m) throw new Error(`no mean_volume in ffmpeg output: ${r.stderr.slice(-500)}`);
  return Number(m[1]);
}

export interface Probe {
  width: number;
  height: number;
  durationS: number;
  vDurationS: number;
  aDurationS: number;
  hasAudio: boolean;
}

/** ffprobe a media file into {width,height,duration,per-stream durations,hasAudio}. */
export async function probe(file: string): Promise<Probe> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    file,
  ]);
  const j = JSON.parse(r.stdout || "{}") as Rec;
  const streams = (j.streams as Rec[]) ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  const fmt = (j.format as Rec) ?? {};
  const dur = Number(fmt.duration) || 0;
  return {
    width: Number(v?.width) || 0,
    height: Number(v?.height) || 0,
    durationS: dur,
    vDurationS: Number(v?.duration) || dur,
    aDurationS: Number(a?.duration) || dur,
    hasAudio: Boolean(a),
  };
}

/** Render the active timeline; return the ABSOLUTE path to the output mp4. */
export async function renderMp4(ctx: ClientToolContext, dir: string): Promise<string> {
  const r = (await renderTimelineTool({}, ctx)) as Rec;
  if (!r.ok) throw new Error(`render failed: ${JSON.stringify(r)}`);
  return joinPath(dir, r.final_mp4 as string); // final_mp4 is project-relative
}

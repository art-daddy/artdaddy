// Helpers for the preview's sound specs (art-daddy/backlog#268, a long clip's sound read a chunk at a time, and
// art-daddy/backlog#146, one ffmpeg run per sound file): media made by the shipped ffmpeg, a file server that reads
// only the bytes asked for, faults in the sound's ffmpeg run raised where the app starts it, a tap that records what the
// preview's sound engine plays, and readers for the level meter and the waveform.
//
// Built on the media-library lane's rig (../../media-library/lib/media.ts), whose asset log (assetReadsOf) and torn-read
// detector (tornPreviewSound) keep working with the file server here.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  promises as fsp,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import type { Locator, Page, Route } from "@playwright/test";

import type { AgentRig } from "../../agent-and-models/lib/qa";
import { assetReadsOf, stage } from "../../media-library/lib/media";

// ── media, made once by the shipped ffmpeg ───────────────────────────────────────────────────────────────────────────

/** Where made media is kept between runs: gitignored (reports/), and never under test-results, which every run wipes.
 *  The 30-minute clip takes a while to make. */
export const MADE_MEDIA = path.resolve("reports/qa-preview-media");

/** The ffmpeg the app ships, src-tauri/binaries/<sidecarPrefix>-ffmpeg-<triple>, the name src/test/sidecars.ts gives the
 *  export suite (its prefix read from src/brand.json as a file: this lane's loader cannot import JSON). The QA shell runs
 *  it for the app, and CI's browser job stages it (`node scripts/fetch-sidecars.mjs --only ffmpeg,ffprobe`). Never an
 *  unprefixed ffmpeg-<triple>: an older build may have left one here, CI has none, and it is another binary. */
function ffmpeg(): string {
  const { identity } = JSON.parse(readFileSync(path.resolve("src/brand.json"), "utf8")) as {
    identity: { sidecarPrefix: string };
  };
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const triple =
    process.platform === "win32"
      ? `${arch}-pc-windows-msvc`
      : process.platform === "darwin"
        ? `${arch}-apple-darwin`
        : `${arch}-unknown-linux-gnu`;
  const bin = path.resolve(
    "src-tauri/binaries",
    `${identity.sidecarPrefix}-ffmpeg-${triple}${process.platform === "win32" ? ".exe" : ""}`,
  );
  if (!existsSync(bin))
    throw new Error(
      `no shipped ffmpeg at ${bin}: stage it with node scripts/fetch-sidecars.mjs --only ffmpeg,ffprobe`,
    );
  return bin;
}

/** The file `recipe` makes (ffmpeg's arguments without the output), made the first time it is asked for and kept,
 *  named by a hash of the recipe so a changed recipe makes a new file. `{dir}` in an argument is MADE_MEDIA. */
function made(name: string, recipe: string[], before?: (dir: string) => void): string {
  const key = createHash("sha1").update(JSON.stringify(recipe)).digest("hex").slice(0, 10);
  const ext = path.extname(name);
  const out = path.join(MADE_MEDIA, `${path.basename(name, ext)}-${key}${ext}`);
  if (existsSync(out)) return out;
  mkdirSync(MADE_MEDIA, { recursive: true });
  before?.(MADE_MEDIA);
  const part = path.join(MADE_MEDIA, `${path.basename(name, ext)}-${key}.part${ext}`);
  execFileSync(
    ffmpeg(),
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      ...recipe.map((a) => a.split("{dir}").join(MADE_MEDIA)),
      part,
    ],
    // SIGKILL: execFileSync waits for the child to exit after its kill signal, and a stuck ffmpeg need
    // not act on a SIGTERM, so only SIGKILL makes the limit real (art-daddy/backlog#380).
    { stdio: "inherit", timeout: 900_000, killSignal: "SIGKILL" },
  );
  renameSync(part, out);
  return out;
}

const H264 = ["-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-crf", "32"];

/** 3 s of red, 160x90 H.264, and no sound track at all. */
export const silentVideo = (): string =>
  made("silent_3s.mp4", [
    ...["-f", "lavfi", "-i", "color=c=red:s=160x90:r=30:d=3"],
    ...H264,
    ...["-g", "30", "-an", "-movflags", "+faststart"],
  ]);

/** 24 s whose sound says which second it is: second s is a tone of 400 + 50 s Hz (400 to 1550 Hz), at half scale. The
 *  phase runs on unbroken from one second to the next (50 s Hz over a whole second is a whole number of turns), so a
 *  click or a gap in what is played is the player's, never the file's. */
export const STEP_HZ = { base: 400, step: 50 } as const;
export const steppedTone = (): string =>
  made("stepped_24s.mp4", [
    ...["-f", "lavfi", "-i", "color=c=0x2050a0:s=160x90:r=30:d=24"],
    ...["-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*(400+50*floor(t))*t):s=48000:d=24"],
    ...["-map", "0:v", "-map", "1:a"],
    ...H264,
    ...["-g", "30", "-c:a", "aac", "-b:a", "128k", "-ac", "1", "-shortest"],
    ...["-movflags", "+faststart"],
  ]);

/** 30 minutes of green whose sound says which minute it is: minute m is a tone of 300 + 25 m Hz, loud (0.8) in even
 *  minutes and quiet (0.25) in odd ones, so the waveform drawn of it shows thirty steps. Its preview extract is
 *  345.6 MB, past the 300 MB a whole read may take. A keyframe every 10 s. */
export const MINUTE_HZ = { base: 300, step: 25 } as const;
export const LONG_SECONDS = 1800;
export const longClip = (): string =>
  made("minutes_30m.mp4", [
    ...["-f", "lavfi", "-i", `color=c=0x20c040:s=160x90:r=5:d=${LONG_SECONDS}`],
    ...[
      "-f",
      "lavfi",
      "-i",
      `aevalsrc=(0.525+0.275*cos(PI*floor(t/60)))*sin(2*PI*(300+25*floor(t/60))*t):s=48000:d=${LONG_SECONDS}`,
    ],
    ...["-map", "0:v", "-map", "1:a"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-profile:v", "baseline", "-pix_fmt", "yuv420p"],
    ...["-crf", "35", "-g", "50", "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-shortest"],
    ...["-movflags", "+faststart"],
  ]);

/** 4 s of a 660 Hz tone whose file carries a 64 KiB comment, which ffmpeg copies into the WAV it extracts for the
 *  preview: that WAV's samples start past the 4 KiB the reader looks at first. */
export const COMMENT_BYTES = 65_536;
export const commentedClip = (): string =>
  made(
    "comment_4s.mp4",
    [
      ...["-f", "lavfi", "-i", "color=c=0x603020:s=160x90:r=30:d=4"],
      ...["-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=4"],
      ...["-f", "ffmetadata", "-i", "{dir}/comment64k.ffmeta"],
      ...["-map", "0:v", "-map", "1:a", "-map_metadata", "2"],
      ...H264,
      ...["-g", "30", "-c:a", "aac", "-b:a", "96k", "-ac", "1", "-shortest"],
      ...["-movflags", "+faststart"],
    ],
    (dir) =>
      writeFileSync(
        path.join(dir, "comment64k.ffmeta"),
        `;FFMETADATA1\ncomment=${"artdaddy qa ".repeat(COMMENT_BYTES / 12 + 1).slice(0, COMMENT_BYTES)}\n`,
      ),
  );

/** 80 s of a 440 Hz tone: long enough that its sound file, made at the pace it plays, takes past a minute. */
export const minuteAndAHalf = (): string =>
  made("tone_80s.mp4", [
    ...["-f", "lavfi", "-i", "color=c=0x404040:s=160x90:r=10:d=80"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=80"],
    ...["-map", "0:v", "-map", "1:a"],
    ...H264,
    ...["-g", "20", "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-shortest"],
    ...["-movflags", "+faststart"],
  ]);

/** Copies of made media on the shell's disk, in `media/footage/`, the way a person keeps footage. `files` maps the
 *  name on disk to the made file. Returns page paths. */
export async function footage(qa: AgentRig, files: Record<string, string>): Promise<string[]> {
  const dir = path.join(qa.shell.root, "media", "footage");
  await fsp.mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (const [name, source] of Object.entries(files)) {
    await fsp.copyFile(source, path.join(dir, name));
    out.push(qa.shell.virtual(`media/footage/${name}`));
  }
  return out;
}

// ── the app's files, served the way Tauri serves them, reading only what is asked for ──────────────────────────────

const CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".wav": "audio/wav",
};

/** A preview sound file (`internals/cache/preview/audio_r<recipe>_<source>_<fromMs>_<durMs>_<sureMs>.wav`): the extract
 *  ffmpeg makes of a window of a source, which a clip whose window lies inside it, and starts in its first sureMs, reads
 *  its part of (art-daddy/backlog#289). */
export const SOUND_FILE = /\/cache\/preview\/audio_[^/]+\.wav$/;

const sha1 = (b: Uint8Array): string => createHash("sha1").update(b).digest("hex");

/** Serve the app's files as Tauri's asset protocol does (a byte range is answered 206 with at most 1 MB; no Range is
 *  the whole file, 200), like the lane's own server (serveAssetsLikeTauri), but reading from disk only the bytes it
 *  sends: the lane's reads the whole file for every request, which a 345 MB sound file read 1 MB at a time cannot
 *  afford. Each read goes into the lane's log (assetReadsOf), so its torn-read detector keeps working. Registered last,
 *  so it answers first, on the page and on the context (a worker's requests).
 *
 *  `ignoreRange` makes it a file server that does not serve ranges, for the files it matches: a request with a Range
 *  header is answered 200 with the whole file, as such a server would. The app must not read that body (it may be
 *  gigabytes); past 32 MB only its first megabyte is sent, which changes nothing for an app that does not read it. */
export async function serveAssetsByRange(
  qa: AgentRig,
  opts: { ignoreRange?: RegExp } = {},
): Promise<void> {
  const CAP = 1 << 20;
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
  };
  const reads = assetReadsOf(qa.page);
  const serve = async (route: Route): Promise<void> => {
    const shown = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
    const m = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
    const at = Date.now();
    let file = "";
    let handle: FileHandle;
    try {
      file = qa.shell.real(shown);
      handle = await fsp.open(file, "r");
    } catch {
      reads.push({
        shown,
        real: file || shown,
        at,
        status: 404,
        from: m ? Number(m[1]) : 0,
        got: 0,
        sha1: sha1(new Uint8Array(0)),
        ranged: m !== null,
        size: 0,
      });
      await route.fulfill({ status: 404, body: "", headers: cors });
      return;
    }
    try {
      const size = (await handle.stat()).size;
      const bytes = async (from: number, to: number): Promise<Buffer> => {
        const out = Buffer.alloc(Math.max(0, to - from + 1));
        const { bytesRead } = await handle.read(out, 0, out.length, from);
        return out.subarray(0, bytesRead);
      };
      const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      const read = { shown, real: file, at, ranged: m !== null, size };
      if (!m || opts.ignoreRange?.test(shown)) {
        const body = await bytes(0, (m && size > 32 << 20 ? CAP : size) - 1);
        reads.push({ ...read, status: 200, from: 0, got: body.length, sha1: sha1(body) });
        await route.fulfill({
          status: 200,
          body,
          headers: { ...cors, "Content-Type": type, "Accept-Ranges": "bytes" },
        });
        return;
      }
      const start = Number(m[1]);
      if (start >= size) {
        reads.push({ ...read, status: 416, from: start, got: 0, sha1: sha1(new Uint8Array(0)) });
        await route.fulfill({
          status: 416,
          body: "",
          headers: { ...cors, "Content-Range": `bytes */${size}` },
        });
        return;
      }
      const end = Math.min(m[2] ? Number(m[2]) : size - 1, size - 1, start + CAP - 1);
      const body = await bytes(start, end);
      reads.push({ ...read, status: 206, from: start, got: body.length, sha1: sha1(body) });
      await route.fulfill({
        status: 206,
        body,
        headers: {
          ...cors,
          "Content-Type": type,
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${start}-${start + body.length - 1}/${size}`,
        },
      });
    } finally {
      await handle.close();
    }
  };
  await qa.page.context().route("http://asset.localhost/**", serve);
  await qa.page.route("http://asset.localhost/**", serve);
}

/** The preview sound files the project holds on disk, with their length. */
export async function soundFilesOnDisk(
  qa: AgentRig,
  id: string,
): Promise<Array<{ name: string; path: string; size: number }>> {
  const dir = path.join(qa.shell.projectDir(id), "internals", "cache", "preview");
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  const out: Array<{ name: string; path: string; size: number }> = [];
  for (const name of names.filter((n) => /^audio_[^.]+\.wav$/.test(n))) {
    const p = path.join(dir, name);
    out.push({ name, path: p, size: (await fsp.stat(p)).size });
  }
  return out;
}

/** A WAV file as a reader must find it: where its samples start (its `data` chunk's body, past every chunk before it),
 *  its channels, whether ffmpeg finished it (the RIFF size is the file's own length less 8), and its first channel's
 *  samples in [-1, 1]. */
export async function readWav(file: string): Promise<{
  dataAt: number;
  size: number;
  channels: number;
  rate: number;
  finished: boolean;
  chunks: string[];
  left: Float32Array;
}> {
  const buf = await fsp.readFile(file);
  const tag = (at: number): string => buf.toString("latin1", at, at + 4);
  const chunks: string[] = [];
  let at = 12;
  let dataAt = -1;
  let channels = 0;
  let rate = 0;
  while (at + 8 <= buf.length) {
    const id = tag(at);
    const n = buf.readUInt32LE(at + 4);
    chunks.push(`${id.trim()}:${n}`);
    if (id === "fmt ") {
      channels = buf.readUInt16LE(at + 10);
      rate = buf.readUInt32LE(at + 12);
    }
    if (id === "data") {
      dataAt = at + 8;
      break;
    }
    at += 8 + n + (n & 1);
  }
  const frames = dataAt < 0 || !channels ? 0 : Math.floor((buf.length - dataAt) / (2 * channels));
  const left = new Float32Array(frames);
  for (let f = 0; f < frames; f++) left[f] = buf.readInt16LE(dataAt + f * 2 * channels) / 32768;
  return {
    dataAt,
    size: buf.length,
    channels,
    rate,
    finished: tag(0) === "RIFF" && buf.readUInt32LE(4) === buf.length - 8,
    chunks,
    left,
  };
}

// ── faults in the sound's ffmpeg run, raised where the app starts it ──────────────────────────────────────────────────

/** What the next preview sound run meets: "off" runs as usual; "fail" exits 1 at once with nothing written (a full
 *  disk, a security tool holding the file); "hang" never starts and never ends until the app kills it (ffmpeg stuck on
 *  a file it cannot read), for the first such run only; "slow" runs ffmpeg reading its source at the pace it plays
 *  (-re), so the file grows steadily and takes as long as the clip. */
export type SoundFault = "off" | "fail" | "hang" | "slow";

export interface FaultedRun {
  runId: string;
  fault: SoundFault;
  /** When the app started it, and when it killed it (Date.now() in the page). */
  at: number;
  killedAt?: number;
}

/** Put the app's preview sound runs under `control()`, asked at every run, so a test can change the fault midway. Must
 *  be called before the app's page loads (it wraps the shell's bridge, as the timeline lane's dialog answers do). */
export async function faultSoundRuns(page: Page, control: () => SoundFault): Promise<void> {
  await page.exposeFunction("__qaSoundFault", () => control());
  await page.addInitScript(() => {
    type Invoke = (cmd: string, args?: unknown, o?: unknown) => Promise<unknown>;
    interface Run {
      runId: string;
      fault: string;
      at: number;
      killedAt?: number;
    }
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: Invoke };
      __qaSoundFault: () => Promise<string>;
      __qaFaultLog?: { runs: Run[] };
    };
    const inner = w.__TAURI_INTERNALS__;
    if (!inner) return;
    const original = inner.invoke;
    const SOUND = /\/cache\/preview\/audio_[^/]+\.wav$/;
    const log: { runs: Run[] } = { runs: [] };
    const hung = new Map<string, () => void>();
    w.__qaFaultLog = log;
    inner.invoke = async (cmd, args, o) => {
      const a = (args ?? {}) as { program?: unknown; args?: unknown; runId?: unknown };
      if (cmd === "sidecar_kill") {
        const release = hung.get(String(a.runId));
        if (release) {
          hung.delete(String(a.runId));
          release();
          return null;
        }
      }
      if (cmd === "sidecar_run" && /ffmpeg/.test(String(a.program ?? ""))) {
        const list = Array.isArray(a.args) ? a.args.map(String) : [];
        const out = (list[list.length - 1] ?? "").replace(/\.tmp-[a-z0-9]+(?=\.wav$)/i, "");
        if (SOUND.test(out)) {
          const fault = await w.__qaSoundFault();
          const runId = String(a.runId);
          if (fault === "fail") {
            log.runs.push({ runId, fault, at: Date.now() });
            return { code: 1, stdout: "", stderr: "QA: No space left on device", progress_sent: 0 };
          }
          if (fault === "hang" && !log.runs.some((r) => r.fault === "hang")) {
            const run: Run = { runId, fault, at: Date.now() };
            log.runs.push(run);
            return new Promise((resolve) =>
              hung.set(runId, () => {
                run.killedAt = Date.now();
                resolve({ code: null, stdout: "", stderr: "killed", progress_sent: 0 });
              }),
            );
          }
          if (fault === "slow") {
            const i = list.indexOf("-i");
            if (i > 0) {
              list.splice(i, 0, "-re");
              log.runs.push({ runId, fault, at: Date.now() });
              return original(cmd, { ...(a as object), args: list }, o);
            }
          }
        }
      }
      return original(cmd, args, o);
    };
  });
}

/** The faulted runs so far, from the page. */
export async function faultLog(page: Page): Promise<FaultedRun[]> {
  return page.evaluate(
    () => (window as unknown as { __qaFaultLog?: { runs: FaultedRun[] } }).__qaFaultLog?.runs ?? [],
  );
}

/** Note every file command the app sends for a path matching `pattern` (its command, path, answer or error, and when),
 *  so a test can say what the app saw of a file. Must be called before the app's page loads. */
export async function logFileCalls(page: Page, pattern: RegExp): Promise<void> {
  await page.addInitScript((source) => {
    type Invoke = (cmd: string, args?: unknown, o?: unknown) => Promise<unknown>;
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: Invoke };
      __qaFileLog?: unknown[];
    };
    const inner = w.__TAURI_INTERNALS__;
    if (!inner) return;
    const original = inner.invoke;
    const match = new RegExp(source);
    const log: unknown[] = [];
    w.__qaFileLog = log;
    inner.invoke = async (cmd, args, o) => {
      const a = (args ?? {}) as Record<string, unknown>;
      const p = String(a.path ?? a.from ?? a.oldPath ?? "");
      if (!cmd.startsWith("sidecar") && match.test(p)) {
        const at = Date.now();
        try {
          const out = await original(cmd, args, o);
          const shown =
            out instanceof ArrayBuffer
              ? `${out.byteLength} bytes, size field ${new DataView(out).getUint32(4, true)}`
              : typeof out === "object" && out !== null && "size" in out
                ? `size ${(out as { size: number }).size}`
                : JSON.stringify(out);
          log.push({
            at,
            cmd,
            path: p.slice(-60),
            to: a.to ? String(a.to).slice(-60) : undefined,
            out: shown,
          });
          return out;
        } catch (e) {
          log.push({ at, cmd, path: p.slice(-60), error: String(e).slice(0, 120) });
          throw e;
        }
      }
      return original(cmd, args, o);
    };
  }, pattern.source);
}

/** The file commands noted by logFileCalls. */
export async function fileCalls(page: Page): Promise<unknown[]> {
  return page.evaluate(() => (window as unknown as { __qaFileLog?: unknown[] }).__qaFileLog ?? []);
}

// ── the transport, the meter and the waveform ─────────────────────────────────────────────────────────────────────

export const playButton = (page: Page): Locator =>
  stage(page).getByRole("button", { name: "play" });
export const pauseButton = (page: Page): Locator =>
  stage(page).getByRole("button", { name: "pause" });
const transport = (page: Page): Locator =>
  stage(page).getByRole("slider", { name: "preview time" });

/** Click the transport at a fraction of its length, as a person does. */
export async function clickTransport(page: Page, fraction: number): Promise<void> {
  const box = await transport(page).boundingBox();
  if (!box) throw new Error("the transport is not on screen");
  await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2);
}

/** Drag along the transport from one fraction of it to another, in small steps, as a person scrubs. */
export async function scrubTransport(page: Page, from: number, to: number): Promise<void> {
  const box = await transport(page).boundingBox();
  if (!box) throw new Error("the transport is not on screen");
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * from, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++)
    await page.mouse.move(box.x + box.width * (from + ((to - from) * i) / 12), y);
  await page.mouse.up();
}

/** The playhead, in seconds, as the editor holds it (the dev build's test seam, read only). */
export async function playhead(page: Page): Promise<number> {
  return page.evaluate(() => {
    const ed = (
      window as unknown as {
        __artdaddyTest?: { editor: { getState(): { playhead?: number } } };
      }
    ).__artdaddyTest?.editor;
    if (!ed) throw new Error("the dev seam (__artdaddyTest) is not there");
    return Number(ed.getState().playhead) || 0;
  });
}

const meterBar = (page: Page): Locator =>
  stage(page).getByRole("meter", { name: "master level left" }).locator("div").first();

/** Watch the master meter for `ms` (on the page's own frames) and say how loud it got, in its percent; with `until`,
 *  stop as soon as it passes that level. `firstAt` is when it first passed `until`, in ms from the start. */
export async function watchMeter(
  page: Page,
  ms: number,
  until = Infinity,
): Promise<{ loudest: number; firstAt: number | null }> {
  return meterBar(page).evaluate(
    (el, [span, stopAt]) =>
      new Promise<{ loudest: number; firstAt: number | null }>((resolve) => {
        const t0 = performance.now();
        let loudest = 0;
        const tick = (): void => {
          const w = parseFloat(
            /width:\s*([\d.]+)%/.exec(el.getAttribute("style") ?? "")?.[1] ?? "0",
          );
          loudest = Math.max(loudest, w);
          const now = performance.now() - t0;
          if (w > stopAt) return resolve({ loudest, firstAt: now });
          if (now >= span) return resolve({ loudest, firstAt: null });
          requestAnimationFrame(tick);
        };
        tick();
      }),
    [ms, until] as const,
  );
}

/** The meter's loudest level in each of `spans` of the playhead (seconds), sampled on every frame while the stage
 *  plays, until it stops (its pause button goes) or `ms` pass. */
export async function meterBySpan(
  page: Page,
  spans: Array<[number, number]>,
  ms: number,
): Promise<number[]> {
  return meterBar(page).evaluate(
    (el, [ranges, limit]) =>
      new Promise<number[]>((resolve) => {
        const out = ranges.map(() => 0);
        const t0 = performance.now();
        const ed = (
          window as unknown as {
            __artdaddyTest: { editor: { getState(): { playhead?: number } } };
          }
        ).__artdaddyTest.editor;
        let root: Element | null = el;
        while (root && !root.querySelector('[aria-label="preview time"]'))
          root = root.parentElement;
        const tick = (): void => {
          const p = Number(ed.getState().playhead) || 0;
          const w = parseFloat(
            /width:\s*([\d.]+)%/.exec(el.getAttribute("style") ?? "")?.[1] ?? "0",
          );
          ranges.forEach(([a, b], i) => {
            if (p >= a && p < b) out[i] = Math.max(out[i], w);
          });
          const playing = !!(root ?? document).querySelector('[aria-label="pause"]');
          if (!playing || performance.now() - t0 > limit) return resolve(out);
          requestAnimationFrame(tick);
        };
        tick();
      }),
    [spans, ms] as const,
  );
}

/** The waveform the timeline draws behind clip `clipId`, as its peaks in [0, 1] (one per bucket, the top edge of the
 *  drawn path), or null while none is drawn. */
export async function waveform(page: Page, clipId: string): Promise<number[] | null> {
  return page
    .locator(`[data-track-id] [data-clip-id="${clipId}"]`)
    .first()
    .evaluate((el) => {
      for (const p of Array.from(el.querySelectorAll("svg path"))) {
        const d = p.getAttribute("d") ?? "";
        const pts = Array.from(d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)).map((m) => [
          Number(m[1]),
          Number(m[2]),
        ]);
        // The waveform's path runs along its top edge and back along its bottom one: one point per bucket each way.
        if (pts.length >= 100) return pts.slice(0, pts.length / 2).map(([, y]) => (50 - y) / 50);
      }
      return null;
    })
    .catch(() => null);
}

// ── a tap on what the preview's sound engine plays ───────────────────────────────────────────────────────────────

interface TapState {
  taps: Array<{
    ctx: AudioContext;
    node: AudioWorkletNode | null;
    blocks: Array<{ f0: number; data: Float32Array }>;
    done: boolean;
    twin: AudioWorkletNode | null;
    twinBlocks: Array<{ f0: number; data: Float32Array }>;
    twinDone: boolean;
  }>;
  playheads: Array<{ t: number[]; p: number; w: number }>;
  marks: Array<{ t: number[]; name: string }>;
  pieces: Array<Piece & { ctx: BaseAudioContext }>;
  stops: Array<{ at: number; when: number; ctx: BaseAudioContext }>;
  recording: boolean;
  errors: string[];
}

/** One piece of sound the engine started (an AudioBufferSourceNode's start), on its context's clock: when it was
 *  asked (`at`), when it was to sound (`when`), from where in its buffer, for how long, and the buffer's first
 *  samples, which say which piece of the sound file it holds. */
export interface Piece {
  at: number;
  when: number;
  offset: number;
  duration: number | null;
  loop: boolean;
  length: number;
  rate: number;
  head: number[];
}

/** Record, from inside the page, what the preview's sound engine sends to the speakers: an AudioWorklet hung off every
 *  gain node the app connects to an AudioContext's output (the engine's master), so it hears exactly what is scheduled,
 *  at the context time it plays, sample for sample. While recording, the editor's playhead is noted on every frame
 *  against the same clock. Must be called before the app's page loads.
 *
 *  With ARTDADDY_QA_CONTEXT_RATE set (44100, say), the page's sound runs at that rate, as on a PC or a Mac whose output
 *  runs at it: the lab PC's runs at 48 kHz, CI's Windows and Linux runners at 44.1 kHz. */
export async function installSoundTap(page: Page): Promise<void> {
  const rate = Number(process.env.ARTDADDY_QA_CONTEXT_RATE) || 0;
  if (rate > 0)
    await page.addInitScript((r: number) => {
      const Base = window.AudioContext;
      window.AudioContext = class extends Base {
        constructor(options?: AudioContextOptions) {
          super({ sampleRate: r, ...options });
        }
      };
    }, rate);
  await page.addInitScript(() => {
    const PROCESSOR = `
      class QaTap extends AudioWorkletProcessor {
        constructor() {
          super();
          this.on = false; this.buf = new Float32Array(16384); this.n = 0; this.f0 = 0;
          this.port.onmessage = (e) => {
            if (e.data === "on") { this.on = true; this.n = 0; }
            else if (e.data === "off") { this.flush(); this.on = false; this.port.postMessage({ done: true }); }
          };
        }
        flush() {
          if (this.n) this.port.postMessage({ f0: this.f0, data: this.buf.slice(0, this.n) });
          this.n = 0;
        }
        process(inputs) {
          if (!this.on) return true;
          const ch = inputs[0] && inputs[0][0];
          const len = ch ? ch.length : 128;
          if (this.n > 0 && this.f0 + this.n !== currentFrame) this.flush();
          if (this.n === 0) this.f0 = currentFrame;
          if (ch) this.buf.set(ch, this.n); else this.buf.fill(0, this.n, this.n + len);
          this.n += len;
          if (this.n + 128 > this.buf.length) this.flush();
          return true;
        }
      }
      registerProcessor("qa-tap", QaTap);`;
    const url = URL.createObjectURL(new Blob([PROCESSOR], { type: "text/javascript" }));
    const state = {
      taps: [] as Array<{
        ctx: AudioContext;
        node: AudioWorkletNode | null;
        blocks: Array<{ f0: number; data: Float32Array }>;
        done: boolean;
      }>,
      playheads: [] as Array<{ t: number[]; p: number; w: number }>,
      marks: [] as Array<{ t: number[]; name: string }>,
      pieces: [] as Array<Record<string, unknown> & { ctx: BaseAudioContext }>,
      stops: [] as Array<{ at: number; when: number; ctx: BaseAudioContext }>,
      recording: false,
      errors: [] as string[],
    };
    (window as unknown as { __qaTap: typeof state }).__qaTap = state;
    // Every piece of sound the engine starts or stops, while recording: its own account of what it scheduled.
    const start = AudioBufferSourceNode.prototype.start as (...a: unknown[]) => void;
    AudioBufferSourceNode.prototype.start = function (
      this: AudioBufferSourceNode,
      ...a: unknown[]
    ) {
      if (state.recording) {
        const b = this.buffer;
        state.pieces.push({
          ctx: this.context,
          at: this.context.currentTime,
          when: Number(a[0] ?? 0),
          offset: Number(a[1] ?? 0),
          duration: a[2] === undefined ? null : Number(a[2]),
          loop: this.loop,
          length: b?.length ?? 0,
          rate: b?.sampleRate ?? 0,
          head: b ? Array.from(b.getChannelData(0).subarray(0, 4)) : [],
        });
      }
      return start.apply(this, a);
    } as typeof AudioBufferSourceNode.prototype.start;
    const stop = AudioScheduledSourceNode.prototype.stop as (...a: unknown[]) => void;
    AudioScheduledSourceNode.prototype.stop = function (
      this: AudioScheduledSourceNode,
      ...a: unknown[]
    ) {
      if (state.recording && this instanceof AudioBufferSourceNode)
        state.stops.push({
          ctx: this.context,
          at: this.context.currentTime,
          when: Number(a[0] ?? 0),
        });
      return stop.apply(this, a);
    } as typeof AudioScheduledSourceNode.prototype.stop;
    const connect = AudioNode.prototype.connect as unknown as (
      this: AudioNode,
      ...a: unknown[]
    ) => unknown;
    (AudioNode.prototype as unknown as { connect: unknown }).connect = function (
      this: AudioNode,
      ...a: unknown[]
    ) {
      const out = connect.apply(this, a);
      try {
        const dest = a[0];
        if (
          dest instanceof AudioDestinationNode &&
          this instanceof GainNode &&
          this.context instanceof AudioContext &&
          !state.taps.some((t) => t.ctx === this.context)
        ) {
          const tap = {
            ctx: this.context,
            node: null as AudioWorkletNode | null,
            blocks: [] as Array<{ f0: number; data: Float32Array }>,
            done: false,
            // A second, identical tap on the same output: what both record is what was played, not a tap's slip.
            twin: null as AudioWorkletNode | null,
            twinBlocks: [] as Array<{ f0: number; data: Float32Array }>,
            twinDone: false,
          };
          state.taps.push(tap);
          const source = this as AudioNode;
          void tap.ctx.audioWorklet
            .addModule(url)
            .then(() => {
              const make = (
                keep: (b: { f0: number; data: Float32Array }) => void,
                done: () => void,
              ): AudioWorkletNode => {
                const node = new AudioWorkletNode(tap.ctx, "qa-tap", {
                  numberOfInputs: 1,
                  numberOfOutputs: 1,
                  channelCount: 1,
                  channelCountMode: "explicit",
                  channelInterpretation: "speakers",
                });
                node.port.onmessage = (e: MessageEvent) => {
                  if (e.data?.data) keep({ f0: e.data.f0, data: e.data.data });
                  if (e.data?.done) done();
                };
                connect.call(source, node);
                const mute = tap.ctx.createGain();
                mute.gain.value = 0;
                connect.call(node, mute);
                connect.call(mute, tap.ctx.destination);
                return node;
              };
              // Kept through the tap's own arrays at the time, which tapStart replaces.
              const node = make(
                (b) => tap.blocks.push(b),
                () => (tap.done = true),
              );
              tap.twin = make(
                (b) => tap.twinBlocks.push(b),
                () => (tap.twinDone = true),
              );
              tap.node = node;
              if (state.recording) tap.twin.port.postMessage("on");
              if (state.recording) node.port.postMessage("on");
            })
            .catch((e: unknown) => state.errors.push(String(e)));
        }
      } catch (e) {
        state.errors.push(String(e));
      }
      return out;
    };
  });
}

/** Start recording what the engine plays. */
export async function tapStart(page: Page): Promise<void> {
  await page.evaluate(() => {
    const s = (window as unknown as { __qaTap: TapState }).__qaTap;
    const ed = (
      window as unknown as {
        __artdaddyTest: { editor: { getState(): { playhead?: number } } };
      }
    ).__artdaddyTest.editor;
    s.playheads = [];
    s.marks = [];
    s.pieces = [];
    s.stops = [];
    s.recording = true;
    for (const t of s.taps) {
      t.blocks = [];
      t.done = false;
      t.twinBlocks = [];
      t.twinDone = false;
      t.node?.port.postMessage("on");
      t.twin?.port.postMessage("on");
    }
    const note = (): void => {
      if (!s.recording) return;
      s.playheads.push({
        t: s.taps.map((t) => t.ctx.currentTime),
        p: Number(ed.getState().playhead) || 0,
        w: Date.now(),
      });
      requestAnimationFrame(note);
    };
    note();
  });
}

/** Note the moment of something the test does (a click) on the recording's clock, under `name`. */
export async function tapMark(page: Page, name: string): Promise<void> {
  await page.evaluate((n) => {
    const s = (window as unknown as { __qaTap: TapState }).__qaTap;
    s.marks.push({ t: s.taps.map((t) => t.ctx.currentTime), name: n });
  }, name);
}

export interface Recording {
  /** Samples per second of the recording (its context's rate). */
  rate: number;
  /** Context time of the first sample. */
  t0: number;
  /** One channel (the engine's output folded to mono); NaN where nothing was recorded. */
  samples: Float32Array;
  /** The same output as a second tap recorded it, sample for sample on the same frames. */
  twin: Float32Array;
  /** The editor's playhead against the same context clock: [context time, playhead seconds]. */
  playheads: Array<[number, number]>;
  /** The moments noted with tapMark, by name, on the same clock. */
  marks: Record<string, number>;
  /** The pieces the engine started and the stops it made, on the same clock (Piece). */
  pieces: Piece[];
  stops: Array<{ at: number; when: number }>;
  /** The wall clock (ms) against the context clock: [context time, Date.now()]. */
  wall: Array<[number, number]>;
  /** Tap errors, if the worklet could not be set up. */
  errors: string[];
}

/** Stop recording and hand back what was played: the recording of the context that played the most. */
export async function tapStop(page: Page): Promise<Recording> {
  const raw = await page.evaluate(async () => {
    const s = (window as unknown as { __qaTap: TapState }).__qaTap;
    s.recording = false;
    for (const t of s.taps) {
      t.node?.port.postMessage("off");
      t.twin?.port.postMessage("off");
    }
    const t0 = performance.now();
    while (
      s.taps.some((t) => (t.node && !t.done) || (t.twin && !t.twinDone)) &&
      performance.now() - t0 < 3000
    )
      await new Promise((r) => setTimeout(r, 20));
    const energy = (t: TapState["taps"][number]): number =>
      t.blocks.reduce((sum, b) => sum + b.data.reduce((e, v) => e + v * v, 0), 0);
    let best = -1;
    s.taps.forEach((t, i) => {
      if (best < 0 || energy(t) > energy(s.taps[best])) best = i;
    });
    if (best < 0) return { errors: [...s.errors, "no context was tapped"] };
    const tap = s.taps[best];
    const blocks = tap.blocks;
    if (!blocks.length) return { errors: [...s.errors, "nothing was recorded"] };
    const first = blocks[0].f0;
    const last = blocks[blocks.length - 1];
    const b64 = (from: Array<{ f0: number; data: Float32Array }>): string => {
      const all = new Float32Array(last.f0 + last.data.length - first).fill(NaN);
      for (const b of from)
        if (b.f0 >= first && b.f0 + b.data.length <= first + all.length)
          all.set(b.data, b.f0 - first);
      const bytes = new Uint8Array(all.buffer);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(bin);
    };
    return {
      errors: s.errors,
      rate: tap.ctx.sampleRate,
      t0: first / tap.ctx.sampleRate,
      b64: b64(blocks),
      twin: b64(tap.twinBlocks),
      playheads: s.playheads.map((p) => [p.t[best], p.p] as [number, number]),
      wall: s.playheads.map((p) => [p.t[best], p.w] as [number, number]),
      marks: Object.fromEntries(s.marks.map((m) => [m.name, m.t[best]])),
      pieces: s.pieces
        .filter((p) => p.ctx === tap.ctx)
        .map(({ ctx: _ctx, ...p }) => p as unknown as Piece),
      stops: s.stops.filter((p) => p.ctx === tap.ctx).map(({ at, when }) => ({ at, when })),
    };
  });
  if (!("b64" in raw) || !raw.b64)
    return {
      rate: 0,
      t0: 0,
      samples: new Float32Array(0),
      twin: new Float32Array(0),
      playheads: [],
      marks: {},
      pieces: [],
      stops: [],
      wall: [],
      errors: raw.errors,
    };
  const floats = (b64: string): Float32Array => {
    const buf = Buffer.from(b64, "base64");
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  };
  return {
    rate: raw.rate!,
    t0: raw.t0!,
    samples: floats(raw.b64),
    twin: floats(raw.twin!),
    playheads: raw.playheads!,
    marks: raw.marks!,
    pieces: raw.pieces!,
    stops: raw.stops!,
    wall: raw.wall!,
    errors: raw.errors,
  };
}

/** Where, between context times [from, to], what was played jumps off its own smooth line: a sample further than
 *  `limit` from the middle of its two neighbours (a smooth tone of these levels stays within a few thousandths), as a
 *  sample dropped or doubled makes it. Needs no line-up with the file, so it judges playback from any point. Each
 *  click once (those within a millisecond are one), with how far off it was and the samples around it. */
export function clicksIn(
  rec: Recording,
  from: number,
  to: number,
  limit = 0.05,
): Array<{ t: number; by: number; around: number[] }> {
  const a = Math.max(1, Math.round((from - rec.t0) * rec.rate));
  const b = Math.min(rec.samples.length - 1, Math.round((to - rec.t0) * rec.rate));
  const out: Array<{ t: number; by: number; around: number[] }> = [];
  const x = rec.samples;
  for (let i = a; i < b; i++) {
    if (Number.isNaN(x[i - 1]) || Number.isNaN(x[i]) || Number.isNaN(x[i + 1])) continue;
    const by = Math.abs(x[i] - (x[i - 1] + x[i + 1]) / 2);
    if (by <= limit) continue;
    const t = rec.t0 + i / rec.rate;
    const last = out[out.length - 1];
    if (last && t - last.t < 0.001) {
      last.by = Math.max(last.by, Math.round(by * 1e4) / 1e4);
      continue;
    }
    out.push({
      t: Math.round(t * 1e5) / 1e5,
      by: Math.round(by * 1e4) / 1e4,
      around: Array.from(x.subarray(i - 3, i + 4), (v) => Math.round(v * 1e4) / 1e4),
    });
  }
  return out;
}

/** Each stretch, between context times [from, to], where what was played is not the source's samples (lined up by
 *  `lag` and `gain`): when, how many samples, how far off, whether it was silence, the shift of the source that
 *  explains it (samples played early or late, within ±1024), whether the twin tap heard the same, and the first
 *  samples played and expected. `index` is where the stretch begins in the recording, sample-exact (`at` is rounded). */
export function glitchesIn(
  rec: Recording,
  source: Float32Array,
  lag: number,
  gain: number,
  from: number,
  to: number,
): Array<{
  at: number;
  index: number;
  samples: number;
  by: number;
  silent: boolean;
  shiftedBy: number | null;
  twinAgrees: boolean;
  played: number[];
  expected: number[];
}> {
  const a = Math.max(0, Math.round((from - rec.t0) * rec.rate));
  const b = Math.min(rec.samples.length, Math.round((to - rec.t0) * rec.rate));
  const off = (i: number, d = 0): number =>
    Math.abs(rec.samples[i] - gain * (source[i + lag + d] ?? NaN));
  const runs: Array<[number, number]> = [];
  for (let i = a, s = -1, last = -1; i <= b; i++) {
    const bad = i < b && !Number.isNaN(rec.samples[i]) && off(i) > 0.01;
    if (bad) {
      if (s >= 0 && i - last > 128) {
        runs.push([s, last]);
        s = -1;
      }
      if (s < 0) s = i;
      last = i;
    }
    if (i === b && s >= 0) runs.push([s, last]);
  }
  const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;
  return runs.slice(0, 6).map(([s, e]) => {
    let by = 0;
    let silent = true;
    let twinAgrees = true;
    for (let i = s; i <= e; i++) {
      by = Math.max(by, off(i));
      if (Math.abs(rec.samples[i]) > 1e-6) silent = false;
      if (rec.twin[i] !== rec.samples[i] && !Number.isNaN(rec.twin[i])) twinAgrees = false;
    }
    let shiftedBy: number | null = null;
    for (let m = 1; m <= 1024 && shiftedBy === null; m++)
      for (const d of [m, -m]) {
        let worst = 0;
        for (let i = s; i <= e && worst <= 0.01; i++) worst = Math.max(worst, off(i, d));
        if (worst <= 0.01) {
          shiftedBy = d;
          break;
        }
      }
    const span = Array.from({ length: Math.min(12, e - s + 3) }, (_, i) => s - 2 + i);
    return {
      at: Math.round((rec.t0 + s / rec.rate) * 1e4) / 1e4,
      index: s,
      samples: e - s + 1,
      by: r4(by),
      silent,
      shiftedBy,
      twinAgrees,
      played: span.map((i) => r4(rec.samples[i])),
      expected: span.map((i) => r4(gain * (source[i + lag] ?? NaN))),
    };
  });
}

/** Where the playhead stood still for at least `min` seconds while it was playing (the stage holding for a picture,
 *  which pauses the sound and starts it again): [from, to] in context time. */
export function holdsIn(rec: Recording, min = 0.05): Array<[number, number]> {
  const p = rec.playheads;
  const moving = p.findIndex((x, i) => i > 0 && x[1] > p[i - 1][1]);
  let last = -1;
  for (let i = p.length - 1; i > 0; i--)
    if (p[i][1] > p[i - 1][1]) {
      last = i;
      break;
    }
  const out: Array<[number, number]> = [];
  if (moving < 0) return out;
  let since = moving;
  for (let i = moving + 1; i <= last; i++) {
    if (p[i][1] !== p[since][1]) {
      if (p[i - 1][0] - p[since][0] >= min) out.push([p[since][0], p[i - 1][0]]);
      since = i;
    }
  }
  return out;
}

/** A context time as the wall clock (ms) read it, from the pairs noted while recording. */
export function wallAt(rec: Recording, t: number): number | null {
  const w = rec.wall;
  for (let i = 1; i < w.length; i++)
    if (w[i - 1][0] <= t && t <= w[i][0]) {
      const [t0, a] = w[i - 1];
      const [t1, b] = w[i];
      return t1 > t0 ? a + ((b - a) * (t - t0)) / (t1 - t0) : a;
    }
  return null;
}

/** A wall-clock moment (ms) on the context clock. */
export function contextAt(rec: Recording, ms: number): number | null {
  const w = rec.wall;
  for (let i = 1; i < w.length; i++)
    if (w[i - 1][1] <= ms && ms <= w[i][1]) {
      const [t0, a] = w[i - 1];
      const [t1, b] = w[i];
      return b > a ? t0 + ((t1 - t0) * (ms - a)) / (b - a) : t0;
    }
  return null;
}

// ── reading a recording ──────────────────────────────────────────────────────────────────────────────────────────

/** The pitch of a clean tone over samples [from, to), from its rising zero crossings (placed between samples), in Hz;
 *  null when the window holds too little of one (silence, a gap, a step from one tone to the next part-way). */
export function pitchOf(x: Float32Array, from: number, to: number, rate: number): number | null {
  const ups: number[] = [];
  let peak = 0;
  for (let i = Math.max(1, from); i < to && i < x.length; i++) {
    const a = x[i - 1];
    const b = x[i];
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    peak = Math.max(peak, Math.abs(b));
    if (a < 0 && b >= 0) ups.push(i - 1 + a / (a - b));
  }
  if (peak < 0.02 || ups.length < 4) return null;
  // A clean tone crosses at even intervals: a window across a step between two tones does not.
  const period = (ups[ups.length - 1] - ups[0]) / (ups.length - 1);
  for (let i = 1; i < ups.length; i++)
    if (Math.abs(ups[i] - ups[i - 1] - period) > period * 0.08) return null;
  return rate / period;
}

/** The recording cut into windows of `win` seconds every `hop`, each with its context time (its middle), its level
 *  (RMS) and, where it holds one clean tone, its pitch. Windows with unrecorded samples are left out. */
export function windows(
  rec: Recording,
  win: number,
  hop: number,
  withPitch = true,
): Array<{ t: number; rms: number; hz: number | null }> {
  const n = Math.round(win * rec.rate);
  const h = Math.max(1, Math.round(hop * rec.rate));
  const out: Array<{ t: number; rms: number; hz: number | null }> = [];
  for (let i = 0; i + n <= rec.samples.length; i += h) {
    let e = 0;
    let missing = false;
    for (let j = i; j < i + n; j++) {
      const v = rec.samples[j];
      if (Number.isNaN(v)) {
        missing = true;
        break;
      }
      e += v * v;
    }
    if (missing) continue;
    out.push({
      t: rec.t0 + (i + n / 2) / rec.rate,
      rms: Math.sqrt(e / n),
      hz: withPitch ? pitchOf(rec.samples, i, i + n, rec.rate) : null,
    });
  }
  return out;
}

/** The steps of a stepped tone heard, in order (step k is `base + step * k` Hz, within a fifth of a step), each with
 *  the context times of its first and last window. A run shorter than 50 ms between two others is noise and is
 *  dropped, and what it split is joined again. */
export function stepsHeard(
  rec: Recording,
  tone: { base: number; step: number },
  win = 0.03,
  hop = 0.005,
): Array<{ k: number; from: number; to: number }> {
  const raw: Array<{ k: number; from: number; to: number }> = [];
  for (const w of windows(rec, win, hop)) {
    if (w.hz === null) continue;
    const k = Math.round((w.hz - tone.base) / tone.step);
    if (Math.abs(w.hz - (tone.base + tone.step * k)) > tone.step / 5) continue;
    const last = raw[raw.length - 1];
    if (last && last.k === k) last.to = w.t;
    else raw.push({ k, from: w.t, to: w.t });
  }
  const kept = raw.filter((r, i) => r.to - r.from >= 0.05 || i === 0 || i === raw.length - 1);
  const out: Array<{ k: number; from: number; to: number }> = [];
  for (const r of kept) {
    const last = out[out.length - 1];
    if (last && last.k === r.k) last.to = r.to;
    else out.push({ ...r });
  }
  return out;
}

/** The editor's playhead at context time `t`, from the noted pairs (linear between the two around it). */
export function playheadAt(rec: Recording, t: number): number | null {
  const p = rec.playheads;
  for (let i = 1; i < p.length; i++) {
    if (p[i - 1][0] <= t && t <= p[i][0]) {
      const [t0, p0] = p[i - 1];
      const [t1, p1] = p[i];
      return t1 > t0 ? p0 + ((p1 - p0) * (t - t0)) / (t1 - t0) : p0;
    }
  }
  return null;
}

/** Line what was played up with the samples it was played from: the lag (recording index i holds source sample i +
 *  lag) and the gain that best match the recording over context times [from, to], searched within `spread` seconds
 *  of `guess`. The window must hold a step between two tones: on one pure tone a lag a whole number of periods away
 *  fits as well, and one half a period away fits with the sound upside down, so only a positive gain counts and
 *  `runnerUp` (the best residual at a lag more than a millisecond away) says how unique the match is. Needs the
 *  recording at the source's own rate. */
export function lineUp(
  rec: Recording,
  source: Float32Array,
  from: number,
  to: number,
  guess: number,
  spread = 0.25,
): { lag: number; gain: number; residual: number; runnerUp: number } {
  const a = Math.max(0, Math.round((from - rec.t0) * rec.rate));
  const b = Math.min(rec.samples.length, Math.round((to - rec.t0) * rec.rate));
  const s = Math.round(spread * rec.rate);
  const fits: Array<{ lag: number; gain: number; residual: number }> = [];
  for (let lag = guess - s; lag <= guess + s; lag++) {
    if (a + lag < 0 || b + lag > source.length) continue;
    let xy = 0;
    let yy = 0;
    for (let i = a; i < b; i++) {
      xy += rec.samples[i] * source[i + lag];
      yy += source[i + lag] * source[i + lag];
    }
    if (yy <= 0 || xy <= 0) continue;
    const gain = xy / yy;
    let r = 0;
    for (let i = a; i < b; i++) {
      const d = rec.samples[i] - gain * source[i + lag];
      r += d * d;
    }
    fits.push({ lag, gain, residual: r });
  }
  const best = fits.reduce((m, f) => (f.residual < m.residual ? f : m), {
    lag: guess,
    gain: 0,
    residual: Infinity,
  });
  const far = Math.round(0.001 * rec.rate);
  const runnerUp = fits
    .filter((f) => Math.abs(f.lag - best.lag) > far)
    .reduce((m, f) => Math.min(m, f.residual), Infinity);
  return { ...best, runnerUp };
}

/** The largest difference between what was played over context times [from, to] and the source samples it should be
 *  (lined up by `lag` and `gain`), and where it is. */
export function largestMismatch(
  rec: Recording,
  source: Float32Array,
  lag: number,
  gain: number,
  from: number,
  to: number,
): { by: number; at: number; recorded: number } {
  const a = Math.max(0, Math.round((from - rec.t0) * rec.rate));
  const b = Math.min(rec.samples.length, Math.round((to - rec.t0) * rec.rate));
  let worst = { by: 0, at: from, recorded: 0 };
  let recorded = 0;
  for (let i = a; i < b; i++) {
    if (Number.isNaN(rec.samples[i]) || i + lag < 0 || i + lag >= source.length) continue;
    recorded += 1;
    const by = Math.abs(rec.samples[i] - gain * source[i + lag]);
    if (by > worst.by) worst = { by, at: rec.t0 + i / rec.rate, recorded: 0 };
  }
  return { ...worst, recorded };
}

/** Where, between context times `from` and `to`, what was played drops out: windows of `win` seconds far quieter than
 *  the run's middle level (a gap), and samples far from the one before (a click). */
export function dropouts(
  rec: Recording,
  from: number,
  to: number,
  win = 0.004,
): { median: number; gaps: number[]; jumps: Array<{ t: number; by: number }> } {
  const levels = windows(rec, win, win, false).filter((w) => w.t >= from && w.t <= to);
  const sorted = levels.map((w) => w.rms).sort((x, y) => x - y);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const gaps = levels.filter((w) => w.rms < median * 0.3).map((w) => w.t);
  const jumps: Array<{ t: number; by: number }> = [];
  const a = Math.max(1, Math.floor((from - rec.t0) * rec.rate));
  const b = Math.min(rec.samples.length, Math.ceil((to - rec.t0) * rec.rate));
  for (let i = a; i < b; i++) {
    const by = Math.abs(rec.samples[i] - rec.samples[i - 1]);
    if (by > 0.25) jumps.push({ t: rec.t0 + i / rec.rate, by });
  }
  return { median, gaps, jumps };
}

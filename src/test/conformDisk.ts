// The disk under the preview's sound conform, in memory, and an ffmpeg that writes its WAV the way
// the real one does (art-daddy/backlog#146): `-y` empties the output when it opens it, the header goes
// first with placeholder sizes, the samples follow in pieces, and the trailer writes the real sizes
// last. Two runs on one file therefore tear it exactly as two real ones do: a run that empties the
// file while another is writing leaves zeros where the other had written. Files are served to the
// preview's reads the way the desktop app serves them (Tauri's asset protocol, by byte range).
import type { CommandResult, CommandRunner } from "../tools/command";
import type { DirEntry, FsLike } from "../tools/store";
import { FFMPEG_WAV_HEAD, TAURI_RANGE_CAP } from "./wavAsset";

const RATE = 48_000;
/** Where the samples start in ffmpeg's WAV for the conform recipe (FFMPEG_WAV_HEAD's first 78 bytes
 *  are that header). */
export const DATA_OFFSET = 78;

const norm = (p: string): string => p.replace(/\\/g, "/");
const u32 = (v: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, true);
  return b;
};

/** The sample ffmpeg's stand-in writes at `frame` on channel `ch`: a ramp, so a piece of the wrong
 *  part of the file, or of nothing, cannot pass for it. */
export const wavSample = (frame: number, ch: number): number =>
  ch === 0 ? (frame % 20_000) - 10_000 : 10_000 - (frame % 15_000);

/** The WAV ffmpeg makes of `frames` frames, as it is once ffmpeg is done; with `finished` false, as
 *  it is before the trailer: the sizes are still placeholders. Its samples are the ramp's from frame
 *  `first` on: a window that starts `first` frames into a source whose sound is the ramp. */
export function wavFile(frames: number, finished = true, first = 0): Uint8Array {
  const out = new Uint8Array(DATA_OFFSET + frames * 4);
  out.set(FFMPEG_WAV_HEAD.subarray(0, DATA_OFFSET));
  out.set(u32(finished ? out.length - 8 : 0xffffffff), 4);
  out.set(u32(finished ? frames * 4 : 0xffffffff), DATA_OFFSET - 4);
  const view = new DataView(out.buffer);
  for (let f = 0; f < frames; f++)
    for (let ch = 0; ch < 2; ch++)
      view.setInt16(DATA_OFFSET + f * 4 + ch * 2, wavSample(first + f, ch), true);
  return out;
}

/** A disk in memory, as far as the conform and the preview's reads need one. A write past the end
 *  fills the gap with zeros, as a real file system does. Each write gives the file a later write
 *  time, as a real one does, and a rename keeps it. */
export class MemDisk implements FsLike {
  readonly files = new Map<string, { bytes: Uint8Array; size?: number; mtimeMs?: number }>();
  private readonly folders = new Set<string>();
  /** Every rename done, as [from, to]. */
  readonly renames: Array<[string, string]> = [];
  /** Set to make the next rename fail, as a rename the platform refuses does. */
  failNextRename = false;
  private clock = 0;

  put(path: string, bytes: Uint8Array, size?: number): void {
    this.files.set(norm(path), { bytes: bytes.slice(), size, mtimeMs: ++this.clock });
  }
  /** What the file holds now (a copy), or null when it is not there. */
  bytes(path: string): Uint8Array | null {
    return this.files.get(norm(path))?.bytes.slice() ?? null;
  }
  /** Every file in `dir`, by name. */
  list(dir: string): string[] {
    const at = `${norm(dir)}/`;
    return [...this.files.keys()].filter((k) => k.startsWith(at)).map((k) => k.slice(at.length));
  }
  /** `-y`: the output is created, or emptied when it is there. */
  truncate(path: string): void {
    this.files.set(norm(path), { bytes: new Uint8Array(0), mtimeMs: ++this.clock });
  }
  writeAt(path: string, at: number, data: Uint8Array): void {
    const cur = this.files.get(norm(path))?.bytes ?? new Uint8Array(0);
    const next = new Uint8Array(Math.max(cur.length, at + data.length));
    next.set(cur);
    next.set(data, at);
    this.files.set(norm(path), { bytes: next, mtimeMs: ++this.clock });
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(norm(path)) || this.folders.has(norm(path));
  }
  async readTextFile(path: string): Promise<string> {
    const f = this.files.get(norm(path));
    if (!f) throw new Error(`ENOENT: ${path}`);
    return new TextDecoder().decode(f.bytes);
  }
  async writeTextFile(path: string, contents: string): Promise<void> {
    this.put(path, new TextEncoder().encode(contents));
  }
  async mkdir(path: string): Promise<void> {
    this.folders.add(norm(path));
  }
  async readBytes(path: string): Promise<Uint8Array> {
    const f = this.bytes(path);
    if (!f) throw new Error(`ENOENT: ${path}`);
    return f;
  }
  async writeBytes(path: string, data: Uint8Array): Promise<void> {
    this.put(path, data);
  }
  async readHead(path: string, maxBytes: number): Promise<Uint8Array> {
    return (await this.readBytes(path)).slice(0, maxBytes);
  }
  async stat(path: string): Promise<{ isDirectory: boolean; size: number; mtimeMs?: number }> {
    const f = this.files.get(norm(path));
    if (f) return { isDirectory: false, size: f.size ?? f.bytes.length, mtimeMs: f.mtimeMs };
    if (this.folders.has(norm(path))) return { isDirectory: true, size: 0 };
    throw new Error(`ENOENT: ${path}`);
  }
  /** The files and folders right inside `path`. */
  async readDir(path: string): Promise<DirEntry[]> {
    const at = `${norm(path)}/`;
    const inside = new Map<string, boolean>();
    for (const k of [...this.files.keys(), ...this.folders]) {
      if (!k.startsWith(at) || k === at) continue;
      const rest = k.slice(at.length);
      const cut = rest.indexOf("/");
      const name = cut >= 0 ? rest.slice(0, cut) : rest;
      inside.set(name, inside.get(name) === true || cut >= 0 || this.folders.has(k));
    }
    if (inside.size === 0 && !this.folders.has(norm(path))) throw new Error(`ENOENT: ${path}`);
    return [...inside].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
  async rename(from: string, to: string): Promise<void> {
    const f = this.files.get(norm(from));
    if (!f) throw new Error(`ENOENT: ${from}`);
    if (this.failNextRename) {
      this.failNextRename = false;
      throw new Error(`EPERM: ${from} -> ${to}`);
    }
    this.files.delete(norm(from));
    this.files.set(norm(to), f);
    this.renames.push([norm(from), norm(to)]);
  }
  async remove(path: string): Promise<void> {
    if (!this.files.delete(norm(path))) throw new Error(`ENOENT: ${path}`);
  }
}

type Phase = "opened" | "half" | "samples" | "done";

/** The window of its source, in seconds, that an ffmpeg run with `args` writes, read as ffmpeg reads
 *  them: an `-ss` before `-i` seeks the input and makes that point 0, one after it drops that much
 *  more, and `-t` is the length. */
export function readWindow(args: string[]): { from: number; dur: number } {
  let from = 0;
  args.forEach((arg, i) => {
    if (arg === "-ss") from += Number(args[i + 1]);
  });
  return { from: Math.round(from * 1000) / 1000, dur: Number(args[args.indexOf("-t") + 1]) };
}

/** ffmpeg as the conform runs it, writing into `disk`: run `n` (from 1) empties its output, writes the
 *  header with placeholder sizes and half the samples, then the rest, then the real sizes, with a
 *  pause after each step in which anything else may run. `before(n)` holds a run back before it
 *  opens its output; `fails(n)` makes it stop half way and exit 1, as a run that dies does. With
 *  `silent`, the source has no sound track: ffmpeg exits as the real one does there (-22, no output)
 *  and ffprobe lists no audio stream; otherwise ffprobe lists one. Without `sourceFrames` every
 *  window's sound is the ramp from its own start; with it, the source's sound is the ramp, that many
 *  frames long, and a window holds the part of it from `-ss` on, cut at the source's end, so two
 *  windows of one source agree wherever they overlap. */
export function ffmpegLike(
  disk: MemDisk,
  opts: {
    before?: (n: number) => Promise<void>;
    fails?: (n: number) => boolean;
    silent?: boolean;
    sourceFrames?: number;
    /** Write the sound slowly, as ffmpeg on a weak PC or a slow disk does: `frames` frames in
     *  `pieces` pieces, `everyMs` apart; with `stopsAfter`, it stops writing after that many pieces
     *  and never ends. */
    pace?: { pieces: number; everyMs: number; frames: number; stopsAfter?: number };
  } = {},
): CommandRunner & {
  outputs: string[];
  probes: number;
  /** The abort signal each run was given, by run. */
  signals: Array<AbortSignal | undefined>;
  reached(n: number, phase: Phase): Promise<void>;
} {
  const outputs: string[] = [];
  const passed = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const mark = (n: number, phase: Phase) => {
    const id = `${n}:${phase}`;
    if (!passed.has(id)) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      passed.set(id, { promise, resolve });
    }
    return passed.get(id)!;
  };
  const pass = async (n: number, phase: Phase): Promise<void> => {
    await new Promise((r) => setTimeout(r, 0));
    mark(n, phase).resolve();
  };
  const runner = {
    outputs,
    probes: 0,
    signals: [] as Array<AbortSignal | undefined>,
    reached: (n: number, phase: Phase) => mark(n, phase).promise,
    async run(program: string, args: string[], signal?: AbortSignal): Promise<CommandResult> {
      if (program === "ffprobe" && args.includes("-select_streams")) {
        runner.probes += 1;
        return { code: 0, stdout: opts.silent ? "" : "1\n", stderr: "" };
      }
      if (program !== "ffmpeg") return { code: 1, stdout: "", stderr: `${program}: not here` };
      const out = args[args.length - 1];
      outputs.push(out);
      runner.signals.push(signal);
      const n = outputs.length;
      await opts.before?.(n);
      if (opts.silent)
        return { code: -22, stdout: "", stderr: "Output file does not contain any stream" };
      if (opts.pace) {
        const { pieces, everyMs, frames, stopsAfter } = opts.pace;
        const whole = wavFile(frames);
        const per = Math.ceil(frames / pieces) * 4;
        disk.truncate(out);
        disk.writeAt(out, 0, wavFile(0, false));
        for (let k = 0; k < pieces; k++) {
          await new Promise((r) => setTimeout(r, everyMs));
          if (stopsAfter !== undefined && k >= stopsAfter) await new Promise(() => undefined);
          const at = DATA_OFFSET + k * per;
          disk.writeAt(out, at, whole.slice(at, Math.min(whole.length, at + per)));
        }
        disk.writeAt(out, 4, whole.slice(4, 8));
        disk.writeAt(out, DATA_OFFSET - 4, whole.slice(DATA_OFFSET - 4, DATA_OFFSET));
        return { code: 0, stdout: "", stderr: "" };
      }
      const window = readWindow(args);
      const asked = Math.round(window.dur * RATE);
      const first = opts.sourceFrames === undefined ? 0 : Math.round(window.from * RATE);
      const frames =
        opts.sourceFrames === undefined
          ? asked
          : Math.max(0, Math.min(asked, opts.sourceFrames - first));
      const whole = wavFile(frames, true, first);
      const half = DATA_OFFSET + Math.floor((whole.length - DATA_OFFSET) / 8) * 4;
      disk.truncate(out);
      await pass(n, "opened");
      disk.writeAt(out, 0, wavFile(0, false));
      disk.writeAt(out, DATA_OFFSET, whole.slice(DATA_OFFSET, half));
      await pass(n, "half");
      if (opts.fails?.(n)) return { code: 1, stdout: "", stderr: "Conversion failed!" };
      disk.writeAt(out, half, whole.slice(half));
      await pass(n, "samples");
      disk.writeAt(out, 4, whole.slice(4, 8));
      disk.writeAt(out, DATA_OFFSET - 4, whole.slice(DATA_OFFSET - 4, DATA_OFFSET));
      await pass(n, "done");
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return runner;
}

/** A fetch that serves `disk`'s files at `mem:<path>` as the desktop app's asset protocol does: a
 *  range gets 206 and at most TAURI_RANGE_CAP bytes of the file as it is at that moment, a range past
 *  its end 416, a file that is not there 404. `onRead` sees each request first. */
export function serveDisk(
  disk: MemDisk,
  onRead?: (path: string, from: number) => void,
): (url: string, init?: RequestInit) => Promise<Response> {
  const answer = (status: number, body: Uint8Array, headers: Record<string, string> = {}) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      arrayBuffer: async () => body.slice().buffer,
    }) as unknown as Response;
  return async (url, init) => {
    const path = url.replace(/^mem:/, "");
    const asked = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
    const m = /^bytes=(\d+)-(\d*)$/.exec(asked);
    onRead?.(path, m ? Number(m[1]) : 0);
    const file = disk.bytes(path);
    if (!file) return answer(404, new Uint8Array(0));
    if (!m) return answer(200, file);
    const from = Number(m[1]);
    if (from >= file.length)
      return answer(416, new Uint8Array(0), { "content-range": `bytes */${file.length}` });
    const end = Math.min(
      m[2] ? Number(m[2]) : file.length - 1,
      file.length - 1,
      from + TAURI_RANGE_CAP - 1,
    );
    return answer(206, file.slice(from, end + 1), {
      "content-range": `bytes ${from}-${end}/${file.length}`,
    });
  };
}

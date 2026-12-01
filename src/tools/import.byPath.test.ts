// Every tool that writes media into the project and adds it to the library hands the file over BY
// PATH: hashed natively, moved into the library, never read whole into the webview
// (art-daddy/backlog#271). A whole read refuses anything over the 64 MiB ceiling, so a join of
// rendered parts, a long cut or a long download used to fail after all the work was done. The disk
// below reports every file a tool wrote at 5 GB, so a whole read meets the store's real ceiling, and
// it hashes, moves and links files the way the desktop does.
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { dropOwnedOutput, importMediaTool, prepareOwnedOutput } from "./import";
import { clipVideoTool, cropImageTool, runFfmpegTool } from "./media";
import { sweepArtifactCache } from "./mediaGc";
import { downloadVideoTool } from "./net";
import {
  INTERNAL_DIR,
  ProjectStoreAccess,
  joinPath,
  type DirEntry,
  type FsLike,
  type MediaProbe,
} from "./store";

type Rec = Record<string, unknown>;

const DIR = "C:/proj";
const FOOTAGE = "D:/footage";
const FIVE_GB = 5 * 1024 ** 3;

const PROBE = JSON.stringify({
  format: { format_name: "mov,mp4,m4a", duration: "600", size: String(FIVE_GB) },
  streams: [
    {
      codec_type: "video",
      width: 1280,
      height: 720,
      r_frame_rate: "30/1",
      avg_frame_rate: "30/1",
      codec_name: "h264",
      pix_fmt: "yuv420p",
    },
  ],
});

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

class Disk implements FsLike {
  readonly files = new Map<string, Uint8Array>();
  readonly texts = new Map<string, string>();
  /** Files reported at 5 GB. */
  readonly big = new Set<string>();
  /** The last file a tool wrote. */
  produced: { path: string; bytes: Uint8Array } | null = null;
  /** A move into a path starting with this fails, as a full or locked disk would. */
  failMovesInto: string | null = null;
  /** When set, writing the library catalog fails, after this has looked at the disk. */
  failCatalogWrite: (() => void) | null = null;
  /** Runs once, after the first native hash of a file, before it is returned. */
  afterFirstProbe: (() => Promise<void>) | null = null;

  /** `streams: false` is a platform with no native hash: the web build, which reads files whole. */
  constructor(streams = true) {
    if (!streams) Object.assign(this, { probeMedia: undefined, appendBytes: undefined });
  }

  put(path: string, contents: string, big = false): void {
    const n = joinPath(path);
    this.files.set(n, text(contents));
    if (big) this.big.add(n);
  }
  /** Every file on the disk that holds exactly these bytes. */
  copiesOf(bytes: Uint8Array): string[] {
    return [...this.files].filter(([, b]) => sha256(b) === sha256(bytes)).map(([k]) => k);
  }
  private isDir(n: string): boolean {
    return [...this.files.keys(), ...this.texts.keys()].some((k) => k.startsWith(`${n}/`));
  }
  private sizeOf(n: string): number {
    return this.big.has(n) ? FIVE_GB : this.files.get(n)!.length;
  }
  async exists(p: string): Promise<boolean> {
    const n = joinPath(p);
    return this.files.has(n) || this.texts.has(n) || this.isDir(n);
  }
  async readTextFile(p: string): Promise<string> {
    const t = this.texts.get(joinPath(p));
    if (t === undefined) throw new Error("ENOENT");
    return t;
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    const n = joinPath(p);
    if (this.failCatalogWrite && n.startsWith(`${DIR}/${INTERNAL_DIR}/library`)) {
      this.failCatalogWrite();
      throw new Error("catalog write refused");
    }
    this.texts.set(n, c);
  }
  async mkdir(): Promise<void> {}
  async readBytes(p: string): Promise<Uint8Array> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (b) return b;
    const t = this.texts.get(n);
    if (t !== undefined) return text(t);
    throw new Error("ENOENT");
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.files.set(joinPath(p), b);
  }
  async appendBytes(p: string, b: Uint8Array): Promise<void> {
    const n = joinPath(p);
    const old = this.files.get(n) ?? new Uint8Array();
    const out = new Uint8Array(old.length + b.length);
    out.set(old);
    out.set(b, old.length);
    this.files.set(n, out);
  }
  async stat(p: string): Promise<{ isDirectory: boolean; size: number }> {
    const n = joinPath(p);
    if (this.files.has(n)) return { isDirectory: false, size: this.sizeOf(n) };
    const t = this.texts.get(n);
    if (t !== undefined) return { isDirectory: false, size: t.length };
    if (this.isDir(n)) return { isDirectory: true, size: 0 };
    throw new Error("ENOENT");
  }
  async probeMedia(p: string, headBytes: number): Promise<MediaProbe> {
    const n = joinPath(p);
    const b = this.files.get(n);
    if (!b) throw new Error("ENOENT");
    const sha = sha256(b);
    const probe = {
      id12: sha.slice(0, 12),
      sha256: sha,
      size: this.sizeOf(n),
      head: b.slice(0, headBytes),
    };
    const hook = this.afterFirstProbe;
    this.afterFirstProbe = null;
    await hook?.();
    return probe;
  }
  async copyFile(src: string, dst: string): Promise<void> {
    const [s, d] = [joinPath(src), joinPath(dst)];
    const b = this.files.get(s);
    if (!b) throw new Error("ENOENT");
    this.files.set(d, b.slice());
    if (this.big.has(s)) this.big.add(d);
  }
  async rename(from: string, to: string): Promise<void> {
    const [f, t] = [joinPath(from), joinPath(to)];
    if (this.failMovesInto && t.startsWith(this.failMovesInto))
      throw new Error(`could not move ${f}: the disk refused`);
    const b = this.files.get(f);
    if (b) {
      this.files.set(t, b);
      this.files.delete(f);
      if (this.big.delete(f)) this.big.add(t);
      return;
    }
    const s = this.texts.get(f);
    if (s === undefined) throw new Error("ENOENT");
    this.texts.set(t, s);
    this.texts.delete(f);
  }
  async remove(p: string): Promise<void> {
    const n = joinPath(p);
    for (const map of [this.files, this.texts])
      for (const k of [...map.keys()]) if (k === n || k.startsWith(`${n}/`)) map.delete(k);
    for (const k of [...this.big]) if (k === n || k.startsWith(`${n}/`)) this.big.delete(k);
  }
  async readDir(p: string): Promise<DirEntry[]> {
    const prefix = `${joinPath(p)}/`;
    const entries = new Map<string, boolean>();
    for (const k of [...this.files.keys(), ...this.texts.keys()]) {
      if (!k.startsWith(prefix)) continue;
      const [name, ...rest] = k.slice(prefix.length).split("/");
      entries.set(name, entries.get(name) === true || rest.length > 0);
    }
    return [...entries].map(([name, isDirectory]) => ({ name, isDirectory }));
  }
}

interface RunOptions {
  /** Reported at 5 GB (default). */
  big?: boolean;
  /** What the command writes; by default a line naming the program and the path. */
  content?: string;
  /** Awaited before the command writes, and after it has written. */
  beforeWrite?: () => Promise<void>;
  afterWrite?: () => Promise<void>;
}

/** ffprobe describes a 10-minute 720p film; ffmpeg and yt-dlp write where they are told to (yt-dlp
 *  after `-o`, ffmpeg its last argument, nothing for `-`, which is stdout). */
function ctxOn(disk: Disk, o: RunOptions = {}): ClientToolContext {
  const runner: CommandRunner = {
    async run(program, args) {
      if (program === "ffprobe") return { code: 0, stdout: PROBE, stderr: "" };
      const at = args.indexOf("-o");
      const target = program === "yt-dlp" && at >= 0 ? args[at + 1] : args[args.length - 1];
      if (target === "-") return { code: 0, stdout: "", stderr: "" };
      const out = joinPath(target);
      await o.beforeWrite?.();
      const bytes = text(o.content ?? `${program} wrote ${out}`);
      disk.files.set(out, bytes);
      if (o.big ?? true) disk.big.add(out);
      disk.produced = { path: out, bytes };
      await o.afterWrite?.();
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { store: new ProjectStoreAccess(DIR, disk), runner };
}

/** Every whole read the store is asked for of a file over the ceiling: what must never happen. */
function watchWholeReads(store: ProjectStoreAccess, disk: Disk): string[] {
  const reads: string[] = [];
  const read = store.readBytes.bind(store);
  store.readBytes = (p: string) => {
    if (disk.big.has(joinPath(p))) reads.push(joinPath(p));
    return read(p);
  };
  return reads;
}

function catalogRows(disk: Disk): Rec[] {
  const raw = disk.texts.get(joinPath(DIR, INTERNAL_DIR, "library.json"));
  return raw ? ((JSON.parse(raw) as { clips?: Rec[] }).clips ?? []) : [];
}

const JOIN = {
  inputs: ["part1.mp4", "part2.mp4"],
  args: ["-i", "{in0}", "-i", "{in1}", "-filter_complex", "concat=n=2:v=1:a=1", "{out}"],
  output_name: "joined.mp4",
};

function withParts(disk: Disk): Disk {
  disk.put(`${DIR}/part1.mp4`, "part one");
  disk.put(`${DIR}/part2.mp4`, "part two");
  disk.put(`${DIR}/poster.png`, "poster");
  return disk;
}

/** The tools that write a file into the project and add it to the library. */
const PRODUCERS: [string, (ctx: ClientToolContext) => Promise<Rec>][] = [
  ["run_ffmpeg, joining parts", (ctx) => runFfmpegTool(JOIN, ctx)],
  [
    "clip_video",
    (ctx) =>
      clipVideoTool(
        { media_ref: "part1.mp4", start_s: 0, end_s: 540, output_name: "long-cut.mp4" },
        ctx,
      ),
  ],
  [
    "crop_image",
    (ctx) => cropImageTool({ media_ref: "poster.png", bbox: { x: 0, y: 0, w: 640, h: 360 } }, ctx),
  ],
  [
    "download_video",
    (ctx) => downloadVideoTool({ url: "https://example.com/talk", output_name: "talk.mp4" }, ctx),
  ],
];

describe("media a tool wrote enters the library by path, whatever its size", () => {
  for (const [name, run] of PRODUCERS) {
    it(`${name}: a 5 GB output is moved into the library and its media_ref returned, never read whole`, async () => {
      const disk = withParts(new Disk());
      const ctx = ctxOn(disk);
      const reads = watchWholeReads(ctx.store, disk);

      const r = await run(ctx);

      expect(r.ok, JSON.stringify(r)).toBe(true);
      const { path: out, bytes } = disk.produced!;
      const id = `media_${sha256(bytes).slice(0, 12)}`;
      expect(r.media_ref).toBe(id);
      const row = catalogRows(disk).find((c) => c.id === id);
      expect(row?.external).toBeUndefined();
      expect(String(row?.path)).toMatch(new RegExp(`^library/${id}\\.`));
      expect(row?.size_bytes).toBe(FIVE_GB);
      // The library holds the very bytes the tool wrote, and once their row is in, the tool's own
      // folder is gone: a film of several GB is not left on the disk twice.
      expect(disk.files.get(joinPath(DIR, String(row?.path)))).toEqual(bytes);
      expect(disk.files.has(out)).toBe(false);
      expect(cacheFiles(disk)).toEqual([]);
      expect(reads).toEqual([]);
    });
  }

  it("import_media of a folder links each file over the ceiling in place, never read whole", async () => {
    const disk = new Disk();
    disk.put(`${FOOTAGE}/a.mp4`, "first film", true);
    disk.put(`${FOOTAGE}/b.mov`, "second film", true);
    const ctx = ctxOn(disk);
    const reads = watchWholeReads(ctx.store, disk);

    const r = await importMediaTool({ source: { path: FOOTAGE } }, ctx);

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.failed).toBeUndefined();
    const expected = [
      [`media_${sha256(text("first film")).slice(0, 12)}`, `${FOOTAGE}/a.mp4`],
      [`media_${sha256(text("second film")).slice(0, 12)}`, `${FOOTAGE}/b.mov`],
    ];
    expect((r.imported as Rec[]).map((e) => e.media_ref)).toEqual(expected.map(([id]) => id));
    for (const [id, file] of expected) {
      const row = catalogRows(disk).find((c) => c.id === id);
      expect(row).toMatchObject({ external: true, path: file, size_bytes: FIVE_GB });
      expect(disk.files.has(file)).toBe(true); // linked: the person's file stays where it is
    }
    expect([...disk.files.keys()].some((k) => k.startsWith(`${DIR}/library/`))).toBe(false);
    expect(reads).toEqual([]);
  });

  it("a small output gives the same reply, row and library bytes on a platform that reads it whole", async () => {
    const outcome = async (streams: boolean) => {
      const disk = withParts(new Disk(streams));
      const r = await runFfmpegTool(JOIN, ctxOn(disk, { big: false, content: "small render" }));
      const row: Rec = { ...catalogRows(disk).find((c) => c.id === r.media_ref) };
      delete row.added_at;
      return { r, row, bytes: disk.files.get(joinPath(DIR, String(row.path))) };
    };
    const byPath = await outcome(true);
    expect(byPath.r.ok, JSON.stringify(byPath.r)).toBe(true);
    expect(byPath.bytes).toBeDefined();
    expect(byPath).toEqual(await outcome(false));
  });

  it("when the move into the library fails, run_ffmpeg fails, adds no row and does not fall back to a whole read", async () => {
    const disk = withParts(new Disk());
    disk.failMovesInto = `${DIR}/library/`;
    const ctx = ctxOn(disk);
    const reads = watchWholeReads(ctx.store, disk);

    await expect(runFfmpegTool(JOIN, ctx)).rejects.toThrow(/could not move/);

    expect(catalogRows(disk)).toEqual([]);
    expect(reads).toEqual([]);
    expect(cacheFiles(disk)).toEqual([]); // nothing of an output that never reached the library
  });
});

/** Files left in the project's cache. */
function cacheFiles(disk: Disk): string[] {
  return [...disk.files.keys()].filter((k) => k.startsWith(`${DIR}/${INTERNAL_DIR}/cache/`));
}

// The library never loses the only copy of what a tool made, a media id is always the hash of its
// The library never holds bytes under an id that is not their hash, a tool takes over only a file it
// wrote itself, where no other call can reach it, and an output that does not reach the library leaves
// nothing in the project.
describe("a tool's output is handed to the library safely", () => {
  for (const [name, run] of PRODUCERS) {
    it(`${name}: when the catalog cannot be written, nothing of what the tool made is left`, async () => {
      const disk = withParts(new Disk());
      disk.failCatalogWrite = () => undefined;

      await expect(run(ctxOn(disk))).rejects.toThrow();

      expect(catalogRows(disk)).toEqual([]);
      expect(disk.copiesOf(disk.produced!.bytes)).toEqual([]);
      expect(cacheFiles(disk)).toEqual([]);
    });
  }

  it("two runs with the same output name at once each publish their own bytes under their own hash", async () => {
    const disk = withParts(new Disk());
    const signal = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const [bMayWrite, bWrote, bMayFinish] = [signal(), signal(), signal()];
    // A has hashed what it found; B writes its render now, before A hands its file over.
    disk.afterFirstProbe = async () => {
      bMayWrite.open();
      await bWrote.opened;
    };
    const a = runFfmpegTool(JOIN, ctxOn(disk, { content: "render A" }));
    const b = runFfmpegTool(
      JOIN,
      ctxOn(disk, {
        content: "render B",
        beforeWrite: () => bMayWrite.opened,
        afterWrite: async () => {
          bWrote.open();
          await bMayFinish.opened;
        },
      }),
    );
    const ra = await a;
    bMayFinish.open();
    const rb = await b;

    for (const [r, render] of [
      [ra, "render A"],
      [rb, "render B"],
    ] as const) {
      expect(r.ok, JSON.stringify(r)).toBe(true);
      const file = disk.files.get(`${DIR}/library/${String(r.media_ref)}.mp4`);
      expect(file, render).toEqual(text(render));
      expect(r.media_ref).toBe(`media_${sha256(file!).slice(0, 12)}`);
    }
  });

  it("run_ffmpeg never takes over a file it did not write, even one named like its output", async () => {
    const disk = withParts(new Disk());
    const kept = `${DIR}/${INTERNAL_DIR}/cache/ffmpeg/kept.mp4`;
    disk.put(kept, "a film already in the library");
    const ctx = ctxOn(disk);
    const imported = await importMediaTool({ source: { path: kept } }, ctx);
    expect(imported.ok, JSON.stringify(imported)).toBe(true);

    // The command reads `{out}` and writes nothing: it made no output, so there is nothing to keep.
    const r = await runFfmpegTool(
      { inputs: [], args: ["-i", "{out}", "-f", "null", "-"], output_name: "kept.mp4" },
      ctx,
    );

    expect(r.ok).toBe(false);
    expect(await ctx.store.resolveMediaRef(String(imported.media_ref))).toBe(kept);
    expect(disk.files.get(kept)).toEqual(text("a film already in the library"));
  });
});

// A crash ends no execution properly, so the close-time cleanup removes the run folders nothing holds,
// under the same guard as every delete that relies on "nothing names this".
describe("the close-time cleanup removes what no execution finished, and nothing else", () => {
  const leftBehind = (disk: Disk, name: string): string => {
    const folder = `${DIR}/${INTERNAL_DIR}/cache/ffmpeg/${name}`;
    disk.put(`${folder}/joined.mp4`, `a partial film in ${name}`, true);
    return folder;
  };

  it("a run folder a crash left goes; one still being written, or one a row names, stays", async () => {
    const disk = withParts(new Disk());
    const ctx = ctxOn(disk);
    const crashed = leftBehind(disk, "run-crashed");
    const running = await prepareOwnedOutput(ctx.store, "ffmpeg", "joined.mp4");
    disk.put(running.path, "a film still being written", true);
    const named = leftBehind(disk, "run-named");
    const linked = await importMediaTool({ source: { path: `${named}/joined.mp4` } }, ctx);
    expect(linked.ok, JSON.stringify(linked)).toBe(true);

    const { removed } = await sweepArtifactCache(ctx.store);

    expect(removed).toEqual(["ffmpeg/run-crashed"]);
    expect(cacheFiles(disk).filter((k) => k.startsWith(`${crashed}/`))).toEqual([]);
    expect(disk.files.has(running.path)).toBe(true);
    expect(disk.files.has(`${named}/joined.mp4`)).toBe(true);
    await dropOwnedOutput(ctx.store, running);
  });

  it("removes nothing while the catalog is damaged", async () => {
    const disk = withParts(new Disk());
    const crashed = leftBehind(disk, "run-crashed");
    disk.texts.set(`${DIR}/${INTERNAL_DIR}/library.json`, '{"version": 1, "clips": [');

    const { removed } = await sweepArtifactCache(ctxOn(disk).store);

    expect(removed).toEqual([]);
    expect(disk.files.has(`${crashed}/joined.mp4`)).toBe(true);
  });
});

// Every tool that writes media into the project and adds it to the library hands the file over BY
// PATH: copied and hashed natively, never read whole into the webview (art-daddy/backlog#271). A
// whole read refuses anything over the 64 MiB ceiling, so a join of rendered parts, a long cut or a
// long download used to fail after all the work was done. The disk below reports every file a tool
// wrote at 5 GB, so a whole read meets the store's real ceiling, and it hashes, copies, moves and
// links files the way the desktop does. The producers are called through the registry, the door
// every agent's call passes, so what is checked is the reply the agent gets.
import { createHash } from "node:crypto";

import { afterEach, describe, expect, it } from "vitest";

import { registerTestDocument, resetTestDocuments } from "../test/timelineKit";
import type { CommandRunner } from "./command";
import type { ClientToolContext } from "./context";
import { beginProjectClose } from "./coordinator";
import { importMediaTool } from "./import";
import { registerMediaTools, runFfmpegTool } from "./media";
import { sweepArtifactCache } from "./mediaGc";
import { registerNetTools } from "./net";
import { sweepProjectTemps } from "./projectTemps";
import { ClientToolRegistry } from "./registry";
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
  /** Runs each time the library catalog is written, before the write lands. */
  atCatalogWrite: (() => void) | null = null;
  /** Writing the library catalog fails: its temporary file cannot be written, as on a full drive. */
  failCatalogWrite = false;
  /** Runs before a file is copied, moved or hashed, with the file and what is done to it. */
  beforeTouch: ((path: string, op: "copy" | "move" | "hash") => void) | null = null;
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
    if (n.startsWith(`${DIR}/${INTERNAL_DIR}/library`)) {
      this.atCatalogWrite?.();
      // What Windows says when the drive is full, naming the file, as the operating system does.
      if (this.failCatalogWrite)
        throw new Error(
          `failed to write ${n}: There is not enough space on the disk. (os error 112)`,
        );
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
    this.beforeTouch?.(n, "hash");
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
    this.beforeTouch?.(s, "copy");
    const b = this.files.get(s);
    if (!b) throw new Error("ENOENT");
    this.files.set(d, b.slice());
    if (this.big.has(s)) this.big.add(d);
  }
  async rename(from: string, to: string): Promise<void> {
    const [f, t] = [joinPath(from), joinPath(to)];
    this.beforeTouch?.(f, "move");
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
  /** The call's Stop: the chat's Stop button, or an MCP client's cancel. */
  signal?: AbortSignal;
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
  return {
    store: new ProjectStoreAccess(DIR, disk),
    runner,
    ...(o.signal ? { signal: o.signal } : {}),
  };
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

/** The tools that write a file into the project and add it to the library, with a call of each. */
const PRODUCERS: [string, string, Rec][] = [
  ["run_ffmpeg, joining parts", "run_ffmpeg", JOIN],
  [
    "clip_video",
    "clip_video",
    { media_ref: "part1.mp4", start_s: 0, end_s: 540, output_name: "long-cut.mp4" },
  ],
  ["crop_image", "crop_image", { media_ref: "poster.png", bbox: { x: 0, y: 0, w: 640, h: 360 } }],
  [
    "download_video",
    "download_video",
    { url: "https://example.com/talk", output_name: "talk.mp4" },
  ],
];

/** Call a tool the way an agent does: through the registry, which turns a throw into the reply. */
async function call(ctx: ClientToolContext, tool: string, args: Rec): Promise<Rec> {
  const registry = new ClientToolRegistry();
  registerMediaTools(registry, () => ctx);
  registerNetTools(registry, () => ctx);
  return (await registry.run(tool, args)) as Rec;
}

/** Every copy of what the tool wrote that is not in the library. */
function outsideLibrary(disk: Disk): string[] {
  return disk.copiesOf(disk.produced!.bytes).filter((k) => !k.startsWith(`${DIR}/library/`));
}

/** A reply that names no file or folder on the disk. */
function expectNoPath(reply: Rec): void {
  const said = JSON.stringify(reply);
  for (const part of [DIR, "C:", INTERNAL_DIR, "cache", "run-", "library/", ".library"])
    expect(said, said).not.toContain(part);
}

describe("media a tool wrote enters the library by path, whatever its size", () => {
  for (const [name, tool, args] of PRODUCERS) {
    it(`${name}: a 5 GB output is copied into the library and its media_ref returned, never read whole; then it is on the disk once`, async () => {
      const disk = withParts(new Disk());
      const ctx = ctxOn(disk);
      const reads = watchWholeReads(ctx.store, disk);
      let outsideAtPublication: string[] = [];
      disk.atCatalogWrite = () => (outsideAtPublication = outsideLibrary(disk));

      const r = await call(ctx, tool, args);

      expect(r.ok, JSON.stringify(r)).toBe(true);
      const { path: out, bytes } = disk.produced!;
      const id = `media_${sha256(bytes).slice(0, 12)}`;
      expect(r.media_ref).toBe(id);
      const row = catalogRows(disk).find((c) => c.id === id);
      expect(row?.external).toBeUndefined();
      expect(String(row?.path)).toMatch(new RegExp(`^library/${id}\\.`));
      expect(row?.size_bytes).toBe(FIVE_GB);
      // Until its row was written, what the tool made stayed in its run folder.
      expect(outsideAtPublication).toEqual([out]);
      // The library holds the very bytes the tool wrote, and once their row is in, the tool's own
      // folder is gone: a film of several GB is not left on the disk twice.
      expect(disk.copiesOf(bytes)).toEqual([joinPath(DIR, String(row?.path))]);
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

  it("when the move into the library fails, run_ffmpeg says why with no path, adds no row, keeps what ffmpeg made and does not fall back to a whole read", async () => {
    const disk = withParts(new Disk());
    disk.failMovesInto = `${DIR}/library/`;
    const ctx = ctxOn(disk);
    const reads = watchWholeReads(ctx.store, disk);

    const r = await call(ctx, "run_ffmpeg", JOIN);

    expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(catalogRows(disk)).toEqual([]);
    expect(reads).toEqual([]);
    // What ffmpeg made survives once, in its run folder.
    expect(disk.copiesOf(disk.produced!.bytes)).toEqual([disk.produced!.path]);
    expect(String(r.error)).toMatch(
      /^run_ffmpeg: 'joined\.mp4' was made, but adding it to the library failed: the library could not be updated\./,
    );
    expectNoPath(r);
  });
});

/** Files left in the project's cache. */
function cacheFiles(disk: Disk): string[] {
  return [...disk.files.keys()].filter((k) => k.startsWith(`${DIR}/${INTERNAL_DIR}/cache/`));
}

// The library never loses the only copy of what a tool made, a media id is always the hash of its
// file's bytes, and a tool takes over only a file it wrote itself, where no other call can reach it.
describe("a tool's output is handed to the library safely", () => {
  // art-daddy/artdaddy#62, review round 2: the output was moved into the library and its run folder
  // removed before the row was written, so a failed catalog write deleted the only copy of a download.
  for (const [name, tool, args] of PRODUCERS) {
    it(`${name}: when the catalog's temporary file cannot be written, no row is added and what the tool made survives once, in its run folder; the agent hears why, with no path`, async () => {
      const disk = withParts(new Disk());
      disk.failCatalogWrite = true;
      let outsideAtPublication: string[] = [];
      disk.atCatalogWrite = () => (outsideAtPublication = outsideLibrary(disk));

      const r = await call(ctxOn(disk), tool, args);

      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(catalogRows(disk)).toEqual([]);
      const { path: out, bytes } = disk.produced!;
      // While the row was written, what the tool made was still in its run folder, and it survives there,
      // once: the library's copy, which no row names, is gone.
      expect(outsideAtPublication).toEqual([out]);
      expect(disk.copiesOf(bytes)).toEqual([out]);
      expect(String(r.error)).toMatch(
        new RegExp(
          `^${tool}: '[^']+' was made, but adding it to the library failed: the drive is full\\. ` +
            `Free some space on it, then run the tool again\\. It has no media_ref\\.$`,
        ),
      );
      expectNoPath(r);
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

const CROP = PRODUCERS.find(([, tool]) => tool === "crop_image")!;
/** The tools whose filing takes the call's Stop. crop_image and clip_video file what they made whatever the Stop,
 *  as they did before art-daddy/artdaddy#62: it reaches the library, so nothing of it is left behind. */
const STOPPABLE = PRODUCERS.filter(
  ([, tool]) => tool === "run_ffmpeg" || tool === "download_video",
);

/** Runs `then` once, the first time the filing touches what the tool wrote (to copy, move or hash it). */
function whenFiling(disk: Disk, then: () => void): void {
  let done = false;
  disk.beforeTouch = (path) => {
    if (done || path !== disk.produced?.path) return;
    done = true;
    then();
  };
}

// What the person stopped is not kept (QA of art-daddy/artdaddy#62): a Stop or a cancel, or the project closing,
// while a finished output is filed removes its run folder and any copy of it in the library that no row names.
describe("the person stops a tool while its output is filed: nothing of it is left", () => {
  afterEach(resetTestDocuments);

  for (const [name, tool, args] of STOPPABLE) {
    it(`${name}: Stop as the output is filed`, async () => {
      registerTestDocument(DIR); // the open project: its gate refuses a commit the person stopped
      const disk = withParts(new Disk());
      const stop = new AbortController();
      whenFiling(disk, () => stop.abort());

      const r = await call(ctxOn(disk, { signal: stop.signal }), tool, args);

      expect(stop.signal.aborted, "Stop arrived while the output was filed").toBe(true);
      expect(r.ok, JSON.stringify(r)).toBe(false);
      expect(catalogRows(disk)).toEqual([]);
      expect(disk.copiesOf(disk.produced!.bytes)).toEqual([]);
      expect(cacheFiles(disk)).toEqual([]);
      expectNoPath(r);
    });
  }

  it("download_video: a cancel lands as the copy fails, which nothing else refuses", async () => {
    const disk = withParts(new Disk());
    const cancel = new AbortController();
    disk.beforeTouch = (path, op) => {
      if (op !== "copy" || path !== disk.produced?.path) return;
      cancel.abort();
      throw new Error(`could not copy ${path}: The process cannot access the file. (os error 32)`);
    };
    const [, tool, args] = PRODUCERS.find(([, t]) => t === "download_video")!;

    const r = await call(ctxOn(disk, { signal: cancel.signal }), tool, args);

    expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(catalogRows(disk)).toEqual([]);
    expect(disk.copiesOf(disk.produced!.bytes)).toEqual([]);
    expectNoPath(r);
  });

  it("crop_image: the project closes as the crop is filed", async () => {
    const disk = withParts(new Disk());
    let closed: Promise<void> | null = null;
    whenFiling(disk, () => (closed = beginProjectClose(DIR)));

    const r = await call(ctxOn(disk), CROP[1], CROP[2]);
    await closed;

    expect(closed, "the project closed while the crop was filed").not.toBeNull();
    expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(catalogRows(disk)).toEqual([]);
    expect(disk.copiesOf(disk.produced!.bytes)).toEqual([]);
    expect(cacheFiles(disk)).toEqual([]);
    expectNoPath(r);
  });
});

// A damaged catalog cannot say what it names, so filing deletes nothing it might name (art-daddy/backlog#26, #63). Here
// it is kept aside, as opening the project keeps it: one damaged in place refuses the filing before a copy is made in the
// library, and is not set aside by it (review r3 of the 0.32.2 resolution, F1).
describe("while the catalog is damaged, filing deletes no copy the catalog might name", () => {
  const damaged = (disk: Disk) =>
    disk.texts.set(
      joinPath(DIR, INTERNAL_DIR, "library.json.corrupt-1700000000000"),
      '{"version":1,"clips":[{"id":"media_',
    );
  const inLibrary = (disk: Disk) =>
    disk.copiesOf(disk.produced!.bytes).filter((k) => k.startsWith(`${DIR}/library/`));

  it("a failed catalog write keeps the copy in the library and the output in its run folder", async () => {
    const disk = withParts(new Disk());
    damaged(disk);
    disk.failCatalogWrite = true;

    const r = await call(ctxOn(disk), "run_ffmpeg", JOIN);

    expect(r.ok, JSON.stringify(r)).toBe(false);
    expect(catalogRows(disk)).toEqual([]);
    // The library's copy stays (the catalog kept aside may name it), and so does the output, in its run folder.
    expect(inLibrary(disk)).toHaveLength(1);
    expect(outsideLibrary(disk)).toEqual([disk.produced!.path]);
  });

  it("a close while it is filed keeps the copy in the library", async () => {
    const disk = withParts(new Disk());
    damaged(disk);
    let closed: Promise<void> | null = null;
    whenFiling(disk, () => (closed = beginProjectClose(DIR)));

    const r = await call(ctxOn(disk), "run_ffmpeg", JOIN);
    await closed;

    expect(closed, "the project closed while the output was filed").not.toBeNull();
    expect(r.ok, JSON.stringify(r)).toBe(false);
    // The library's copy stays (the damaged catalog may name it); the run folder goes with the close.
    expect(inLibrary(disk)).toHaveLength(1);
    expect(disk.copiesOf(disk.produced!.bytes)).toEqual(inLibrary(disk));
  });
});

// Only an execution removes its own run folder, on a way it ends. The close-time clean-ups never judge one: a text
// output's folder is what its output_ref reads, which a chat or an MCP client's own history may still hold, and a
// run in progress may be another machine's, whose lock this app can have replaced on open.
describe("the close-time clean-ups never remove a run folder", () => {
  it("a text output a chat may still read, and another machine's run in progress, survive the close", async () => {
    const disk = withParts(new Disk());
    const ctx = ctxOn(disk, { big: false, content: "0, 0, 0, 1, 460800, 1d0f3a9b" });
    const frames = await runFfmpegTool(
      {
        inputs: ["part1.mp4"],
        args: ["-i", "{in0}", "-f", "framemd5", "{out}"],
        output_name: "frames.txt",
      },
      ctx,
    );
    expect(frames.ok, JSON.stringify(frames)).toBe(true);
    const elsewhere = `${DIR}/${INTERNAL_DIR}/cache/ffmpeg/run-onanothermachine/joined.mp4`;
    disk.put(elsewhere, "a join another machine is still writing", true);

    // The project closes: the clean-ups the app runs then, with the clock past their "still being written" wait.
    await sweepArtifactCache(ctx.store);
    await sweepProjectTemps(ctx.store, () => Date.now() + 24 * 60 * 60 * 1000);

    expect(disk.files.get(joinPath(DIR, String(frames.output_ref)))).toEqual(
      text("0, 0, 0, 1, 460800, 1d0f3a9b"),
    );
    expect(disk.files.has(elsewhere)).toBe(true);
  });
});

// The preview's sound, read a chunk at a time (art-daddy/backlog#268).
//
// conformWindow extracts the span a clip plays into a cached WAV: 48 kHz, two channels, 16-bit, about
// 11.5 MB a minute of clip. The sound engine and the timeline's waveform used to fetch that file WHOLE,
// and Web Audio then expanded it to 32-bit floats. On desktop the asset protocol reads an unranged
// request into one buffer in the app's own process and the webview copies it, so a 2-hour clip cost
// several GB and the app died out of memory, again on every reopen of the project. Here the file is
// read by byte range, one chunk at a time: what the preview holds is bounded by the chunk and the
// cache, never by the clip's length.
import { overPreviewBudget } from "./mediaBudget";
import { RangeIgnoredError, readExactRange } from "./rangeRead";

/** Seconds of sound per chunk: 1.92 MB of a conformed WAV, kept as it is read. */
export const CHUNK_SECONDS = 10;
/** The most of a file's header read at once. */
export const HEAD_BYTES = 4096;
/** Chunks stepped over before the samples. ffmpeg writes a format chunk and a LIST of tags. */
const MAX_HEAD_CHUNKS = 64;

export interface WavFormat {
  channels: number;
  rate: number;
  /** Byte offset of the first sample. */
  dataOffset: number;
}

/** Reads bytes [from, to] of a file: fewer at its end. */
export type ReadBytes = (from: number, to: number) => Promise<Uint8Array>;

const tag = (b: Uint8Array, at: number): string =>
  String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** Where the samples of a 16-bit PCM WAV of `size` bytes start, and their layout; null for anything
 *  else. It walks the chunks one header at a time and steps over the rest, so metadata before the
 *  samples (ffmpeg copies a source's tags, a comment of any length) costs a read per chunk, never
 *  its size. Only the header's layout is trusted, never the samples' size field: it is wrong while
 *  ffmpeg is still writing and wraps past 4 GB, so the length comes from the file itself. */
export async function findSamples(read: ReadBytes, size: number): Promise<WavFormat | null> {
  const riff = await read(0, 11);
  if (riff.length < 12 || !["RIFF", "RF64"].includes(tag(riff, 0)) || tag(riff, 8) !== "WAVE")
    return null;
  let fmt: Omit<WavFormat, "dataOffset"> | null = null;
  for (let at = 12, n = 0; at + 8 <= size && n < MAX_HEAD_CHUNKS; n++) {
    // The chunk's id and size, and the fields of a format chunk.
    const head = await read(at, at + 23);
    if (head.length < 8) return null;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const id = tag(head, 0);
    const bytes = view.getUint32(4, true);
    if (id === "fmt ") {
      if (head.length < 24) return null;
      const format = view.getUint16(8, true);
      const bits = view.getUint16(22, true);
      // 1 is PCM; 0xFFFE (extensible) is how ffmpeg labels some PCM layouts.
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) return null;
      fmt = { channels: view.getUint16(10, true), rate: view.getUint32(12, true) };
      if (fmt.channels < 1 || fmt.rate < 1) return null;
    }
    if (id === "data") return fmt ? { ...fmt, dataOffset: at + 8 } : null;
    at += 8 + bytes + (bytes & 1);
  }
  return null;
}

/** Whether the WAV of `size` bytes that `read` reads is one ffmpeg finished and holds every sample its
 *  header counts (art-daddy/backlog#146, #289). ffmpeg writes placeholder sizes first and the real ones
 *  in its trailer, after the last sample, so a file it is still writing, or one a run died in, still
 *  holds the placeholders; one torn by a second run writing the same file has lost its header; and one
 *  cut short afterwards is shorter than its header says. So both sizes in it, the whole file's and the
 *  samples' (always the last chunk of ffmpeg's), must end exactly where the file does. A file longer than
 *  a RIFF header's 32 bits can say is written as RF64, with both in its first chunk, `ds64`, as 64 bits.
 *  Bytes that cannot be read, or a header that says anything else, count as not finished. */
export async function wavFinished(read: ReadBytes, size: number): Promise<boolean> {
  const at = (await findSamples(read, size))?.dataOffset;
  if (at === undefined) return false;
  const head = await read(0, 35);
  const own = await read(at - 4, at - 1);
  if (head.length < 36 || own.length < 4) return false;
  const u32 = (b: Uint8Array, i: number): number =>
    new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(i, true);
  const u64 = (i: number): number => u32(head, i) + u32(head, i + 4) * 2 ** 32;
  if (tag(head, 0) === "RIFF") return u32(head, 4) === size - 8 && u32(own, 0) === size - at;
  return tag(head, 12) === "ds64" && u64(20) === size - 8 && u64(28) === size - at;
}

/** A conformed WAV opened for reading, a chunk at a time. Opening it reads only its header. */
export class WavReader {
  private constructor(
    readonly url: string,
    readonly format: WavFormat,
    /** Whole frames (one sample per channel) in the file. */
    readonly frames: number,
  ) {}

  /** Null when the file holds no samples or is not a 16-bit PCM WAV. Rejects with
   *  RangeIgnoredError where its file server will not serve byte ranges. */
  static async open(url: string): Promise<WavReader | null> {
    const first = await readExactRange(url, 0, HEAD_BYTES - 1);
    const size = Number.isFinite(first.total) ? first.total : first.bytes.length;
    // The header is read through a window of at most HEAD_BYTES, moved only to reach a chunk
    // that lies past it.
    let window = first.bytes;
    let windowAt = 0;
    const read: ReadBytes = async (from, to) => {
      const last = Math.min(to, size - 1);
      if (from < windowAt || last >= windowAt + window.length) {
        window = (await readExactRange(url, from, Math.min(from + HEAD_BYTES, size) - 1)).bytes;
        windowAt = from;
      }
      return window.subarray(from - windowAt, last + 1 - windowAt);
    };
    const format = await findSamples(read, size);
    if (!format) return null;
    const frames = Math.floor(Math.max(0, size - format.dataOffset) / (2 * format.channels));
    return frames > 0 ? new WavReader(url, format, frames) : null;
  }

  get chunkFrames(): number {
    return CHUNK_SECONDS * this.format.rate;
  }

  get chunks(): number {
    return Math.ceil(this.frames / this.chunkFrames);
  }

  /** Seconds of sound in the file. */
  get duration(): number {
    return this.frames / this.format.rate;
  }

  /** The same file read from frame `skip` on, `frames` frames at most: the sound of a window that
   *  lies inside the one the file was extracted for (art-daddy/backlog#289). Null when the file
   *  holds none of it. */
  slice(skip: number, frames: number): WavReader | null {
    const from = Math.floor(skip);
    const n = Math.min(Math.floor(frames), this.frames - from);
    if (!(from >= 0) || !(n > 0)) return null;
    const dataOffset = this.format.dataOffset + from * 2 * this.format.channels;
    return new WavReader(this.url, { ...this.format, dataOffset }, n);
  }

  /** Chunk `k`'s samples, interleaved by channel (empty past the end), and `overlap` frames after
   *  it where the file has them. */
  async read(k: number, overlap = 0): Promise<Int16Array> {
    const frameBytes = 2 * this.format.channels;
    const from = k * this.chunkFrames;
    const to = Math.min(this.frames, from + this.chunkFrames + overlap);
    if (!(to > from)) return new Int16Array(0);
    const at = this.format.dataOffset + from * frameBytes;
    const { bytes } = await readExactRange(this.url, at, at + (to - from) * frameBytes - 1);
    // WAV samples are little-endian, as is every platform the app ships on, so a view needs no
    // swap; readExactRange hands back a buffer of its own, starting at offset 0.
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  }
}

/** How the preview may read a clip's extract: a chunk at a time; or, where its file server will
 *  not serve byte ranges, whole (the path from before chunking) only when a stat puts it within
 *  MAX_PREVIEW_MEDIA_BYTES; or not at all, so a long clip stays silent instead of being read in one
 *  piece. Null when the file holds no sound. */
export type Extract =
  | { kind: "chunks"; reader: WavReader }
  | { kind: "whole"; bytes: ArrayBuffer }
  | { kind: "refused"; size: number | null };

export async function openExtract(
  url: string,
  byteSize: () => Promise<number | null>,
): Promise<Extract | null> {
  try {
    const reader = await WavReader.open(url);
    return reader ? { kind: "chunks", reader } : null;
  } catch (e) {
    if (!(e instanceof RangeIgnoredError)) throw e;
  }
  const size = await byteSize().catch(() => null);
  // Unknown counts as too big here: the one thing known is that this server reads whole files.
  if (size === null || overPreviewBudget(size)) return { kind: "refused", size };
  return { kind: "whole", bytes: await (await fetch(url)).arrayBuffer() };
}

/** The first channel's peak level, in [0,1], in each of `buckets` equal parts of the file, read a
 *  chunk at a time (the parts `computePeaks` would cut the whole channel into). Null as soon as
 *  `alive()` turns false, so a waveform nobody shows stops reading. */
export async function scanPeaks(
  reader: WavReader,
  buckets: number,
  alive: () => boolean = () => true,
): Promise<Float32Array | null> {
  const n = Math.max(1, Math.floor(buckets));
  const out = new Float32Array(n);
  const per = reader.frames / n;
  const ch = reader.format.channels;
  let b = 0;
  let edge = Math.floor(per); // first frame of bucket b + 1
  for (let k = 0; k < reader.chunks; k++) {
    if (!alive()) return null;
    const samples = await reader.read(k);
    const base = k * reader.chunkFrames;
    const frames = Math.floor(samples.length / ch);
    for (let i = 0; i < frames; i++) {
      while (b < n - 1 && base + i >= edge) edge = Math.floor((++b + 1) * per);
      const a = Math.abs(samples[i * ch]) / 32768;
      if (a > out[b]) out[b] = a;
    }
  }
  return alive() ? out : null;
}

/** Read chunks, least recently used first, capped by count: the sound held stays the same size
 *  however long the clips on the timeline are. */
export class ChunkCache<T> {
  private readonly entries = new Map<string, T>();

  constructor(readonly cap: number) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.cap) this.entries.delete(this.entries.keys().next().value!);
  }
}

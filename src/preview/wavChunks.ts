// The preview's sound, read a chunk at a time (art-daddy/backlog#268).
//
// conformWindow extracts the span a clip plays into a cached WAV: 48 kHz, two channels, 16-bit, about
// 11.5 MB a minute of clip. The sound engine and the timeline's waveform used to fetch that file WHOLE,
// and Web Audio then expanded it to 32-bit floats. On desktop the asset protocol reads an unranged
// request into one buffer in the app's own process and the webview copies it, so a 2-hour clip cost
// several GB and the app died out of memory, again on every reopen of the project. Here the file is
// read by byte range, one chunk at a time: what the preview holds is bounded by the chunk and the
// cache, never by the clip's length.
import { readRange } from "./rangeRead";

/** Seconds of sound per chunk: 1.92 MB of a conformed WAV, 3.84 MB once decoded to floats. */
export const CHUNK_SECONDS = 10;
/** Enough of a file's start to hold its WAV header. */
export const HEAD_BYTES = 4096;

export interface WavFormat {
  channels: number;
  rate: number;
  /** Byte offset of the first sample. */
  dataOffset: number;
}

const tag = (b: Uint8Array, at: number): string =>
  String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** Where the samples of a 16-bit PCM WAV start, and their layout; null for anything else. Only the
 *  header's layout is trusted, never its size fields: they are wrong while ffmpeg is still writing
 *  and wrap past 4 GB, so the length comes from the file itself. */
export function parseWavHead(head: Uint8Array): WavFormat | null {
  if (head.length < 12 || !["RIFF", "RF64"].includes(tag(head, 0)) || tag(head, 8) !== "WAVE")
    return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let fmt: Omit<WavFormat, "dataOffset"> | null = null;
  for (let at = 12; at + 8 <= head.length;) {
    const id = tag(head, at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt " && at + 24 <= head.length) {
      const format = view.getUint16(at + 8, true);
      const bits = view.getUint16(at + 22, true);
      // 1 is PCM; 0xFFFE (extensible) is how ffmpeg labels some PCM layouts.
      if ((format !== 1 && format !== 0xfffe) || bits !== 16) return null;
      fmt = { channels: view.getUint16(at + 10, true), rate: view.getUint32(at + 12, true) };
      if (fmt.channels < 1 || fmt.rate < 1) return null;
    }
    if (id === "data") return fmt ? { ...fmt, dataOffset: at + 8 } : null;
    at += 8 + size + (size & 1);
  }
  return null;
}

/** Whether the WAV whose first bytes are `head` and whose length is `size` is one ffmpeg finished
 *  (art-daddy/backlog#146). ffmpeg writes a placeholder RIFF size first and the real one in its
 *  trailer, after the last sample, so a file it is still writing, or one a run died in, still holds
 *  the placeholder, and one torn by a second run writing the same file has lost its header. Past
 *  4 GiB the field cannot hold the length and ffmpeg leaves it as it was, so there it cannot tell. */
export function wavFinished(head: Uint8Array, size: number): boolean {
  if (!parseWavHead(head)) return false;
  if (tag(head, 0) !== "RIFF" || size - 8 > 0xffffffff) return true;
  return new DataView(head.buffer, head.byteOffset, 8).getUint32(4, true) === size - 8;
}

/** A conformed WAV opened for reading, a chunk at a time. Opening it reads only its header. */
export class WavReader {
  private constructor(
    readonly url: string,
    readonly format: WavFormat,
    /** Whole frames (one sample per channel) in the file. */
    readonly frames: number,
  ) {}

  /** Null when the file holds no samples or is not a 16-bit PCM WAV. */
  static async open(url: string): Promise<WavReader | null> {
    const { bytes, total } = await readRange(url, 0, HEAD_BYTES - 1);
    const format = parseWavHead(bytes);
    if (!format) return null;
    const size = Number.isFinite(total) ? total : bytes.length;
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

  /** Chunk `k`'s samples, interleaved by channel (empty past the end). */
  async read(k: number): Promise<Int16Array> {
    const frameBytes = 2 * this.format.channels;
    const from = k * this.chunkFrames;
    const to = Math.min(this.frames, from + this.chunkFrames);
    if (!(to > from)) return new Int16Array(0);
    const at = this.format.dataOffset + from * frameBytes;
    const { bytes } = await readRange(this.url, at, at + (to - from) * frameBytes - 1);
    // WAV samples are little-endian, as is every platform the app ships on, so a view needs no
    // swap; readRange hands back a buffer of its own, starting at offset 0.
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  }
}

/** One chunk's samples as a Web Audio buffer (null when it holds no whole frame). */
export function toAudioBuffer(
  ctx: BaseAudioContext,
  samples: Int16Array,
  format: WavFormat,
): AudioBuffer | null {
  const ch = format.channels;
  const frames = Math.floor(samples.length / ch);
  if (frames <= 0) return null;
  const buffer = ctx.createBuffer(ch, frames, format.rate);
  for (let c = 0; c < ch; c++) {
    const out = buffer.getChannelData(c);
    for (let i = 0, j = c; i < frames; i++, j += ch) out[i] = samples[j] / 32768;
  }
  return buffer;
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

/** Decoded chunks, least recently used first, capped by count: the sound held stays the same size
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

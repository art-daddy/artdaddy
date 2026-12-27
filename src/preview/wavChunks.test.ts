// The preview reads a clip's extracted sound a chunk at a time (art-daddy/backlog#268). These hold
// the reader to a file served like the desktop app serves it, with the header the bundled ffmpeg
// writes, and compare what it returns with the same file decoded in one piece.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { rf64Head, wavFile } from "../test/conformDisk";
import {
  type AssetRead,
  FFMPEG_WAV_HEAD,
  TAURI_RANGE_CAP,
  serveLikeTauri,
  virtualWav,
} from "../test/wavAsset";
import {
  CHUNK_SECONDS,
  ChunkCache,
  WavReader,
  findSamples,
  scanPeaks,
  wavFinished,
} from "./wavChunks";
import { computePeaks } from "./waveform";

const RATE = 48_000;
const CHUNK_FRAMES = CHUNK_SECONDS * RATE;
const CHUNK_BYTES = CHUNK_FRAMES * 4;

type Sample = (frame: number, channel: number) => number;

function serve(frames: number, sample: Sample): AssetRead[] {
  const reads: AssetRead[] = [];
  vi.stubGlobal("fetch", serveLikeTauri(virtualWav(frames, sample), reads));
  return reads;
}

/** A sample pattern with no structure a reader could get right by accident. */
const noise =
  (seed: number): Sample =>
  (f, ch) =>
    (((Math.imul(f * 2 + ch + 1, 2654435761) ^ seed) >>> 0) % 65536) - 32768;

/** Channel 0 of the whole file decoded in one piece: what a chunked read must agree with. */
const wholeLeft = (frames: number, sample: Sample): Float32Array =>
  Float32Array.from({ length: frames }, (_, f) => sample(f, 0) / 32768);

/** A header with `extra` inserted between `fmt ` and `data`. */
function headWith(extra: Uint8Array): Uint8Array {
  const fmtEnd = 36; // RIFF(12) + fmt (8 + 16)
  const out = new Uint8Array(fmtEnd + extra.length + 8);
  out.set(FFMPEG_WAV_HEAD.subarray(0, fmtEnd));
  out.set(extra, fmtEnd);
  out.set(FFMPEG_WAV_HEAD.subarray(70, 78), fmtEnd + extra.length);
  return out;
}

/** findSamples over bytes in memory, noting each read it asks for. */
const parse = (head: Uint8Array, reads: Array<[number, number]> = []) =>
  findSamples(async (from, to) => {
    reads.push([from, to]);
    return head.subarray(from, to + 1);
  }, head.length);

/** A chunk of `bytes` bytes of tags, padded as RIFF says. */
function tagChunk(bytes: number): Uint8Array {
  const chunk = new Uint8Array(8 + bytes + (bytes & 1));
  chunk.set([..."LIST"].map((c) => c.charCodeAt(0)));
  new DataView(chunk.buffer).setUint32(4, bytes, true);
  return chunk;
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe("findSamples", () => {
  it("reads the layout ffmpeg writes, with the samples after its LIST chunk", async () => {
    expect(await parse(FFMPEG_WAV_HEAD)).toEqual({ channels: 2, rate: 48_000, dataOffset: 78 });
  });

  it("walks past any chunk before the samples, odd-sized ones padded as RIFF says", async () => {
    const junk = Uint8Array.from([..."JUNK"].map((c) => c.charCodeAt(0)).concat([3, 0, 0, 0]));
    const head = headWith(new Uint8Array([...junk, 1, 2, 3, 0]));
    expect(await parse(head)).toEqual({ channels: 2, rate: 48_000, dataOffset: head.length });
  });

  it("steps over tags of any size before the samples, reading only each chunk's header", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), { maxLength: 6 }),
        async (sizes) => {
          const head = headWith(concat(sizes.map(tagChunk)));
          const reads: Array<[number, number]> = [];
          expect(await parse(head, reads)).toEqual({
            channels: 2,
            rate: 48_000,
            dataOffset: head.length,
          });
          expect(reads.every(([from, to]) => to - from < 24)).toBe(true);
          expect(reads.length).toBe(sizes.length + 3); // RIFF, fmt, each tag chunk, data
        },
      ),
      { numRuns: 30 },
    );
  });

  it("refuses what is not 16-bit PCM rather than playing it as noise", async () => {
    const float = FFMPEG_WAV_HEAD.slice();
    float[20] = 3; // format: IEEE float
    float[34] = 32; // bits per sample
    expect(await parse(float)).toBeNull();
    expect(await parse(FFMPEG_WAV_HEAD.subarray(0, 60))).toBeNull(); // no data chunk yet
    expect(await parse(new TextEncoder().encode("RIFF....AVI LIST"))).toBeNull();
  });

  it("tells a WAVE file from another RIFF file, and RF64 from RIFF's big-endian twin", async () => {
    const as = (at: number, text: string) => {
      const head = FFMPEG_WAV_HEAD.slice();
      for (let i = 0; i < 4; i++) head[at + i] = text.charCodeAt(i);
      return head;
    };
    expect(await parse(as(8, "AVI "))).toBeNull();
    expect(await parse(as(0, "RIFX"))).toBeNull();
    expect(await parse(as(0, "RF64"))).toEqual({ channels: 2, rate: 48_000, dataOffset: 78 });
  });

  it("accepts 16-bit PCM under either label ffmpeg writes, in any layout, and nothing else", async () => {
    const fmt = (format: number, bits: number, channels = 2, rate = 48_000) => {
      const head = FFMPEG_WAV_HEAD.slice();
      const view = new DataView(head.buffer);
      view.setUint16(20, format, true);
      view.setUint16(22, channels, true);
      view.setUint32(24, rate, true);
      view.setUint16(34, bits, true);
      return parse(head);
    };
    expect(await fmt(0xfffe, 16)).toEqual({ channels: 2, rate: 48_000, dataOffset: 78 });
    expect(await fmt(1, 16, 1, 44_100)).toEqual({ channels: 1, rate: 44_100, dataOffset: 78 });
    expect(await fmt(3, 16)).toBeNull(); // labelled float
    expect(await fmt(1, 24)).toBeNull(); // 24-bit
    expect(await fmt(1, 16, 0)).toBeNull();
    expect(await fmt(1, 16, 2, 0)).toBeNull();
  });

  it("stops at a format chunk cut short rather than reading past the bytes it was given", async () => {
    expect(await parse(FFMPEG_WAV_HEAD.subarray(0, 30))).toBeNull();
  });

  it("never throws on junk, and never asks for bytes past the file", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 300 }), fc.boolean(), async (bytes, riff) => {
        const head = riff ? Uint8Array.from([...FFMPEG_WAV_HEAD.subarray(0, 12), ...bytes]) : bytes;
        const reads: Array<[number, number]> = [];
        const got = await parse(head, reads);
        if (got) expect(got.dataOffset).toBeLessThanOrEqual(head.length);
        expect(reads.every(([from]) => from === 0 || from + 8 <= head.length)).toBe(true);
      }),
    );
  });
});

// art-daddy/backlog#146, #289: a sound file is reused only when ffmpeg finished it and nothing was cut off it
// since. ffmpeg writes the sizes last, so a file cut short, one still holding the placeholders, or one
// whose start a second run emptied (CI run 46235291514: the whole length, zeros but for the two sizes) is
// not finished.
describe("wavFinished", () => {
  /** Of a file whose bytes are `file`, or that starts with them and is `size` bytes long. */
  const finished = (file: Uint8Array, size = file.length) =>
    wavFinished(async (from, to) => file.subarray(from, to + 1), size);

  it("a file ffmpeg finished is finished, however many frames it holds", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 30_000 }), async (frames) => {
        expect(await finished(wavFile(frames))).toBe(true);
      }),
    );
  });

  it("one cut short, still holding ffmpeg's placeholders, or with its start emptied is not", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30_000 }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        async (frames, at) => {
          const file = wavFile(frames);
          const cut = Math.floor(at * file.length);
          expect(await finished(file.subarray(0, cut))).toBe(false);
          expect(await finished(wavFile(frames, false))).toBe(false);
          const emptied = file.slice();
          emptied.fill(0, 0, Math.max(1, cut));
          emptied.set(file.subarray(4, 8), 4);
          emptied.set(file.subarray(74, 78), 74);
          expect(await finished(emptied)).toBe(false);
        },
      ),
    );
  });

  it("past 4 GiB, more than RIFF's 32 bits can say, only one whose 64-bit sizes are its own is", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2 ** 32 + 8, max: 2 ** 40 }),
        fc.integer({ min: 1, max: 2 ** 40 }),
        async (size, lost) => {
          expect(await finished(rf64Head(size), size)).toBe(true);
          expect(await finished(rf64Head(size + lost), size)).toBe(false);
          expect(await finished(wavFile(0, false), size)).toBe(false);
          const wrapped = wavFile(0);
          new DataView(wrapped.buffer).setUint32(4, size - 8, true);
          new DataView(wrapped.buffer).setUint32(74, size - 78, true);
          expect(await finished(wrapped, size)).toBe(false);
        },
      ),
    );
  });

  it("another kind of file, sizes that are not where they should be, or bytes that cannot be read: none is", async () => {
    const as = (file: Uint8Array, at: number, text: string) => {
      for (let i = 0; i < 4; i++) file[at + i] = text.charCodeAt(i);
      return file;
    };
    expect(await finished(as(wavFile(100), 8, "AVI "))).toBe(false);
    expect(await finished(as(wavFile(100), 0, "RF64"))).toBe(false);
    expect(await finished(as(rf64Head(2 ** 33), 12, "JUNK"), 2 ** 33)).toBe(false);
    expect(await wavFinished(async () => new Uint8Array(0), wavFile(100).length)).toBe(false);
  });
});

describe("WavReader", () => {
  it("reads every sample exactly once, in pieces no bigger than a chunk", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 2 * CHUNK_FRAMES + 7_919 }),
        fc.integer({ min: 0, max: 2 ** 31 - 1 }),
        fc.integer({ min: 1, max: 500 }),
        async (frames, seed, wanted) => {
          const buckets = Math.min(wanted, frames);
          const reads = serve(frames, noise(seed));
          const reader = await WavReader.open("asset://clip.wav");
          expect(reader?.frames).toBe(frames);
          const peaks = await scanPeaks(reader!, buckets);
          expect(peaks).toEqual(computePeaks(wholeLeft(frames, noise(seed)), buckets));
          expect(reads.every((r) => r.ranged)).toBe(true);
          expect(Math.max(...reads.map((r) => r.to - r.from + 1))).toBeLessThanOrEqual(CHUNK_BYTES);
          const data = reads.filter((r) => r.from >= 78).reduce((n, r) => n + r.got, 0);
          expect(data).toBe(frames * 4);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("takes the length from the file, not from the size the header claims", async () => {
    // The header says 1,920 bytes of samples (what ffmpeg wrote for a short file): a reader that
    // trusted it would play 10 ms of a 3-hour clip.
    serve(547_200_000, noise(7));
    const reader = await WavReader.open("asset://long.wav");
    expect(reader?.frames).toBe(547_200_000);
    expect(reader?.duration).toBe(11_400);
    expect(reader?.chunks).toBe(1_140);
  });

  it("reads the last chunk short and nothing past the end", async () => {
    const reads = serve(CHUNK_FRAMES + 10, noise(3));
    const reader = (await WavReader.open("asset://clip.wav"))!;
    expect((await reader.read(1)).length).toBe(20);
    const before = reads.length;
    expect((await reader.read(2)).length).toBe(0);
    expect(reads.length).toBe(before);
  });

  it("reads a chunk with the frames after it it is asked for, where the file has them", async () => {
    const sample = noise(11);
    serve(2 * CHUNK_FRAMES + 3, sample);
    const reader = (await WavReader.open("asset://clip.wav"))!;
    const frame = (k: number, f: number) => [
      sample(k * CHUNK_FRAMES + f, 0),
      sample(k * CHUNK_FRAMES + f, 1),
    ];
    const first = await reader.read(0, 1);
    expect(first.length).toBe((CHUNK_FRAMES + 1) * 2);
    // Its last frame is the next chunk's first, as that chunk reads it.
    expect([...first.subarray(-2)]).toEqual(frame(1, 0));
    expect([...(await reader.read(1)).subarray(0, 2)]).toEqual(frame(1, 0));
    // The last chunk has nothing after it.
    expect((await reader.read(2, 1)).length).toBe(3 * 2);
  });

  it("opens nothing for a file with no sample in it yet", async () => {
    serve(0, noise(1));
    expect(await WavReader.open("asset://empty.wav")).toBeNull();
  });

  it("opens nothing, and throws nothing, for a file that is not a WAV", async () => {
    const mp3 = new TextEncoder().encode(
      "ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0021TIT2 a song",
    );
    vi.stubGlobal("fetch", async () => ({
      ok: true,
      status: 206,
      headers: { get: () => `bytes 0-${mp3.length - 1}/${mp3.length}` },
      arrayBuffer: async () => mp3.slice().buffer,
    }));
    await expect(WavReader.open("asset://song.mp3")).resolves.toBeNull();
  });

  it("reads a chunk from its own offset, in as many ranges as the file server needs", async () => {
    const reads = serve(3 * CHUNK_FRAMES, noise(5));
    const reader = (await WavReader.open("asset://clip.wav"))!;
    await reader.read(1);
    const asked = reads.filter((r) => r.from >= 78);
    expect(asked.map((r) => r.got)).toEqual([TAURI_RANGE_CAP, CHUNK_BYTES - TAURI_RANGE_CAP]);
    expect(asked[0].from).toBe(78 + CHUNK_BYTES);
  });
});

describe("scanPeaks", () => {
  it("stops reading once nobody wants the waveform", async () => {
    const reads = serve(4 * CHUNK_FRAMES, noise(9));
    const reader = (await WavReader.open("asset://clip.wav"))!;
    let asked = 0;
    // Wanted for the first chunk only: the component unmounts while it is being read.
    expect(await scanPeaks(reader, 100, () => ++asked <= 1)).toBeNull();
    const data = reads.filter((r) => r.from >= 78).reduce((n, r) => n + r.got, 0);
    expect(data).toBe(CHUNK_BYTES);
  });
});

describe("ChunkCache", () => {
  it("never holds more than its cap, and keeps the most recently used", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 9 })), { maxLength: 60 }),
        (cap, ops) => {
          const cache = new ChunkCache<number>(cap);
          const recent: number[] = []; // most recent last
          for (const [write, key] of ops) {
            if (write) cache.set(String(key), key);
            else if (cache.get(String(key)) === undefined) continue;
            recent.splice(recent.indexOf(key) >>> 0, recent.includes(key) ? 1 : 0);
            recent.push(key);
            recent.splice(0, Math.max(0, recent.length - cap));
            expect(cache.size).toBeLessThanOrEqual(cap);
          }
          for (const key of recent) expect(cache.get(String(key))).toBe(key);
          expect(cache.size).toBe(recent.length);
        },
      ),
    );
  });
});

// A conformed WAV served the way the desktop app serves files to the preview (Tauri's asset
// protocol): a request with no Range header gets the WHOLE file, a ranged one gets 206 and at most
// 1,024,000 bytes. Its samples are made on demand, so a 3-hour file costs nothing until a test
// reads it, and every read is recorded, so a test can say how the app read it.

/** The first 78 bytes ffmpeg writes for the preview's conform recipe (`-ac 2 -ar 48000 -c:a
 *  pcm_s16le`), copied from the bundled ffmpeg's own output: RIFF, a 16-byte `fmt `, a `LIST`
 *  naming the encoder, then `data`. Its size fields are the ones ffmpeg wrote for a short file.
 *  (With the recipe's `-rf64 auto` ffmpeg also keeps 36 bytes free before the `LIST`: conformDisk.ts,
 *  rf64Head.) */
export const FFMPEG_WAV_HEAD = Uint8Array.from(
  (
    "52494646c607000057415645666d7420100000000100020080bb000000ee0200040010004c495354" +
    "1a000000494e464f495346540d0000004c61766636332e332e3130300000646174618007000000"
  )
    .match(/../g)!
    .map((h) => parseInt(h, 16)),
);
const DATA_OFFSET = 78;

/** Tauri 2's asset protocol answers one range with at most this many bytes. */
export const TAURI_RANGE_CAP = 1000 * 1024;

export interface AssetRead {
  url: string;
  ranged: boolean;
  /** The span asked for, inclusive (the whole file for an unranged read). */
  from: number;
  to: number;
  /** Bytes the answer carried. */
  got: number;
}

/** A 48 kHz stereo 16-bit WAV of `frames` frames whose samples `sample(frame, channel)` gives. With
 *  `finished`, its header holds its own sizes, as ffmpeg leaves it, not FFMPEG_WAV_HEAD's. */
export function virtualWav(
  frames: number,
  sample: (frame: number, channel: number) => number,
  finished = false,
): { size: number; bytes(from: number, to: number): Uint8Array } {
  const size = DATA_OFFSET + frames * 4;
  const head = FFMPEG_WAV_HEAD.slice();
  if (finished) {
    new DataView(head.buffer).setUint32(4, size - 8, true);
    new DataView(head.buffer).setUint32(DATA_OFFSET - 4, size - DATA_OFFSET, true);
  }
  return {
    size,
    bytes(from, to) {
      const out = new Uint8Array(to - from + 1);
      for (let p = from; p <= to && p < DATA_OFFSET; p++) out[p - from] = head[p];
      const first = Math.max(from, DATA_OFFSET);
      for (let f = Math.floor((first - DATA_OFFSET) / 4); DATA_OFFSET + f * 4 <= to; f++) {
        for (let ch = 0; ch < 2; ch++) {
          const v = sample(f, ch) & 0xffff;
          const at = DATA_OFFSET + f * 4 + ch * 2;
          if (at >= from && at <= to) out[at - from] = v & 0xff;
          if (at + 1 >= from && at + 1 <= to) out[at + 1 - from] = v >> 8;
        }
      }
      return out;
    },
  };
}

/** A real file's bytes, in the shape `serveLikeTauri` serves. */
export function realFile(data: Uint8Array): ReturnType<typeof virtualWav> {
  return { size: data.length, bytes: (from, to) => data.slice(from, to + 1) };
}

/** A server that ignores Range: every answer is 200 with the whole file's length. `seen.consumed`
 *  counts the answers whose body was read anyway (one over 64 MB then fails rather than being
 *  built) and `seen.cancelled` the ones dropped unread. */
export function ignoringRanges(file: ReturnType<typeof virtualWav>) {
  const seen = { requests: 0, consumed: 0, cancelled: 0 };
  const fetch = async (): Promise<Response> => {
    seen.requests += 1;
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => (name.toLowerCase() === "content-length" ? String(file.size) : null),
      },
      body: {
        cancel: async () => {
          seen.cancelled += 1;
        },
      },
      arrayBuffer: async () => {
        seen.consumed += 1;
        if (file.size > 64 * 2 ** 20) throw new Error(`built a ${file.size}-byte answer`);
        return file.bytes(0, file.size - 1).slice().buffer;
      },
    } as unknown as Response;
  };
  return { fetch, seen };
}

/** A fetch that serves `file` at any URL like the asset protocol does, noting each read in
 *  `reads`. An unranged read of a file over 64 MB is noted and then fails rather than being
 *  built: that read is the bug under test, and building it would take the test down with it. */
export function serveLikeTauri(
  file: ReturnType<typeof virtualWav>,
  reads: AssetRead[],
): (url: string, init?: RequestInit) => Promise<Response> {
  const answer = (status: number, body: Uint8Array, headers: Record<string, string> = {}) =>
    ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      arrayBuffer: async () => body.slice().buffer,
    }) as unknown as Response;
  return async (url, init) => {
    const asked = init?.headers as Record<string, string> | undefined;
    const m = /^bytes=(\d+)-(\d*)$/.exec(asked?.Range ?? asked?.range ?? "");
    if (!m) {
      reads.push({ url, ranged: false, from: 0, to: file.size - 1, got: file.size });
      if (file.size > 64 * 2 ** 20) throw new Error(`refused to build a ${file.size}-byte answer`);
      return answer(200, file.bytes(0, file.size - 1));
    }
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : file.size - 1;
    if (from >= file.size) {
      reads.push({ url, ranged: true, from, to, got: 0 });
      return answer(416, new Uint8Array(0), { "content-range": `bytes */${file.size}` });
    }
    const end = Math.min(to, file.size - 1, from + TAURI_RANGE_CAP - 1);
    reads.push({ url, ranged: true, from, to, got: end - from + 1 });
    return answer(206, file.bytes(from, end), {
      "content-range": `bytes ${from}-${end}/${file.size}`,
    });
  };
}

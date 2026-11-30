// art-daddy/backlog#268: ffmpeg copies a source's tags into the extract it writes for the preview, so
// the samples can start anywhere. This WAV was made by the bundled ffmpeg with the preview's own
// conform recipe, from a source carrying a 5,000-byte comment: its samples start at byte 5,088, past
// any fixed-size look at the header. The reader must walk to them, a bounded read at a time.
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { type AssetRead, realFile, serveLikeTauri } from "../test/wavAsset";
import { WavReader, scanPeaks } from "./wavChunks";
import { computePeaks } from "./waveform";

/** `ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000:duration=0.25 -metadata comment=<5,000
 *  characters> -c:a aac src.m4a`, then `ffmpeg -ss 0.000 -t 0.250 -i src.m4a -vn -ac 2 -ar 48000
 *  -c:a pcm_s16le` (src/preview/conformAudio.ts). */
const FILE = new Uint8Array(
  readFileSync(path.resolve("src/test/__fixtures__/wav/conform-long-comment.wav")),
);
const SAMPLES_AT = 5088;

describe("a conformed WAV carrying its source's tags", () => {
  it("is read past its 5,000-byte comment, and all of its sound is there", async () => {
    const reads: AssetRead[] = [];
    vi.stubGlobal("fetch", serveLikeTauri(realFile(FILE), reads));
    const reader = await WavReader.open("asset://extract.wav");
    expect(reader?.format).toEqual({ channels: 2, rate: 48_000, dataOffset: SAMPLES_AT });
    expect(reader?.frames).toBe((FILE.length - SAMPLES_AT) / 4);
    // The waveform drawn from it is the file's own sound, sample for sample.
    const view = new DataView(FILE.buffer, FILE.byteOffset, FILE.byteLength);
    const left = Float32Array.from(
      { length: reader!.frames },
      (_, f) => view.getInt16(SAMPLES_AT + f * 4, true) / 32768,
    );
    expect(await scanPeaks(reader!, 400)).toEqual(computePeaks(left, 400));
    // Its header was read in pieces of at most 4,096 bytes, stepping over the comment.
    const header = reads.filter((r) => r.from < SAMPLES_AT);
    expect(header.every((r) => r.ranged && r.to - r.from < 4096)).toBe(true);
  });
});

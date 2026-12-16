// The preview's approval of an original reads whether an MP4 keeps its sample index in movie fragments (mp4Fragments.ts)
// from its box headers alone. Held to real files (src/test/mp4Layouts.ts and the files of the H.264 and HEVC kinds
// tables), to mp4box's own reading of the same files, and to box layouts made up at random against the format's rule: a
// file is fragmented when its moov has an `mvex`, or when a `moof` comes before any moov (ISO/IEC 14496-12).
import fc from "fast-check";
import { readFileSync } from "node:fs";
import path from "node:path";
import MP4Box, { type MP4ArrayBuffer } from "mp4box";
import { describe, expect, it } from "vitest";

import { MAX_BOXES, boxHeader, fragmentedMp4, type ReadAt } from "./mp4Fragments";
import { H264_KINDS } from "../test/h264Kinds";
import { HEVC_KINDS } from "../test/hevcKinds";
import { MP4_LAYOUTS } from "../test/mp4Layouts";

/** Reads `bytes` as the project store does: short at the end, nothing past it. Every read is recorded. */
function reader(bytes: Uint8Array) {
  const reads: Array<{ offset: number; length: number }> = [];
  const read: ReadAt = async (offset, length) => {
    reads.push({ offset, length });
    return bytes.subarray(offset, offset + length);
  };
  return { read, reads };
}

const fileBytes = (file: string) => new Uint8Array(readFileSync(path.resolve(file)));

/** mp4box's own answer (its `isFragmented`, from the moov's mvex), the whole file given to it. */
function mp4boxSaysFragmented(bytes: Uint8Array): boolean {
  const file = MP4Box.createFile();
  let fragmented: boolean | null = null;
  file.onReady = (info) => {
    fragmented = info.isFragmented;
  };
  const buffer = bytes.slice().buffer as MP4ArrayBuffer;
  buffer.fileStart = 0;
  file.appendBuffer(buffer);
  file.flush();
  if (fragmented === null) throw new Error("mp4box found no moov");
  return fragmented;
}

describe("real files", () => {
  it.each(MP4_LAYOUTS.map((layout) => [layout.made, layout] as const))(
    "%s",
    async (_made, layout) => {
      const bytes = fileBytes(layout.file);
      const { read, reads } = reader(bytes);
      expect(await fragmentedMp4(read)).toBe(layout.fragmented);
      expect(mp4boxSaysFragmented(bytes), "mp4box reads the file otherwise").toBe(
        layout.fragmented,
      );
      // Box headers alone: a few reads of 16 bytes at most, never the media.
      expect(reads.every((r) => r.length <= 16)).toBe(true);
      expect(reads.length).toBeLessThan(16);
    },
  );

  it("every other file of the H.264 and HEVC kinds tables keeps its whole index in its moov", async () => {
    const listed = new Set(MP4_LAYOUTS.map((layout) => layout.file));
    const files = [...H264_KINDS, ...HEVC_KINDS]
      .map((kind) => kind.file)
      .filter((file): file is string => !!file && !listed.has(file));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const bytes = fileBytes(file);
      expect(await fragmentedMp4(reader(bytes).read), file).toBe(false);
      expect(mp4boxSaysFragmented(bytes), file).toBe(false);
    }
  });

  it("cannot tell a file cut short before its moov, bytes that are not an MP4, or a file it cannot read", async () => {
    const tail = fileBytes("src/test/__fixtures__/fragmented/h264_tail.mp4");
    expect(await fragmentedMp4(reader(tail.subarray(0, 20_000)).read)).toBeNull();
    const noise = new Uint8Array(5000).map((_, i) => (i * 31 + 7) & 0xff);
    expect(await fragmentedMp4(reader(noise).read)).toBeNull();
    expect(await fragmentedMp4(async () => null)).toBeNull();
  });
});

// ── box layouts made up from the format's rule ─────────────────────────────────────────────────────────────────────

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A box with a 32-bit size, or a 64-bit one (size field 1, then the size in the 8 bytes after the type). */
function box(type: string, payload: Uint8Array, large = false): Uint8Array {
  const header = new Uint8Array(large ? 16 : 8);
  const view = new DataView(header.buffer);
  const size = header.length + payload.length;
  view.setUint32(0, large ? 1 : size);
  header.set(ascii(type), 4);
  if (large) view.setBigUint64(8, BigInt(size));
  return concat([header, payload]);
}

const bytesOf = (n: number) => new Uint8Array(n).map((_, i) => (i * 7 + 3) & 0xff);

describe("layouts made up from the format's rule", () => {
  it("a moof before any moov is a fragmented file", async () => {
    const file = concat([
      box("ftyp", bytesOf(16)),
      box("moof", bytesOf(40)),
      box("mdat", bytesOf(64)),
    ]);
    expect(await fragmentedMp4(reader(file).read)).toBe(true);
  });

  it("steps over a box with a 64-bit size to the moov after it", async () => {
    const moov = (children: string[]) =>
      box("moov", concat(children.map((type) => box(type, bytesOf(12)))));
    const before = [box("ftyp", bytesOf(16)), box("mdat", bytesOf(300), true)];
    expect(
      await fragmentedMp4(reader(concat([...before, moov(["mvhd", "trak", "mvex"])])).read),
    ).toBe(true);
    expect(
      await fragmentedMp4(reader(concat([...before, moov(["mvhd", "trak", "udta"])])).read),
    ).toBe(false);
  });

  it("cannot tell past a box that runs to the end of the file, or one smaller than its own header", async () => {
    const toEnd = concat([box("ftyp", bytesOf(16)), ascii("\0\0\0\0mdat"), bytesOf(64)]);
    expect(await fragmentedMp4(reader(toEnd).read)).toBeNull();
    const tooSmall = concat([box("ftyp", bytesOf(16)), ascii("\0\0\0\x04free")]);
    expect(await fragmentedMp4(reader(tooSmall).read)).toBeNull();
    expect(boxHeader(ascii("\0\0\0\x01mdat"))).toBeNull(); // a 64-bit size with no room for it
  });

  it("gives up after MAX_BOXES boxes before the moov", async () => {
    const free = box("free", new Uint8Array());
    const moov = box("moov", box("mvex", bytesOf(8)));
    const late = concat([...Array.from({ length: MAX_BOXES }, () => free), moov]);
    expect(await fragmentedMp4(reader(late).read)).toBeNull();
    const inTime = concat([...Array.from({ length: MAX_BOXES - 1 }, () => free), moov]);
    expect(await fragmentedMp4(reader(inTime).read)).toBe(true);
  });

  // The rule, over any layout: the first moov or moof decides, a moof meaning fragments and a moov meaning fragments
  // exactly when it holds an mvex; with neither, nothing can be told. And only box headers are ever read.
  it("any layout: the answer is the rule's, from box headers alone", async () => {
    const child = fc.record({
      type: fc.constantFrom("mvhd", "trak", "udta", "meta", "iods", "mvex"),
      size: fc.integer({ min: 0, max: 40 }),
      large: fc.boolean(),
    });
    const top = fc.oneof(
      fc.record({
        type: fc.constantFrom("ftyp", "free", "skip", "wide", "uuid", "mdat", "moof", "sidx"),
        size: fc.integer({ min: 0, max: 200 }),
        large: fc.boolean(),
      }),
      fc.record({
        type: fc.constant("moov"),
        children: fc.array(child, { maxLength: 6 }),
        large: fc.boolean(),
      }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(top, { maxLength: 8 }), async (layout) => {
        const starts = new Set<number>();
        const parts: Uint8Array[] = [];
        let at = 0;
        for (const b of layout) {
          starts.add(at);
          let bytes: Uint8Array;
          if ("children" in b) {
            const headerSize = b.large ? 16 : 8;
            let childAt = at + headerSize;
            const kids = b.children.map((c) => {
              starts.add(childAt);
              const kid = box(c.type, bytesOf(c.size), c.large);
              childAt += kid.length;
              return kid;
            });
            bytes = box("moov", concat(kids), b.large);
          } else bytes = box(b.type, bytesOf(b.size), b.large);
          parts.push(bytes);
          at += bytes.length;
        }
        const first = layout.find((b) => b.type === "moov" || b.type === "moof");
        const expected =
          first === undefined
            ? null
            : "children" in first
              ? first.children.some((c) => c.type === "mvex")
              : true;
        const { read, reads } = reader(concat(parts));
        expect(await fragmentedMp4(read)).toBe(expected);
        for (const r of reads) {
          expect(r.length).toBeLessThanOrEqual(16);
          expect(starts.has(r.offset) || r.offset === at, `read at ${r.offset}`).toBe(true);
        }
      }),
      { numRuns: 300 },
    );
  });
});

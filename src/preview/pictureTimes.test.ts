// When each picture of a file is shown, read from a real file with one thing in its index changed, and the check a lighter
// copy has to pass before it may stand for its original. lighterCopy.smoke.e2e.ts holds both to the ffmpeg that ships.
import { readFileSync } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DESCRIPTIONS, withBox, withCleanAperture } from "../test/mp4Boxes";
import { ProjectDisk } from "../test/projectDisk";
import { type FsLike, ProjectStoreAccess } from "../tools/store";
import { type PictureTimes, pictureTimes, samePictures } from "./pictureTimes";

const fixture = (name: string): Buffer => readFileSync(path.resolve("e2e/ui/fixtures", name));
/** Sixty pictures of 512 of 15360 ticks each, 320 x 180, stored in another order than they are shown in. The first is
 *  shown at tick 1024, and there its edit list begins, as ffmpeg writes one. */
const CLIP = fixture("parity/clip_a.mp4");
const TICKS = Array.from({ length: 60 }, (_, i) => 1024 + 512 * i);
const WHOLE: PictureTimes = {
  clock: { timescale: 15360, start: 1024, end: 1024 + 512 * 60 },
  ticks: TICKS,
  w: 320,
  h: 180,
};

const VIDEO = "C:/media/video.mp4";
const read = (fs: FsLike): Promise<PictureTimes | null> =>
  pictureTimes(new ProjectStoreAccess("C:/proj", fs), VIDEO);

/** The pictures of a file of these bytes. */
function timesOf(bytes: Uint8Array): Promise<PictureTimes | null> {
  const disk = new ProjectDisk();
  disk.put(VIDEO, Uint8Array.from(bytes));
  return read(disk);
}

/** {@link CLIP} with these numbers written into its box `name`, each so many bytes after the name. */
function changed(name: string, numbers: Record<number, number>): Buffer {
  const bytes = Buffer.from(CLIP);
  const at = bytes.indexOf(name) + 4;
  for (const [offset, value] of Object.entries(numbers))
    bytes.writeInt32BE(value, at + Number(offset));
  return bytes;
}

/** {@link CLIP} with a second description of its pictures. */
function ofTwoKinds(): Buffer {
  const at = CLIP.indexOf("avc1", CLIP.indexOf("stsd")) - 4;
  const bytes = withBox(CLIP, DESCRIPTIONS, CLIP.subarray(at, at + CLIP.readUInt32BE(at)));
  bytes.writeUInt32BE(2, bytes.indexOf("stsd") + 8);
  return bytes;
}

type Edit = [thousandths: number, from: number, speed?: number];

/** {@link CLIP} with these as its edit list: how long, from which tick on (-1: nothing is shown), and how fast. */
function edited(...edits: Edit[]): Buffer {
  const bytes = Buffer.from(CLIP);
  const at = bytes.indexOf("elst") - 4;
  const was = bytes.readUInt32BE(at);
  const list = Buffer.alloc(16 + 12 * edits.length);
  list.writeUInt32BE(list.length, 0);
  list.write("elst", 4, "latin1");
  list.writeUInt32BE(edits.length, 12);
  edits.forEach(([thousandths, from, speed = 1], i) => {
    list.writeUInt32BE(thousandths, 16 + 12 * i);
    list.writeInt32BE(from, 20 + 12 * i);
    list.writeInt16BE(speed, 24 + 12 * i);
  });
  for (const around of ["moov", "trak", "edts"]) {
    const size = bytes.indexOf(around) - 4;
    bytes.writeUInt32BE(bytes.readUInt32BE(size) + list.length - was, size);
  }
  return Buffer.concat([bytes.subarray(0, at), list, bytes.subarray(at + was)]);
}

/** {@link CLIP} turned by so many degrees in its track's header. */
function turned(degrees: number): Buffer {
  const angle = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)].map((v) => Math.round(v * 65536));
  return changed("tkhd", { 40: cos, 44: sin, 52: -sin, 56: cos });
}

describe("the pictures of a file", () => {
  it.each<[string, Buffer]>([
    ["begins at its first picture", CLIP],
    ["is of no length, which means to the end", edited([0, 1024])],
    [
      "holds the picture back until half a second of sound is over",
      edited([500, -1], [2000, 1024]),
    ],
    ["is not there", changed("edts", { [-4]: 0x66726565 })], // "free"
  ])("are all of them, each at its own tick, when its edit list %s", async (_, bytes) => {
    expect(await timesOf(bytes)).toEqual(WHOLE);
  });

  it("are those of a file that says its whole picture is meant to be seen", async () => {
    expect(await timesOf(withCleanAperture(CLIP, 320, 180))).toEqual(WHOLE);
  });

  it("are as wide as they are shown: a phone's upright video lies on its side in its file", async () => {
    expect(await timesOf(turned(90))).toEqual({ ...WHOLE, w: 180, h: 320 });
  });

  // ffmpeg shows other pictures than the preview at a moment of such a file, or nobody can say which.
  it.each<[string, Buffer]>([
    ["its edit list hides the first two", edited([1933, 2048])],
    ["its edit list hides the last ones", edited([1900, 1024])],
    ["its edit list shows all of it, and then a part again", edited([2000, 1024], [1000, 1024])],
    ["its edit list plays them twice as fast", edited([1000, 1024, 2])],
    ["its edit list holds one of them", edited([2000, 1024, 0])],
    ["it is turned by 45 degrees", turned(45)],
    ["its left and right edges are not meant to be seen", withCleanAperture(CLIP, 312, 180)],
    ["its upper and lower edges are not meant to be seen", withCleanAperture(CLIP, 320, 176)],
    ["its pictures are of two kinds", ofTwoKinds()],
    ["two of them have the same moment", changed("ctts", { 20: 1024 })],
    [
      "they are written in fragments, whose index is spread over the file",
      fixture("mac-recording-preview.mp4"),
    ],
    ["it is cut off before its index", CLIP.subarray(0, 900)],
    ["it is no video", Buffer.from("a page that says the video has moved")],
  ])("are not settled when %s", async (_, bytes) => {
    expect(await timesOf(bytes)).toBeNull();
  });

  it("are not said of a file that cannot be read", async () => {
    await expect(read(new ProjectDisk())).rejects.toThrow("could not be read");
  });

  it("are found in the index at the end of a large file without the pictures being read", async () => {
    const [ftyp, moov] = [CLIP.subarray(0, 32), CLIP.subarray(32, 32 + CLIP.readUInt32BE(32))];
    const between = 3 * 1024 ** 3;
    const mdat = Buffer.alloc(16);
    mdat.writeUInt32BE(1, 0); // its size is in the eight bytes after its name
    mdat.write("mdat", 4, "latin1");
    mdat.writeBigUInt64BE(BigInt(between), 8);
    const parts: Array<[at: number, bytes: Buffer]> = [
      [0, Buffer.concat([ftyp, mdat])],
      [32 + between, moov],
    ];
    let asked = 0;
    const times = await read({
      readRange: async (_path: string, offset: number, most: number) => {
        const bytes = new Uint8Array(
          Math.max(0, Math.min(most, 32 + between + moov.length - offset)),
        );
        asked += bytes.length;
        for (const [at, part] of parts)
          for (
            let i = Math.max(0, offset - at);
            i < part.length && at + i - offset < bytes.length;
            i++
          )
            bytes[at + i - offset] = part[i];
        return bytes;
      },
    } as unknown as FsLike);
    expect(times).toEqual(WHOLE);
    expect(asked).toBeLessThan(4 * 1024 ** 2);
  });
});

describe("a copy shows what its original shows", () => {
  /** A video, and its copy as ffmpeg makes one: it counts in ticks as fine or finer, and starts where it likes. */
  const pair = fc
    .record({
      timescale: fc.constantFrom(600, 15360, 24000, 30000, 90000),
      start: fc.nat({ max: 5000 }),
      gaps: fc.array(fc.integer({ min: 1, max: 5000 }), { minLength: 2, maxLength: 40 }),
      finer: fc.constantFrom(1, 2, 32),
      copyStart: fc.nat({ max: 5000 }),
    })
    .map(({ timescale, start, gaps, finer, copyStart }) => {
      const from = gaps.reduce<number[]>((at, gap) => [...at, at[at.length - 1] + gap], [0]);
      const end = from.pop()!;
      const times = (scale: number, first: number): PictureTimes => ({
        clock: { timescale: timescale * scale, start: first, end: first + end * scale },
        ticks: from.map((tick) => first + tick * scale),
        w: 3840,
        h: 2160,
      });
      return {
        original: times(1, start),
        copy: { ...times(finer, copyStart), w: 1280, h: 720 },
        finer,
      };
    });

  it("when each of its pictures comes at the original's tick, wherever the two start and whatever they count in", () => {
    fc.assert(fc.property(pair, ({ original, copy }) => samePictures(original, copy)));
  });

  it("and not when one of them is missing or there is one more, or one comes a tick early or late", () => {
    fc.assert(
      fc.property(pair, fc.nat(), fc.constantFrom(-1, 1), ({ original, copy, finer }, n, by) => {
        const one = n % copy.ticks.length;
        const without = copy.ticks.filter((_, i) => i !== one);
        expect(samePictures(original, { ...copy, ticks: without })).toBe(false);
        const more = [...copy.ticks, copy.ticks.at(-1)! + finer];
        expect(samePictures(original, { ...copy, ticks: more })).toBe(false);
        // The first one is where the copy starts, so the others move when it does.
        const moved = copy.ticks.map((tick, i) => (i === one || !one ? tick + by * finer : tick));
        expect(samePictures(original, { ...copy, ticks: moved })).toBe(false);
      }),
    );
  });

  it("and not when it lies on its side, or is stretched", () => {
    const copy = { ...WHOLE, w: 160, h: 90 };
    expect(samePictures(WHOLE, copy)).toBe(true);
    expect(samePictures(WHOLE, { ...copy, w: 90, h: 160 })).toBe(false);
    expect(samePictures(WHOLE, { ...copy, w: 164 })).toBe(false);
  });
});

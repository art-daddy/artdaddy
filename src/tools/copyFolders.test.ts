// Which files lie in the folder of the lighter copies, however the path to one is written, and which do not, whatever
// they are called (copyFolders.ts, art-daddy/backlog#335).
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import {
  _forgetCopyFolders,
  listedFiles,
  noteCopyFolder,
  refuseCopyPaths,
  refuseCopyReads,
} from "./copyFolders";

const APP = "C:\\Users\\Me\\AppData\\Local\\com.artdaddy.app";
const FOLDER = `${APP}\\lighter`;
const COPY = `${FOLDER}\\copies\\0123456789abcdef01234567.lighter.r1.mp4`;

afterEach(_forgetCopyFolders);

/** A file somewhere in the folder. */
const inside = fc
  .array(fc.stringMatching(/^[a-z0-9]([a-z0-9 _.-]{0,10}[a-z0-9])?$/), {
    minLength: 1,
    maxLength: 3,
  })
  .map((names) => [FOLDER, ...names].join("\\"));

/** Ways to write one path that open the same file. */
const SPELLINGS: Record<string, (path: string) => string> = {
  "as Windows writes it": (p) => p,
  "with the other slash": (p) => p.replace(/\\/g, "/"),
  "in capitals": (p) => p.toUpperCase(),
  "the long way": (p) => `\\\\?\\${p}`,
  "as an address": (p) => `file:${p}`,
  "as a page's address": (p) => `file:///${p.replace(/\\/g, "/")}`,
  "by way of another folder": (p) => p.replace("\\Local\\", "\\Local\\Temp\\..\\.\\"),
  "with a slash twice": (p) => p.replace("\\Local\\", "\\\\Local\\\\"),
  "joined to another file": (p) => `concat:C:/a.ts|${p}`,
};

describe("a file in the folder of the lighter copies", () => {
  it("is refused however its path is written", () => {
    noteCopyFolder(FOLDER.replace(/\\/g, "/"));
    fc.assert(
      fc.property(inside, fc.constantFrom(...Object.keys(SPELLINGS)), (file, how) => {
        const named = SPELLINGS[how](file);
        expect(() => refuseCopyPaths(["C:/own.mp4", named]), named).toThrow(/lighter copy/);
      }),
    );
  });

  it.each([
    [
      "a Mac",
      "/Users/me/Library/Caches/com.artdaddy.app/lighter",
      "file:///users/me/Library/Caches/x/../com.artdaddy.app/lighter/copies/a.mp4",
    ],
    [
      "a folder on a server",
      "//server/home/me/lighter",
      "\\\\?\\UNC\\server\\home\\me\\lighter\\copies\\a.mp4",
    ],
  ])("is refused on %s", (_, folder, file) => {
    noteCopyFolder(folder);
    expect(() => refuseCopyPaths([file])).toThrow(/lighter copy/);
  });

  it("is refused by a name read from where the program runs", () => {
    noteCopyFolder(FOLDER);
    const short = "lighter/copies/a.mp4";
    expect(() => refuseCopyPaths([short], APP)).toThrow(/lighter copy/);
    expect(() => refuseCopyPaths([`..\\${short}`], `${APP}/scratch`)).toThrow(/lighter copy/);
    expect(() => refuseCopyPaths([short, `../${short}`], "C:/proj")).not.toThrow();
  });

  it("may be written by ffmpeg, which is how a copy is made, and read by nothing", () => {
    noteCopyFolder(FOLDER);
    fc.assert(
      fc.property(inside, (file) => {
        const reads: Array<[string, string[]]> = [
          ["ffmpeg", ["-i", file, "C:/out.mp4"]],
          ["ffmpeg", ["-i", "C:/in.mp4", "-i", file]],
          ["ffprobe", ["-show_format", file]],
          ["whisper-cli", ["-f", file]],
        ];
        for (const [program, args] of reads)
          expect(() => refuseCopyReads(program, args), args.join(" ")).toThrow(/lighter copy/);
        expect(() => refuseCopyReads("ffmpeg", ["-i", "C:/in.mp4", "-y", file])).not.toThrow();
      }),
    );
  });
});

describe("anything else", () => {
  it("is not refused, whatever a file is called and whatever a text says", () => {
    noteCopyFolder(FOLDER);
    const own = [
      `C:/Users/Me/Videos/${COPY.slice(COPY.lastIndexOf("\\") + 1)}`,
      `${APP}\\lighter2\\a.mp4`,
      `D:${COPY.slice(2)}`,
      FOLDER, // no file
      "lighter/copies/a.mp4", // read from a place nobody named
      `drawtext=text='${COPY}'`,
      `Dialogue: 0,0:00:00.00,0:00:04.00,Default,,0,0,0,,${COPY}`,
    ];
    for (const one of own)
      expect(() => refuseCopyReads("ffprobe", ["-i", one, one]), one).not.toThrow();
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 40, unit: "grapheme" })), (texts) => {
        expect(() => refuseCopyReads("ffprobe", texts)).not.toThrow();
      }),
    );
  });

  it("is not refused either while no such folder was opened: the setting is off", () => {
    expect(() => refuseCopyReads("ffmpeg", ["-i", COPY, "C:/out.mp4"])).not.toThrow();
  });
});

describe("the files a list for ffmpeg names", () => {
  it("are read back as they were written, quotes and all", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ minLength: 1, maxLength: 40 })), (files) => {
        const lines = files.map((f) => `file '${f.replace(/'/g, "'\\''")}'\nduration 2.000000\n`);
        expect(listedFiles(`ffconcat version 1.0\n${lines.join("")}`)).toEqual(files);
      }),
    );
  });

  it("are none for a text that is no list", () => {
    expect(listedFiles(`[Script Info]\nfile '${COPY}'\n`)).toEqual([]);
  });
});

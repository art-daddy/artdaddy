// Which videos get a lighter copy, when one counts as there, and that no command can read one, however it is named
// (lighterCopy.ts, art-daddy/backlog#335).
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LighterDisk, LIGHTER_ROOT, putLighterCopy } from "../test/lighterDisk";
import { ProjectDisk } from "../test/projectDisk";
import { _resetAppCaches } from "../tools/appCache";
import { ProjectStoreAccess } from "../tools/store";
import {
  finishedLighterCopy,
  LIGHTER_FOLDER,
  lighterRel,
  namesLighterCopy,
  refuseLighterCopy,
  refuseNamedLighterCopy,
  wantsLighterCopy,
} from "./lighterCopy";
import { proxyRel } from "./proxyPaths";

afterEach(() => {
  _resetAppCaches();
  vi.restoreAllMocks();
});

describe("which videos get a lighter copy", () => {
  const UHD = {
    width: 3840,
    height: 2160,
    pix_fmt: "yuv420p",
    color_transfer: "bt709",
    color_primaries: "bt709",
  };

  it.each([
    ["4K", {}],
    ["4K filmed upright", { width: 2160, height: 3840 }],
    ["1440p", { width: 2560, height: 1440 }],
    ["1440p filmed upright", { width: 1440, height: 2560 }],
    ["an action camera's 5.7K", { width: 5760, height: 2880 }],
    ["a phone's full-range picture", { pix_fmt: "yuvj420p" }],
    ["one that says nothing of its colours", { color_transfer: null, color_primaries: null }],
  ])("%s does", (_, over) => {
    expect(wantsLighterCopy({ ...UHD, ...over })).toBe(true);
  });

  it.each([
    ["Full HD", { width: 1920, height: 1080 }],
    ["2K of a cinema camera", { width: 2048, height: 1080 }],
    ["an ultra-wide screen", { width: 2560, height: 1080 }],
    ["a phone's own screen", { width: 1080, height: 2400 }],
    ["10-bit", { pix_fmt: "yuv420p10le" }],
    ["HDR10", { color_transfer: "smpte2084", color_primaries: "bt2020" }],
    ["HLG, a phone's HDR", { color_transfer: "arib-std-b67" }],
    ["a wide gamut", { color_primaries: "smpte432" }],
    ["one with clear parts", { pix_fmt: "yuva420p" }],
    ["one with clear parts, in RGB", { pix_fmt: "rgba" }],
    ["one with clear parts, in a palette", { pix_fmt: "pal8" }],
    ["one of a size nobody could read", { width: null, height: undefined }],
    ["one of a picture format nobody could read", { pix_fmt: undefined }],
  ])("%s does not", (_, over) => {
    expect(wantsLighterCopy({ ...UHD, ...over })).toBe(false);
  });

  it("a file without a picture does not", () => {
    expect([wantsLighterCopy(null), wantsLighterCopy(undefined)]).toEqual([false, false]);
  });
});

describe("a command that would read one", () => {
  const identity = fc.string({ minLength: 1, maxLength: 40, unit: "grapheme" });
  /** Where a copy lies, finished or still being written. */
  const copy = fc
    .record({ identity, writing: fc.option(fc.stringMatching(/^[0-9a-z]{1,6}$/)) })
    .map(({ identity: id, writing }) => {
      const path = `${LIGHTER_ROOT}/${lighterRel(id)}`;
      return writing ? path.replace(/\.mp4$/, `.tmp-${writing}.mp4`) : path;
    });
  /** Every way a path reaches a process: as it is, and inside something else. */
  const CARRIERS: Record<string, (path: string) => string> = {
    "as it is": (p) => p,
    "as Windows writes it": (p) => p.replace(/\//g, "\\"),
    "in capitals, which Windows reads the same": (p) => p.toUpperCase(),
    "as an address": (p) => `file:${p}`,
    "joined to another file": (p) => `concat:C:/a.ts|${p}|C:/b.ts`,
    "in a filter graph": (p) => `movie='${p.replace(/:/g, "\\:")}',scale=1280:-2[v]`,
    "in a list of files": (p) => `ffconcat version 1.0\nfile '${p}'\nduration 2\n`,
    "in a job's notes": (p) => JSON.stringify({ plan: { sources: [p.replace(/\//g, "\\")] } }),
  };
  const carried = fc
    .tuple(copy, fc.constantFrom(...Object.keys(CARRIERS)))
    .map(([path, how]) => CARRIERS[how](path));
  /** What a command is made of when it has nothing to do with a copy. */
  const ordinary = fc.oneof(
    fc.string({ maxLength: 30, unit: "grapheme" }),
    fc.constantFrom("-i", "-map", "0:v:0", "-c:v", "libx264", "C:/proj/library/clip.mp4"),
  );

  it("is refused wherever the copy is named and however it is written", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ffmpeg", "ffprobe", "whisper-cli", "yt-dlp"),
        carried,
        fc.array(ordinary, { maxLength: 8 }),
        fc.nat(),
        (program, named, others, at) => {
          const args = [...others];
          args.splice(at % (others.length + 1), 0, named);
          // The end of an ffmpeg command is its output's place, so the copy stands before it.
          expect(() => refuseLighterCopy(program, [...args, "C:/out.mp4"])).toThrow(/lighter copy/);
          expect(() => refuseNamedLighterCopy("nothing here", named)).toThrow(/lighter copy/);
        },
      ),
    );
  });

  it("is told from the one that writes it: ffmpeg's output, and only that", () => {
    fc.assert(
      fc.property(copy, fc.array(ordinary, { maxLength: 8 }), (path, others) => {
        const writes = ["-i", "C:/proj/library/clip.mp4", ...others, "-y", path];
        expect(() => refuseLighterCopy("ffmpeg", writes)).not.toThrow();
        // The same place, and yet a read: another program's file, and an input with nothing behind it.
        expect(() => refuseLighterCopy("ffprobe", writes)).toThrow(/lighter copy/);
        expect(() => refuseLighterCopy("ffmpeg", [...others, "-i", path])).toThrow(/lighter copy/);
        expect(() => refuseLighterCopy("ffmpeg", [path])).not.toThrow();
      }),
    );
  });

  it("is not mistaken for one that names a person's own file", () => {
    const own = [
      "C:/Users/me/Videos/holiday.lighter.r1.mp4",
      "C:/Users/me/Videos/my lighter copy.mp4",
      "C:/Users/me/Videos/0123456789ab.lighter.r1.mp4", // half the digits
      "C:/Users/me/Videos/0123456789abcdef01234567.mp4",
      "C:/Users/me/Videos/0123456789abcdef01234567.lighter.mp4",
      `C:/proj/${proxyRel("library/clip.mp4")}`, // the copy of a video the preview cannot play
      LIGHTER_ROOT,
    ];
    for (const path of own) {
      expect(namesLighterCopy(path), path).toBe(false);
      expect(() => refuseLighterCopy("ffprobe", ["-i", path, path])).not.toThrow();
    }
    fc.assert(
      fc.property(fc.array(ordinary, { maxLength: 12 }), (args) => {
        expect(() => refuseLighterCopy("ffmpeg", args)).not.toThrow();
        expect(() => refuseLighterCopy("ffprobe", args)).not.toThrow();
      }),
    );
  });
});

describe("a finished copy", () => {
  let disk: LighterDisk;
  let store: ProjectStoreAccess;
  let clock = 0;
  beforeEach(() => {
    disk = new LighterDisk();
    store = new ProjectStoreAccess("C:/proj", disk);
    clock = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
  });

  /** Where the copy of `identity` lies, or will. */
  const at = (identity: string): string =>
    ProjectDisk.key(`${LIGHTER_ROOT}/${lighterRel(identity)}`);
  /** A copy that takes `bytes`. */
  function make(identity: string, bytes = 5, record?: unknown): Promise<string> {
    disk.sizes.set(at(identity), bytes);
    return putLighterCopy(disk, store, identity, record);
  }

  it("is found by the file's identity, with the size the original is shown at", async () => {
    const path = await make("media:a:100");
    expect(await finishedLighterCopy(store, "media:a:100")).toEqual({
      path,
      folder: LIGHTER_ROOT,
      record: { w: 3840, h: 2160, bytes: 5 },
    });
    // The same file edited in place: another identity, and the copy is of what it was.
    expect(await finishedLighterCopy(store, "media:a:101")).toBeNull();
  });

  it("lies beside its record, under the same digits", async () => {
    for (const identity of ["media:a:100", "file:C:/é/視頻.mp4:9:1700000000"]) {
      const path = await make(identity);
      const digits = /^([0-9a-f]{24})\./.exec(path.slice(path.lastIndexOf("/") + 1))![1];
      expect([...disk.files.keys()]).toContain(`${LIGHTER_ROOT}/${LIGHTER_FOLDER}/${digits}.json`);
    }
  });

  it("is not there without its record, with a record of another size, or once its file is gone", async () => {
    const path = await make("a");
    const cache = (await store.lighterCopies())!;
    disk.sizes.set(ProjectDisk.key(path), 4); // cut short, or written over by something else
    expect(await finishedLighterCopy(store, "a")).toBeNull();
    disk.sizes.set(ProjectDisk.key(path), 5);
    expect(await finishedLighterCopy(store, "a")).not.toBeNull();
    await disk.remove(path);
    expect(await finishedLighterCopy(store, "a")).toBeNull();

    disk.put(cache.pathOf(lighterRel("b")), "movie");
    expect(await finishedLighterCopy(store, "b")).toBeNull();
  });

  it.each([
    ["no size", { bytes: 5 }],
    ["a size of nothing", { w: 0, h: 0, bytes: 5 }],
    ["a size in words", { w: "3840", h: "2160", bytes: 5 }],
    ["something else altogether", "3840x2160"],
  ])("is not there when its record holds %s", async (_, record) => {
    await make("a", 5, record);
    expect(await finishedLighterCopy(store, "a")).toBeNull();
  });

  it("is not there on a filesystem without a place for copies", async () => {
    await make("a");
    const other = new ProjectStoreAccess("C:/proj", new ProjectDisk());
    expect(await finishedLighterCopy(other, "a")).toBeNull();
  });

  it("goes last when it was asked for last: room is made from the copy nobody looked at", async () => {
    const GIB = 1024 ** 3;
    const [a, b] = [await make("a", 4 * GIB), await make("b", 4 * GIB)];
    expect(await finishedLighterCopy(store, "a")).not.toBeNull();
    const c = await make("c", 4 * GIB); // twelve of the ten there are
    expect([a, b, c].map((p) => disk.files.has(p))).toEqual([true, false, true]);
    expect(await finishedLighterCopy(store, "a")).not.toBeNull();
    expect(await finishedLighterCopy(store, "b")).toBeNull();
    expect(await finishedLighterCopy(store, "c")).not.toBeNull();
  });
});

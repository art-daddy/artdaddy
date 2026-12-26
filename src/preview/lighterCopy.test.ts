// Which videos get a lighter copy, and when one counts as there (lighterCopy.ts, art-daddy/backlog#335).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LighterDisk, LIGHTER_CLOCK, LIGHTER_ROOT, putLighterCopy } from "../test/lighterDisk";
import { ProjectDisk } from "../test/projectDisk";
import { _resetAppCaches } from "../tools/appCache";
import { ProjectStoreAccess } from "../tools/store";
import { finishedLighterCopy, LIGHTER_FOLDER, lighterRel, wantsLighterCopy } from "./lighterCopy";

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

  /** Where the copy of a file in `version` lies, or will. */
  const at = (version: string): string => ProjectDisk.key(`${LIGHTER_ROOT}/${lighterRel(version)}`);
  /** A copy that takes `bytes`. */
  function make(version: string, bytes = 5, record?: unknown): Promise<string> {
    disk.sizes.set(at(version), bytes);
    return putLighterCopy(disk, store, version, record);
  }

  it("is found by the file's version, with the size and the clock the original is shown by", async () => {
    const path = await make("media:a:100");
    expect(await finishedLighterCopy(store, "media:a:100")).toEqual({
      path,
      folder: LIGHTER_ROOT,
      record: { w: 3840, h: 2160, clock: LIGHTER_CLOCK, bytes: 5 },
    });
    // The same file edited in place: another version, and the copy is of what it was.
    expect(await finishedLighterCopy(store, "media:a:101")).toBeNull();
  });

  it("lies beside its record, under the same digits", async () => {
    for (const version of ["media:a:100", "file:C:/é/視頻.mp4:9:1700000000"]) {
      const path = await make(version);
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

  const RECORD = { w: 3840, h: 2160, clock: LIGHTER_CLOCK, bytes: 5 };
  it.each([
    ["no size", { ...RECORD, w: undefined, h: undefined }],
    ["a size of nothing", { ...RECORD, w: 0, h: 0 }],
    ["a size in words", { ...RECORD, w: "3840", h: "2160" }],
    ["no clock", { ...RECORD, clock: undefined }],
    ["a clock that shows nothing", { ...RECORD, clock: { timescale: 15360, start: 0, end: 0 } }],
    ["a clock that stands still", { ...RECORD, clock: { ...LIGHTER_CLOCK, timescale: 0 } }],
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

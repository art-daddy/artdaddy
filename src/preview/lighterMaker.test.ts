// Making a video's lighter copy (lighterMaker.ts, art-daddy/backlog#335): which files get one, and that a copy which is
// found is always the whole copy of the file as it is now, whenever ffmpeg, the file, the disk or the app gives up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIGHTER_CLOCK, LIGHTER_ROOT, LighterDisk, putLighterCopy } from "../test/lighterDisk";
import { ProjectDisk } from "../test/projectDisk";
import { _resetAppCaches } from "../tools/appCache";
import { type CommandResult, type CommandRunner, startedForCopy } from "../tools/command";
import { ProjectStoreAccess } from "../tools/store";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly } from "./hevcSupport";
import { finishedLighterCopy, lighterRel } from "./lighterCopy";
import { makeLighterCopy, type LighterOptions, type LighterOutcome } from "./lighterMaker";
import { type PictureTimes, pictureTimes } from "./pictureTimes";
import { proxyRel, webNoRel, webOkRel } from "./proxyPaths";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));
// What the files hold is said here; pictureTimes.test.ts reads real ones.
vi.mock("./pictureTimes", async (original) => ({
  ...(await original<typeof import("./pictureTimes")>()),
  pictureTimes: vi.fn(),
}));

const PROJECT = "C:/proj";
const FILE = `${PROJECT}/library/holiday.mp4`;
const ANSWERS = { h264: true, hevc: false };
const WHOLE = "every frame, small";
const GIB = 1024 ** 3;

/** Twelve seconds at 30 a second, by the clock of {@link LIGHTER_CLOCK}. */
const ORIGINAL: PictureTimes = {
  clock: LIGHTER_CLOCK,
  ticks: Array.from({ length: 360 }, (_, i) => i * 512),
  w: 3840,
  h: 2160,
};
const COPY: PictureTimes = { ...ORIGINAL, w: 1280, h: 720 };

/** ffprobe and ffmpeg over a disk in memory. ffmpeg writes its file in two goes, as a real one grows. */
class Ffmpeg implements CommandRunner {
  video: Record<string, unknown> = {
    codec_name: "h264",
    pix_fmt: "yuv420p",
    width: 3840,
    height: 2160,
    r_frame_rate: "30/1",
    avg_frame_rate: "30/1",
  };
  /** Whether ffprobe can read the file. */
  readable = true;
  /** How ffmpeg ends, and what happens while it is half way. */
  code = 0;
  halfway: () => void | Promise<void> = () => undefined;
  runs = 0;
  /** The most it was told to write, and whether the app knows it as work for a copy, which gives way (workGate.ts). */
  most = NaN;
  forCopy = false;

  constructor(private readonly disk: LighterDisk) {}

  async run(program: string, args: string[], signal?: AbortSignal): Promise<CommandResult> {
    if (program === "ffprobe")
      return {
        code: this.readable ? 0 : 1,
        stdout: JSON.stringify({
          format: { duration: "12.0", format_name: "mov,mp4,m4a,3gp,3g2,mj2", size: "12" },
          streams: [{ codec_type: "video", ...this.video }],
        }),
        stderr: "",
      };
    this.runs++;
    this.most = Number(args[args.indexOf("-fs") + 1]);
    this.forCopy = startedForCopy();
    const out = args.at(-1)!;
    await this.disk.writeTextFile(out, "every fr");
    await this.halfway();
    if (signal?.aborted) return { code: -1, stdout: "", stderr: "stopped" };
    if (this.code === 0) await this.disk.writeTextFile(out, WHOLE);
    return { code: this.code, stdout: "", stderr: "" };
  }
}

/** A project with one video the preview plays itself, written when its original was. */
async function project(disk: LighterDisk, dir = PROJECT): Promise<ProjectStoreAccess> {
  const file = `${dir}/library/holiday.mp4`;
  disk.put(file, "the original");
  disk.written.set(ProjectDisk.key(file), 1_800_000_000_000);
  disk.put(`${dir}/${webOkRel(file, ANSWERS)}`, "");
  disk.put(
    `${dir}/internals/library.json`,
    JSON.stringify({ clips: [{ id: "holiday", kind: "video", path: "library/holiday.mp4" }] }),
  );
  return new ProjectStoreAccess(dir, disk);
}

let disk: LighterDisk;
let ffmpeg: Ffmpeg;
let store: ProjectStoreAccess;
let life: AbortController;
/** What the original and the copy hold; null where a file does not say it (pictureTimes.ts). */
let holds: { original: PictureTimes | null; copy: PictureTimes | null };
beforeEach(async () => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(ANSWERS.h264);
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(ANSWERS.hevc);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  disk = new LighterDisk();
  ffmpeg = new Ffmpeg(disk);
  store = await project(disk);
  life = new AbortController();
  holds = { original: ORIGINAL, copy: COPY };
  vi.mocked(pictureTimes).mockImplementation(async (_, path) =>
    path.startsWith(LIGHTER_ROOT) ? holds.copy : holds.original,
  );
});
afterEach(() => {
  _resetAppCaches();
  vi.restoreAllMocks();
});

const make = (options: Partial<LighterOptions> = {}, of = store, source = "holiday") =>
  makeLighterCopy(of, ffmpeg, source, {
    signal: life.signal,
    freeBytes: async () => 100 * GIB,
    ...options,
  });
const outcome = async (options?: Partial<LighterOptions>): Promise<LighterOutcome> =>
  (await make(options)).outcome;
/** The copy a reader finds for the video, and what is in it. */
async function found(of = store) {
  const file = `${of.projectDir}/library/holiday.mp4`;
  const version = await of.fileVersion(file);
  const copy = version ? await finishedLighterCopy(of, version) : null;
  return copy && { ...copy, contents: await disk.readTextFile(copy.path) };
}
const inFolder = (): string[] => [...disk.snapshot(LIGHTER_ROOT).keys()];
/** The pictures that lie there, whole or not. */
const pictures = (): string[] => inFolder().filter((path) => path.endsWith(".mp4"));
/** The app is closed and opened. */
async function restart(): Promise<void> {
  await (await store.lighterCopies())!.flush();
  _resetAppCaches();
  store = new ProjectStoreAccess(PROJECT, disk);
}

describe("a lighter copy that is made", () => {
  it("is whole, says how its original is shown, and lies outside the project, which stays as it was", async () => {
    const before = disk.snapshot(PROJECT);
    const made = await make();
    expect(made).toEqual({ outcome: "made", bytes: WHOLE.length });
    expect(await found()).toMatchObject({
      contents: WHOLE,
      record: { w: 3840, h: 2160, clock: LIGHTER_CLOCK, bytes: WHOLE.length },
    });
    expect(disk.snapshot(PROJECT)).toEqual(before);
    expect(inFolder()).toHaveLength(2); // the copy and its record, and no temporary file
    expect(ffmpeg.forCopy, "nothing would tell it to give way").toBe(true);
  });

  it("is made once, for every project that holds the file", async () => {
    await make();
    const twin = await project(disk, "C:/a copy of proj");
    _resetAppCaches(); // and in every later start of the app
    for (const of of [store, twin])
      expect(await make({}, of)).toEqual({ outcome: "there", bytes: WHOLE.length });
    expect(ffmpeg.runs).toBe(1);
  });

  it("of a phone's upright video says it is upright", async () => {
    holds = { original: { ...ORIGINAL, w: 2160, h: 3840 }, copy: { ...COPY, w: 720, h: 1280 } };
    await make();
    expect((await found())?.record).toMatchObject({ w: 2160, h: 3840 });
  });

  it("is made again when the file has changed", async () => {
    await make();
    disk.put(FILE, "another film under the same name");
    expect(await found()).toBeNull();
    expect(await outcome()).toBe("made");
    expect((await found())?.contents).toBe(WHOLE);
    expect(ffmpeg.runs).toBe(2);
  });
});

describe("a video that gets none", () => {
  const marker = (rel: string): string => `${PROJECT}/${rel}`;
  it.each<[string, LighterOutcome, () => void | Promise<void>]>([
    [
      "is 1080p",
      "not-needed",
      () => void Object.assign(ffmpeg.video, { width: 1920, height: 1080 }),
    ],
    [
      "plays from its preview copy",
      "not-needed",
      async () => {
        await disk.remove(marker(webOkRel(FILE, ANSWERS)));
        disk.put(marker(webNoRel(FILE, ANSWERS)), "");
        disk.put(marker(proxyRel(FILE)), "preview copy");
      },
    ],
    [
      "is on a PC whose web view draws H.264 wrong",
      "not-needed",
      () => {
        vi.mocked(highH264DecodesCorrectly).mockResolvedValue(false);
        disk.put(marker(webOkRel(FILE, { ...ANSWERS, h264: false })), "");
      },
    ],
    ["has not been looked at yet", "later", () => disk.remove(marker(webOkRel(FILE, ANSWERS)))],
    ["is away with its drive", "later", () => disk.remove(FILE)],
    ["holds no picture", "not-needed", () => void (ffmpeg.video = { codec_type: "audio" })],
    ["cannot be read", "failed", () => void (ffmpeg.readable = false)],
  ])("when it %s: %s", async (_, expected, given) => {
    await given();
    expect(await outcome()).toBe(expected);
    expect(ffmpeg.runs).toBe(0);
    expect(inFolder()).toEqual([]);
  });

  it("is a song, a picture, or anything when the app has no folder for copies", async () => {
    for (const name of ["song.wav", "photo.png"]) {
      disk.put(`${PROJECT}/library/${name}`, "x");
      expect(await make({}, store, `library/${name}`)).toMatchObject({ outcome: "not-needed" });
    }
    const plain = new ProjectDisk();
    for (const [path, bytes] of disk.files) plain.put(path, bytes);
    const elsewhere = new ProjectStoreAccess(PROJECT, plain);
    expect(await make({}, elsewhere)).toMatchObject({ outcome: "not-needed" });
    expect(ffmpeg.runs).toBe(0);
  });

  it("is one whose file does not say when each picture is shown, and is not asked again at every start", async () => {
    holds.original = null;
    expect(await outcome()).toBe("not-needed");
    await restart();
    vi.mocked(pictureTimes).mockClear();
    expect(await outcome()).toBe("not-needed");
    expect(pictureTimes).not.toHaveBeenCalled();
    expect([ffmpeg.runs, pictures()]).toEqual([0, []]);

    holds.original = ORIGINAL;
    disk.put(FILE, "saved again by its editor");
    expect(await outcome()).toBe("made");
  });
});

describe("the room a copy may take", () => {
  /** A video of two hours, whose copy can take more than seven gigabytes. */
  const LONG = { ...LIGHTER_CLOCK, end: 7200 * LIGHTER_CLOCK.timescale };
  it.each<[string, number | null, PictureTimes]>([
    ["nobody can say what is free", null, ORIGINAL],
    ["the drive is as full as it may get", 10 * GIB, ORIGINAL],
    ["a long video's would take what is left", 11 * GIB, { ...ORIGINAL, clock: LONG }],
  ])("is not there when %s: it waits, and nothing is written", async (_, free, original) => {
    holds.original = original;
    expect(await outcome({ freeBytes: async () => free })).toBe("later");
    expect([ffmpeg.runs, pictures()]).toEqual([0, []]);
    expect(await outcome({ freeBytes: async () => 20 * GIB })).toBe("made");
  });

  it("is never made for a video so long that its copy could take more than all the copies may", async () => {
    const clock = { ...LIGHTER_CLOCK, end: 4 * 3600 * LIGHTER_CLOCK.timescale };
    holds.original = { ...ORIGINAL, clock };
    expect(await outcome()).toBe("not-needed");
    expect([ffmpeg.runs, pictures()]).toEqual([0, []]);
  });

  it("is what ffmpeg is held to, and is there beside the ten gigabytes that stay free", async () => {
    await make();
    const { most } = ffmpeg;
    expect(most).toBeGreaterThan(0);
    disk.put(FILE, "saved again by its editor");
    expect(await outcome({ freeBytes: async () => 10 * GIB + most - 1 })).toBe("later");
    expect(await outcome({ freeBytes: async () => 10 * GIB + most })).toBe("made");
  });

  it("is given up when the drive fills while it is written: nothing stays, and it is made once there is room", async () => {
    let free = 100 * GIB;
    const freeBytes = async (): Promise<number> => free;
    ffmpeg.halfway = () => {
      free = 0;
      ffmpeg.code = 1; // no space left on device
    };
    expect(await outcome({ freeBytes })).toBe("later");
    expect(inFolder().filter((path) => !path.endsWith("index.json"))).toEqual([]);
    free = 100 * GIB;
    ffmpeg = new Ffmpeg(disk);
    expect(await outcome({ freeBytes })).toBe("made");
  });

  it("is not taken from the copies in use when the folder is full of them", async () => {
    let clock = 1_800_000_100_000;
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    const other = `${LIGHTER_ROOT}/${lighterRel("another film")}`;
    disk.sizes.set(ProjectDisk.key(other), 10 * GIB - 1024);
    await putLighterCopy(disk, store, "another film");
    expect(await outcome()).toBe("later");
    expect([ffmpeg.runs, await disk.exists(other)]).toEqual([0, true]);

    await restart(); // nothing has used it since
    expect(await outcome()).toBe("made");
    expect(await disk.exists(other)).toBe(false);
  });

  it("is taken back from a half of one that could not be deleted at once", async () => {
    const { remove } = disk;
    disk.remove = async (path) => {
      if (path.includes(".tmp-")) throw new Error("EBUSY");
      await remove.call(disk, path);
    };
    ffmpeg.code = 1;
    expect(await outcome()).toBe("failed");
    expect(pictures()).toHaveLength(1);

    disk.remove = remove;
    ffmpeg.code = 0;
    expect(await outcome()).toBe("made");
    expect(pictures()).toEqual([(await found())!.path]);
  });
});

describe("a copy that did not come out whole is never found, and leaves nothing behind", () => {
  it.each<[string, LighterOutcome, () => void]>([
    ["it was stopped half way", "stopped", () => (ffmpeg.halfway = () => life.abort())],
    ["ffmpeg failed", "failed", () => (ffmpeg.code = 1)],
    [
      "the file was changed while it was being read",
      "failed",
      () => (ffmpeg.halfway = () => disk.put(FILE, "saved over by its editor")),
    ],
    [
      "the file was replaced by one as large, in the same second",
      "failed",
      () => (ffmpeg.halfway = () => disk.put(FILE, "the_original")),
    ],
    ["the file went away", "failed", () => (ffmpeg.halfway = () => disk.remove(FILE))],
  ])("when %s", async (_, expected, given) => {
    given();
    expect(await outcome()).toBe(expected);
    expect(inFolder().filter((path) => !path.endsWith("index.json"))).toEqual([]);

    // The next go makes it.
    life = new AbortController();
    ffmpeg = new Ffmpeg(disk);
    disk.put(FILE, "the original");
    expect(await outcome()).toBe("made");
    expect((await found())?.contents).toBe(WHOLE);
  });

  // ffmpeg ends well, and would write the same again.
  it.each<[string, PictureTimes | null]>([
    ["lacks the last picture", { ...COPY, ticks: COPY.ticks.slice(0, -1) }],
    ["lacks the first two", { ...COPY, ticks: COPY.ticks.slice(2) }],
    [
      "shows one a hundredth of a second late",
      { ...COPY, ticks: COPY.ticks.map((tick, i) => (i === 200 ? tick + 154 : tick)) },
    ],
    ["shows them in another shape", { ...COPY, w: 1440 }],
    ["does not say when they are shown", null],
  ])("when it %s, and that one is not made again at every start", async (_, copy) => {
    holds.copy = copy;
    expect(await outcome()).toBe("not-needed");
    expect(await found()).toBeNull();
    expect(pictures()).toEqual([]);

    await restart();
    expect(await outcome()).toBe("not-needed");
    expect(ffmpeg.runs).toBe(1);

    disk.put(FILE, "saved again by its editor");
    holds.copy = COPY;
    expect(await outcome()).toBe("made");
  });

  it("but one that is whole is kept, even when it is stopped at the last moment", async () => {
    const { rename } = disk;
    disk.rename = async (from, to) => {
      await rename.call(disk, from, to);
      life.abort();
    };
    expect(await outcome()).toBe("made");
    expect((await found())?.contents).toBe(WHOLE);
  });
});

/** A disk whose app dies before its `last` write: nothing is written from there on. */
class Dying extends LighterDisk {
  last = Infinity;
  writes = 0;
  private write(): void {
    if (++this.writes >= this.last) throw new Error("the app is gone");
  }
  override async writeTextFile(path: string, contents: string): Promise<void> {
    this.write();
    return super.writeTextFile(path, contents);
  }
  override async mkdir(path: string): Promise<void> {
    this.write();
    return super.mkdir(path);
  }
  override async rename(from: string, to: string): Promise<void> {
    this.write();
    return super.rename(from, to);
  }
  override async remove(path: string): Promise<void> {
    this.write();
    return super.remove(path);
  }
}

it("whenever the app dies, the next start finds the whole copy or none, and can make it", async () => {
  const outcomes: Array<string | undefined> = [];
  for (let last = 1; ; last++) {
    const dying = new Dying();
    disk = dying;
    ffmpeg = new Ffmpeg(dying);
    store = await project(dying);
    dying.last = last;
    await make();
    await (await store.lighterCopies())?.flush();
    const died = dying.writes >= last;

    dying.last = Infinity;
    _resetAppCaches();
    store = new ProjectStoreAccess(PROJECT, dying);
    const after = await found();
    if (after) expect(after.contents, `died before write ${last}`).toBe(WHOLE);
    outcomes.push(after?.contents);
    expect(["made", "there"]).toContain(await outcome());
    expect((await found())?.contents).toBe(WHOLE);
    _resetAppCaches();
    if (!died) break;
  }
  // It was walked through to the end: too early for a copy at first, and there in the end.
  expect(outcomes.length).toBeGreaterThan(6);
  expect([outcomes[0], outcomes.at(-1)]).toEqual([undefined, WHOLE]);
});

it("whenever the app dies, no start finds a copy that lacks a picture", async () => {
  holds.copy = { ...COPY, ticks: COPY.ticks.slice(0, -1) };
  for (let last = 1; ; last++) {
    const dying = new Dying();
    disk = dying;
    ffmpeg = new Ffmpeg(dying);
    store = await project(dying);
    dying.last = last;
    await make();
    await (await store.lighterCopies())?.flush();
    const died = dying.writes >= last;

    dying.last = Infinity;
    _resetAppCaches();
    store = new ProjectStoreAccess(PROJECT, dying);
    expect(await found(), `died before write ${last}`).toBeNull();
    _resetAppCaches();
    if (!died) break;
  }
});

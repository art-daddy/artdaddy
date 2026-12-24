// Making a video's lighter copy (lighterMaker.ts, art-daddy/backlog#335): which files get one, and that a copy which is
// found is always the whole copy of the file as it is now, whenever ffmpeg, the file, the disk or the app gives up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LIGHTER_ROOT, LighterDisk } from "../test/lighterDisk";
import { ProjectDisk } from "../test/projectDisk";
import { _resetAppCaches } from "../tools/appCache";
import type { CommandResult, CommandRunner } from "../tools/command";
import { ProjectStoreAccess } from "../tools/store";
import { highH264DecodesCorrectly } from "./h264Support";
import { hevcDecodesCorrectly } from "./hevcSupport";
import { finishedLighterCopy } from "./lighterCopy";
import { makeLighterCopy, type LighterOptions, type LighterOutcome } from "./lighterMaker";
import { proxyRel, webNoRel, webOkRel } from "./proxyPaths";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));

const PROJECT = "C:/proj";
const FILE = `${PROJECT}/library/holiday.mp4`;
const ANSWERS = { h264: true, hevc: false };
const WHOLE = "every frame, small";
const FRAMES = 360;

const progress = (frame: number, end = false): string =>
  `frame=${frame}\nfps=60\nout_time_us=${Math.round((frame / 30) * 1e6)}\nspeed=2x\nprogress=${end ? "end" : "continue"}\n`;

/** ffprobe and ffmpeg over a disk in memory. ffmpeg writes its file in two goes, as a real one grows. */
class Ffmpeg implements CommandRunner {
  video: Record<string, unknown> = {
    codec_name: "h264",
    pix_fmt: "yuv420p",
    width: 3840,
    height: 2160,
    r_frame_rate: "30/1",
    avg_frame_rate: "30/1",
    nb_frames: String(FRAMES),
    duration: String(FRAMES / 30),
  };
  /** How many frames it writes, how it ends, and what happens while it is half way. */
  frames = FRAMES;
  code = 0;
  halfway: () => void | Promise<void> = () => undefined;
  /** Whether its last word reaches the app. */
  heard = true;
  runs = 0;

  constructor(private readonly disk: LighterDisk) {}

  async run(
    program: string,
    args: string[],
    signal?: AbortSignal,
    _cwd?: string,
    onStdout?: (text: string) => void,
  ): Promise<CommandResult> {
    if (program === "ffprobe")
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { duration: "12.0", format_name: "mov,mp4,m4a,3gp,3g2,mj2", size: "12" },
          streams: [{ codec_type: "video", ...this.video }],
        }),
        stderr: "",
      };
    this.runs++;
    const out = args.at(-1)!;
    await this.disk.writeTextFile(out, "every fr");
    onStdout?.(progress(this.frames / 2));
    await this.halfway();
    if (signal?.aborted) return { code: -1, stdout: "", stderr: "stopped" };
    await this.disk.writeTextFile(out, this.frames === FRAMES ? WHOLE : "every frame, sm");
    if (this.heard) onStdout?.(progress(this.frames, true));
    return { code: this.code, stdout: "", stderr: "" };
  }
}

/** A project with one video the preview plays itself. */
async function project(disk: LighterDisk, dir = PROJECT): Promise<ProjectStoreAccess> {
  const file = `${dir}/library/holiday.mp4`;
  disk.put(file, "the original");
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
beforeEach(async () => {
  vi.mocked(highH264DecodesCorrectly).mockResolvedValue(ANSWERS.h264);
  vi.mocked(hevcDecodesCorrectly).mockResolvedValue(ANSWERS.hevc);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  disk = new LighterDisk();
  ffmpeg = new Ffmpeg(disk);
  store = await project(disk);
  life = new AbortController();
});
afterEach(() => {
  _resetAppCaches();
  vi.restoreAllMocks();
});

const make = (options: Partial<LighterOptions> = {}, of = store, source = "holiday") =>
  makeLighterCopy(of, ffmpeg, source, { signal: life.signal, ...options });
const outcome = async (options?: Partial<LighterOptions>): Promise<LighterOutcome> =>
  (await make(options)).outcome;
/** The copy a reader finds for the video, and what is in it. */
async function found(of = store) {
  const file = `${of.projectDir}/library/holiday.mp4`;
  const identity = await of.fileIdentity(file);
  const copy = identity ? await finishedLighterCopy(of, identity) : null;
  return copy && { ...copy, contents: await disk.readTextFile(copy.path) };
}
const inFolder = (): string[] => [...disk.snapshot(LIGHTER_ROOT).keys()];

describe("a lighter copy that is made", () => {
  it("is whole, says the size its original is shown at, and lies outside the project, which stays as it was", async () => {
    const before = disk.snapshot(PROJECT);
    const made = await make();
    expect(made).toEqual({ outcome: "made", bytes: WHOLE.length });
    expect(await found()).toMatchObject({
      contents: WHOLE,
      record: { w: 3840, h: 2160, bytes: WHOLE.length },
    });
    expect(disk.snapshot(PROJECT)).toEqual(before);
    expect(inFolder()).toHaveLength(2); // the copy and its record, and no temporary file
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
    ffmpeg.video = { ...ffmpeg.video, side_data_list: [{ rotation: -90 }] };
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

  it("may lack the last frame or two, which a camera that was cut off left broken", async () => {
    ffmpeg.frames = FRAMES - 2;
    expect(await outcome()).toBe("made");
  });

  it("is judged by its length where the file does not say how many frames it holds", async () => {
    ffmpeg.video = { ...ffmpeg.video, nb_frames: undefined, duration: undefined };
    ffmpeg.frames = FRAMES / 2;
    expect(await outcome()).toBe("not-needed");
    disk.put(FILE, "another file, the same length");
    ffmpeg.frames = FRAMES;
    expect(await outcome()).toBe("made");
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
    ["cannot be read", "failed", () => void (ffmpeg.video = { codec_type: "data" })],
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

  it("waits while the disk is nearly full, and is made once there is room", async () => {
    const GIB = 1024 ** 3;
    expect(await outcome({ freeBytes: async () => 10 * GIB - 1 })).toBe("later");
    expect(inFolder()).toEqual([]);
    expect(await outcome({ freeBytes: async () => 10 * GIB })).toBe("made");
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
    ["the file went away", "failed", () => (ffmpeg.halfway = () => disk.remove(FILE))],
    ["ffmpeg's last word was lost on its way", "failed", () => (ffmpeg.heard = false)],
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

  // A video trimmed by its edit list, or cut off: ffmpeg ends well, and would write the same again.
  it("when ffmpeg shows fewer frames than the file holds, and that one is not made again at every start", async () => {
    ffmpeg.frames = FRAMES / 2;
    expect(await outcome()).toBe("not-needed");
    expect(await found()).toBeNull();
    expect(inFolder().filter((path) => path.endsWith(".mp4"))).toEqual([]);

    await (await store.lighterCopies())!.flush();
    _resetAppCaches(); // the app starts again
    store = new ProjectStoreAccess(PROJECT, disk);
    expect(await outcome()).toBe("not-needed");
    expect(ffmpeg.runs).toBe(1);

    disk.put(FILE, "saved again by its editor");
    ffmpeg.frames = FRAMES;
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

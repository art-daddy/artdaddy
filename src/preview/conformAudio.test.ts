// art-daddy/backlog#146: a clip just placed could play silent in the preview for the rest of the session.
// The sound engine and the timeline's waveform conform the same window at the same moment, and each ran
// `ffmpeg -y` straight into the cached WAV: one read it while another was still writing it (0 bytes on
// CI's Ubuntu runner), or after a second run had emptied it and the first had finished on top (CI's
// Windows runner, run 46235291514: the whole length, its first 512 KiB zeros but for the two sizes), and
// the engine kept the window as "no audio". The rule: one ffmpeg run per file at a time, shared by every
// caller; a caller is handed the file only once it is whole; a file found unfinished or torn is made again.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./resolve", () => ({
  resolveSourceUrl: vi.fn(async (_store: unknown, path: string) => `mem:${path}`),
}));

import { conformWindow, openWindowSound } from "./conformAudio";
import {
  DATA_OFFSET,
  MemDisk,
  ffmpegLike,
  serveDisk,
  wavFile,
  wavSample,
} from "../test/conformDisk";
import { ProjectStoreAccess } from "../tools/store";

const SOURCE = "C:/footage/talk.mp4";
/** The window asked for below, 1 s to 1.5 s of the source, at 48 kHz. */
const FRAMES = 24_000;
const WHOLE = wavFile(FRAMES);

let projects = 0;
/** A project of its own, so no run of one test is shared with another. */
function project(opts?: Parameters<typeof ffmpegLike>[1]) {
  const disk = new MemDisk();
  disk.put(SOURCE, new Uint8Array(64));
  const store = new ProjectStoreAccess(`C:/projects/p${++projects}`, disk);
  const ffmpeg = ffmpegLike(disk, opts);
  return {
    disk,
    store,
    ffmpeg,
    /** The cache folder the extract lives in. */
    folder: store.artifactPath("preview"),
    /** Ask for the window, and note what the file holds the moment the path is handed over: what a
     *  reader that opens it at once reads. */
    async conform() {
      const wav = await conformWindow({ store, runner: ffmpeg }, SOURCE, 1, 1.5);
      return { wav, bytes: wav ? disk.bytes(wav) : null };
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the preview's sound file: one run per file, handed out whole (art-daddy/backlog#146)", () => {
  type Got = { wav: string | null; bytes: Uint8Array | null };
  type Setup = () => { p: ReturnType<typeof project>; asks: () => Promise<Got[]> };
  const twoAtOnce: Setup = () => {
    const p = project();
    return { p, asks: () => Promise.all([p.conform(), p.conform()]) };
  };
  const oneMidRun: Setup = () => {
    const p = project();
    return {
      p,
      asks: async () => {
        const first = p.conform();
        await p.ffmpeg.reached(1, "half");
        const second = await p.conform();
        return [await first, second];
      },
    };
  };
  const secondRunEmptiesIt: Setup = () => {
    // On the old code both ask before either run has opened the file, so both run; the second opens
    // (and empties) it once the first has written half of it.
    const p = project({
      before: async (n) => {
        if (n === 2) await p.ffmpeg.reached(1, "half");
      },
    });
    return { p, asks: () => Promise.all([p.conform(), p.conform()]) };
  };

  it.each<[string, Setup]>([
    ["the sound engine and the waveform ask at the same moment", twoAtOnce],
    ["one asks while the run the other started is still writing", oneMidRun],
    [
      "a second run would empty the file the first is writing (CI run 46235291514)",
      secondRunEmptiesIt,
    ],
  ])("%s: one ffmpeg run, and each gets the whole file", async (_case, setup) => {
    const { p, asks } = setup();
    const got = await asks();
    expect(p.ffmpeg.outputs).toHaveLength(1);
    for (const g of got) {
      expect(g.wav).toMatch(/\/internals\/cache\/preview\/audio_[0-9a-f]+\.wav$/);
      expect(g.bytes).toEqual(WHOLE);
    }
    // Nothing else is left beside it: no temporary file.
    expect(p.disk.list(p.folder)).toEqual([got[0].wav!.split("/").pop()]);
  });

  /** What an older version, which wrote in place, can leave on disk. */
  const leftBehind: Array<[string, () => Uint8Array]> = [
    ["empty: a run had only just opened it", () => new Uint8Array(0)],
    [
      "a header and half the sound, its sizes never written: a run that died",
      () => wavFile(FRAMES, false).slice(0, DATA_OFFSET + FRAMES * 2),
    ],
    [
      "its whole length with the start zeroed but for the sizes: torn by a second run",
      () => {
        const torn = WHOLE.slice();
        torn.fill(0, 0, DATA_OFFSET + FRAMES * 2);
        torn.set(WHOLE.slice(4, 8), 4);
        torn.set(WHOLE.slice(DATA_OFFSET - 4, DATA_OFFSET), DATA_OFFSET - 4);
        return torn;
      },
    ],
  ];

  it.each(leftBehind)("a file found %s is made again, never handed out", async (_case, bad) => {
    const p = project();
    const { wav } = await p.conform();
    p.disk.put(wav!, bad());
    const again = await p.conform();
    expect(again.wav).toBe(wav);
    expect(again.bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(2);
  });

  it("a whole file is reused with no second run, and so is one past 4 GiB, whose sizes ffmpeg cannot write", async () => {
    const p = project();
    const { wav } = await p.conform();
    expect((await p.conform()).bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(1);
    // Past 4 GiB ffmpeg leaves the placeholders: taking that for unfinished would make it every time.
    p.disk.put(wav!, wavFile(0, false), 4.5 * 2 ** 30);
    expect((await p.conform()).wav).toBe(wav);
    expect(p.ffmpeg.outputs).toHaveLength(1);
  });

  it("a run that fails leaves nothing a later ask could take for finished, and the next ask runs again", async () => {
    const p = project({ fails: (n) => n === 1 });
    const got = await Promise.all([p.conform(), p.conform()]);
    expect(got.map((g) => g.wav)).toEqual([null, null]); // both hear "no sound", from the one run
    expect(p.ffmpeg.outputs).toHaveLength(1);
    expect(p.disk.list(p.folder)).toEqual([]);
    const next = await p.conform();
    expect(next.bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(2);
  });

  it("a rename the platform refuses hands out nothing, leaves nothing, and the next ask makes it again", async () => {
    const p = project();
    p.disk.failNextRename = true;
    expect((await p.conform()).wav).toBeNull();
    expect(p.disk.list(p.folder)).toEqual([]);
    expect((await p.conform()).bytes).toEqual(WHOLE);
    expect(p.ffmpeg.outputs).toHaveLength(2);
  });
});

describe("openWindowSound: the readers' one way to a clip's sound (art-daddy/backlog#146)", () => {
  it("a file gone by the time it is read is made again, and the whole sound is read", async () => {
    const p = project();
    let gone = false;
    vi.stubGlobal(
      "fetch",
      serveDisk(p.disk, (path) => {
        if (!gone && path.endsWith(".wav")) {
          gone = true;
          p.disk.files.delete(path);
        }
      }),
    );
    const got = await openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5);
    expect(p.ffmpeg.outputs).toHaveLength(2);
    const reader = got?.kind === "chunks" ? got.reader : null;
    expect(reader?.frames).toBe(FRAMES);
    const samples = await reader!.read(0);
    expect([samples[2 * 20_000], samples[2 * 20_000 + 1]]).toEqual([
      wavSample(20_000, 0),
      wavSample(20_000, 1),
    ]);
  });

  it("a read that keeps failing is thrown, not answered as a window with no sound", async () => {
    const p = project();
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 500, headers: { get: () => null } }));
    await expect(
      openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5),
    ).rejects.toThrow();
  });

  it("a span with no sound in it is null, from one run", async () => {
    const p = project({ fails: () => true });
    expect(await openWindowSound({ store: p.store, runner: p.ffmpeg }, SOURCE, 1, 1.5)).toBeNull();
    expect(p.ffmpeg.outputs).toHaveLength(1);
  });
});

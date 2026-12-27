// The decoded frames an export's load notes for the decoder budget (decodedFrames.ts): one probe a source, kept on the render's copy of every clip
// that plays it, read again when the file changes, and nothing kept (never a guess) when the probe fails. What the joins of a long export's
// segments move by is read from the files again, never from that cache (`readFramesNow`).
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandRunner } from "../tools/command";
import {
  AS_STORED_ENTRIES,
  AS_STORED_FIELD,
  DECODED_FRAME_FIELD,
  __resetDecodedFrames,
  noteDecodedFrames,
  parseAsStored,
  parseFrameProbe,
  readDecodedFrame,
  readFramesNow,
} from "./decodedFrames";
import type { Timeline } from "./model";
import { READ_DEADLINE_MS, type ReadStop } from "./exportReads";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

afterEach(__resetDecodedFrames);

/** A read of an export's preparation that nothing ends: no deadline that comes, and no Cancel (exportReads.ts). */
const OPEN_READ: ReadStop = { deadline: new AbortController().signal, cancel: undefined };

/** A PC whose ffprobe knows `known` (path -> stream) and fails on anything else; files have the sizes in `sizes`. */
function pc(known: Record<string, object>, sizes: Record<string, number> = {}) {
  const probed: string[] = [];
  const runner: CommandRunner = {
    run: async (program, args) => {
      if (program !== "ffprobe") throw new Error(`unexpected ${program}`);
      const path = args[args.length - 1];
      probed.push(path);
      const stream = known[path];
      return stream
        ? { code: 0, stdout: JSON.stringify({ programs: [], streams: [stream] }), stderr: "" }
        : { code: 1, stdout: "", stderr: `${path}: No such file or directory` };
    },
  };
  const store = { byteSize: async (path: string) => sizes[path] ?? 1000 } as Any;
  return { ctx: { store, runner }, probed };
}

const clip = (id: string, ref: string, kind = "video") => ({
  id,
  kind,
  media_ref: ref,
  source_in: 0,
  source_out: 1,
  timeline_in: 0,
  timeline_out: 1,
});

describe("the decoded frames of an export's sources", () => {
  it("reads a source's first video stream", () => {
    expect(
      parseFrameProbe(
        JSON.stringify({ streams: [{ width: 3840, height: 2160, pix_fmt: "yuv420p10le" }] }),
      ),
    ).toEqual({
      width: 3840,
      height: 2160,
      pixFmt: "yuv420p10le",
    });
    for (const junk of [
      "",
      "1",
      "null",
      "{}",
      JSON.stringify({ streams: [] }),
      JSON.stringify({ streams: [{ width: 0 }] }),
    ])
      expect(parseFrameProbe(junk), junk).toBeNull();
  });

  it("reads a source's colour as the probe states it, and nothing it leaves out (render.ts `drawsAlike`)", () => {
    expect(
      parseFrameProbe(
        JSON.stringify({
          streams: [
            {
              width: 3840,
              height: 2160,
              pix_fmt: "yuv420p10le",
              color_range: "tv",
              color_space: "bt2020nc",
              color_transfer: "smpte2084",
              color_primaries: "bt2020",
              chroma_location: "left",
            },
          ],
        }),
      ),
    ).toStrictEqual({
      width: 3840,
      height: 2160,
      pixFmt: "yuv420p10le",
      range: "tv",
      space: "bt2020nc",
      primaries: "bt2020",
      transfer: "smpte2084",
      chroma: "left",
    });
    // An untagged source: ffprobe's JSON leaves out what is unknown.
    expect(
      parseFrameProbe(
        JSON.stringify({
          streams: [{ width: 640, height: 360, pix_fmt: "yuv420p", chroma_location: "left" }],
        }),
      ),
    ).toStrictEqual({ width: 640, height: 360, pixFmt: "yuv420p", chroma: "left" });
  });

  it("keeps on the render's copy the colour ffprobe gives when asked as the export asks", async () => {
    const stream = {
      codec_name: "hevc",
      width: 3840,
      height: 2160,
      pix_fmt: "yuv420p10le",
      color_range: "tv",
      color_space: "bt2020nc",
      color_transfer: "smpte2084",
      color_primaries: "bt2020",
      chroma_location: "left",
    };
    // ffprobe answers only the entries it is asked for.
    const runner: CommandRunner = {
      run: async (_program, args) => {
        const asked = args[args.indexOf("-show_entries") + 1].replace(/^stream=/, "").split(",");
        const answer = Object.fromEntries(
          Object.entries(stream).filter(([key]) => asked.includes(key)),
        );
        return { code: 0, stdout: JSON.stringify({ streams: [answer] }), stderr: "" };
      },
    };
    const timeline = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [{ id: "v", kind: "video", clips: [clip("1", "/hdr.mov")] }],
    } as Any as Timeline;
    await noteDecodedFrames(
      { store: { byteSize: async () => 1000 } as Any, runner },
      timeline,
      OPEN_READ,
    );
    expect(timeline.tracks[0].clips![0][DECODED_FRAME_FIELD]).toStrictEqual({
      width: 3840,
      height: 2160,
      pixFmt: "yuv420p10le",
      range: "tv",
      space: "bt2020nc",
      primaries: "bt2020",
      transfer: "smpte2084",
      chroma: "left",
    });
  });

  it("keeps each video clip's frame on the render's copy, one probe and one fresh read a source, and leaves stills, sound and unreadable sources without one", async () => {
    const { ctx, probed } = pc({
      "/a.mp4": { width: 1920, height: 1080, pix_fmt: "yuv420p" },
      "/b.mov": { width: 3840, height: 2160, pix_fmt: "yuv422p10le" },
    });
    const timeline = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "v",
          kind: "video",
          clips: [
            clip("1", "/a.mp4"),
            clip("2", "/b.mov"),
            clip("3", "/a.mp4"),
            clip("4", "/gone.mp4"),
          ],
        },
        { id: "p", kind: "video", clips: [clip("5", "/logo.png", "image")] },
        { id: "m", kind: "audio", clips: [clip("6", "/song.m4a", "audio")] },
      ],
    } as Any as Timeline;
    await noteDecodedFrames(ctx, timeline, OPEN_READ);
    const [v, p, m] = timeline.tracks.map((track) => track.clips ?? []);
    expect(v.map((one) => one[DECODED_FRAME_FIELD])).toEqual([
      { width: 1920, height: 1080, pixFmt: "yuv420p" },
      { width: 3840, height: 2160, pixFmt: "yuv422p10le" },
      { width: 1920, height: 1080, pixFmt: "yuv420p" },
      undefined,
    ]);
    expect(p[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
    expect(m[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
    expect([...probed].sort()).toEqual(["/a.mp4", "/a.mp4", "/b.mov", "/b.mov", "/gone.mp4"]);
  });

  it("asks again only when the file has changed, or when it could not be read", async () => {
    const sizes: Record<string, number> = { "/a.mp4": 1000 };
    const { ctx, probed } = pc(
      { "/a.mp4": { width: 1280, height: 720, pix_fmt: "yuv420p" } },
      sizes,
    );
    await readDecodedFrame(ctx, "/a.mp4", OPEN_READ);
    await readDecodedFrame(ctx, "/a.mp4", OPEN_READ);
    expect(probed).toEqual(["/a.mp4"]);
    sizes["/a.mp4"] = 2000;
    await readDecodedFrame(ctx, "/a.mp4", OPEN_READ);
    expect(probed).toEqual(["/a.mp4", "/a.mp4"]);
    // A probe that failed says nothing about the file: it is asked again rather than remembered as unknown.
    expect(await readDecodedFrame(ctx, "/gone.mp4", OPEN_READ)).toBeNull();
    expect(await readDecodedFrame(ctx, "/gone.mp4", OPEN_READ)).toBeNull();
    expect(probed.filter((path) => path === "/gone.mp4")).toHaveLength(2);
  });

  it("never refuses an export: a runner that throws leaves the clip without a frame", async () => {
    const timeline = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [{ id: "v", kind: "video", clips: [clip("1", "/a.mp4")] }],
    } as Any as Timeline;
    const ctx = {
      store: { byteSize: async () => null },
      runner: {
        run: async () => {
          throw new Error("no ffprobe");
        },
      },
    } as Any;
    await expect(noteDecodedFrames(ctx, timeline, OPEN_READ)).resolves.toBeUndefined();
    expect(timeline.tracks[0].clips?.[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
  });
});

// The review of art-daddy/artdaddy#322: ffmpeg puts a turn, flip or crop filter of its own in front of a source with a display matrix (on the
// stream or in the frames) or a container crop, sized at the first frame, so only a source read without them may keep its first graph.
describe("whether ffmpeg hands a source's frames on as stored is read from the file at every export", () => {
  const probe = (stream: object, frame: object | null = {}) =>
    JSON.stringify({ streams: [stream], frames: frame ? [{ width: 192, ...frame }] : [] });
  const side = (side_data_type: string, more: object = {}) => ({
    side_data_list: [{ side_data_type, ...more }],
  });

  it.each([
    ["nothing said", probe({}), true],
    [
      "the encoder's own frame data",
      probe({}, side("H.26[45] User Data Unregistered SEI message")),
      true,
    ],
    ["a turn on the stream", probe(side("Display Matrix", { rotation: -90 })), false],
    ["a mirrored stream (rotation 0)", probe(side("Display Matrix", { rotation: 0 })), false],
    ["a flip carried by the frames", probe({}, side("3x3 displaymatrix", { rotation: 0 })), false],
    ["a crop set by the container", probe(side("Frame Cropping", { crop_top: 8 })), false],
    ["no frame read", probe({}, null), false],
    ["no answer", "", false],
  ])("%s", (_name, stdout, asStored) => {
    expect(parseAsStored(stdout)).toBe(asStored);
  });

  it("asks again at every load, whatever the cache holds of a file of the same size", async () => {
    let turned = false;
    const runner: CommandRunner = {
      run: async (_program, args) => ({
        code: 0,
        stdout: args.includes(AS_STORED_ENTRIES)
          ? probe(turned ? side("Display Matrix", { rotation: 0 }) : {})
          : JSON.stringify({ streams: [{ width: 192, height: 108, pix_fmt: "yuv420p" }] }),
        stderr: "",
      }),
    };
    const ctx = { store: { byteSize: async () => 4449 } as Any, runner };
    const load = async () => {
      const timeline = {
        canvas: { width: 96, height: 54, fps: 30 },
        tracks: [{ id: "v", kind: "video", clips: [clip("1", "/linked.mp4")] }],
      } as Any as Timeline;
      await noteDecodedFrames(ctx, timeline, OPEN_READ);
      return timeline.tracks[0].clips![0][AS_STORED_FIELD];
    };
    expect(await load()).toBe(true);
    turned = true;
    expect(await load()).toBeUndefined();
  });
});

// The review of fix 4, round 3 (art-daddy/backlog#474): the probe of what a source decodes to had no deadline and looked at the Cancel only
// between files, so one that never answered held the export's start for ever. It is a read of the preparation now (exportReads.ts).
describe("a source's decoded-frame probe ends at its deadline or at the export's Cancel", () => {
  afterEach(() => vi.useRealTimers());
  const FRAME = { width: 3840, height: 2160, pix_fmt: "yuv420p10le" };
  /** A source whose probe answers `late` ms after it starts, or never without it, whatever its signal says (the worst case: a runner that
   *  drops the signal); `given` gets the signal of each probe. */
  function slow(late?: number) {
    const given: (AbortSignal | undefined)[] = [];
    const runner: CommandRunner = {
      run: (_program, _args, signal) => {
        given.push(signal);
        return new Promise((resolve) => {
          if (late !== undefined)
            setTimeout(resolve, late, {
              code: 0,
              stdout: JSON.stringify({ programs: [], streams: [FRAME] }),
              stderr: "",
            });
        });
      },
    };
    const timeline = {
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [{ id: "v", kind: "video", clips: [clip("1", "/a.mp4")] }],
    } as Any as Timeline;
    return { ctx: { store: { byteSize: async () => 1000 } as Any, runner }, given, timeline };
  }

  it("leaves the clip without a frame at the deadline, tells the probe to stop, and takes nothing it says after", async () => {
    vi.useFakeTimers();
    const { ctx, given, timeline } = slow(READ_DEADLINE_MS + 1000);
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), READ_DEADLINE_MS);
    let ended = false;
    void noteDecodedFrames(ctx, timeline, { deadline: deadline.signal, cancel: undefined }).then(
      () => (ended = true),
    );
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(ended, "the read ended at its deadline").toBe(true);
    expect(given[0]?.aborted, "the probe was told to stop").toBe(true);
    // The answer comes a second after the deadline.
    await vi.advanceTimersByTimeAsync(2000);
    expect(timeline.tracks[0].clips?.[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
  });

  it("ends at once at the export's Cancel and keeps nothing, so the next export asks again", async () => {
    const { ctx, given, timeline } = slow();
    const cancel = new AbortController();
    const read = noteDecodedFrames(ctx, timeline, {
      deadline: new AbortController().signal,
      cancel: cancel.signal,
    });
    await vi.waitFor(() => expect(given).toHaveLength(1));
    cancel.abort();
    const ended = await Promise.race([
      read.then(() => "ended"),
      new Promise((resolve) => setTimeout(resolve, 1000, "still waiting")),
    ]);
    expect(ended, "the read ended at the Cancel").toBe("ended");
    expect(given[0]?.aborted, "the probe was told to stop").toBe(true);
    expect(timeline.tracks[0].clips?.[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
    const { ctx: next, probed } = pc({ "/a.mp4": FRAME });
    expect(await readDecodedFrame(next, "/a.mp4", OPEN_READ)).toEqual({
      width: 3840,
      height: 2160,
      pixFmt: "yuv420p10le",
    });
    expect(probed, "asked again: a stopped probe is not kept").toEqual(["/a.mp4"]);
  });
});

// The review of art-daddy/artdaddy#236 round 3: the cache knows a file by its path and size, so a linked file replaced in place by one of the
// same size kept the old file's answer, and the joins of a long export's segments moved by it (render.ts `joinsMayMove`). What they move by
// is read from the file during the export's own preparation.
describe("the frame and colour a long export's joins move by are read from the files now (`readFramesNow`)", () => {
  afterEach(() => vi.useRealTimers());
  const BT709 = {
    width: 3840,
    height: 2160,
    pix_fmt: "yuv420p",
    color_range: "tv",
    color_space: "bt709",
    color_transfer: "bt709",
    color_primaries: "bt709",
    chroma_location: "left",
  };
  const HDR10 = {
    ...BT709,
    pix_fmt: "yuv420p10le",
    color_space: "bt2020nc",
    color_transfer: "smpte2084",
    color_primaries: "bt2020",
  };
  /** A source whose probe answers `late` ms after it starts, or never without it, whatever its signal says; `given` gets each probe's signal. */
  function slow(late?: number) {
    const given: (AbortSignal | undefined)[] = [];
    const runner: CommandRunner = {
      run: (_program, _args, signal) => {
        given.push(signal);
        return new Promise((resolve) => {
          if (late !== undefined)
            setTimeout(resolve, late, {
              code: 0,
              stdout: JSON.stringify({ streams: [BT709] }),
              stderr: "",
            });
        });
      },
    };
    return { runner, given };
  }

  it("reads the file again whatever the cache holds, and neither reads nor writes the cache", async () => {
    const known: Record<string, object> = { "/linked.mp4": BT709 };
    const { ctx, probed } = pc(known, { "/linked.mp4": 1_780_166 });
    expect((await readDecodedFrame(ctx, "/linked.mp4", OPEN_READ))?.transfer).toBe("bt709");
    // Replaced in place by a file of the same size.
    known["/linked.mp4"] = HDR10;
    const now = await readFramesNow(ctx.runner, ["/linked.mp4"], undefined);
    expect(now.get("/linked.mp4")).toStrictEqual(
      parseFrameProbe(JSON.stringify({ streams: [HDR10] })),
    );
    expect(probed).toEqual(["/linked.mp4", "/linked.mp4"]);
    // The cache is the load's, as it was: its answer, and nothing asked.
    expect((await readDecodedFrame(ctx, "/linked.mp4", OPEN_READ))?.transfer).toBe("bt709");
    expect(probed).toHaveLength(2);
  });

  it("asks each file once, three at a time, and leaves out one it could not read or that said nothing; never throws", async () => {
    let running = 0;
    let most = 0;
    const asked: string[] = [];
    const runner: CommandRunner = {
      run: async (_program, args) => {
        const path = args[args.length - 1];
        asked.push(path);
        most = Math.max(most, ++running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        if (path === "/gone.mp4") return { code: 1, stdout: "", stderr: "No such file" };
        const streams = path === "/silent.mp4" ? [] : [BT709];
        return { code: 0, stdout: JSON.stringify({ streams }), stderr: "" };
      },
    };
    const paths = ["/a.mp4", "/b.mp4", "/gone.mp4", "/a.mp4", "/c.mp4", "/silent.mp4", "/d.mp4"];
    const now = await readFramesNow(runner, paths, undefined);
    expect([...now.keys()].sort()).toEqual(["/a.mp4", "/b.mp4", "/c.mp4", "/d.mp4"]);
    expect([...asked].sort()).toEqual([
      "/a.mp4",
      "/b.mp4",
      "/c.mp4",
      "/d.mp4",
      "/gone.mp4",
      "/silent.mp4",
    ]);
    expect(most).toBe(3);
    const broken: CommandRunner = {
      run: async () => {
        throw new Error("no ffprobe");
      },
    };
    expect((await readFramesNow(broken, ["/a.mp4"], undefined)).size).toBe(0);
  });

  it("ends at its deadline, tells every probe to stop, and takes nothing they say after", async () => {
    vi.useFakeTimers();
    const { runner, given } = slow(READ_DEADLINE_MS + 1000);
    let now: Map<string, unknown> | undefined;
    void readFramesNow(runner, ["/a.mp4", "/b.mp4"], undefined).then((read) => (now = read));
    await vi.advanceTimersByTimeAsync(READ_DEADLINE_MS);
    expect(now, "the read ended at its deadline").toBeDefined();
    expect(given).toHaveLength(2);
    expect(
      given.every((signal) => signal?.aborted === true),
      "each probe was told to stop",
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(now?.size, "nothing taken after").toBe(0);
  });

  it("ends at once at the export's Cancel, and asks nothing once cancelled", async () => {
    const { runner, given } = slow();
    const cancel = new AbortController();
    const read = readFramesNow(runner, ["/a.mp4"], cancel.signal);
    await vi.waitFor(() => expect(given).toHaveLength(1));
    cancel.abort();
    const ended = await Promise.race([
      read.then((now) => now.size),
      new Promise((resolve) => setTimeout(resolve, 1000, "still waiting")),
    ]);
    expect(ended, "the read ended at the Cancel with nothing").toBe(0);
    expect(given[0]?.aborted, "the probe was told to stop").toBe(true);
    expect((await readFramesNow(runner, ["/b.mp4"], cancel.signal)).size).toBe(0);
    expect(given).toHaveLength(1);
  });
});

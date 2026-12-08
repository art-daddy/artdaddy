// The decoded frames an export's load notes for the decoder budget (decodedFrames.ts): one probe a source, kept on the render's copy of every clip
// that plays it, read again when the file changes, and nothing kept (never a guess) when the probe fails.
import { afterEach, describe, expect, it } from "vitest";

import type { CommandRunner } from "../tools/command";
import {
  DECODED_FRAME_FIELD,
  __resetDecodedFrames,
  noteDecodedFrames,
  parseFrameProbe,
  readDecodedFrame,
} from "./decodedFrames";
import type { Timeline } from "./model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

afterEach(__resetDecodedFrames);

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

  it("keeps each video clip's frame on the render's copy, one probe a source, and leaves stills, sound and unreadable sources without one", async () => {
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
    await noteDecodedFrames(ctx, timeline);
    const [v, p, m] = timeline.tracks.map((track) => track.clips ?? []);
    expect(v.map((one) => one[DECODED_FRAME_FIELD])).toEqual([
      { width: 1920, height: 1080, pixFmt: "yuv420p" },
      { width: 3840, height: 2160, pixFmt: "yuv422p10le" },
      { width: 1920, height: 1080, pixFmt: "yuv420p" },
      undefined,
    ]);
    expect(p[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
    expect(m[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
    expect([...probed].sort()).toEqual(["/a.mp4", "/b.mov", "/gone.mp4"]);
  });

  it("asks again only when the file has changed, or when it could not be read", async () => {
    const sizes: Record<string, number> = { "/a.mp4": 1000 };
    const { ctx, probed } = pc(
      { "/a.mp4": { width: 1280, height: 720, pix_fmt: "yuv420p" } },
      sizes,
    );
    await readDecodedFrame(ctx, "/a.mp4");
    await readDecodedFrame(ctx, "/a.mp4");
    expect(probed).toEqual(["/a.mp4"]);
    sizes["/a.mp4"] = 2000;
    await readDecodedFrame(ctx, "/a.mp4");
    expect(probed).toEqual(["/a.mp4", "/a.mp4"]);
    // A probe that failed says nothing about the file: it is asked again rather than remembered as unknown.
    expect(await readDecodedFrame(ctx, "/gone.mp4")).toBeNull();
    expect(await readDecodedFrame(ctx, "/gone.mp4")).toBeNull();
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
    await expect(noteDecodedFrames(ctx, timeline)).resolves.toBeUndefined();
    expect(timeline.tracks[0].clips?.[0]).not.toHaveProperty(DECODED_FRAME_FIELD);
  });
});

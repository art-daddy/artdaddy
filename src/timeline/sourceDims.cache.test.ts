// How sourceDims answers for each clip asked about, and when it asks ffprobe again: a clip with no
// picture, an unknown clip, a repeated id, a failed or nonsensical probe, a project with no timeline,
// and the probe cache. A wrong answer here clamps a zoom the source could take, or lets a 14x blow-up
// through; a cache that forgets costs a probe per clip per edit.
import { beforeEach, describe, expect, it } from "vitest";

import { makeRunner, resetTestDocuments, seededCtx } from "../test/timelineKit";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { replaceTimeline } from "./engine";
import { emptyTimeline } from "./model";
import { addClipsTool, clearDurationCache, clearHasAudioCache } from "./placement";
import { clearSourceDimsCache, sourceDims } from "./sourceDims";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

beforeEach(async () => {
  clearSourceDimsCache();
  clearDurationCache();
  clearHasAudioCache();
  await resetTestDocuments();
});

/** ffprobe answering `w` x `h` for every file, counting the stream probes sourceDims makes. */
function counting(dims: { w: unknown; h: unknown } | "throw" = { w: 1280, h: 720 }) {
  const probes: string[] = [];
  let armed = false;
  const runner: CommandRunner = makeRunner((p, a): CommandResult => {
    if (p !== "ffprobe") return { code: 0, stdout: "", stderr: "" };
    if (a.includes("-show_streams")) {
      if (armed) probes.push(a[a.length - 1]);
      if (armed && dims === "throw") throw new Error("ffprobe is not installed");
      const d = dims === "throw" ? { w: 1280, h: 720 } : dims;
      // A number too large for a double is written as ffprobe would print it, and reads back as Infinity.
      const num = (x: unknown) => (x === Infinity ? "__HUGE__" : x);
      return {
        code: 0,
        stdout: JSON.stringify({
          format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
          streams: [{ codec_type: "video", width: num(d.w), height: num(d.h) }],
        }).replace(/"__HUGE__"/g, "1e400"),
        stderr: "",
      };
    }
    if (a.some((x) => x.includes("frame_side_data")))
      return {
        code: 0,
        stdout: JSON.stringify({ frames: [{ side_data_list: [{}] }] }),
        stderr: "",
      };
    if (a.includes("-select_streams"))
      return {
        code: 0,
        stdout: a[a.indexOf("-select_streams") + 1] === "v" ? "1" : "",
        stderr: "",
      };
    return { code: 0, stdout: "", stderr: "" };
  });
  return { runner, probes, arm: () => void (armed = true) };
}

async function place(runner: CommandRunner, entries: Any[]) {
  const { ctx } = await seededCtx(runner);
  const r = (await addClipsTool({ entries }, ctx)) as Any;
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return { ctx, ids: (r.created as Any[]).map((c) => String(c.clip_id)) };
}

const video = (ref: string, at = 0) => ({
  media_ref: ref,
  timeline_in: at,
  timeline_out: at + 30,
  with_audio: false,
});

describe("sourceDims answers", () => {
  it("one size per clip id asked, measured once however often the id is repeated", async () => {
    const f = counting();
    const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
    f.arm();
    const got = await sourceDims(ctx, [ids[0], ids[0], ids[0]]);
    expect([...got.entries()]).toEqual([[ids[0], { w: 1280, h: 720 }]]);
    expect(f.probes).toHaveLength(1);
  });

  it("no size for a clip that is not on the timeline, or an id that is not one", async () => {
    const f = counting();
    const { ctx } = await place(f.runner, [video("a.mp4")]);
    const got = await sourceDims(ctx, ["nope", null, undefined]);
    expect(got.get("nope")).toBeNull();
    expect(got.get("")).toBeNull();
    expect(got.size).toBe(2);
  });

  it("no size for a caption (its scale is its type size), for sound, or for a clip with no usable ref", async () => {
    const f = counting();
    const { ctx, store } = await seededCtx(f.runner);
    const placed = await replaceTimeline(store, {
      ...emptyTimeline(1920, 1080, 30),
      tracks: [
        {
          id: "v",
          kind: "video",
          z: 0,
          clips: [
            {
              id: "cap",
              kind: "text",
              text: "Hello",
              media_ref: "a.mp4",
              timeline_in: 0,
              timeline_out: 30,
            },
            { id: "odd", kind: "video", media_ref: 42, timeline_in: 30, timeline_out: 60 } as Any,
          ],
        },
        {
          id: "a",
          kind: "audio",
          z: 0,
          clips: [
            { id: "snd", kind: "audio", media_ref: "a.mp4", timeline_in: 0, timeline_out: 30 },
          ],
        },
      ],
    });
    expect(placed).toBe(true);
    f.arm();
    const got = await sourceDims(ctx, ["cap", "snd", "odd"]);
    expect([...got.entries()]).toEqual([
      ["cap", null],
      ["snd", null],
      ["odd", null],
    ]);
    expect(f.probes).toEqual([]);
  });

  it("no size when the probe reports a size that is not a picture's", async () => {
    for (const dims of [
      { w: 0, h: 720 },
      { w: 1280, h: -1 },
      { w: "wide", h: 720 },
      { w: 1280, h: null },
      { w: Infinity, h: 720 },
      { w: 1280, h: Infinity },
    ]) {
      clearSourceDimsCache();
      const f = counting(dims);
      const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
      expect((await sourceDims(ctx, [ids[0]])).get(ids[0]), JSON.stringify(dims)).toBeNull();
    }
  });

  it("no size, and no failure, when ffprobe cannot run at all", async () => {
    const f = counting("throw");
    const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
    f.arm();
    const got = await sourceDims(ctx, [ids[0]]);
    expect(got.get(ids[0])).toBeNull();
    expect(got.size).toBe(1);
  });

  it("nothing at all when there is no timeline to read", async () => {
    const broken = { store: {}, runner: makeRunner() } as unknown as ClientToolContext;
    const got = await sourceDims(broken, ["a", "b"]);
    expect(got.size).toBe(0);
  });

  it("no size, and no failure, when the clip's media cannot be looked up", async () => {
    const f = counting();
    const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
    const store = Object.create(ctx.store) as typeof ctx.store;
    store.resolveMediaRef = async () => {
      throw new Error("library unreadable");
    };
    const got = await sourceDims({ ...ctx, store }, [ids[0]]);
    expect([...got.entries()]).toEqual([[ids[0], null]]);
  });
});

describe("the probe cache", () => {
  it("keeps a measured size for the next call, and forgets it when cleared", async () => {
    const f = counting();
    const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
    f.arm();
    await sourceDims(ctx, [ids[0]]);
    expect((await sourceDims(ctx, [ids[0]])).get(ids[0])).toEqual({ w: 1280, h: 720 });
    expect(f.probes).toHaveLength(1);
    clearSourceDimsCache();
    expect((await sourceDims(ctx, [ids[0]])).get(ids[0])).toEqual({ w: 1280, h: 720 });
    expect(f.probes).toHaveLength(2);
  });

  it("keeps a failed measurement too, so a broken file is not probed on every edit", async () => {
    const f = counting({ w: 0, h: 0 });
    const { ctx, ids } = await place(f.runner, [video("a.mp4")]);
    f.arm();
    expect((await sourceDims(ctx, [ids[0]])).get(ids[0])).toBeNull();
    expect((await sourceDims(ctx, [ids[0]])).get(ids[0])).toBeNull();
    expect(f.probes).toHaveLength(1);
  });

  it("measures each source once for every clip that uses it", async () => {
    const f = counting();
    const { ctx, ids } = await place(f.runner, [
      video("a.mp4", 0),
      video("a.mp4", 30),
      video("b.mp4", 60),
    ]);
    f.arm();
    const got = await sourceDims(ctx, ids);
    expect(ids.map((id) => got.get(id))).toEqual([
      { w: 1280, h: 720 },
      { w: 1280, h: 720 },
      { w: 1280, h: 720 },
    ]);
    expect(f.probes).toHaveLength(2);
  });
});

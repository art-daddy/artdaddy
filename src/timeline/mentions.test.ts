import { describe, expect, it } from "vitest";

import type { Clip, Timeline } from "./model";
import {
  buildClipMention,
  buildGapMention,
  buildMediaMention,
  buildPlayheadMention,
  buildRangeMention,
  formatTimecode,
  mentionKey,
  mentionLabel,
  mentionsNow,
  RANGE_SEMANTICS,
  type Mention,
} from "./mentions";

describe("formatTimecode", () => {
  it("formats HH:MM:SS:FF at fps", () => {
    expect(formatTimecode(0, 30)).toBe("00:00:00:00");
    expect(formatTimecode(45, 30)).toBe("00:00:01:15"); // 1s + 15 frames
    expect(formatTimecode(30 * 3661 + 7, 30)).toBe("01:01:01:07");
  });
  it("clamps negatives and rounds", () => {
    expect(formatTimecode(-5, 30)).toBe("00:00:00:00");
    expect(formatTimecode(29.6, 30)).toBe("00:00:01:00");
  });
});

describe("buildPlayheadMention", () => {
  it("carries frame, fps, and a derived timecode", () => {
    const m = buildPlayheadMention(90, 30);
    expect(m).toEqual({ kind: "playhead", frame: 90, fps: 30, timecode: "00:00:03:00" });
  });
});

describe("buildRangeMention", () => {
  it("is half-open, ordered, with derived timecodes + semantics", () => {
    const m = buildRangeMention(90, 30, 30); // reversed input
    expect(m.startFrame).toBe(30);
    expect(m.endFrame).toBe(90);
    expect(m.durationFrames).toBe(60);
    expect(m.startTimecode).toBe("00:00:01:00");
    expect(m.endTimecode).toBe("00:00:03:00");
    expect(m.durationTimecode).toBe("00:00:02:00");
    expect(m.semantics).toBe(RANGE_SEMANTICS);
  });
});

describe("buildClipMention", () => {
  it("summarises a clip in frames, omitting default speed", () => {
    const clip = {
      id: "clip_a",
      timeline_in: 10,
      timeline_out: 70,
      media_ref: "library/x.mp4",
      speed: 1,
    } as unknown as Clip;
    expect(buildClipMention(clip, "v1")).toEqual({
      kind: "clip",
      clipId: "clip_a",
      trackId: "v1",
      startFrame: 10,
      endFrame: 70,
      source: "library/x.mp4",
    });
  });
  it("keeps a non-default speed", () => {
    const clip = { id: "c", timeline_in: 0, timeline_out: 50, speed: 1.2 } as unknown as Clip;
    expect(buildClipMention(clip).speed).toBe(1.2);
  });
});

describe("buildMediaMention", () => {
  it("references a library asset by ref", () => {
    expect(buildMediaMention("library/clip_x.mp4", "hero.mp4", "video")).toEqual({
      kind: "media",
      ref: "library/clip_x.mp4",
      name: "hero.mp4",
      mediaKind: "video",
    });
  });
});

describe("mentionLabel / mentionKey", () => {
  it("labels and keys each kind", () => {
    const p = buildPlayheadMention(30, 30);
    const r = buildRangeMention(0, 60, 30);
    const c = buildClipMention({ id: "c1", timeline_in: 0, timeline_out: 30 } as unknown as Clip);
    const media = buildMediaMention("library/a.mp4", "a.mp4");
    expect(mentionLabel(p)).toContain("playhead");
    expect(mentionLabel(media)).toBe("a.mp4");
    expect(mentionKey(p)).toBe("playhead:30");
    expect(mentionKey(r)).toBe("range:0-60");
    expect(mentionKey(c)).toBe("clip:c1");
    expect(mentionKey(media)).toBe("media:library/a.mp4");
  });
});

// A mention names a clip, never a frame range (art-daddy/backlog#1044): the frames it carries are where the clip was when it
// was mentioned, and the person may move, trim or delete it before they send. What the message says is read from the
// timeline as it is when it goes.
describe("mentionsNow", () => {
  /** One track per key, each clip [id, timeline_in, timeline_out]. */
  const tl = (tracks: Record<string, [string, number, number][]>): Timeline =>
    ({
      units: "frames",
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: Object.entries(tracks).map(([id, clips], z) => ({
        id,
        kind: "video",
        z,
        clips: clips.map(([clip, tin, tout]) => ({
          id: clip,
          media_ref: `library/${clip}.mp4`,
          timeline_in: tin,
          timeline_out: tout,
        })),
      })),
    }) as unknown as Timeline;
  const before = tl({
    v1: [
      ["talk", 0, 300],
      ["beach", 300, 450],
    ],
  });
  const clipOf = (t: Timeline, id: string): Clip =>
    t.tracks.flatMap((k) => k.clips ?? []).find((c) => c.id === id)!;
  const talk = buildClipMention(clipOf(before, "talk"), "v1");
  const beach = buildClipMention(clipOf(before, "beach"), "v1");

  it("a clip moved since it was mentioned is read where it is now, and the frames it was mentioned at stay what they were", () => {
    const after = tl({
      v1: [
        ["intro", 0, 150],
        ["talk", 150, 450],
        ["beach", 450, 600],
      ],
    });
    expect(mentionsNow([talk], after)).toEqual([
      { ...talk, now: { trackId: "v1", startFrame: 150, endFrame: 450 } },
    ]);
  });

  it("a clip moved to another track, or trimmed, is read where it is now", () => {
    const moved = tl({ v1: [["beach", 300, 450]], v2: [["talk", 0, 300]] });
    expect(mentionsNow([talk], moved)[0]).toMatchObject({
      now: { trackId: "v2", startFrame: 0, endFrame: 300 },
    });
    const trimmed = tl({
      v1: [
        ["talk", 0, 240],
        ["beach", 300, 450],
      ],
    });
    expect(mentionsNow([talk], trimmed)[0]).toMatchObject({
      now: { trackId: "v1", startFrame: 0, endFrame: 240 },
    });
  });

  it("a clip deleted is gone, even when another clip now fills its frames", () => {
    const after = tl({
      v1: [
        ["talk", 0, 300],
        ["city", 300, 450],
      ],
    });
    const out = mentionsNow([talk, beach], after);
    expect(out[0]).toBe(talk);
    expect(out[1]).toEqual({ ...beach, now: "gone" });
  });

  it("when nothing moved the very same mentions come back, so the message is what it always was", () => {
    const list: Mention[] = [
      talk,
      beach,
      buildPlayheadMention(10, 30),
      buildRangeMention(0, 90, 30),
      buildMediaMention("library/a.mp4", "a.mp4"),
    ];
    expect(mentionsNow(list, before)).toBe(list);
  });

  it("a gap still empty stays; one filled, narrowed or whose track is gone is not that gap any more", () => {
    const gap = buildGapMention("v1", { start: 300, end: 450 }, 30);
    const gapped = tl({
      v1: [
        ["talk", 0, 300],
        ["beach", 450, 600],
      ],
    });
    expect(mentionsNow([gap], gapped)[0]).toBe(gap);
    const filled = tl({
      v1: [
        ["talk", 0, 300],
        ["city", 300, 450],
        ["beach", 450, 600],
      ],
    });
    const narrowed = tl({
      v1: [
        ["talk", 0, 350],
        ["beach", 450, 600],
      ],
    });
    for (const after of [filled, narrowed, tl({ v2: [["talk", 0, 300]] })])
      expect(mentionsNow([gap], after)[0]).toEqual({ ...gap, now: "gone" });
  });

  it("reading again changes nothing more, and a clip put back where it was is plain again", () => {
    const moved = tl({
      v1: [
        ["intro", 0, 150],
        ["talk", 150, 450],
      ],
    });
    const once = mentionsNow([talk], moved);
    expect(mentionsNow(once, moved)).toBe(once);
    const back = mentionsNow(once, before);
    expect(back).toEqual([talk]);
    expect(back[0]).not.toHaveProperty("now");
  });

  it("with no timeline to read, the mentions go as they were mentioned", () => {
    const list: Mention[] = [talk];
    expect(mentionsNow(list, null)).toBe(list);
    expect(mentionsNow(list, undefined)).toBe(list);
  });
});

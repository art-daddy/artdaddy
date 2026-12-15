import { describe, expect, it } from "vitest";
import fc from "fast-check";

import type { Uploaded } from "../lib/upload";
import { attachmentKind, attachmentsFromUploads, mediaKindFromName } from "./chatMedia";

describe("attachmentKind", () => {
  it("maps by mime prefix, defaulting to image", () => {
    expect(attachmentKind("video/mp4")).toBe("video");
    expect(attachmentKind("audio/mpeg")).toBe("audio");
    expect(attachmentKind("image/png")).toBe("image");
    expect(attachmentKind("application/pdf")).toBe("image");
  });
});

describe("mediaKindFromName", () => {
  it("maps by extension (case-insensitive), defaulting to image", () => {
    expect(mediaKindFromName("a.MP4")).toBe("video");
    expect(mediaKindFromName("b.wav")).toBe("audio");
    expect(mediaKindFromName("c.png")).toBe("image");
    expect(mediaKindFromName("noext")).toBe("image");
  });
});

// The one mapping from an import's result to what a message carries: the composer's attach and the start
// screen's footage both go through it, so they cannot disagree.
describe("attachmentsFromUploads", () => {
  // art-daddy/backlog#80: a linked file's library path is where it is on the person's computer, so a message never
  // carries it; the file's library id is the ref every tool takes.
  it("carries each file's library ref and its own name, never where the file is", () => {
    // What the doors' imports return (lib/upload.ts): a linked file's `path` and `rel` are where it is.
    const uploads: Uploaded[] = [
      {
        id: "media_a1a1a1a1a1a1",
        name: "beach.mp4",
        path: "C:/p/library/media_a1a1a1a1a1a1.mp4",
        rel: "library/media_a1a1a1a1a1a1.mp4",
      },
      {
        id: "media_b2b2b2b2b2b2",
        name: "take 2.mov",
        path: "D:/shoot/Asha/take 2.mov",
        rel: "D:/shoot/Asha/take 2.mov",
      },
      {
        id: "media_c3c3c3c3c3c3",
        name: "song.mp3",
        path: "/Users/user/Music/song.mp3",
        rel: "/Users/user/Music/song.mp3",
      },
      {
        id: "media_d4d4d4d4d4d4",
        name: "cover.png",
        path: "C:/p/library/media_d4d4d4d4d4d4.png",
        rel: "library/media_d4d4d4d4d4d4.png",
      },
    ];
    expect(attachmentsFromUploads(uploads)).toEqual([
      { path: "media_a1a1a1a1a1a1", kind: "video", caption: "beach.mp4" },
      { path: "media_b2b2b2b2b2b2", kind: "video", caption: "take 2.mov" },
      { path: "media_c3c3c3c3c3c3", kind: "audio", caption: "song.mp3" },
      { path: "media_d4d4d4d4d4d4", kind: "image", caption: "cover.png" },
    ]);
  });

  it("imports a subtitle but does not attach it: there is nothing for a model to look at", () => {
    expect(
      attachmentsFromUploads([
        { id: "media_s1", name: "captions.srt" },
        { id: "media_s2", name: "captions.vtt" },
        { id: "media_a1", name: "a.mp4" },
      ]),
    ).toEqual([{ path: "media_a1", kind: "video", caption: "a.mp4" }]);
    expect(attachmentsFromUploads([])).toEqual([]);
  });

  it("property: keeps the order, never invents or duplicates one, and drops only subtitles", () => {
    const ext = fc.constantFrom("mp4", "mov", "mp3", "wav", "png", "jpg", "srt", "vtt");
    const upload = fc
      .record({ stem: fc.stringMatching(/^[a-z0-9_]{1,8}$/), ext, n: fc.nat(99) })
      .map(({ stem, ext: e, n }) => ({
        id: `media_${stem}_${n}`,
        rel: `D:/Shoots/${stem}/${stem}.${e}`,
        name: `${stem}.${e}`,
      }));
    fc.assert(
      fc.property(fc.array(upload, { maxLength: 12 }), (uploads) => {
        const out = attachmentsFromUploads(uploads);
        const kept = uploads.filter((u) => !/\.(srt|vtt)$/.test(u.name));
        expect(out.map((a) => a.path)).toEqual(kept.map((u) => u.id));
        expect(out.map((a) => a.caption)).toEqual(kept.map((u) => u.name));
        for (const a of out) expect(["video", "audio", "image"]).toContain(a.kind);
        expect(JSON.stringify(out)).not.toContain("D:/Shoots");
      }),
    );
  });
});

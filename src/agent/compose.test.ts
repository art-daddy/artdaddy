import { describe, expect, it } from "vitest";

import type { Attachment } from "../api/types";
import type { Mention } from "../timeline/mentions";
import { composeModelText, STILL_IMPORTING, TIMELINE_CHANGED_NOTE } from "./compose";

describe("composeModelText", () => {
  it("returns the raw text when nothing is attached", () => {
    expect(composeModelText("hello", [], [])).toBe("hello");
  });

  it("says the timeline changed outside the chat only when told so (UJ-028)", () => {
    expect(composeModelText("how long is it?", [], [])).not.toContain(TIMELINE_CHANGED_NOTE);
    const out = composeModelText("how long is it?", [], [], { timelineChanged: true });
    expect(out.startsWith("how long is it?")).toBe(true);
    expect(out).toContain(TIMELINE_CHANGED_NOTE);
    expect(TIMELINE_CHANGED_NOTE).toContain("get_timeline");
  });

  it("renders editor-context mentions (playhead + range + clip)", () => {
    const mentions: Mention[] = [
      { kind: "playhead", frame: 120, fps: 30, timecode: "00:00:04:00" },
      {
        kind: "range",
        startFrame: 30,
        endFrame: 90,
        durationFrames: 60,
        fps: 30,
        startTimecode: "00:00:01:00",
        endTimecode: "00:00:03:00",
        durationTimecode: "00:00:02:00",
        semantics: "startInclusiveEndExclusive",
      },
      {
        kind: "clip",
        clipId: "c1",
        trackId: "v1",
        startFrame: 0,
        endFrame: 45,
        source: "library/a.mp4",
      },
    ];
    const out = composeModelText("cut here", [], mentions);
    expect(out).toContain("cut here");
    expect(out).toContain("playhead: frame 120 (00:00:04:00)");
    expect(out).toContain("range: frames [30, 90)");
    expect(out).toContain("clip c1 on track v1: frames [0, 45), source library/a.mp4");
  });

  it("lists attached assets by ref, pointing at inspect_media", () => {
    const atts: Attachment[] = [
      { path: "library/clip_abc.png", kind: "image", caption: "shot.png" },
    ];
    const out = composeModelText("look", atts, []);
    expect(out).toContain("look");
    expect(out).toContain("inspect_media");
    expect(out).toContain("image (shot.png): library/clip_abc.png");
  });

  // art-daddy/backlog#80. What the person attached is named by its ref, the one the tools take, and its own name.
  describe("attached files are named by ref and name, never by where they are", () => {
    it("names each file by its ref, calls that ref the media_ref the tools take, and keeps the order", () => {
      const out = composeModelText(
        "put these in",
        [
          { path: "media_5e2b8c1f9a07", kind: "video", caption: "beach day.mp4" },
          { path: "media_7f2a6c0e8b35", kind: "audio", caption: "calm piano.mp3" },
        ],
        [],
      );
      const lines = out.split("\n");
      const at = (l: string) => lines.indexOf(l);
      expect(at("  - video (beach day.mp4): media_5e2b8c1f9a07")).toBeGreaterThan(0);
      expect(at("  - audio (calm piano.mp3): media_7f2a6c0e8b35")).toBe(
        at("  - video (beach day.mp4): media_5e2b8c1f9a07") + 1,
      );
      expect(out).toContain("media_ref");
      expect(out).toContain("asset_id");
    });

    it("a file with no ref yet is said to be still importing, and nothing stands in for its ref", () => {
      const out = composeModelText(
        "use it",
        [{ path: "", kind: "video", caption: "big take.mp4" }],
        [],
      );
      expect(out).toContain(`  - video (big take.mp4): ${STILL_IMPORTING}`);
      expect(STILL_IMPORTING).toContain("still importing");
      expect(out).not.toMatch(/: big take\.mp4$/m);
    });

    // The account folder is the placeholder `user`; the folders under it stand for the person's own.
    it.each([
      ["Windows", "C:\\Users\\user\\OneDrive - Contoso\\Asha Verma\\Private\\beach day.mp4"],
      [
        "Windows, as the library keeps it",
        "C:/Users/user/OneDrive - Contoso/Asha Verma/Private/beach day.mp4",
      ],
      ["a network share", "\\\\nas-asha\\Asha Verma\\Private\\beach day.mp4"],
      [
        "macOS",
        "/Users/user/Library/CloudStorage/OneDrive-Contoso/Asha Verma/Private/beach day.mp4",
      ],
      ["Linux", "/home/user/Asha Verma/Private/beach day.mp4"],
    ])(
      "a file an earlier version attached by its %s path is named by its own name only",
      (_, path) => {
        const out = composeModelText("make a reel", [{ path, kind: "video", caption: null }], []);
        expect(out).toContain("  - video: beach day.mp4");
        for (const folder of [
          "Users",
          "Asha Verma",
          "OneDrive",
          "Contoso",
          "Private",
          "/home",
          "nas-asha",
        ])
          expect(out).not.toContain(folder);
      },
    );

    it("a name that looks like part of a path is still shown whole, and the person's own words are untouched", () => {
      const names = [
        "Users.mp4",
        "home.mov",
        "~$draft.mp4",
        "..intro.mp4",
        "C$ backup.mp4",
        "D：Footage.mp4",
        "OneDrive - Contoso (Private).mov",
      ];
      const typed =
        "These came from C:\\Users\\user\\Asha Verma\\Private and /home/user/clips: use them all.";
      const out = composeModelText(
        typed,
        names.map((caption, i) => ({ path: `media_00000000000${i}`, kind: "video", caption })),
        [],
      );
      expect(out.startsWith(`${typed}\n\n`)).toBe(true);
      names.forEach((name, i) =>
        expect(out).toContain(`  - video (${name}): media_00000000000${i}`),
      );
    });
  });

  it("combines text + mentions + attachments", () => {
    const out = composeModelText(
      "do it",
      [{ path: "library/a.mp4", kind: "video", caption: null }],
      [{ kind: "media", ref: "library/a.mp4", name: "a.mp4" }],
    );
    expect(out.startsWith("do it")).toBe(true);
    expect(out).toContain("media asset library/a.mp4");
    expect(out).toContain("video");
  });

  describe("the project state the app read for the model", () => {
    const BLOCK = '[Project state - read for you by the app just now]\n{"get_timeline":{}}';

    it("goes last, after the person's words and everything they attached", () => {
      const out = composeModelText(
        "cut here",
        [{ path: "library/a.mp4", kind: "video", caption: null }],
        [{ kind: "playhead", frame: 120, fps: 30, timecode: "00:00:04:00" }],
        { stateBlock: BLOCK },
      );
      expect(out.startsWith("cut here")).toBe(true);
      expect(out.endsWith(BLOCK)).toBe(true);
      expect(out.indexOf("playhead: frame 120")).toBeLessThan(out.indexOf(BLOCK));
      expect(out.indexOf("library/a.mp4")).toBeLessThan(out.indexOf(BLOCK));
    });

    it("is the fresh look, so it replaces the timeline-changed note; without one the note stays", () => {
      const both = composeModelText("how long?", [], [], {
        timelineChanged: true,
        stateBlock: BLOCK,
      });
      expect(both).toContain(BLOCK);
      expect(both).not.toContain(TIMELINE_CHANGED_NOTE);
      const noteOnly = composeModelText("how long?", [], [], { timelineChanged: true });
      expect(noteOnly).toContain(TIMELINE_CHANGED_NOTE);
      expect(noteOnly).not.toContain("[Project state");
    });

    it("an empty block adds nothing: the text is exactly what it was", () => {
      expect(composeModelText("hello", [], [], { stateBlock: "" })).toBe("hello");
    });
  });
});

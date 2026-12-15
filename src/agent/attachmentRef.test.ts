// The one rule for how an attached file is named in what the app sends (art-daddy/backlog#80), both ways: nothing of a
// folder of where the file is survives it, on Windows, macOS, Linux or a network share; and nothing legitimate is dropped:
// a ref, a file name (one that looks like part of a path included) and the project's own library copy pass as they are.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { attachmentRef } from "./attachmentRef";

/** Characters a person can put in a file or folder name, separators aside (those are what make a path). */
const nameChar = fc.constantFrom(
  ..."aAzZ09 ._-~$()[]{}#%&'+,;=@!:".split(""),
  "é",
  "日",
  "\u00a0",
  "：",
);
/** A file's own name: what the message may show. Never holds the folder mark. */
const fileName = fc
  .tuple(
    fc.string({ unit: nameChar, minLength: 1, maxLength: 12 }),
    fc.constantFrom(".mp4", ".mov", ".png", ".mp3", ".pdf", ""),
  )
  .map(([stem, ext]) => `${stem}${ext}`)
  .filter((n) => !["", ".", ".."].includes(n.trim()));
/** A folder, marked with "§" so a check can see any part of one that got through. */
const folder = fc.string({ unit: nameChar, maxLength: 10 }).map((s) => `§${s}`);
const folders = fc.array(folder, { minLength: 1, maxLength: 5 });
const drive = fc.constantFrom(..."CDEZcd".split(""));

/** Where a file can be on a person's computer, in the forms the systems and the app write it. */
const placeOnDisk = fc.oneof(
  fc.tuple(drive, folders, fileName).map(([d, f, n]) => `${d}:\\${f.join("\\")}\\${n}`),
  fc.tuple(drive, folders, fileName).map(([d, f, n]) => `${d}:/${f.join("/")}/${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `\\\\${f.join("\\")}\\${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `/${f.join("/")}/${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `~/${f.join("/")}/${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `file:///${f.join("/")}/${n}`),
  fc.tuple(drive, folders, fileName).map(([d, f, n]) => `\\\\?\\${d}:\\${f.join("\\")}\\${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `${f.join("/")}/${n}`),
  fc
    .tuple(drive, folders, fileName)
    .map(([d, f, n]) => `${d}:${f.map((x, i) => (i % 2 ? `/${x}` : `\\${x}`)).join("")}\\${n}`),
  // A folder of the person's own called library is still one of their folders.
  fc.tuple(drive, folders, fileName).map(([d, f, n]) => `${d}:/${f.join("/")}/library/${n}`),
  fc.tuple(folders, fileName).map(([f, n]) => `/${f.join("/")}/library/${n}`),
);

describe("attachmentRef", () => {
  it("property: of a file's place on disk only its own name is left, and nothing of a folder", () => {
    fc.assert(
      fc.property(placeOnDisk, (place) => {
        const name = place.split(/[\\/]/).pop()!.trim();
        const ref = attachmentRef(place);
        expect(ref).toBe(name);
        expect(ref).not.toContain("§");
      }),
      { numRuns: 500 },
    );
  });

  it("property: a ref or a file name is kept as it is, whatever it looks like", () => {
    const plain = fc.oneof(
      fileName,
      fc.string({ unit: "binary", minLength: 1, maxLength: 30 }),
      fc.stringMatching(/^(media|doc)_[0-9a-f]{12}$/),
    );
    fc.assert(
      fc.property(
        plain.filter((s) => !/[\\/]/.test(s) && !["", ".", ".."].includes(s.trim())),
        (s) => {
          expect(attachmentRef(s)).toBe(s.trim());
        },
      ),
      { numRuns: 500 },
    );
  });

  it("property: what it gives is a ref, a name or the library copy, and giving it again changes nothing", () => {
    const anything = fc.oneof(
      placeOnDisk,
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.string({ unit: fc.constantFrom(..."ab/\\. :~".split("")), maxLength: 12 }),
      fileName.map((n) => `library/${n}`),
    );
    fc.assert(
      fc.property(anything, (s) => {
        const ref = attachmentRef(s);
        if (ref === null) return;
        expect(ref).toBe(ref.trim());
        expect(["", ".", ".."]).not.toContain(ref);
        expect(!/[\\/]/.test(ref) || /^library\/[^\\/]+$/.test(ref)).toBe(true);
        expect(attachmentRef(ref)).toBe(ref);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps the app's own forms: a media id, a document ref, the project's library copy", () => {
    expect(attachmentRef("media_5e2b8c1f9a07")).toBe("media_5e2b8c1f9a07");
    expect(attachmentRef("doc_0123456789ab")).toBe("doc_0123456789ab");
    expect(attachmentRef("library/media_5e2b8c1f9a07.mp4")).toBe("library/media_5e2b8c1f9a07.mp4");
  });

  it("does not take a folder of the person's called library for the project's own copy", () => {
    expect(attachmentRef("/home/asha/library/clip.mp4")).toBe("clip.mp4");
    expect(attachmentRef("D:/Shoot/library/clip.mp4")).toBe("clip.mp4");
    expect(
      attachmentRef(
        "C:/Users/Asha/AppData/Roaming/ArtDaddy/projects/p1/library/media_5e2b8c1f9a07.mp4",
      ),
    ).toBe("media_5e2b8c1f9a07.mp4");
  });

  it("has no ref for nothing, for a folder with no file, or for a step out", () => {
    for (const none of [null, undefined, "", "   ", ".", "..", "library/..", "C:/Users/Asha/", "/"])
      expect(attachmentRef(none), String(none)).toBeNull();
    // Deeper than the library copy is not the library copy: only the name is left.
    expect(attachmentRef("library/Asha/clip.mp4")).toBe("clip.mp4");
  });
});

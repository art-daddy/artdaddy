// Every door a person can drop files on goes through one of two functions, so a file the app does not open is never dropped
// without a word. The questions: is a drop split exactly into what is imported and what is reported (nothing lost, nothing
// counted twice), does the report carry no name or path, and can a new door filter by itself and so turn files away unseen
// (a scan of the source fails on one).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const marker = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<typeof import("../api/appEvents")>()),
  reportMediaImport: (...args: unknown[]) => {
    marker.calls.push(args);
  },
}));

import {
  __heldEditorItems,
  __resetEditorEvents,
  __setImportNamesShipped,
} from "../api/editorEvents";
import { useAuth } from "../store/auth";
import { useProjectNotice } from "../store/projectNotice";
import { isKnownUnsupported, unsupportedTypeText } from "../media/formats";
import { appleDoubleLeftOut, isAppleDoubleName } from "../media/appleDouble";
import { acceptDroppedFiles, acceptDroppedPaths, MEDIA_RE } from "./upload";

const held = () => __heldEditorItems().map((h) => ({ project: h.projectId, ...h.item }));
const file = (name: string): File => new File(["x"], name);
const notice = () => useProjectNotice.getState().message;

beforeEach(() => {
  __resetEditorEvents();
  marker.calls = [];
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useProjectNotice.setState({ message: null });
});
afterEach(() => __resetEditorEvents());

describe("a drop of paths (desktop)", () => {
  it("returns the media in the order dropped, and reports each other file once, as unsupported", () => {
    const media = acceptDroppedPaths(
      [
        "C:\\v\\a.mp4",
        "C:\\v\\notes.txt",
        "/home/me/b.JPG",
        "/home/me/archive.zip",
        "C:\\v\\c.wav",
      ],
      "p1",
    );
    expect(media).toEqual(["C:\\v\\a.mp4", "/home/me/b.JPG", "C:\\v\\c.wav"]);
    expect(held()).toMatchObject([
      {
        kind: "import",
        ok: false,
        reason: "unsupported_type",
        media: "unknown",
        via: "reference",
        project: "p1",
      },
      {
        kind: "import",
        ok: false,
        reason: "unsupported_type",
        media: "unknown",
        via: "reference",
        project: "p1",
      },
    ]);
  });

  it("says nothing at all when everything dropped was media", () => {
    expect(acceptDroppedPaths(["a.mp4", "b.mov", "c.png"], "p1")).toHaveLength(3);
    expect(held()).toEqual([]);
    expect(marker.calls).toEqual([]);
    expect(notice()).toBeNull();
  });

  // art-daddy/backlog#269: a camera's .braw originals were turned away without a word a person could act on.
  it("tells the person which camera files it turned away and the video ArtDaddy takes instead", () => {
    const media = acceptDroppedPaths(
      ["D:\\Card\\A001_C001.braw", "D:\\Card\\A001_C002.braw", "D:\\Card\\sound.wav"],
      "p1",
    );
    expect(media).toEqual(["D:\\Card\\sound.wav"]);
    expect(notice()).toBe(
      `Couldn't import 2 files (A001_C001.braw, A001_C002.braw): ${unsupportedTypeText("A001_C001.braw")}`,
    );
    const text = String(notice());
    expect(text).toContain("Blackmagic RAW (.braw) files are not supported yet.");
    expect(text).toContain(
      "Use MP4 or another type ArtDaddy takes: video as MP4, M4V, MOV, WebM, MKV or AVI files",
    );
  });

  it("an empty drop is not a refusal", () => {
    expect(acceptDroppedPaths([], "p1")).toEqual([]);
    expect(held()).toEqual([]);
  });

  it("puts one marker on the whole drop, not one per file, so a folder of junk costs one beacon", () => {
    acceptDroppedPaths(
      Array.from({ length: 40 }, (_, i) => `/x/file${i}.xyz`),
      "p1",
    );
    expect(held()).toHaveLength(40);
    expect(marker.calls).toEqual([[false, "p1", "unsupported_type", "reference"]]);
  });

  it("carries no file name and no folder, only the word", () => {
    acceptDroppedPaths(
      ["C:\\Users\\me\\Documents\\Tax return 2026.pdf", "/home/me/secret project/notes.txt"],
      "p1",
    );
    const text = JSON.stringify([held(), marker.calls]);
    expect(text).not.toMatch(/Users|Documents|Tax|secret|notes|pdf|txt|home/);
  });

  it("on the start screen, where no project is open yet, still says so", () => {
    acceptDroppedPaths(["/x/readme.md"], "");
    expect(held()).toMatchObject([{ project: "", reason: "unsupported_type" }]);
    expect(marker.calls).toEqual([[false, "", "unsupported_type", "reference"]]);
  });

  it("splits any list exactly: every path is imported or reported, none both, none lost", () => {
    const names = fc.stringMatching(
      /^(\._)?[a-z]{1,6}\.(mp4|mov|png|wav|srt|txt|zip|pdf|exe|MP4|JPG)$/,
    );
    fc.assert(
      fc.property(fc.array(names, { maxLength: 30 }), (paths) => {
        __resetEditorEvents();
        useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
        useProjectNotice.setState({ message: null });
        const media = acceptDroppedPaths(paths, "p1");
        // A Mac's hidden companion file is never media, whatever its name ends in (art-daddy/backlog#746).
        const isMedia = (p: string) => MEDIA_RE.test(p) && !isAppleDoubleName(p);
        expect(media).toEqual(paths.filter(isMedia));
        expect(held().length).toBe(paths.filter((p) => !isMedia(p)).length);
        expect(media.length + held().length).toBe(paths.length);
        // The person hears of a drop exactly when a type ArtDaddy knows it cannot use, or a hidden companion file named like
        // media, was in it, and the words name the first of each. A hidden file is not called a document or a raw clip.
        const known = paths.filter(
          (p) => !isMedia(p) && !isAppleDoubleName(p) && isKnownUnsupported(p),
        );
        const hidden = paths.filter((p) => isAppleDoubleName(p) && MEDIA_RE.test(p));
        expect(notice() === null).toBe(known.length === 0 && hidden.length === 0);
        if (known.length) expect(String(notice())).toContain(known[0]);
        if (hidden.length) expect(String(notice())).toContain(hidden[0]);
      }),
      { numRuns: 150 },
    );
  });

  // art-daddy/backlog#746: a card copied on a Mac holds a hidden `._` file beside every clip, named like the clip.
  it("leaves out a Mac's hidden companion files, reports each, and tells the person once", () => {
    const media = acceptDroppedPaths(
      [
        "D:\\card\\C0001.MP4",
        "D:\\card\\._C0001.MP4",
        "D:\\card\\._C0002.MP4",
        "D:\\card\\C0002.MP4",
      ],
      "p1",
    );
    expect(media).toEqual(["D:\\card\\C0001.MP4", "D:\\card\\C0002.MP4"]);
    expect(held()).toMatchObject([
      { reason: "unsupported_type", via: "reference", project: "p1" },
      { reason: "unsupported_type", via: "reference", project: "p1" },
    ]);
    expect(marker.calls).toEqual([[false, "p1", "unsupported_type", "reference"]]);
    expect(notice()).toBe(appleDoubleLeftOut(["._C0001.MP4", "._C0002.MP4"]));
  });

  it("names a camera file it cannot use and a hidden companion file in the one notice", () => {
    acceptDroppedPaths(["D:\\Card\\A001_C001.braw", "D:\\Card\\._A001_C001.mov"], "p1");
    expect(notice()).toBe(
      `Couldn't import A001_C001.braw: ${unsupportedTypeText("A001_C001.braw")} ${appleDoubleLeftOut(["._A001_C001.mov"])}`,
    );
  });
});

describe("a drop of files (the browser)", () => {
  it("leaves out a Mac's hidden companion file the browser hands over", () => {
    const keep = file("C0001.MP4");
    expect(acceptDroppedFiles([file("._C0001.MP4"), keep], "p1")).toEqual([keep]);
    expect(held()).toMatchObject([{ reason: "unsupported_type", via: "copy", project: "p1" }]);
    expect(notice()).toBe(appleDoubleLeftOut(["._C0001.MP4"]));
  });

  it("returns the media files and reports the others, as ones that would have been copied", () => {
    const keep = [file("clip.mp4"), file("song.mp3")];
    const media = acceptDroppedFiles([keep[0], file("notes.txt"), keep[1]], "p1");
    expect(media).toEqual(keep);
    expect(held()).toMatchObject([{ reason: "unsupported_type", via: "copy", project: "p1" }]);
    expect(marker.calls).toEqual([[false, "p1", "unsupported_type", "copy"]]);
    expect(notice()).toBe(`Couldn't import notes.txt: ${unsupportedTypeText("notes.txt")}`);
  });

  it("carries no file name", () => {
    acceptDroppedFiles([file("My Holiday Film.docx")], "p1");
    expect(JSON.stringify([held(), marker.calls])).not.toMatch(/Holiday|Film|docx/);
  });
});

// art-daddy/backlog#340: the owner's yes of 2 Dec 2026 to recording the type and name of a file that did not come in, held
// until both privacy documents say so. With the build's switch on, as the commit that turns it on will have it.
describe("once the build tells a refused file's own name and type", () => {
  beforeEach(() => __setImportNamesShipped(true));

  it("each refused path says its own name and type, never its folder or drive; the marker still says only the word", () => {
    const media = acceptDroppedPaths(
      [
        "C:\\Users\\me\\Documents\\Tax return 2026.PDF",
        "C:\\v\\a.mp4",
        "/home/me/secret project/notes.txt",
        "D:\\Card\\A001_C001.braw",
      ],
      "p1",
    );
    expect(media).toEqual(["C:\\v\\a.mp4"]);
    expect(held().map((h) => [h.name, h.ext])).toEqual([
      ["Tax return 2026.PDF", "pdf"],
      ["notes.txt", "txt"],
      ["A001_C001.braw", "braw"],
    ]);
    expect(JSON.stringify(held())).not.toMatch(/Users|Documents|home|secret|Card|C:|D:/);
    expect(marker.calls).toEqual([[false, "p1", "unsupported_type", "reference"]]);
  });

  it("a file the browser hands over says its own name and type", () => {
    acceptDroppedFiles([file("My Holiday Film.docx")], "p1");
    expect(held()).toMatchObject([
      { reason: "unsupported_type", via: "copy", name: "My Holiday Film.docx", ext: "docx" },
    ]);
  });

  it("a dropped folder is turned away like a file and says its own name, never the folders above it", () => {
    acceptDroppedPaths(["C:\\Users\\me\\Wedding 2026", "/home/me/Footage/"], "p1");
    expect(held().map((h) => [h.name, h.ext])).toEqual([
      ["Wedding 2026", undefined],
      [undefined, undefined],
    ]);
    expect(JSON.stringify(held())).not.toMatch(/Users|\bme\b|home|Footage/);
  });
});

describe("no door turns files away by itself", () => {
  const SRC = join(__dirname, "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === "node_modules" ? [] : sources(full);
      return /\.(ts|tsx)$/.test(name) &&
        !/\.(test|e2e|smoke)\./.test(name) &&
        !name.startsWith("__")
        ? [full]
        : [];
    });
  const rel = (full: string): string => relative(SRC, full).split(sep).join("/");
  const ALL = sources(SRC).map((full) => ({ file: rel(full), text: readFileSync(full, "utf8") }));

  it("only lib/upload.ts filters by the media pattern; a door that did would drop files unseen", () => {
    // From `.filter(` to the end of the statement: the arrow's own parentheses must not end the scan early.
    const offenders = ALL.filter(
      (s) =>
        s.file !== "lib/upload.ts" && /\.filter\([^;{}]*\b(MEDIA_RE|isMediaFile)\b/.test(s.text),
    ).map((s) => s.file);
    expect(
      offenders,
      "these files filter dropped files by MEDIA_RE/isMediaFile themselves: use acceptDroppedPaths/acceptDroppedFiles (lib/upload.ts)",
    ).toEqual([]);
  });

  it("the scan itself sees the idioms a door used (so it cannot pass by never matching)", () => {
    const idiom = /\.filter\([^;{}]*\b(MEDIA_RE|isMediaFile)\b/;
    for (const door of [
      "const media = d.paths.filter((p) => MEDIA_RE.test(p));",
      "const files = [...(e.dataTransfer.files ?? [])].filter((f) => MEDIA_RE.test(f.name));",
      "const media = files.filter((f) => isMediaFile(f.name));",
      "Array.from(e.dataTransfer.files)\n  .filter((f) => MEDIA_RE.test(f.name))\n  .map(x)",
    ])
      expect(door).toMatch(idiom);
    // ...and does not flag the uses that are not a door: a name being classified for an icon.
    for (const notADoor of [
      "else if (MEDIA_RE.test(n.name)) out.push(n);",
      "const media = MEDIA_RE.test(node.name);",
    ])
      expect(notADoor).not.toMatch(idiom);
  });

  it("every file that receives a drop uses the helper for it", () => {
    const receivers = ALL.filter(
      (s) =>
        s.file !== "lib/osDrop.ts" &&
        s.file !== "lib/upload.ts" &&
        (/\bonOsDrop\(/.test(s.text) || /dataTransfer\??\.files/.test(s.text)),
    );
    expect(receivers.map((s) => s.file).sort()).toEqual([
      "components/ChatView.tsx",
      "components/FileTree.tsx",
      "components/ProjectPicker.tsx",
      "components/StageEmpty.tsx",
      "components/TimelineEditor.tsx",
    ]);
    for (const s of receivers) {
      const wantsPaths = /\bonOsDrop\(/.test(s.text);
      const wantsFiles = /dataTransfer\??\.files/.test(s.text);
      // TimelineEditor passes a lane drop's files to its own importFiles, which is where the helper is.
      if (wantsPaths)
        expect(s.text, `${s.file} receives dropped paths`).toMatch(/acceptDroppedPaths\(/);
      if (wantsFiles)
        expect(s.text, `${s.file} receives dropped files`).toMatch(/acceptDroppedFiles\(/);
    }
  });
});

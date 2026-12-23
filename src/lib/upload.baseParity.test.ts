// The name box and the drop doors, against what they did at b1281cb (before any type check was added to them,
// art-daddy/artdaddy#64): every name they do not refuse by type must take the same path now as then. Then, a picked
// file was filed by its extension, else as a video that ffmpeg opens by what it holds; a dropped one came in only with a
// media extension, and the rest were recorded and turned away without a word. Only the types ArtDaddy knows it cannot
// use (camera raw, LUTs, documents) are refused and named now, and they are not in these tables.
//
// This file imports nothing b1281cb lacked, so it runs unchanged against that commit's lib/upload.ts, media/formats.ts and
// tools/import.ts: it passes there, which is what makes it a statement about the old behaviour and not about the new code.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<typeof import("../api/appEvents")>()),
  reportMediaImport: () => {},
}));

import { __heldEditorItems, __resetEditorEvents } from "../api/editorEvents";
import { AUDIO_EXTS, IMAGE_EXTS, SUBTITLE_EXTS, VIDEO_EXTS, kindOf } from "../media/formats";
import { useAuth } from "../store/auth";
import { useProjectNotice } from "../store/projectNotice";
import type { ProjectStoreAccess } from "../tools/store";
import {
  acceptDroppedFiles,
  acceptDroppedPaths,
  importFile,
  importFileByReference,
} from "./upload";

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
/** A valid MP4's first boxes: ftyp (isom), its index (moov), then the media. */
const MP4 = [
  ...[0, 0, 0, 24, ...ascii("ftypisom"), 0, 0, 2, 0, ...ascii("isomiso2")],
  ...[0, 0, 0, 8, ...ascii("moov"), 0, 0, 0, 16, ...ascii("mdat"), 1, 2, 3, 4, 5, 6, 7, 8],
];
/** The review's repro: the same MP4 behind a 24-byte metadata box (size, `uuid`, a 16-byte id). */
const UUID_MP4 = [
  0,
  0,
  0,
  24,
  ...ascii("uuid"),
  ...Array.from({ length: 16 }, (_, i) => i),
  ...MP4,
];
const ZIP = [0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0];
const TEXT = ascii("shot list\nwide, then close\n");

/** A store whose files hold `bytes`, and the kind of every row it was asked to file. */
function holding(bytes: number[]) {
  const catalog = new Map<string, string>();
  const filed: { filename: string; kind: string }[] = [];
  const store = {
    projectDir: "C:/proj",
    writeBytesAtomic: async () => {},
    readBytes: async () => new Uint8Array(bytes),
    exists: async (p: string) => catalog.has(p),
    existsSure: async (p: string) => catalog.has(p),
    readText: async (p: string) => {
      const text = catalog.get(p);
      if (text === undefined) throw new Error(`ENOENT ${p}`);
      return text;
    },
    writeText: async (p: string, c: string) => void catalog.set(p, c),
    writeTextAtomic: async (p: string, c: string) => {
      catalog.set(p, c);
      filed.push(...(JSON.parse(c) as { clips: { filename: string; kind: string }[] }).clips);
      return true;
    },
    readJson: async (_p: string, fallback: unknown) => fallback,
  } as unknown as ProjectStoreAccess;
  return { store, filed };
}
const file = (name: string, bytes: number[]) =>
  ({ name, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as File;
const notice = () => useProjectNotice.getState().message;
const refusals = () => __heldEditorItems().filter((h) => h.item.reason === "unsupported_type");

beforeEach(() => {
  __resetEditorEvents();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  useProjectNotice.setState({ message: null });
});

// [name, what the file holds, the kind b1281cb filed it as]. Not an SVG: b1281cb filed a picked `.svg` as a video,
// and it is a picture drawn into a PNG now (art-daddy/backlog#338), a change on purpose that src/tools/import.test.ts
// holds instead.
const PICKED: [string, number[], string][] = [
  ["footage", UUID_MP4, "video"], // the review's uuid-box MP4
  ["footage", MP4, "video"],
  ["clip.mp4.backup", MP4, "video"],
  [".mp4", MP4, "video"],
  ["tape.mts", MP4, "video"],
  ["notes.docx", ZIP, "video"],
  ["archive.zip", ZIP, "video"],
  ["readme", TEXT, "video"],
  ["photo.cr2", TEXT, "video"],
  ...[...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS, ...SUBTITLE_EXTS]
    .filter((ext) => ext !== "svg")
    .map((ext): [string, number[], string] => [`a.${ext}`, [1], String(kindOf(`a.${ext}`))]),
];

describe("a file picked through the name box comes in as it did at b1281cb", () => {
  it("the table holds the 31 extensions ArtDaddy takes, each with its own kind", () => {
    expect(PICKED.filter(([n]) => n.startsWith("a."))).toHaveLength(31);
    expect(PICKED.filter(([, , k]) => k === "null")).toEqual([]);
  });

  it.each(PICKED)("%s, linked in place and copied in", async (name, bytes, kind) => {
    const { store, filed } = holding(bytes);
    await expect(importFileByReference("proj", `D:/card/${name}`, store)).resolves.toMatchObject({
      name,
    });
    await expect(importFile("proj", file(name, bytes), store)).resolves.toMatchObject({ name });
    expect([...new Set(filed.map((r) => `${r.filename}: ${r.kind}`))]).toEqual([
      `${name}: ${kind}`,
    ]);
    expect(notice()).toBeNull();
    expect(refusals()).toEqual([]);
  });
});

// [path, whether b1281cb took it in]
const DROPPED: [string, boolean][] = [
  ["D:\\card\\footage", false],
  ["D:\\card\\clip.mp4.backup", false],
  ["D:\\card\\.mp4", true],
  ["E:\\Tapes\\tape.mts", false],
  ["D:\\docs\\notes.docx", false],
  ["D:\\docs\\archive.zip", false],
  ["D:\\docs\\readme", false],
  ["D:\\Footage\\Shoot day 1\\", false],
  ["D:\\card\\take.MP4", true],
  ["D:\\card\\photo.cr2", false],
];

describe("a drop of anything but a known unsupported type goes as it did at b1281cb", () => {
  const taken = DROPPED.filter(([, ok]) => ok).map(([p]) => p);
  const left = DROPPED.length - taken.length;

  it("paths: the media come in, the rest are recorded and turned away without a word", () => {
    expect(
      acceptDroppedPaths(
        DROPPED.map(([p]) => p),
        "p1",
      ),
    ).toEqual(taken);
    expect(refusals()).toHaveLength(left);
    expect(notice()).toBeNull();
  });

  it("files: the same, one by one and all at once", () => {
    const name = (p: string) =>
      p
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop()!;
    for (const [p, ok] of DROPPED) {
      expect(acceptDroppedFiles([file(name(p), [1])], "p1"), p).toHaveLength(ok ? 1 : 0);
      expect(notice(), p).toBeNull();
    }
    __resetEditorEvents();
    useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
    expect(
      acceptDroppedFiles(
        DROPPED.map(([p]) => file(name(p), [1])),
        "p1",
      ),
    ).toHaveLength(taken.length);
    expect(refusals()).toHaveLength(left);
    expect(notice()).toBeNull();
  });
});

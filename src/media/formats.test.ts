// One list of supported formats, and proof there is only one.
//
// There were nine, and they disagreed: `avi` was a video to the chat composer but rejected by
// import; `tiff` was inspectable but unimportable; `opus` was known to a single module. None
// of those is visible in use — the file is just quietly ignored — so the drift is pinned here
// rather than left to be discovered by a user.
//
// mediaKind.guard.test.ts already forbids a module CLASSIFYING by extension regex, but it
// matched only regex literals, so `new Set([".mp4", ...])` walked straight past it. This
// catches the list itself, in whatever shape it is written.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import {
  acceptedMediaSummary,
  AUDIO_EXTS,
  filesInWords,
  IMAGE_EXTS,
  isKnownUnsupported,
  kindFromContent,
  SUBTITLE_EXTS,
  unsupportedMediaMessage,
  unsupportedTypeText,
  VIDEO_EXTS,
  extOf,
  kindOf,
  needsPreviewProxy,
} from "./formats";

const SRC = join(__dirname, "..");
/** Only the registry may enumerate extensions; everything else asks it. */
const OWNER = "media/formats.ts";
/** Lists of something ELSE that happen to read like extensions. */
const NOT_EXTENSIONS = new Map<string, RegExp>([
  [
    "preview/mediaProxy.ts",
    // ffprobe's CONTAINER names for the ISOBMFF family, compared against a probe result.
    /WEB_CONTAINER_OK/,
  ],
  [
    "timeline/aac48k.smoke.e2e.ts",
    // OUTPUT extensions ffmpeg is asked to WRITE, to measure which ones default to AAC: a
    // deliberately wide universe of muxers, not a list of media the app opens.
    /^\s*\.\.\.\["/,
  ],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules") walk(p, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe("supported media formats", () => {
  // The baseline a desktop NLE is expected to clear: every container/codec a user can drag in
  // from Finder or Explorer. Extras (webm/mkv/avi, ogg/opus, gif/bmp/avif) are ours on top.
  it("accepts every format a desktop NLE is expected to open", () => {
    const baseline: Record<string, string> = {
      mov: "video",
      mp4: "video",
      m4v: "video",
      mp3: "audio",
      wav: "audio",
      aac: "audio",
      m4a: "audio",
      aiff: "audio",
      aif: "audio",
      aifc: "audio",
      caf: "audio",
      flac: "audio",
      png: "image",
      jpg: "image",
      jpeg: "image",
      tiff: "image",
      heic: "image",
      webp: "image",
    };
    const missing = Object.entries(baseline).filter(([ext, kind]) => kindOf(`x.${ext}`) !== kind);
    expect(
      missing,
      `these are part of the expected baseline but not supported: ${JSON.stringify(missing)}`,
    ).toEqual([]);
  });

  it("classifies by the file's own extension, case and path irrelevant", () => {
    expect(kindOf("C:/Users/me/My Clip.MP4")).toBe("video");
    expect(kindOf("/tmp/a.b.c/track.FLAC")).toBe("audio");
    expect(kindOf("shot.HEIC")).toBe("image");
    // The failure direction: not-media stays not-media, and a bare library id has no
    // extension to read — classifying one here is the bug mediaKind.guard.test.ts exists for.
    expect(kindOf("notes.txt")).toBeNull();
    expect(kindOf("media_9a07ca3d8344")).toBeNull();
    expect(extOf("media_9a07ca3d8344")).toBe("");
  });

  it("knows which media the preview can decode ITSELF and which needs a proxy", () => {
    // mp4box reads ISOBMFF only; everything else has to be transcoded to be previewable.
    expect(needsPreviewProxy("a.mp4")).toBe(false);
    expect(needsPreviewProxy("a.mov")).toBe(false);
    expect(needsPreviewProxy("a.webm")).toBe(true);
    expect(needsPreviewProxy("a.mkv")).toBe(true);
    expect(needsPreviewProxy("a.avi")).toBe(true);
    // createImageBitmap has no TIFF/HEIC decoder.
    expect(needsPreviewProxy("a.png")).toBe(false);
    expect(needsPreviewProxy("a.heic")).toBe(true);
    expect(needsPreviewProxy("a.tiff")).toBe(true);
    // Audio is conformed per clip window by ffmpeg, so no container needs a stand-in.
    expect(AUDIO_EXTS.every((e) => !needsPreviewProxy(`a.${e}`))).toBe(true);
  });

  it("no other module keeps its own list of media extensions", () => {
    // A LIST, in whatever syntax: three or more extensions each introduced by a quote or a
    // dot and joined by `|` or `,` — which catches `/\.(mp4|mov|webm)$/`, `[".mp4", ".mov"]`
    // and `["mp4","mov"]` alike, while leaving alone the prose, ffmpeg/yt-dlp argument
    // strings and filename templates that merely happen to name a format.
    const ext = [...VIDEO_EXTS, ...IMAGE_EXTS, ...AUDIO_EXTS].join("|");
    const item = `["'.]\\.?(?:${ext})\\b["']?`;
    const quotedList = `(?:${item}\\s*[|,]\\s*){2,}${item}`;
    // ...and the bare regex form `(png|jpeg|gif)`, which has no quotes or dots to key on.
    // ClipThumbnail carried one of these and the quoted-only pattern walked straight past it.
    const bareAlternation = `(?:\\b(?:${ext})\\b\\|){2,}\\b(?:${ext})\\b`;
    const listOfThree = new RegExp(`(?:${quotedList})|(?:${bareAlternation})`, "i");
    // ...and the same list written ONE ENTRY PER LINE, which every pattern above reads a line at a
    // time and so never sees. timeline/helpers.ts kept exactly that (`new Set([\n ".png",\n ...`),
    // without .heic or .heif, and add_clips recorded every iPhone photo as a VIDEO clip.
    const extLine = new RegExp(`^\\s*["']\\.?(?:${ext})["'],?\\s*$`, "i");
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
      if (rel === OWNER) continue;
      const lines = readFileSync(file, "utf8").split("\n");
      for (const line of lines) {
        if (NOT_EXTENSIONS.get(rel)?.test(line)) continue;
        if (listOfThree.test(line)) offenders.push(`${rel}: ${line.trim().slice(0, 90)}`);
      }
      for (let i = 0; i < lines.length;) {
        let j = i;
        while (j < lines.length && extLine.test(lines[j])) j++;
        if (j - i >= 3) {
          // Judged by the declaration the run belongs to: the nearest line above it.
          const head =
            lines
              .slice(0, i)
              .reverse()
              .find((l) => l.trim()) ?? "";
          if (!NOT_EXTENSIONS.get(rel)?.test(head))
            offenders.push(
              `${rel}:${i + 1}: a ${j - i}-line list under '${head.trim().slice(0, 60)}'`,
            );
        }
        i = Math.max(j, i + 1);
      }
    }
    expect(
      offenders,
      `These enumerate media extensions themselves and will drift from ${OWNER}. ` +
        `Import VIDEO_EXTS/IMAGE_EXTS/AUDIO_EXTS or call kindOf() instead.`,
    ).toEqual([]);
    // Reads every source file: ~0.1 s alone, over vitest's 5 s default under a full parallel run.
  }, 30_000);
});

// What import_media tells a caller it cannot import. Agents asked for a colour LUT, an SVG, a markdown file and names
// with no extension (24 of 98 calls in four weeks failed that way) and were told only "couldn't infer a supported media
// type". The message must say why, and what IS accepted, and what it says must be what the importer accepts.
describe("what import_media says about a file it cannot import", () => {
  const parsed = (): Record<string, string[]> =>
    Object.fromEntries(
      acceptedMediaSummary()
        .split("; ")
        .map((part) => {
          const [kind, list] = part.split(": ");
          return [kind, list.split(", ")];
        }),
    );

  it("lists exactly what the importer accepts, taken from the one list", () => {
    expect(parsed()).toEqual({
      video: [...VIDEO_EXTS],
      images: [...IMAGE_EXTS],
      audio: [...AUDIO_EXTS],
      subtitles: [...SUBTITLE_EXTS],
    });
    // ...and every one of them is a thing kindOf accepts: the message cannot offer a type the importer refuses.
    for (const list of Object.values(parsed()))
      for (const e of list) expect(kindOf(`file.${e}`), e).not.toBeNull();
  });

  it("says why a colour LUT, an SVG, a document and a Lottie animation are not accepted", () => {
    expect(unsupportedMediaMessage("grade.cube")).toMatch(
      /\.cube file.*colour lookup table.*cannot be imported yet/,
    );
    expect(unsupportedMediaMessage("logo.svg")).toMatch(/\.svg file.*convert it to PNG/);
    expect(unsupportedMediaMessage("README.md")).toMatch(/\.md file.*text document/);
    expect(unsupportedMediaMessage("spin.lottie")).toMatch(
      /\.lottie file.*Lottie animations are not supported/,
    );
  });

  it("says a name with no extension has none, and how to fix it", () => {
    for (const name of ["footage", ".hidden", "clip.", ""]) {
      const text = unsupportedMediaMessage(name);
      expect(text, name).toContain("has no file extension");
      expect(text).toContain("source.mimeType");
    }
  });

  it("names a file of a type it has never heard of by its own extension, case and path irrelevant", () => {
    expect(unsupportedMediaMessage("C:\\Users\\me\\Downloads\\Archive.ZIP")).toContain(".zip file");
    expect(unsupportedMediaMessage("a.tar.gz")).toContain(".gz file");
  });

  it("always names the file and always lists what is accepted, whatever it is given", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (name) => {
        const text = unsupportedMediaMessage(name);
        expect(text).toContain(`'${name}'`);
        expect(text).toContain(acceptedMediaSummary());
      }),
      { numRuns: 200 },
    );
  });

  it("gives an agent the very words a person is given about the same file (art-daddy/backlog#269)", () => {
    for (const name of ["A001_C002.braw", "take.R3D", "clip.mts", "grade.cube", "notes.pdf"])
      expect(unsupportedMediaMessage(name), name).toContain(unsupportedTypeText(name));
  });
});

// A camera's raw originals (.braw) were refused at import with nothing a person could act on, and they left
// (art-daddy/backlog#269). Every refusal of a type ArtDaddy does not take must say that the type is not supported yet,
// which video it does take (from the one list, never a typed copy) and how to get a copy it takes.
describe("what a person is told about a type ArtDaddy does not take", () => {
  const unsupportedExt = fc
    .stringMatching(/^[a-z0-9]{1,6}$/)
    .filter((e) => kindOf(`x.${e}`) === null);
  /** The video list as the text gives it, read back: ".mp4, .m4v, ... or .avi". */
  const videoListOf = (text: string): string[] => {
    const m = /takes video in (.+?) files/.exec(text);
    return m ? m[1].split(/, | or /) : [];
  };

  it("says the type is not supported yet and lists exactly the video the importer takes, read from its list", () => {
    fc.assert(
      fc.property(unsupportedExt, (ext) => {
        const text = unsupportedTypeText(`clip.${ext}`);
        expect(text).toContain("not supported yet");
        expect(videoListOf(text)).toEqual(VIDEO_EXTS.map((e) => `.${e}`));
      }),
      { numRuns: 200 },
    );
    // ...and every format it offers is one the importer takes as video.
    for (const e of videoListOf(unsupportedTypeText("A001.braw")))
      expect(kindOf(`x${e}`), e).toBe("video");
  });

  it("tells someone with a camera's raw files to export a ProRes or H.264 copy with the camera maker's software", () => {
    for (const [name, label] of [
      ["A001_C002.braw", "Blackmagic RAW (.braw)"],
      ["D:\\Card\\CLIP.BRAW", "Blackmagic RAW (.braw)"],
      ["A001_C002_0101AB.R3D", "REDCODE RAW (.r3d)"],
      ["clip.crm", "Canon Cinema RAW Light (.crm)"],
    ]) {
      const text = unsupportedTypeText(name);
      expect(text, name).toContain(`${label} files are not supported yet.`);
      expect(text, name).toContain(
        "Export a ProRes or H.264 (MP4) copy with your camera maker's free software",
      );
    }
  });

  it("gives any other type the general way to a copy, never the camera maker's", () => {
    for (const name of ["clip.mts", "broadcast.MXF", "old.wmv", "song.wma"]) {
      const text = unsupportedTypeText(name);
      expect(text, name).toContain(`.${extOf(name)} files are not supported yet.`);
      expect(text, name).toContain("with the app or device that made it");
      expect(text, name).not.toContain("camera maker");
    }
    fc.assert(
      fc.property(unsupportedExt, (ext) => {
        const text = unsupportedTypeText(`clip.${ext}`);
        expect(text.includes("camera maker")).toBe(["braw", "r3d", "crm", "ari"].includes(ext));
      }),
      { numRuns: 200 },
    );
  });

  it("names every type of a mixed refusal, and the camera's way when one of them is camera raw", () => {
    const text = unsupportedTypeText(["A001.braw", "A001.xml", "A002.braw"]);
    expect(text).toContain("Blackmagic RAW (.braw) and .xml files are not supported yet.");
    expect(text).toContain("camera maker's free software");
    // A folder of many kinds names four and counts the rest, so the notice stays readable.
    const many = unsupportedTypeText(["a.aa", "b.bb", "c.cc", "d.dd", "e.ee", "f.ff"]);
    expect(many).toContain(".aa, .bb, .cc, .dd and 2 other file types are not supported yet.");
  });

  it("says a folder or a name with no extension is not taken this way, and still lists the video it takes", () => {
    const text = unsupportedTypeText(["Shoot day 1"]);
    expect(text).toContain("Folders and files with no extension can't be brought in this way");
    expect(text).not.toContain("not supported yet");
    expect(videoListOf(text)).toEqual(VIDEO_EXTS.map((e) => `.${e}`));
  });

  it("gives a file named after one of JavaScript's own object members the plain words", () => {
    for (const name of ["x.constructor", "x.__proto__"]) {
      for (const text of [unsupportedTypeText(name), unsupportedMediaMessage(name)]) {
        expect(text, name).not.toMatch(/function|native code|\[object/);
        expect(text, name).toContain(`.${extOf(name)} files are not supported yet.`);
        expect(text, name).toContain("with the app or device that made it");
      }
    }
  });

  it("names up to three files and counts the rest", () => {
    expect(filesInWords(["a.braw"])).toBe("a.braw");
    expect(filesInWords(["a.braw", "b.braw"])).toBe("2 files (a.braw, b.braw)");
    expect(filesInWords(["a", "b", "c", "d", "e"])).toBe("5 files (a, b, c and 2 more)");
  });
});

// A file whose name does not say what it is (`footage`, `clip.mp4.backup`) is judged by its own first bytes, the head the
// import's probe reads: what a format's signature says it is, and nothing for a file that is no media.
describe("what a file is by its content", () => {
  const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const head = (...parts: (number | string | number[])[]): Uint8Array =>
    new Uint8Array(
      parts.flatMap((p) => (typeof p === "string" ? ascii(p) : typeof p === "number" ? [p] : p)),
    );
  const box = (size: number, type: string, ...rest: (number | string)[]) =>
    head(0, 0, 0, size, type, ...rest);
  /** A transport stream's packets: a sync byte at the start of each, after `stamp` bytes. */
  const packets = (stamp: number) => {
    const b = new Uint8Array(3 * (188 + stamp));
    for (let k = 0; k < 3; k++) b[stamp + k * (188 + stamp)] = 0x47;
    return b;
  };

  it.each([
    ["an MP4", box(24, "ftypisom", 0, 0, 2, 0, "isomiso2"), "video"],
    ["a QuickTime movie", box(20, "ftypqt  ", 0, 0, 0, 0, "qt  "), "video"],
    ["an old QuickTime movie with no ftyp", box(8, "wide"), "video"],
    ["an iTunes sound file", box(20, "ftypM4A ", 0, 0, 0, 0, "M4A "), "audio"],
    ["an iPhone photo", box(24, "ftypheic", 0, 0, 0, 0, "mif1heic"), "image"],
    ["an AVIF picture", box(20, "ftypavif", 0, 0, 0, 0, "avif"), "image"],
    ["a Matroska or WebM file", head(0x1a, 0x45, 0xdf, 0xa3, 0x01), "video"],
    ["an AVI", head("RIFF", 0, 0, 0, 0, "AVI LIST"), "video"],
    ["a WMV", head(0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11), "video"],
    ["a camcorder's .mts", packets(4), "video"],
    ["a broadcast transport stream", packets(0), "video"],
    ["a WAV", head("RIFF", 0, 0, 0, 0, "WAVEfmt "), "audio"],
    ["an MP3 with a tag", head("ID3", 4, 0), "audio"],
    ["an MP3 without one", head(0xff, 0xfb, 0x90, 0x44), "audio"],
    ["an AAC stream", head(0xff, 0xf1, 0x50, 0x80), "audio"],
    ["a FLAC", head("fLaC"), "audio"],
    ["an Ogg", head("OggS", 0), "audio"],
    ["an AIFF", head("FORM", 0, 0, 0, 0, "AIFF"), "audio"],
    ["a PNG", head(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image"],
    ["a JPEG", head(0xff, 0xd8, 0xff, 0xe0), "image"],
    ["a GIF", head("GIF89a"), "image"],
    ["a WebP", head("RIFF", 0, 0, 0, 0, "WEBPVP8 "), "image"],
    ["a BMP", head("BM", 0x36, 0, 0, 0, 0, 0, 0, 0), "image"],
    ["a TIFF", head("II*", 0), "image"],
    ["WebVTT captions", head("WEBVTT\n\n"), "subtitle"],
    ["SRT captions", head("1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n"), "subtitle"],
  ])("%s", (_, bytes, kind) => {
    expect(kindFromContent(bytes)).toBe(kind);
  });

  it.each([
    ["a text file", head("shot list\nwide, then close\n")],
    ["a UTF-16 text, whose mark looks like a sound frame", head(0xff, 0xfe, 0x48, 0, 0x69, 0)],
    ["a text that starts with BM", head("BMX notes for the edit")],
    ["a camera's raw photo in an ISO box", box(24, "ftypcrx ", 0, 0, 0, 1, "crx isom")],
    ["a RIFF that is neither video, sound nor a picture", head("RIFF", 0, 0, 0, 0, "CDDA")],
    ["nothing at all", head()],
  ])("not %s", (_, bytes) => {
    expect(kindFromContent(bytes)).toBeNull();
  });

  it("answers a kind or nothing for any bytes at all, and never throws", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 600 }), (bytes) => {
        expect([null, "video", "image", "audio", "subtitle"]).toContain(kindFromContent(bytes));
      }),
      { numRuns: 500 },
    );
  });

  it("knows by name only the types it can never use", () => {
    for (const name of ["A001.braw", "a.R3D", "c.crm", "f.ari", "grade.cube", "notes.pdf"])
      expect(isKnownUnsupported(name), name).toBe(true);
    for (const name of ["footage", "clip.mp4.backup", ".mp4", "tape.mts", "clip.mp4"])
      expect(isKnownUnsupported(name), name).toBe(false);
  });
});

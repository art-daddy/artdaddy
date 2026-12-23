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
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";
import {
  acceptedMediaSummary,
  AUDIO_EXTS,
  filesInWords,
  IMAGE_EXTS,
  isKnownUnsupported,
  SUBTITLE_EXTS,
  unsupportedMediaMessage,
  unsupportedTypeText,
  VIDEO_EXTS,
  VIDEO_FORMAT_NAMES,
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
    // createImageBitmap has no TIFF/HEIC decoder, and an SVG is drawn once into a PNG every consumer reads.
    expect(needsPreviewProxy("a.png")).toBe(false);
    expect(needsPreviewProxy("a.heic")).toBe(true);
    expect(needsPreviewProxy("a.tiff")).toBe(true);
    expect(needsPreviewProxy("logo.SVG")).toBe(true);
    // Audio is conformed per clip window by ffmpeg, so no container needs a stand-in.
    expect(AUDIO_EXTS.every((e) => !needsPreviewProxy(`a.${e}`))).toBe(true);
  });

  it(
    "no other module keeps its own list of media extensions",
    async () => {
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
      const files = walk(SRC);
      const read = await readAhead(files);
      for (const file of files) {
        const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
        if (rel === OWNER) continue;
        const lines = read(file).split("\n");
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
      // Reads every source file: ~0.1 s alone, and over 30 s in a release lane on a busy PC (busyPc.ts).
    },
    HANG_TIMEOUT_MS,
  );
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

  it("says why a colour LUT, a document and a Lottie animation are not accepted", () => {
    expect(unsupportedMediaMessage("grade.cube")).toMatch(
      /\.cube file.*colour lookup table.*cannot be imported yet/,
    );
    expect(unsupportedMediaMessage("README.md")).toMatch(/\.md file.*text document/);
    expect(unsupportedMediaMessage("spin.lottie")).toMatch(
      /\.lottie file.*Lottie animations are not supported/,
    );
  });

  // An SVG was refused here, with "convert it to PNG first", until art-daddy/backlog#338: it is a picture now, drawn
  // into a PNG at import (media/svgPicture.ts), so nothing may still call it unsupported.
  it("takes an SVG as a picture, and no longer has words for refusing one", () => {
    expect(kindOf("logo.svg")).toBe("image");
    expect(kindOf("C:\\Art\\LOGO.SVG")).toBe("image");
    expect(isKnownUnsupported("logo.svg")).toBe(false);
    expect(acceptedMediaSummary()).toMatch(/images: [^;]*\bsvg\b/);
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
// (art-daddy/backlog#269). Every refusal of a type ArtDaddy does not take must say that the type is not supported yet and
// which video it does take (from the one list, never a typed copy), in words a person knows: the types by name (MP4,
// WebM), never a codec (art-daddy/artdaddy#64). For footage that list is the way forward, MP4 first; how to get such a
// file is the person's own business, so the text gives no way to convert one.
describe("what a person is told about a type ArtDaddy does not take", () => {
  const unsupportedExt = fc
    .stringMatching(/^[a-z0-9]{1,6}$/)
    .filter((e) => kindOf(`x.${e}`) === null);
  /** The video list as the text gives it, read back: "MP4, M4V, ... or AVI". */
  const videoListOf = (text: string): string[] => {
    const m = /video as (.+?) files/.exec(text);
    return m ? m[1].split(/, | or /) : [];
  };
  /** The type the text says to use instead ("MP4" in "Use MP4 or another type"), or "" when it says none. */
  const typeToUse = (text: string): string => /\bUse (\S+) or another type\b/.exec(text)?.[1] ?? "";
  /** What the text says once it has named the refused types and said what each is: the types it takes. */
  const wayForward = (text: string): string =>
    text.slice(text.search(/(?:Use \S+ or another type )?ArtDaddy takes/));
  /** A codec, or a way to convert a file: neither is the person's question here. */
  const CODEC_OR_CONVERSION =
    /prores|h\.?\s?26[45]|hevc|\bav1\b|codec|\bcop(?:y|ies)\b|\bsave|\bexport|\bconvert|transcod|software|\bapp\b|device/i;
  const USE = "Use MP4 or another type ArtDaddy takes: ";
  const TAKES =
    "video as MP4, M4V, MOV, WebM, MKV or AVI files, plus the usual picture, sound and subtitle files.";

  it("has a name for every video type the importer takes: its own extension, in plain capitals", () => {
    expect(Object.keys(VIDEO_FORMAT_NAMES).sort()).toEqual([...VIDEO_EXTS].sort());
    for (const e of VIDEO_EXTS) {
      expect(VIDEO_FORMAT_NAMES[e]?.toLowerCase(), e).toBe(e);
      expect(VIDEO_FORMAT_NAMES[e], e).toMatch(/^[A-Z][A-Za-z0-9]*$/);
    }
  });

  it("says it in full: what is not supported, then the types to use instead, with no codec and no way to convert", () => {
    expect(unsupportedTypeText("A001_C002.braw")).toBe(
      `Blackmagic RAW (.braw) files are not supported yet. ${USE}${TAKES}`,
    );
    expect(unsupportedTypeText("C001_C003.R3D")).toBe(
      `REDCODE RAW (.r3d) files are not supported yet. ${USE}${TAKES}`,
    );
    expect(unsupportedTypeText(["00001.mts", "clip.wmv"])).toBe(
      `.mts and .wmv files are not supported yet. ${USE}${TAKES}`,
    );
    // A text file is not footage, so it is told what it is and what ArtDaddy takes, not to use an MP4.
    expect(unsupportedTypeText("notes.txt")).toBe(
      `.txt files are not supported yet. It is a text document, not media. ArtDaddy takes ${TAKES}`,
    );
    expect(unsupportedTypeText("Shoot day 1")).toBe(
      "Folders and files with no extension can't be brought in this way: pick or drop the media files themselves. " +
        `ArtDaddy takes ${TAKES}`,
    );
  });

  it("says the type is not supported yet and lists exactly the video the importer takes, read from its list", () => {
    fc.assert(
      fc.property(unsupportedExt, (ext) => {
        const text = unsupportedTypeText(`clip.${ext}`);
        expect(text).toContain("not supported yet");
        expect(videoListOf(text).map((n) => n.toLowerCase())).toEqual([...VIDEO_EXTS]);
        // ...names no codec and no way to convert, and any type it says to use is one the importer takes as video.
        expect(wayForward(text)).not.toMatch(CODEC_OR_CONVERSION);
        const use = typeToUse(text);
        if (use) expect(kindOf(`x.${use.toLowerCase()}`), text).toBe("video");
      }),
      { numRuns: 200 },
    );
    // ...and every format it offers is one the importer takes as video.
    for (const n of videoListOf(unsupportedTypeText("A001.braw")))
      expect(kindOf(`x.${n.toLowerCase()}`), n).toBe("video");
  });

  it("tells camera raw, named by its maker's name, and any other type it does not know to use MP4 or another type it takes", () => {
    for (const [name, label] of [
      ["A001_C002.braw", "Blackmagic RAW (.braw)"],
      ["D:\\Card\\CLIP.BRAW", "Blackmagic RAW (.braw)"],
      ["A001_C002_0101AB.R3D", "REDCODE RAW (.r3d)"],
      ["clip.crm", "Canon Cinema RAW Light (.crm)"],
      ["clip.ari", "ARRIRAW (.ari)"],
      ["clip.mts", ".mts"],
      ["broadcast.MXF", ".mxf"],
      ["old.wmv", ".wmv"],
      ["song.wma", ".wma"],
    ]) {
      const text = unsupportedTypeText(name);
      expect(text, name).toContain(`${label} files are not supported yet. ${USE}`);
      expect(typeToUse(text), name).toBe("MP4");
    }
  });

  it("tells a document, a LUT or an animation file what it is and what ArtDaddy takes, never to use an MP4", () => {
    for (const name of ["notes.txt", "shot list.pdf", "look.cube", "spin.lottie", "README.md"]) {
      const text = unsupportedTypeText(name);
      expect(text, name).toContain(`.${extOf(name)} files are not supported yet.`);
      expect(text, name).toContain(`ArtDaddy takes ${TAKES}`);
      expect(typeToUse(text), name).toBe("");
    }
  });

  it("names every type of a mixed refusal, and gives the way forward when any of them may be footage", () => {
    const text = unsupportedTypeText(["A001.braw", "A001.xml", "A002.braw"]);
    expect(text).toBe(
      `Blackmagic RAW (.braw) and .xml files are not supported yet. ${USE}${TAKES}`,
    );
    expect(typeToUse(unsupportedTypeText(["notes.txt", "tape.mts"]))).toBe("MP4");
    expect(typeToUse(unsupportedTypeText(["notes.txt", "shot list.pdf"]))).toBe("");
    // A folder of many kinds names four and counts the rest, so the notice stays readable.
    const many = unsupportedTypeText(["a.aa", "b.bb", "c.cc", "d.dd", "e.ee", "f.ff"]);
    expect(many).toContain(".aa, .bb, .cc, .dd and 2 other file types are not supported yet.");
  });

  it("says a folder or a name with no extension is not taken this way, and still lists the video it takes", () => {
    const text = unsupportedTypeText(["Shoot day 1"]);
    expect(text).toContain("Folders and files with no extension can't be brought in this way");
    expect(text).not.toContain("not supported yet");
    expect(videoListOf(text).map((n) => n.toLowerCase())).toEqual([...VIDEO_EXTS]);
  });

  it("gives a file named after one of JavaScript's own object members the plain words", () => {
    for (const name of ["x.constructor", "x.__proto__"]) {
      for (const text of [unsupportedTypeText(name), unsupportedMediaMessage(name)]) {
        expect(text, name).not.toMatch(/function|native code|\[object/);
        expect(text, name).toContain(`.${extOf(name)} files are not supported yet. ${USE}`);
      }
    }
  });

  it("names up to three files and counts the rest", () => {
    expect(filesInWords(["a.braw"])).toBe("a.braw");
    expect(filesInWords(["a.braw", "b.braw"])).toBe("2 files (a.braw, b.braw)");
    expect(filesInWords(["a", "b", "c", "d", "e"])).toBe("5 files (a, b, c and 2 more)");
  });
});

// What a door refuses at once, by the name alone: only the types ArtDaddy knows it can never use. Every other name is
// imported as it was before this check existed (lib/upload.baseParity.test.ts).
describe("the types refused by name", () => {
  it("knows by name only the types it can never use", () => {
    for (const name of ["A001.braw", "a.R3D", "c.crm", "f.ari", "grade.cube", "notes.pdf"])
      expect(isKnownUnsupported(name), name).toBe(true);
    for (const name of ["footage", "clip.mp4.backup", ".mp4", "tape.mts", "clip.mp4"])
      expect(isKnownUnsupported(name), name).toBe(false);
  });
});

// No report may hold the name of a person's file, a folder of theirs or their user name, and the words
// that find the fault must stay (art-daddy/backlog#1115). Every case goes through composeBody, where an
// export report is shaped, both for a new report and for one an older version stored.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { composeBody, MAX_EXPORT_ERROR } from "./exportEvents";
import { rememberPrivateNames, scrubPrivateText } from "./privateText";

const sent = (error: string): string =>
  String(composeBody({ status: "failed", error })?.error ?? "");

const CASES: ReadonlyArray<readonly [string, string, string]> = [
  [
    "a Windows input, spaces and an apostrophe",
    "Error opening input: No such file or directory\nError opening input file C:\\Users\\Mia Jones\\Movies\\Aunt Mia's wedding.mov.",
    "Error opening input: No such file or directory\nError opening input file [file].mov.",
  ],
  [
    "a macOS input",
    "/Users/mia/Movies/Aunt Mia's wedding.mov: Invalid data found when processing input",
    "[file].mov: Invalid data found when processing input",
  ],
  [
    "a Linux path in a filtergraph",
    "Error parsing filterchain 'movie=/home/mia/Été 2024/plage, soir.mp4' around:",
    "Error parsing filterchain 'movie=[file].mp4' around:",
  ],
  [
    "a drive the filter escapes",
    "Unable to open C\\:/Users/Mia/Videos/Léo\\'s [final].ass",
    "Unable to open [file].ass",
  ],
  [
    "a network share",
    "\\\\NAS-Mia\\family\\clip 01.MOV: Permission denied",
    "[file].mov: Permission denied",
  ],
  [
    "a long-path prefix",
    "\\\\?\\C:\\Users\\Mia\\a.mp4: Invalid argument",
    "[file].mp4: Invalid argument",
  ],
  [
    "a file: URL with escapes",
    "file:///C:/Users/Mia/My%20Videos/a.webm: Protocol not found",
    "[file].webm: Protocol not found",
  ],
  [
    "the app's own asset URL",
    "failed to fetch http://asset.localhost/C%3A%5CUsers%5CMia%5Ca.png (404)",
    "failed to fetch [url] (404)",
  ],
  [
    "a web address",
    "error sending request for url (https://store.example.com/u/mia/render.mp4?sig=1): connection reset",
    "error sending request for url (https://store.example.com/[path]): connection reset",
  ],
  [
    "a folder with no ending",
    "could not make the folder /Volumes/Mia's Drive/Holiday 2019: Permission denied (os error 13)",
    "could not make the folder [path]: Permission denied (os error 13)",
  ],
  [
    "a user's folder at the end of a line",
    "failed to read C:\\Users\\John Smith",
    "failed to read [path]",
  ],
  [
    "a root of the user's own",
    "/Projects/Mia/intro.mov: Invalid data found when processing input",
    "[file].mov: Invalid data found when processing input",
  ],
  [
    "two paths in one line",
    "rename C:\\Users\\Mia\\a b.partial -> D:\\Mia\\out one.mp4 failed",
    "rename [file].partial -> [file].mp4 failed",
  ],
  [
    "an output with brackets and a comma",
    "[out#0/mp4 @ 0x1] Error opening output C:/Users/Mia/Desktop/final (2), v3.mp4: Permission denied",
    "[out#0/mp4 @ 0x1] Error opening output [file].mp4: Permission denied",
  ],
  [
    "other alphabets and emoji",
    "D:\\Видео\\свадьба Мии 🎉.mkv: moov atom not found",
    "[file].mkv: moov atom not found",
  ],
  [
    "a debug-escaped path",
    'Custom { error: "C:\\\\Users\\\\Mia\\\\x.mov" }',
    'Custom { error: "[file].mov" }',
  ],
  [
    "a name with no folder",
    "Aunt Mia's wedding.mov: Invalid data found when processing input",
    "[file].mov: Invalid data found when processing input",
  ],
  [
    "the queue's refusal",
    "an export to Aunt Mia.mp4 is already queued or running; wait for it or choose another name.",
    "an export to [file].mp4 is already queued or running; wait for it or choose another name.",
  ],
  [
    "offline media",
    "media offline: clip c1 uses 'Mia's party.mov', which is not on disk (moved, deleted, or still in the cloud).",
    "media offline: clip c1 uses '[file].mov', which is not on disk (moved, deleted, or still in the cloud).",
  ],
  [
    "a still with no ending",
    "render aborted: 'Oma 90. Geburtstag' could not be drawn into a picture.",
    "render aborted: '[path]' could not be drawn into a picture.",
  ],
  [
    "a folder asked for by name",
    "output_dir 'Mia's stuff/2019' is not a usable folder name.",
    "output_dir '[path]' is not a usable folder name.",
  ],
  [
    "a relative output path",
    "output_path must be an absolute path (got 'Videos\\Mia wedding').",
    "output_path must be an absolute path (got '[path]').",
  ],
  [
    "a folder in backticks",
    "failed to open `/Users/mia/Zqx holiday`: Permission denied",
    "failed to open `[path]`: Permission denied",
  ],
  [
    "a folder in curly quotes",
    "could not read “/home/mia/Zqx holiday” now",
    "could not read “[path]” now",
  ],
  [
    "a folder in angle brackets",
    "failed to open </home/mia/Zqx holiday>: Permission denied",
    "failed to open <[path]>: Permission denied",
  ],
  [
    "a folder in braces",
    "bad input {/Users/mia/Zqx holiday}: Invalid argument",
    "bad input {[path]}: Invalid argument",
  ],
  ["a folder after a semicolon", "failed;/home/mia/Zqx holiday", "failed;[path]"],
  [
    "a name that ends in a quote",
    "Aunt Mia's 'best'.mov: Invalid data found when processing input",
    "[file].mov: Invalid data found when processing input",
  ],
  [
    "a name with quotes in it",
    "an export to Aunt Mia 'best' day.mp4 is already queued or running",
    "an export to [file].mp4 is already queued or running",
  ],
  [
    "a name with double quotes in it",
    'Error opening output Aunt Mia "best" day.mp4: Permission denied',
    "Error opening output [file].mp4: Permission denied",
  ],
  [
    "an apostrophe and a space inside a quoted name",
    "media offline: clip c1 uses 'the kids' 'best'.mov', which is not on disk.",
    "media offline: clip c1 uses '[file].mov', which is not on disk.",
  ],
  [
    "a quoted name with a quote in it",
    "Impossible to open 'Aunt Mia 'best'.mp4'",
    "Impossible to open '[file].mp4'",
  ],
  [
    "a name in curly quotes",
    "The file “Aunt Mia.mov” couldn’t be opened.",
    "The file “[file].mov” couldn’t be opened.",
  ],
  [
    "a refused file with no ending",
    "'Aunt Mia's wedding' has no file extension, so its type can't be told.",
    "'[path]' has no file extension, so its type can't be told.",
  ],
  [
    "a renamed item with no ending",
    "Error: 'Mia 'best' day' is offline: its file was moved or deleted.",
    "Error: '[path]' is offline: its file was moved or deleted.",
  ],
];

const KEPT = [
  "mp4 exports must end in .mp4 (got '.mov').",
  "[mov,mp4,m4a,3gp,3g2,mj2 @ 000001f2] moov atom not found",
  "Error while opening encoder - maybe incorrect parameters such as bit_rate, rate, width or height.",
  "Unknown encoder 'h264_nvenc'",
  "frame=  12 fps=0.0 q=0.0 size=0kB time=00:00:00.40 bitrate=N/A speed=1x",
  "[vost#0:0/libx264 @ 0x1] Error submitting a packet to the muxer: Broken pipe",
  "Stream #0:0 -> #0:0 (h264 (native) -> h264 (libx264)) tbn 1/12800 and/or",
  "av_interleaved_write_frame(): No space left on device",
  "encode_failed: Conversion failed! worker exited with exit code: 0xc0000017",
  "Cannot load nvcuvid.dll",
  "output_dir must be a folder name",
  "request failed: https://api.artdaddy.app/generate/video (502)",
  "at http://tauri.localhost/assets/index-abc.js:1:2345",
  "request failed: http://ipc.localhost/plugin%3Afs%7Cexists (500)",
];

describe("what a report says about a failure", () => {
  it.each(CASES)("%s", (_name, raw, expected) => {
    expect(sent(raw)).toBe(expected);
    // A report is shaped again when it is sent: that must change nothing.
    expect(sent(sent(raw))).toBe(expected);
  });

  it.each(KEPT)("keeps %s", (text) => {
    expect(sent(text)).toBe(text);
  });

  it("gives one text for one fault, whatever the files are called", () => {
    const verdict = ": Invalid data found when processing input";
    expect(sent(`C:\\Users\\Mia\\Videos\\Aunt Mia's wedding.mov${verdict}`)).toBe(
      sent(`/home/bob/a/b/c/x.mov${verdict}`),
    );
  });

  it("finds a name of the project's own media, whatever it holds", () => {
    rememberPrivateNames(["/Users/mia/Day 1: beach at Zqx.mov"]);
    expect(sent("Error opening output Day 1: beach at Zqx.mov: Permission denied")).toBe(
      "Error opening output [file].mov: Permission denied",
    );
  });

  it("takes a path out of the middle of a text a tool cut before", () => {
    const out = scrubPrivateText(
      "Error opening input file C:\\Users\\Zq Jones\\Vi\n…[900 chars elided]…\nZq holiday\\Zq clip.mp4: Invalid argument",
    );
    expect(out).not.toContain("Zq");
    expect(out).toContain("…[900 chars elided]…");
    expect(out).toContain(": Invalid argument");
  });

  it("takes names out of a worker's last lines", () => {
    const out = scrubPrivateText(
      "producer 2 failed; stderr: ...Zqa\\Zq b.mp4: No such file | [in#0 @ 1] Error opening input file /home/zq/Zq c...",
    );
    expect(out).not.toMatch(/zq/i);
    expect(out).toContain("producer 2 failed; stderr: ...");
    expect(out).toContain(": No such file | [in#0 @ 1] Error opening input file [path]...");
  });

  it("takes the names out of the quality field too", () => {
    const body = composeBody({ status: "failed", quality: "C:\\Zq\\a.mp4" });
    expect(body?.quality).toBe("[file].mp4");
  });
});

// Every word of a person's name in these begins "Zq", so one that survives is seen at once.
const word = fc
  .array(fc.constantFrom(..."abcxyz019éßñдж中ا"), { minLength: 1, maxLength: 5 })
  .map((c) => `Zq${c.join("")}`);
const joint = fc.constantFrom(
  " ",
  "'",
  " (",
  ") ",
  "_",
  "-",
  ", ",
  " [",
  "] ",
  " & ",
  "#",
  "🎉",
  "\u202f", // as macOS names a screen recording
  " '",
  "' ",
  ' "',
  '" ',
);
const namePart = fc
  .tuple(word, fc.array(fc.tuple(joint, word), { maxLength: 3 }))
  .map(([first, rest]) => first + rest.map(([j, w]) => j + w).join(""));
const ending = fc.constantFrom("mov", "mp4", "MOV", "wav", "png", "mkv");
const fileName = fc.tuple(namePart, ending).map(([n, e]) => `${n}.${e}`);
const rootedPath = fc
  .tuple(
    fc.constantFrom(
      ["C:\\Users\\", "\\"],
      ["D:/", "/"],
      ["\\\\Zqserver\\share\\", "\\"],
      ["/Users/", "/"],
      ["/home/", "/"],
      ["/Volumes/", "/"],
      ["/private/var/folders/", "/"],
      ["/media/", "/"],
      ["/run/user/1000/", "/"],
      ["file:///C:/Users/", "/"],
    ),
    fc.array(namePart, { minLength: 1, maxLength: 3 }),
    fileName,
  )
  .map(([[root, sep], folders, name]) => root + [...folders, name].join(sep))
  // Windows allows no " in a name.
  .filter((p) => !(/^(?:[A-Z]:|\\\\|file:\/\/\/[A-Z]:)/.test(p) && p.includes('"')));

const PATH_TEXTS: ReadonlyArray<readonly [(p: string) => string, string]> = [
  [(p) => `Error opening input file ${p}.`, "Error opening input file "],
  [(p) => `${p}: Invalid data found when processing input`, ": Invalid data found"],
  [(p) => `[in#0 @ 0x1f] Error opening input: ${p}: Permission denied`, ": Permission denied"],
  [(p) => `Error opening output ${p}: No space left on device`, ": No space left on device"],
  [(p) => `Impossible to open '${p}'`, "Impossible to open "],
  [(p) => `ass=f='${p}':fontsdir='/usr/share/fonts'`, ":fontsdir="],
  [(p) => `[concat @ 0x2] Could not open file : ${p}\nConversion failed!`, "Conversion failed!"],
  [(p) => `File "${p}" could not be read (os error 2)`, "could not be read (os error 2)"],
  [(p) => `failed to open \`${p}\`: Permission denied`, ": Permission denied"],
  [(p) => `open <${p}>: Invalid argument`, ": Invalid argument"],
  [(p) => `bad input {${p}}: Invalid argument`, ": Invalid argument"],
  [(p) => `failed;${p}: Permission denied`, ": Permission denied"],
  [(p) => `could not read “${p}”: Permission denied`, ": Permission denied"],
];

const NAME_TEXTS: ReadonlyArray<readonly [(n: string) => string, string]> = [
  [(n) => `${n}: Invalid data found when processing input`, ": Invalid data found"],
  [(n) => `media offline: clip c1 uses '${n}', which is not on disk.`, "which is not on disk."],
  [(n) => `an export to ${n} is already queued or running`, "is already queued or running"],
  [(n) => `Error opening output ${n}: Permission denied`, ": Permission denied"],
  [(n) => `render aborted: '${n}' could not be decoded into a picture.`, "could not be decoded"],
];

describe("no name survives, the fault's words do", () => {
  it("and nothing makes the scrubber throw", () => {
    const marks = "'\"`“”„‘’«»‹›<>{}[]()=:;,|/\\.~%-_ \n\r\t…$^*+?#@&!\uD800";
    const piece = fc.constantFrom(...marks, "C:", "file:", ".mp4", "/Users/", "Zq", " ... ");
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 40 }), (pieces) => {
        expect(() => sent(pieces.join(""))).not.toThrow();
      }),
      { numRuns: 1500 },
    );
  });

  it("in a full path", () => {
    fc.assert(
      fc.property(rootedPath, fc.constantFrom(...PATH_TEXTS), (path, [text, kept]) => {
        const out = sent(text(path));
        expect(out).not.toContain("Zq");
        expect(out).toContain(kept);
      }),
      { numRuns: 1500 },
    );
  });

  it("in a name with no folder", () => {
    fc.assert(
      fc.property(fileName, fc.constantFrom(...NAME_TEXTS), (name, [text, kept]) => {
        const out = sent(text(name));
        expect(out).not.toContain("Zq");
        expect(out).toContain(kept);
      }),
      { numRuns: 1000 },
    );
  });

  it("in a long report, however it is cut to the bound", () => {
    fc.assert(
      fc.property(
        rootedPath,
        fc.nat(400),
        fc.nat(400),
        fc.constantFrom(...PATH_TEXTS),
        (path, before, after, [text]) => {
          const raw = `${"a ".repeat(before / 2)}\n${text(path)}${" b".repeat(after / 2)}`;
          const out = sent(raw);
          expect(out.length).toBeLessThanOrEqual(MAX_EXPORT_ERROR);
          expect(out).not.toContain("Zq");
          expect(sent(out)).not.toContain("Zq");
        },
      ),
      { numRuns: 1500 },
    );
  });

  it("in a report an older version cut and stored", () => {
    // What versions up to 0.32.1 kept: both ends of the text, joined by " ... ".
    const oldCut = (e: string) =>
      e.length <= 300 ? e : `${e.slice(0, 177)} ... ${e.slice(e.length - 118)}`;
    fc.assert(
      fc.property(
        rootedPath,
        fc.nat(300),
        fc.nat(300),
        fc.constantFrom(...PATH_TEXTS),
        (path, before, after, [text]) => {
          const raw = `${"a ".repeat(before / 2)}${text(path)}${" b".repeat(after / 2)}`;
          expect(sent(oldCut(raw))).not.toContain("Zq");
        },
      ),
      { numRuns: 1500 },
    );
  });
});

// Every way this app has of telling our servers something. A new one fails here until it is said how a
// person's names are kept out of it.
describe("every sender of a report", () => {
  const SENDERS: Record<string, string> = {
    "./exportEvents.ts": "composeBody: scrubPrivateText",
    "./appEvents.ts": "reportAppEvent: scrubPrivateText",
    "./editorEvents.ts":
      "closed words and numbers; a refused file's name only while IMPORT_NAMES_SHIPPED is on (it is off)",
    "./authEvents.ts": "closed words and ids",
    "./agentEvents.ts": "the agent's calls and replies, names included, as the privacy text says",
    "./feedback.ts": "the person's own upload of the project",
  };

  it("is one of the known ones", () => {
    const sources = import.meta.glob(["../**/*.{ts,tsx}", "!../**/*.test.{ts,tsx}"], {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const posts = /\$\{apiBase\(\)\}\/(?:telemetry\/|e[`"'?])/;
    const found = Object.keys(sources).filter((file) => posts.test(sources[file]));
    expect(found.sort()).toEqual(Object.keys(SENDERS).sort());
  });
});

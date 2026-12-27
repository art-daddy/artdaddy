// No report may hold the name of a person's file, a folder of theirs or their user name, and the words
// that find the fault must stay (art-daddy/backlog#1115). Nor a login in a web address
// (art-daddy/backlog#1144). Every case goes through composeBody, where an export report is shaped, both for
// a new report and for one an older version stored.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { composeBody, MAX_EXPORT_ERROR } from "./exportEvents";
import { rememberPrivateNames, scrubPrivateText, scrubPrivateUrl } from "./privateText";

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
  [
    "a folder with a file's ending in its name",
    "/home/zq/Zq.mov (copy)/Zq b.mp4: Invalid argument",
    "[file].mp4: Invalid argument",
  ],
  [
    "a name with a file's ending inside it",
    "/home/zq/Zq.mov Zq day.mp4: Permission denied",
    "[file].mp4: Permission denied",
  ],
  [
    "a folder name with a colon in it",
    "failed to read /home/zq/Zq: old/Zq new",
    "failed to read [path]",
  ],
  [
    "a Windows path before an encoded word",
    "C:\\Users\\Zq Zq\\Zq.mov: 100%3A done",
    "[file].mov: 100%3A done",
  ],
  [
    "a percent-encoded path in a sentence",
    "bad source C%3A%5CUsers%5CZq%20Jones%5CZq.mov given",
    "bad source [file].mov given",
  ],
  [
    "an encoded macOS path",
    "open failed for %2FUsers%2Fzq%2FZq%20a.mov",
    "open failed for [file].mov",
  ],
  [
    "an apostrophe inside a quoted folder",
    "the folder '/home/zq/Zq's stuff' is not empty",
    "the folder '[path]' is not empty",
  ],
  [
    "a quoted name in the middle of a sentence",
    "the file ‘Zq’s holiday.mov’ is locked",
    "the file ‘[file].mov’ is locked",
  ],
  ["a quoted name that opens the line", "‘Zq holiday.mov’ is locked", "‘[file].mov’ is locked"],
  [
    "a name after a quote a cut left in it",
    '... Zqa "Zqb.mov" is locked',
    '... [file].mov" is locked',
  ],
  [
    "two values our texts quote",
    "output_path 'Zq a' is not output_dir 'Zq b' in the list",
    "output_path '[path]' is not output_dir '[path]' in the list",
  ],
  [
    "two items our texts name",
    "'Zq a' could not be decoded, so 'Zq b' could not be drawn",
    "'[path]' could not be decoded, so '[path]' could not be drawn",
  ],
  [
    "two items that open statements",
    "'Zq a' is offline; 'Zq b' was moved",
    "'[path]' is offline; '[path]' was moved",
  ],
  [
    "another server over plain http",
    "GET http://media.example.com/Zq/Zq.mov?u=1 failed",
    "GET http://media.example.com/[path] failed",
  ],
  [
    "a server whose name only starts like ours",
    "request failed: https://artdaddy.app.zq.example/Zq/Zq.mov",
    "request failed: https://artdaddy.app.zq.example/[path]",
  ],
  [
    "a path on a line that ends with a cut mark",
    "C:\\Users\\Zq\\Zq.mov …[12 chars elided]…",
    "[file].mov …[12 chars elided]…",
  ],
  [
    "a path on a line that starts with a cut mark",
    "…[12 chars elided]… C:\\Users\\Zq\\a.mov",
    "…[12 chars elided]… [file].mov",
  ],
  [
    "a name a cut went through, on the line after the mark",
    "failed to read C:\\Users\\Zq Jo\n…[900 chars elided]…\nnes Zqb: Permission denied",
    "failed to read [path]\n…[900 chars elided]…\n[path]: Permission denied",
  ],
  [
    "a name an older cut went through",
    "Error opening input file Zq holi ... Permission denied",
    "Error opening input file [path] ... Permission denied",
  ],
  ["a name cut short", "Could not open Zq holi...", "Could not open [path]..."],
  ["an output cut short", "Error opening output Zq holi...", "Error opening output [path]..."],
  ["a failed open cut short", "Failed to open Zq holi...", "Failed to open [path]..."],
  ["a quoted name cut short", "the file 'Zq holi...", "the file '[path]..."],
  [
    "a lead inside a quoted name cut short",
    "media offline: clip c1 uses 'Zqa could not open Zqb...",
    "media offline: clip c1 uses '[path]...",
  ],
  [
    "a name that is only a number",
    "Error opening input: 0001.mov",
    "Error opening input: [file].mov",
  ],
  [
    "a camera file the app does not import",
    "Error opening input: Zq shoot.braw",
    "Error opening input: [file].braw",
  ],
  ["a folder a cut went through, with no ending", "...ideos\\Zq holidays", "...[path]"],
  ["a quoted name cut short that opens the line", "'Zqa holidays and...", "'[path]..."],
  ["a quoted name with an apostrophe cut short", "value 'Zqa's pics...", "value '[path]..."],
  [
    "a lead before a quote, cut short",
    "Failed to open Zqa holidays 'Zqb...",
    "Failed to open [path]...",
  ],
  [
    "a cut name that opens with a bracket",
    "Could not open [Zqa] holidays...",
    "Could not open [path]...",
  ],
  [
    "a cut name with a bracket inside",
    "Could not open Zqa holiday [zqb...",
    "Could not open [path]...",
  ],
  [
    "a folder with no ending before a reason",
    "Error opening output C:\\Users\\zq\\Zq pics: Permission denied",
    "Error opening output [path]: Permission denied",
  ],
  [
    "a percent-encoded folder before the fault's words",
    "%2FUsers%2Fzq%2FZq-pics was not found",
    "[path] was not found",
  ],
  ["a cut name with a year's apostrophe", "value 'Zqa '90s mix...", "value '[path]..."],
  // art-daddy/backlog#1144: a web address can carry a login, a user name and a password.
  [
    "a login in a web address",
    "Server returned 403 for https://Zqmia:Zqp%40ss@store.example.com/u/Zq/Zq.mp4",
    "Server returned 403 for https://store.example.com/[path]",
  ],
  [
    "a login the browser refuses to fetch",
    "Request cannot be constructed from a URL that includes credentials: https://Zqmia:Zqpw@example.com/",
    "Request cannot be constructed from a URL that includes credentials: https://example.com/",
  ],
  [
    "a user name alone, with no path",
    "could not reach https://Zqmia@example.com",
    "could not reach https://example.com",
  ],
  [
    "a password with an @ and a ? on a stream's address",
    "rtmp://Zqmia:Zq@pa?ss@live.example.com/app: Input/output error",
    "rtmp://live.example.com/app: Input/output error",
  ],
  [
    "a login on our own server",
    "request failed: https://Zqmia:Zqpw@api.artdaddy.app/generate/video (502)",
    "request failed: https://api.artdaddy.app/generate/video (502)",
  ],
  [
    "a login behind escaped slashes",
    '{"url":"https:\\/\\/Zqmia:Zqpw@example.com"}',
    '{"url":"https:\\/\\/example.com"}',
  ],
  [
    "an @ in a query, which is no login",
    "see https://example.com?to=a@b.org",
    "see https://example.com/[path]",
  ],
  [
    "an @ in the query of a server name without a dot",
    "see http://myserver?to=a@b.org",
    "see http://myserver/[path]",
  ],
  [
    "an @ in the query of a server name with a port and no dot",
    "see http://nas:5000?to=a@b.org&token=Zqtk",
    "see http://nas:5000/[path]",
  ],
  [
    "an @ in the fragment of a server name without a dot",
    "see http://nas#s@Zqx.org",
    "see http://nas/[path]",
  ],
  // What holds "&" or "=" past the login's "@" is a query's rest, not a server.
  [
    "a login, then an @ in a query and no path",
    "see http://Zqmia:Zqpw@example.com?to=a@b.org&token=Zqtk",
    "see http://",
  ],
  [
    "a login, then a quoted address and a setting",
    "request to 'https://Zqmia:Zqpw@nas',retries=3 failed",
    "request to 'https://nas',retries=3 failed",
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
  "at http://tauri.localhost:1420/assets/index-abc.js:1:2345",
  "request failed: http://ipc.localhost/plugin%3Afs%7Cexists (500)",
  "see https://example.com/ for help",
  "Conversion failed while the encoder was ru...",
  "Could not open ...",
  "Could not open file: Permission den...",
  "an export to [pa...",
  "... Conversion failed: exit code 1",
  "...",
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

  it("takes a login out wherever a cut fell in its address", () => {
    const address = "https://Zqzq:zqzqzqzq@files.example.com";
    for (let k = 1; k < address.length; k++) {
      // A cut an older version made, and the line a tool leaves where it cuts.
      for (const cut of [" ... ", "\n…[900 chars elided]…\n"]) {
        const raw = `GET ${address.slice(0, k)}${cut}${address.slice(k)}: Server returned 403`;
        const out = sent(raw);
        expect(out, raw).not.toMatch(/[zq]/i);
        expect(out, raw).toContain(": Server returned 403");
      }
    }
  });
});

describe("where a name starts and ends", () => {
  it.each([". ", ": ", ") ", "] ", "} ", "; ", "> ", ", ", " -> ", " (", "' ", '" ', "` ", "” "])(
    "ends a path at its file ending when %j follows, and keeps what comes after",
    (after) => {
      expect(scrubPrivateText(`/home/zq/Zq.mov${after}only .mp4 works`)).toBe(
        `[file].mov${after}only .mp4 works`,
      );
    },
  );

  it.each([
    ["'", "'"],
    ['"', '"'],
    ["`", "`"],
    ["“", "”"],
    ["„", "“"],
    ["‘", "’"],
    ["«", "»"],
    ["‹", "›"],
    ["<", ">"],
    ["{", "}"],
  ])("ends a folder with no ending at the %s%s that closes it", (open, close) => {
    expect(scrubPrivateText(`the folder ${open}/home/zq/Zq stuff${close} is not empty`)).toBe(
      `the folder ${open}[path]${close} is not empty`,
    );
  });

  it.each([
    "C:\\Users\\Zq\\Zq stuff",
    "C\\:/Users/Zq/Zq stuff",
    "file:///C:/Users/Zq/Zq stuff",
    "\\\\Zqserver\\share\\Zq stuff",
  ])("ends %s at a character no Windows name can hold", (folder) => {
    expect(scrubPrivateText(`copy ${folder}> nul failed`)).toBe("copy [path]> nul failed");
  });

  it("does not take a name after a label for part of the label", () => {
    expect(scrubPrivateText("bad source (/home/zq/a.mov) and Zq b.mp4")).not.toContain("Zq");
  });

  it("looks at both ends of a very long text, and a name either end cuts through does not survive", () => {
    const path = "/home/zq/Zq holiday/Zq clip.mov";
    const pad = (n: number) => "ok\n".repeat(Math.ceil(n / 3)).slice(0, n);
    for (let k = 1; k < path.length; k++) {
      // The first 20,000 characters end k characters into the path, or the last 20,000 start there.
      const head = `${pad(20_000 - k - 1)}\n${path}\n${pad(30_000)}`;
      const tail = `${pad(30_000)}\n${path}\n${pad(20_000 - (path.length - k) - 1)}`;
      for (const text of [head, tail]) {
        const out = scrubPrivateText(text);
        expect(out).not.toMatch(/zq|olid|lip/i);
        expect(out.length).toBeLessThan(40_100);
      }
    }
  });

  it("finds the project's own names: the longest first, in any case, however they are written", () => {
    rememberPrivateNames([
      null,
      5,
      "Zqk: cut.mov",
      "/Users/mia/Zqk final Zqk: cut.mov",
      "  Zqk: trim.mov  ",
      "Zqk: a, [b].mov",
      "Zqk: é.mov",
      "Zqk\uD800.mov",
      // None of these is a name of a file: a report keeps the words.
      "Conversion",
      "a.c",
      "moov.atom not found",
    ]);
    for (const [text, out] of [
      ["bad Zqk final Zqk: cut.mov", "bad [file].mov"],
      ["Zqk: cut.mov and ZQK: CUT.MOV", "[file].mov and [file].mov"],
      ["x Zqk: trim.mov y", "x [file].mov y"],
      ["near Zqk\\: a\\, \\[b\\].mov here", "near [file].mov here"],
      ["near Zqk: e\u0301.mov here", "near [file].mov here"],
      ["near Zqk\uD800.mov here", "near [file].mov here"],
      ["Conversion failed: a.c moov.atom not found", "Conversion failed: a.c moov.atom not found"],
    ]) {
      expect(scrubPrivateText(text)).toBe(out);
    }
  });
});

describe("the address in an error's trail", () => {
  it.each([
    ["file:///C:/Users/Zq/Zq.mov", "[url]"],
    ["http://[Zq", "[url]"],
    ["https://other.example/", "https://other.example/"],
    ["https://other.example/Zq/Zq.mov?u=Zq", "https://other.example/[path]"],
    ["http://tauri.localhost/Zq%20a.MOV", "http://tauri.localhost/[file].mov"],
    ["/assets/Zq.mp4?v=2", "/assets/[file].mp4?v=2"],
    ["/assets/effects.json", "/assets/effects.json"],
    [
      "https://Zqmia:Zqpw@api.artdaddy.app/generate/video",
      "https://api.artdaddy.app/generate/video",
    ],
    ["ws://Zqmia:Zqpw@localhost:7861/socket", "ws://localhost:7861/socket"],
  ])("makes %s safe", (url, safe) => {
    expect(scrubPrivateUrl(url)).toBe(safe);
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

  it("of a web address's login, whatever it is made of", () => {
    const secret = (chars: string) =>
      fc.array(fc.constantFrom(...chars), { maxLength: 6 }).map((c) => `Zq${c.join("")}`);
    const login = fc
      .tuple(secret("abc019._-"), fc.option(secret("abc019._~-!$&'()*+,;=%:@?#"), { nil: "" }))
      .map(([user, password]) => (password ? `${user}:${password}` : user));
    fc.assert(
      fc.property(
        fc.constantFrom("https", "http", "ftp", "rtsp"),
        login,
        fc.constantFrom("example.com", "api.artdaddy.app", "localhost:8080", "[::1]"),
        fc.constantFrom("", "/", "/a/b"),
        (scheme, user, host, path) => {
          const out = sent(`could not reach ${scheme}://${user}@${host}${path} today`);
          expect(out).not.toContain("Zq");
          expect(out).toContain(`://${host}`);
        },
      ),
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

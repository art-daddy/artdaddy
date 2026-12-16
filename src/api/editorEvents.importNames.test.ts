// The own name and type of a file that did not come in (art-daddy/backlog#340; the owner, 2 Dec 2026: "record the file types
// and names as well"). Held: a build sends them only once both privacy documents say so, and this one does not.
//
// The questions: does the build as shipped send nothing new at all, whatever a caller hands over; once the switch is on, do
// only refused imports carry the two, and only the file's own name, never a folder, a drive letter or a character a reader is
// not shown, whatever the path; is a name a person really gives a file (spaces, accents, Hindi, emoji) kept exactly as it
// is; and does the largest flush of refusals the app can make still fit the server's limit on one flush.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

vi.mock("./config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./config")>()),
  apiBase: () => "https://example.invalid",
}));
vi.mock("./auth", () => ({
  hasSession: async () => true,
  authedFetch: async (
    url: string,
    init: RequestInit = {},
    send: (url: string, init: RequestInit) => Promise<Response> = (target, request) =>
      fetch(target, request),
  ) => send(url, init),
}));
vi.mock("../platform/host", () => ({
  hostInfo: () => ({ os: "windows", arch: "x86_64" }),
  resolveHostInfo: async () => undefined,
}));

import {
  __resetEditorEvents,
  __setImportNamesShipped,
  flushEditorEvents,
  importFileName,
  importFileType,
  importNamesOn,
  IMPORT_NAMES_SHIPPED,
  MAX_EDITOR_ITEMS,
  MAX_IMPORT_EXT_CHARS,
  MAX_IMPORT_NAME_BYTES,
  MAX_IMPORT_NAME_CHARS,
  recordEdit,
  recordImport,
  recordMedia,
  recordPreview,
} from "./editorEvents";
import { useAuth } from "../store/auth";

/** The server's limit on one editor flush: TIGHT_TELEMETRY_CAPS["/telemetry/editor"] in its limits.py. */
const SERVER_FLUSH_CAP_BYTES = 32_768;

const bodies: string[] = [];
const items = (): Record<string, unknown>[] =>
  bodies.flatMap((body) => (JSON.parse(body) as { events: Record<string, unknown>[] }).events);
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const send = async (): Promise<Record<string, unknown>[]> => {
  await flushEditorEvents();
  await settle();
  return items();
};
const refuse = (name: unknown, projectId = "p1"): void =>
  recordImport(
    {
      ok: false,
      reason: "unsupported_type",
      media: "unknown",
      via: "reference",
      name: name as string,
    },
    projectId,
  );
/** What one refused file sends, once the switch is on: its type and its name, each absent when there is none. */
const sentFor = async (name: unknown): Promise<{ ext?: unknown; name?: unknown }> => {
  __resetEditorEvents();
  bodies.length = 0;
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  __setImportNamesShipped(true);
  refuse(name);
  const [item] = await send();
  return {
    ...("ext" in item ? { ext: item.ext } : {}),
    ...("name" in item ? { name: item.name } : {}),
  };
};

const BIDI_CONTROLS = /^\p{Bidi_Control}$/u;
const NOT_SHOWN = /^(?:\p{Cc}|\p{Zl}|\p{Zp}|\p{Cs})$/u;
const shown = (ch: string): boolean => !NOT_SHOWN.test(ch) && !BIDI_CONTROLS.test(ch);
const utf8 = (text: string): number => new TextEncoder().encode(text).length;
const isSubsequence = (part: string, whole: string): boolean => {
  const rest = [...whole][Symbol.iterator]();
  return [...part].every((ch) => {
    for (let next = rest.next(); !next.done; next = rest.next()) if (next.value === ch) return true;
    return false;
  });
};

/** Names a person really gives files, each of which must be sent exactly as it is. */
const LEGITIMATE = [
  "Holiday 2026 final cut.mov",
  "  two spaces in front and behind  .mp4",
  "Café crème brûlée.docx",
  "Cafe\u0301 written the macOS way.mov",
  "शादी का वीडियो.braw",
  "क्\u200dष और मेरी फ़िल्म\u200c.mp4",
  "👨\u200d👩\u200d👧 family day.heic",
  "🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} flag.png",
  "👍🏽 thumbs.jpg",
  "日本語のファイル.mkv",
  "ملف عربي.mp4",
  "README",
  ".hidden",
  "100% (final) [v2] {cut} #3 & 'quoted' \"double\".mp4",
  "x".repeat(MAX_IMPORT_NAME_CHARS),
];

beforeEach(() => {
  vi.useFakeTimers();
  __resetEditorEvents();
  useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
  bodies.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true } as Response;
    }),
  );
});

afterEach(() => {
  __resetEditorEvents();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the build as shipped", () => {
  it("keeps the switch off: the commit that turns it on, after both privacy documents say so, changes this test", () => {
    expect(IMPORT_NAMES_SHIPPED, "the build as shipped sends no file name or type").toBe(false);
    expect(importNamesOn()).toBe(false);
  });

  it("sends nothing of a refused file's name, type or folder, whatever a caller hands over", async () => {
    const paths = [
      "C:\\Users\\akshay\\Documents\\Tax return 2026.PDF",
      "/home/akshay/Secret project/notes.txt",
      "D:\\Card\\A001_C001.braw",
      "My Holiday Film.docx",
    ];
    for (const path of paths) refuse(path);
    recordImport({ ok: true, media: "video", via: "copy", name: "/home/akshay/clip.mp4" }, "p1");
    const sent = await send();
    expect(sent).toHaveLength(paths.length + 1);
    for (const item of sent) {
      expect(item).not.toHaveProperty("name");
      expect(item).not.toHaveProperty("ext");
    }
    expect(bodies.join("\n")).not.toMatch(
      /akshay|Users|Documents|Tax|Secret|notes|Card|A001|braw|Holiday|docx|PDF|txt/,
    );
  });

  it("whatever a caller hands over, an item keeps exactly the keys it had before the switch existed", async () => {
    const before = new Set(["kind", "at", "ok", "reason", "media", "via", "size_mb", "ms"]);
    await fc.assert(
      fc.asyncProperty(
        fc.string({ unit: "binary", maxLength: 200 }),
        fc.boolean(),
        async (name, ok) => {
          __resetEditorEvents();
          bodies.length = 0;
          useAuth.setState({ status: "unlocked", profile: null, hasStoredSession: true });
          recordImport({ ok, reason: "permission", media: "video", via: "copy", name }, "p1");
          const [item] = await send();
          expect(
            Object.keys(item).every((key) => before.has(key)),
            Object.keys(item).join(),
          ).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("once the switch is on", () => {
  beforeEach(() => __setImportNamesShipped(true));

  it("a refused import carries the file's own name and its type, and nothing of the folder it is in", async () => {
    refuse("C:\\Users\\akshay\\Documents\\Tax return 2026.PDF");
    const [item] = await send();
    expect(item).toMatchObject({
      kind: "import",
      ok: false,
      reason: "unsupported_type",
      name: "Tax return 2026.PDF",
      ext: "pdf",
    });
    expect(bodies.join("\n")).not.toMatch(/akshay|Users|Documents|C:/);
  });

  it("a file that came in, and every other kind of item, carry neither", async () => {
    recordImport(
      { ok: true, media: "video", via: "copy", name: "C:\\Users\\akshay\\clip.mp4" },
      "p1",
    );
    recordMedia({ media: "video", codec: "hevc", proxy: "none" }, "p1");
    recordPreview({ what: "failure", reason: "no_index", codec: "hev1" }, "p1");
    recordEdit("move", "p1");
    refuse("C:\\Users\\akshay\\notes.txt");
    const sent = await send();
    expect(sent.map((item) => [item.kind, item.ok, item.name, item.ext])).toEqual([
      ["import", true, undefined, undefined],
      ["media", undefined, undefined, undefined],
      ["preview", undefined, undefined, undefined],
      ["import", false, "notes.txt", "txt"],
      ["edits", undefined, undefined, undefined],
    ]);
    expect(bodies.join("\n")).not.toMatch(/akshay|Users|clip/);
  });

  it.each([
    ["C:\\Users\\akshay\\Videos\\Holiday.mov", "Holiday.mov", "mov"],
    ["/home/akshay/Videos/Holiday.mov", "Holiday.mov", "mov"],
    ["/Users/akshay/Movies/Holiday.MOV", "Holiday.MOV", "mov"],
    ["\\\\server\\share\\clips\\a.mp4", "a.mp4", "mp4"],
    ["\\\\?\\C:\\very\\long\\path\\a.mp4", "a.mp4", "mp4"],
    ["C:/mixed\\slashes/a.mp4", "a.mp4", "mp4"],
    ["file:///C:/Users/akshay/a.mp4", "a.mp4", "mp4"],
    ["..\\..\\etc\\passwd", "passwd", undefined],
    ["C:a.mp4", "a.mp4", "mp4"],
    ["C:C:a.mp4", "a.mp4", "mp4"],
    ["C:\\Users\\akshay\\Wedding 2026", "Wedding 2026", undefined],
    ["C:\\Users\\some.folder\\file", "file", undefined],
    ["C:\\Users\\akshay\\", undefined, undefined],
    ["/", undefined, undefined],
    ["D:", undefined, undefined],
    ["", undefined, undefined],
  ])("from %j only the own name %j (and the type %j) leaves", async (path, name, ext) => {
    expect(await sentFor(path)).toEqual({
      ...(ext ? { ext } : {}),
      ...(name ? { name } : {}),
    });
    expect(bodies.join("\n")).not.toMatch(
      /akshay|Users|Videos|Movies|home|server|share|clips|very|long|mixed|some/,
    );
  });

  it.each([
    ["Holi\u0000day.mov", "Holiday.mov"],
    ["line\nbreak\r.mp4", "linebreak.mp4"],
    ["tab\tname.mp4", "tabname.mp4"],
    ["\u001b[31mred.mp4", "[31mred.mp4"],
    ["bell\u0007\u007f\u009f.mp4", "bell.mp4"],
    ["evil\u202egpj.exe", "evilgpj.exe"],
    ["\u2066isolated\u2069 \u200emark\u200f.mp4", "isolated mark.mp4"],
    ["a\u2028b\u2029c.mp4", "abc.mp4"],
    ["half\ud800 a character.mp4", "half a character.mp4"],
    ["\u0000C:\\Users\\me\\a.mp4", "a.mp4"],
    ["C\u0000:\\Users\\me\\a.mp4", "a.mp4"],
    ["\u0000C:file.mp4", "file.mp4"],
    ["\u202eC:file.mp4", "file.mp4"],
    ["C:\\Users\\me\u0085\\a.mp4", "a.mp4"],
    ["\u0000\u0001\u202e", undefined],
  ])(
    "no character a reader is not shown leaves, and none hides a folder or a drive: %j -> %j",
    async (sent, kept) => {
      expect((await sentFor(sent)).name).toBe(kept);
    },
  );

  it.each(LEGITIMATE)("a name a person gives a file is sent exactly as it is: %j", async (name) => {
    expect((await sentFor(name)).name).toBe(name);
  });

  it("is cut to 120 characters, whole ones, and never past 360 bytes", async () => {
    expect((await sentFor("a".repeat(500))).name).toBe("a".repeat(MAX_IMPORT_NAME_CHARS));
    expect((await sentFor("क".repeat(200))).name).toBe("क".repeat(MAX_IMPORT_NAME_CHARS));
    expect((await sentFor("😀".repeat(130))).name).toBe("😀".repeat(90));
    expect((await sentFor("a" + "😀".repeat(100))).name).toBe("a" + "😀".repeat(89));
    expect((await sentFor("C:\\" + "f".repeat(300) + "\\" + "b".repeat(10) + ".mp4")).name).toBe(
      "b".repeat(10) + ".mp4",
    );
  });

  it.each([
    ["a.MP4", "mp4"],
    ["a.tar.gz", "gz"],
    ["A001_C001.BRAW", "braw"],
    ["a.r3d", "r3d"],
    ["a.abcdefghijkl", "abcdefghijkl"],
    ["a.abcdefghijklm", undefined],
    [".hidden", undefined],
    ["README", undefined],
    ["a.", undefined],
    ["a.mp4 ", undefined],
    ["a.mp-4", undefined],
    ["a.mp\u06f4", undefined],
    ["a.\uff4d\uff50\uff14", undefined],
    ["a.m\u212av", undefined],
    ["C:\\x.y\\file", undefined],
    ["/home/me/archive.d/notes", undefined],
    // Read from the file's own name, as it is sent: a control inside the type is gone first, and a drive letter in front is no
    // part of a name (here the name is ".hidden", which has no type).
    ["a.m\u0000p4", "mp4"],
    ["C:.hidden", undefined],
  ])("the type of %j is %j", async (name, ext) => {
    expect((await sentFor(name)).ext).toBe(ext);
  });

  it("whatever a caller hands over, a sent name has no folder, no drive, nothing unshown and nothing invented", async () => {
    const char = fc.oneof(
      fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
      fc.constantFrom(
        "/",
        "\\",
        ":",
        "C",
        ".",
        " ",
        "\u0000",
        "\n",
        "\u0085",
        "\u202e",
        "\u2028",
        "\ud800",
        "\udc00",
        "é",
        "😀",
        "क",
      ),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(char, { maxLength: 200 }), async (chars) => {
        const value = chars.join("");
        const { name, ext } = await sentFor(value);
        if (ext !== undefined)
          expect(ext).toMatch(new RegExp(`^[a-z0-9]{1,${MAX_IMPORT_EXT_CHARS}}$`));
        if (name === undefined) return;
        expect(typeof name).toBe("string");
        const text = name as string;
        expect([...text].length).toBeGreaterThan(0);
        expect([...text].length).toBeLessThanOrEqual(MAX_IMPORT_NAME_CHARS);
        expect(utf8(text)).toBeLessThanOrEqual(MAX_IMPORT_NAME_BYTES);
        expect(text).not.toMatch(/[\\/]/);
        expect(text).not.toMatch(/^[A-Za-z]:/);
        expect([...text].every(shown), JSON.stringify(text)).toBe(true);
        expect(isSubsequence(text, value), "every character sent was handed over, in order").toBe(
          true,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("a name a person gives a file comes out of any path exactly as it is", async () => {
    const clean = fc
      .string({ unit: "binary", minLength: 1, maxLength: 40 })
      .filter(
        (name) =>
          [...name].every((ch) => shown(ch) && ch !== "/" && ch !== "\\") &&
          !/^[A-Za-z]:/.test(name),
      );
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("", "C:", "z:", "\\\\?\\C:", "\\\\server\\share", "file:///C:"),
        fc.array(fc.tuple(fc.constantFrom("/", "\\"), clean), { minLength: 1, maxLength: 6 }),
        fc.constantFrom("/", "\\"),
        clean,
        async (drive, folders, last, name) => {
          const path = drive + folders.map(([sep, folder]) => sep + folder).join("") + last + name;
          expect((await sentFor(path)).name).toBe(name);
        },
      ),
      { numRuns: 200 },
    );
  });

  it.each([
    // The most JSON a sent name can take: 120 characters at the 360-byte limit, a third of them quotes, which JSON writes as
    // two bytes each.
    [
      "quotes and emoji",
      '"'.repeat(40) + "😀".repeat(80) + ".abcdefghijkl",
      '"'.repeat(40) + "😀".repeat(80),
    ],
    // A long name of emoji, which only the 360-byte limit cuts (at 90): uncut, fifty of them would not fit.
    ["emoji only", "😀".repeat(200) + ".abcdefghijkl", "😀".repeat(90)],
  ])(
    "the largest flush of refusals the app can make fits the server's limit on one flush (%s)",
    async (_kind, own, sentName) => {
      // Fifty refusals in one minute, each with that name and the longest type, beside a project id of 200 quotes.
      for (let i = 0; i < MAX_EDITOR_ITEMS; i++)
        recordImport(
          {
            ok: false,
            reason: "unsupported_type",
            media: "unknown",
            via: "generation",
            bytes: 10 ** 15,
            ms: 10 ** 15,
            name: `C:\\Users\\akshay\\${own}`,
          },
          '"'.repeat(200),
        );
      const sent = await send();
      expect(bodies).toHaveLength(1);
      expect(utf8(bodies[0])).toBeLessThan(SERVER_FLUSH_CAP_BYTES);
      expect(sent).toHaveLength(MAX_EDITOR_ITEMS);
      expect(sent[0]).toMatchObject({ name: sentName, ext: "abcdefghijkl" });
    },
  );
});

describe("the rule is Unicode's own", () => {
  it("takes out of a name exactly the controls, the line breaks, the bidi controls and half characters", () => {
    // Every code point, against Unicode's own properties, a few dozen at a time between two underscores (which no rule of a
    // name touches). The surrogates are walked alone: two side by side would make one whole character.
    const wrong: string[] = [];
    const check = (chunk: string): void => {
      const expected = [...chunk].filter(shown).join("");
      if (importFileName(`_${chunk}_`) !== `_${expected}_`)
        wrong.push(chunk.codePointAt(0)!.toString(16));
    };
    let chunk: string[] = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const ch = String.fromCodePoint(code);
      if (ch === "/" || ch === "\\") continue;
      if (code >= 0xd800 && code <= 0xdfff) {
        check(ch);
        continue;
      }
      chunk.push(ch);
      if (chunk.length === 80) {
        check(chunk.join(""));
        chunk = [];
      }
    }
    if (chunk.length) check(chunk.join(""));
    expect(wrong).toEqual([]);
  });

  it("the type and the name of something that is not text are nothing", () => {
    for (const value of [undefined, null, 5, true, [], ["a.mp4"], { name: "a.mp4" }]) {
      expect(importFileName(value)).toBeUndefined();
      expect(importFileType(value)).toBeUndefined();
    }
  });
});

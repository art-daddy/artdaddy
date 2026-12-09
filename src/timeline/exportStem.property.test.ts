// Both failure directions of the export-name sanitizer.
//
// `exportStem` is prompt-injection-reachable: a model-supplied `name` rides
// joinPath(Downloads, name), and joinPath does NOT resolve "..", so a name that keeps a
// separator is an arbitrary file write. That direction was already pinned by examples.
//
// The OTHER direction was not, and a sanitizer only has to be wrong one way to be wrong: a
// filter that strips too much silently renames the user's deliverable. Both are asserted here
// as RULES over generated input rather than as a list of remembered cases, because the cases
// nobody thought of are exactly the ones a hand-written list misses.
import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { defaultExportStem, exportDestination, exportFolder, exportStem, safeName } from "./render";
import type { ProjectStoreAccess } from "../tools/store";

const FALLBACK = "project";

// Characters that make a filename unusable or dangerous on the platforms we ship to:
// separators, the Windows-reserved set, control characters, and NUL.
const HOSTILE = /[/\\<>:"|?*\u0000-\u001f]/;

// A high surrogate with no low after it, or a low with no high before it.
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("exportStem — nothing injectable survives", () => {
  it("never returns anything that could escape the export directory", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (raw) => {
        const stem = exportStem(raw, FALLBACK);
        expect(stem).not.toMatch(HOSTILE);
        expect(stem.startsWith(".")).toBe(false); // no "..", no hidden files
        expect(stem.split(/[/\\]/).length).toBe(1);
        expect(stem.length).toBeGreaterThan(0); // always a usable name
      }),
      { numRuns: 500 },
    );
  });

  it("keeps a traversal attempt inside the export directory", () => {
    // The concrete attack, spelled out: whatever a model sends, the joined path must still
    // have the export dir as its parent.
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("..", ".", "/", "\\", "etc", "evil", "C:", "~"), {
          minLength: 1,
          maxLength: 8,
        }),
        (parts) => {
          const joined = `/home/u/Downloads/${exportStem(parts.join("/"), FALLBACK)}.mp4`;
          expect(joined.split("/").slice(0, -1).join("/")).toBe("/home/u/Downloads");
        },
      ),
      { numRuns: 300 },
    );
  });

  it("strips the bidi and zero-width characters that disguise one name as another", () => {
    // Admitting Unicode admits these with it: rendered left-to-right, "evil<RLO>gpj.mp4"
    // reads as "evilfpm.jpg". They are invisible, so nothing downstream can warn about them.
    for (const sneaky of ["\u202e", "\u202d", "\u200b", "\u2066", "\ufeff", "\u200f"]) {
      expect(exportStem(`evil${sneaky}gpj`, FALLBACK)).toBe("evilgpj");
    }
  });

  it("refuses the names Windows reserves for devices", () => {
    for (const dev of ["CON", "con", "PRN", "aux", "NUL", "COM1", "lpt9"]) {
      expect(exportStem(dev, FALLBACK)).toBe(FALLBACK);
    }
    expect(exportStem("console", FALLBACK)).toBe("console"); // not reserved — only the exact name
  });

  it("keeps canonical basename boundaries within the code-point budget", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (raw) => {
        const stem = exportStem(raw, FALLBACK);
        expect(stem.endsWith(".")).toBe(false); // Windows cannot create either
        expect(stem.endsWith(" ")).toBe(false);
        expect([...stem].length).toBeLessThanOrEqual(80); // leaves room for " 999.mp4"
      }),
      { numRuns: 500 },
    );
  });

  it("cuts an over-long name between characters, never through one", () => {
    // The length bound has to slice by code POINT. Slicing by UTF-16 unit would leave a lone
    // surrogate, which is not a string any filesystem will take.
    const stem = exportStem("😀".repeat(200), FALLBACK);
    expect([...stem].length).toBe(80);
    expect(UNPAIRED_SURROGATE.test(stem)).toBe(false);
    expect(stem).toBe("😀".repeat(80));
  });
});

describe("shared export names - canonicalization boundaries", () => {
  const boundaryCharacter = fc.constantFrom(
    ".",
    " ",
    "\t",
    "\n",
    "\u00a0",
    "\u2002",
    "\u2028",
    "\u2029",
    "\u202f",
    "\u3000",
  );
  const boundary = fc.array(boundaryCharacter, { maxLength: 24 }).map((s) => s.join(""));
  const label = fc
    .array(fc.constantFrom("a", "B", "0", "é", "夏", "영", "😀", "_", "-"), {
      minLength: 1,
      maxLength: 30,
    })
    .map((s) => `cut-${s.join("")}`);

  it("retains the exact CI counterexample without exposing a hidden filename", () => {
    expect(exportStem(" .0.", FALLBACK)).toBe("0");
  });

  it("preserves the name through every ordering of boundary dots and whitespace", () => {
    fc.assert(
      fc.property(boundary, label, boundary, (prefix, name, suffix) => {
        const raw = `${prefix}${name}${suffix}`;
        expect(safeName(raw, FALLBACK)).toBe(name);
        expect(exportStem(`${raw}.mp4`, FALLBACK)).toBe(name);
        expect(defaultExportStem(`C:\\projects\\${raw}`)).toBe(name);
      }),
      { numRuns: 300 },
    );
  });

  it("does not expose a trailing dot when truncation removes the rest of a name", () => {
    fc.assert(
      fc.property(
        label,
        fc.array(
          boundaryCharacter.filter((c) => c !== "\t" && c !== "\n"),
          { minLength: 80, maxLength: 120 },
        ),
        (name, padding) => {
          const raw = `${name}${padding.join("")}tail`;
          expect(safeName(raw, FALLBACK)).toBe(name);
          expect(exportStem(`${raw}.mp4`, FALLBACK)).toBe(name);
          expect(defaultExportStem(`C:\\projects\\${raw}`)).toBe(name);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("returns the same safe default destination as the Save As project stem", async () => {
    await fc.assert(
      fc.asyncProperty(boundary, label, boundary, async (prefix, name, suffix) => {
        const projectDir = `C:\\projects\\${prefix}${name}${suffix}`;
        const result = await exportDestination(
          {
            projectDir,
            exportPath: async (filename: string) => `C:\\Downloads\\${filename}`,
            isDirectory: async () => false,
            exists: async () => false,
          },
          { name: ".." },
          undefined,
        );
        expect(result).toEqual({
          ok: true,
          filename: `${name}.mp4`,
          path: `C:\\Downloads\\${name}.mp4`,
          defaulted: true,
        });
      }),
      { numRuns: 200 },
    );
  });

  it("keeps invalid requested folders an explicit refusal, not a fallback folder", async () => {
    await fc.assert(
      fc.asyncProperty(boundary, boundary, async (prefix, suffix) => {
        const raw = `${prefix}.${suffix}`;
        expect(safeName(raw, "")).toBe("");
        const result = await exportFolder(
          {
            downloadDir: async () => "C:\\Downloads",
            artifactPath: () => "C:\\project\\internals\\exports",
            exists: async () => false,
            isDirectory: async () => false,
          },
          raw,
          undefined,
        );
        expect(result).toMatchObject({
          ok: false,
          error: expect.stringContaining("not a usable folder name"),
        });
      }),
      { numRuns: 200 },
    );
  });
});

describe("exportStem — nothing legitimate is silently dropped", () => {
  // A deliverable named by a human. Losing these characters does not rename the file to
  // something unsafe; it renames it to something WRONG, which the user only discovers in
  // their Downloads folder.
  const scripts = {
    latin: "Final Cut",
    accented: "Café Séance",
    cyrillic: "Видео",
    greek: "Βίντεο",
    cjk: "夏休みの動画",
    korean: "여름영상",
    arabic: "فيديو",
    hebrew: "סרטון",
    devanagari: "वीडियो",
    thai: "วิดีโอ",
    digits: "Take 27",
    punctuation: "rough-cut_v2",
  };

  for (const [name, value] of Object.entries(scripts)) {
    it(`preserves a ${name} name`, () => {
      expect(exportStem(value, FALLBACK)).toBe(value);
    });
  }

  it("preserves any name made of letters, digits and safe punctuation", () => {
    fc.assert(
      fc.property(
        fc
          .stringMatching(/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,40}$/u)
          .filter((s) => s.trim() === s && s.length > 0),
        (name) => {
          expect(exportStem(name, FALLBACK)).toBe(name);
        },
      ),
      { numRuns: 400 },
    );
  });

  it("only ever removes characters — it never invents one", () => {
    // A rule that survives a rewrite of the filter: sanitizing is subtractive. If a future
    // version starts transliterating or percent-encoding, this fails loudly instead of
    // quietly changing every user's filenames.
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (raw) => {
        const stem = exportStem(raw, FALLBACK);
        if (stem === FALLBACK) return; // fell back; nothing to compare against
        let i = 0;
        for (const ch of stem) {
          i = raw.indexOf(ch, i);
          expect(i).toBeGreaterThanOrEqual(0);
          i += 1;
        }
      }),
      { numRuns: 500 },
    );
  });

  it("still strips only the trailing extension, whatever the script", () => {
    expect(exportStem("夏休みの動画.mp4", FALLBACK)).toBe("夏休みの動画");
    expect(exportStem("Café.final.mov", FALLBACK)).toBe("Café.final");
  });
});

// 0.29.1: the default name follows the project's TITLE, not its folder (an id-like slug such as
// `release_0_29_0_hand_test_delete__c8c180`). The same two failure directions as above apply to a title,
// because a title is typed by a person (or written by a model) just like an export name.
describe("defaultExportStem — the title first, the folder as the fallback", () => {
  const FOLDER = "C:\\projects\\summer_reel_ab12cd";

  it("names the file exactly as the person titled the project, in any script", () => {
    for (const title of [
      "release 0.29.0 hand test (delete me)",
      "Summer Reel – final cut",
      "Café Séance",
      "夏休みの動画",
      "Видео 2",
      "Take 27, rough-cut_v2",
    ]) {
      expect(defaultExportStem(FOLDER, title)).toBe(title);
    }
  });

  it("falls back to the folder name when the title gives no usable name", () => {
    for (const title of [
      "",
      "   ",
      "...",
      "///",
      "<>:|?*",
      "con",
      "NUL",
      "\u202e\u200b",
      undefined,
    ]) {
      expect(defaultExportStem(FOLDER, title)).toBe("summer_reel_ab12cd");
    }
    expect(defaultExportStem(FOLDER)).toBe("summer_reel_ab12cd"); // the old one-argument call is unchanged
  });

  it("never lets a title escape the export directory or name a hidden or unusable file", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (title) => {
        const stem = defaultExportStem(FOLDER, title);
        expect(stem).not.toMatch(HOSTILE);
        expect(stem.startsWith(".")).toBe(false);
        expect(stem.split(/[/\\]/).length).toBe(1);
        expect(stem.length).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps a title through every ordering of boundary dots and whitespace", () => {
    const boundary = fc
      .array(fc.constantFrom(".", " ", "\t", "\u00a0", "\u3000"), { maxLength: 12 })
      .map((s) => s.join(""));
    const word = fc
      .array(fc.constantFrom("a", "B", "0", "é", "夏", "-", "_"), { minLength: 1, maxLength: 30 })
      .map((s) => `cut-${s.join("")}`);
    fc.assert(
      fc.property(boundary, word, boundary, (prefix, name, suffix) => {
        expect(defaultExportStem(FOLDER, `${prefix}${name}${suffix}`)).toBe(name);
      }),
      { numRuns: 300 },
    );
  });

  it("is what the tool's default destination uses, read from the project's own project.json", async () => {
    const asked: string[] = [];
    const reader = (json: unknown): ProjectStoreAccess["readJson"] =>
      (async (path: string, fallback: unknown) => {
        asked.push(path);
        return json ?? fallback;
      }) as ProjectStoreAccess["readJson"];
    const store = (json: unknown) => ({
      projectDir: FOLDER,
      exportPath: async (filename: string) => `C:\\Downloads\\${filename}`,
      isDirectory: async () => false,
      exists: async () => false,
      readJson: reader(json),
    });
    const titled = await exportDestination(store({ name: "Summer Reel (final)" }), {}, undefined);
    expect(titled).toEqual({
      ok: true,
      filename: "Summer Reel (final).mp4",
      path: "C:\\Downloads\\Summer Reel (final).mp4",
      defaulted: true,
    });
    expect(asked[0]).toMatch(/internals[\\/]project\.json$/);
    // No title in the file, a title that is not text, a file that cannot be read: the folder name, as before.
    for (const json of [{}, { name: 7 }, { name: "..." }, null]) {
      expect(await exportDestination(store(json), {}, undefined)).toMatchObject({
        filename: "summer_reel_ab12cd.mp4",
      });
    }
    const unreadable = {
      ...store({}),
      readJson: (async () => Promise.reject(new Error("locked"))) as ProjectStoreAccess["readJson"],
    };
    expect(await exportDestination(unreadable, {}, undefined)).toMatchObject({
      filename: "summer_reel_ab12cd.mp4",
    });
    // A name the caller gave still wins over the title.
    expect(
      await exportDestination(store({ name: "Summer Reel" }), { name: "hero.mp4" }, undefined),
    ).toMatchObject({
      filename: "hero.mp4",
    });
  });
});

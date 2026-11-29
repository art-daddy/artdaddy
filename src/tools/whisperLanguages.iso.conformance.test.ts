// The names a caller may give a language, held to the standard most of them come from: ISO 639-2 as its registration
// authority publishes it (__fixtures__/iso639-2.json, the rows that have a two-letter code). A model or a person who
// writes Czech as "ces" or "cze", or Spanish as "Castilian", must get that language transcribed: not the language
// detected from the audio (whisper-cli exits 0 with no transcript on a code it does not know, so the app sends nothing
// rather than a wrong code), and never another language. whisperLanguages.test.ts holds the engine's own table to its
// source; this holds the other names to theirs.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it, vi } from "vitest";

import iso from "./__fixtures__/iso639-2.json";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./whisperLanguages")]);
}, 120_000);

type Row = [bibliographic: string, terminologic: string, alpha2: string, english: string];
const ROWS = iso.rows as Row[];

/** The module, from a fresh load of its file: its tables and the maps built from them are made when the file loads,
 *  and the mutation run only sees a test read load-time code when the test itself did the loading. */
async function load() {
  vi.resetModules();
  return import("./whisperLanguages");
}

/** The languages the engine knows, from its own source at the release the app pins (not from the app's copy). */
function engineCodes(tag: string): string[] {
  const text = readFileSync(
    path.join(HERE, "__fixtures__", "whisper", `g_lang.${tag}.txt`),
    "utf8",
  );
  return [...text.matchAll(/\{\s*"([a-z]+)",\s*\{\s*\d+,\s*"[a-z ]+"/g)].map((m) => m[1]);
}

/** The English names ISO gives a language that are one word ("Spanish; Castilian" -> spanish, castilian). */
const oneWordNames = (english: string): string[] =>
  english
    .split(";")
    .map((name) => name.trim())
    .filter((name) => /^[A-Za-z]+$/.test(name));

describe("the names ISO 639-2 gives a language the engine knows", () => {
  it("are read from the standard's list, of its real size", () => {
    expect(iso.columns).toEqual(["bibliographic", "terminologic", "alpha2", "english"]);
    expect(ROWS.length).toBeGreaterThan(180);
    for (const [bibliographic, terminologic, alpha2] of ROWS) {
      expect(bibliographic).toMatch(/^[a-z]{3}$/);
      expect(terminologic).toMatch(/^([a-z]{3})?$/);
      expect(alpha2).toMatch(/^[a-z]{2}$/);
    }
  });

  it("reach every language of the engine that has a two-letter code", async () => {
    const { whisperCode, WHISPER_LANGUAGES_TAG } = await load();
    const engine = engineCodes(WHISPER_LANGUAGES_TAG);
    expect(engine).toHaveLength(100);
    const reached = new Set(ROWS.map(([, , alpha2]) => whisperCode(alpha2)).filter(Boolean));
    // Hawaiian and Cantonese have no two-letter code, so ISO 639-2's list cannot name them that way.
    expect(engine.filter((code) => !reached.has(code)).sort()).toEqual(["haw", "yue"]);
  });

  it("each lead to that language: the three-letter codes, both kinds, as the two-letter one does", async () => {
    const { whisperCode } = await load();
    const wrong: string[] = [];
    let walked = 0;
    for (const [bibliographic, terminologic, alpha2] of ROWS) {
      const code = whisperCode(alpha2);
      if (!code) continue;
      walked++;
      for (const written of [bibliographic, terminologic].filter(Boolean))
        if (whisperCode(written) !== code)
          wrong.push(`${written} -> "${whisperCode(written)}", ISO says ${alpha2} (${code})`);
    }
    expect(walked).toBeGreaterThan(90);
    expect(wrong).toEqual([]);
  });

  it("each lead to that language when written as ISO's English name in one word", async () => {
    const { whisperCode } = await load();
    const wrong: string[] = [];
    let walked = 0;
    for (const [, , alpha2, english] of ROWS) {
      const code = whisperCode(alpha2);
      if (!code) continue;
      for (const name of oneWordNames(english)) {
        walked++;
        if (whisperCode(name) !== code)
          wrong.push(`${name} -> "${whisperCode(name)}", ISO says ${alpha2} (${code})`);
      }
    }
    expect(walked).toBeGreaterThan(90);
    expect(wrong).toEqual([]);
  });

  // The engine is handed a language only when the caller named one it knows; a code of another language sent instead
  // would transcribe in the wrong language, which is worse than detecting it.
  it("never turn a language the engine does not know into one it does", async () => {
    const { whisperCode, languageProblem } = await load();
    const wrong: string[] = [];
    for (const [bibliographic, terminologic, alpha2, english] of ROWS) {
      if (whisperCode(alpha2)) continue;
      for (const written of [bibliographic, terminologic, ...oneWordNames(english)].filter(
        Boolean,
      )) {
        if (whisperCode(written) !== "")
          wrong.push(`${written} (${english}) -> ${whisperCode(written)}`);
        else if (languageProblem(written) === null) wrong.push(`${written}: the model is not told`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("every other name the app accepts", () => {
  // The aliases that are not ISO 639-2 codes (ISO 639-3 codes of one language of a macrolanguage, codes ISO retired,
  // English names) cannot be checked against the list above; each must still lead to the language it is written for,
  // and that is a language the list names by a two-letter code.
  it("leads to the language it is written for, one the standard names", async () => {
    const { LANGUAGE_ALIASES, whisperCode } = await load();
    const listed = new Set(ROWS.map(([, , alpha2]) => whisperCode(alpha2)).filter(Boolean));
    const aliases = Object.entries(LANGUAGE_ALIASES);
    expect(aliases.length).toBeGreaterThan(130);
    const wrong = aliases.filter(
      ([alias, code]) => whisperCode(alias) !== code || !listed.has(code),
    );
    expect(wrong).toEqual([]);
  });
});

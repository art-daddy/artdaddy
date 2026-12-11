import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { cp1252 } from "../../test/cp1252";
import { decodeText } from "./decodeText";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const BOM = [0xef, 0xbb, 0xbf];
const isUtf8 = (b: Uint8Array): boolean => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
};

describe("decodeText", () => {
  it("keeps the characters of a Windows-1252 file: accents, euro sign, curly quotes and dashes", () => {
    const text = "Café crème – €3.50 “quoted” it’s naïve … ™ œ Ÿ";
    const out = decodeText(cp1252(text));
    expect(out).toBe(text);
    expect(out).not.toContain("\ufffd");
  });

  it("keeps a lone accented letter, even as the file's last byte", () => {
    expect(decodeText(cp1252("Caf" + "é"))).toBe("Café");
    expect(decodeText(Uint8Array.from([0x61, 0xe9]))).toBe("aé");
  });

  it("leaves valid UTF-8 exactly as it reads: accents, Japanese, Hindi, emoji", () => {
    const text = "Café crème – €3.50\n日本語のテキスト\nहिन्दी\n🎬 end";
    expect(decodeText(utf8(text))).toBe(text);
  });

  it("never reads text that is valid UTF-8 as Windows-1252, even when it looks like mojibake", () => {
    // These two bytes are 'Ã©' in Windows-1252 and 'é' in UTF-8: valid UTF-8 wins.
    expect(decodeText(Uint8Array.from([0xc3, 0xa9]))).toBe("é");
  });

  it("drops a UTF-8 byte order mark and keeps the rest", () => {
    expect(decodeText(Uint8Array.from([...BOM, ...utf8("Café 日本")]))).toBe("Café 日本");
    expect(decodeText(Uint8Array.from(BOM))).toBe("");
  });

  it("reads UTF-16 when its byte order mark says so", () => {
    const le = Uint8Array.from([0xff, 0xfe, 0x43, 0x00, 0xe9, 0x00]);
    const be = Uint8Array.from([0xfe, 0xff, 0x00, 0x43, 0x00, 0xe9]);
    expect(decodeText(le)).toBe("Cé");
    expect(decodeText(be)).toBe("Cé");
  });

  it("reads an empty file as empty", () => {
    expect(decodeText(new Uint8Array(0))).toBe("");
  });

  it("property: any valid UTF-8 text comes back as it is (a leading BOM aside)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 200 }), (s) => {
        expect(decodeText(utf8(s))).toBe(s.replace(/^\ufeff/, ""));
      }),
      { numRuns: 300 },
    );
  });

  it("property: text written in Windows-1252 comes back whole unless its bytes happen to be valid UTF-8", () => {
    const chars = fc.constantFrom(..."abc XYZ.\n09éèàÉñüß€“”’–—…™½£©Ã¢¬");
    fc.assert(
      fc.property(fc.array(chars, { maxLength: 80 }), (cs) => {
        const text = cs.join("");
        const bytes = cp1252(text);
        const out = decodeText(bytes);
        if (isUtf8(bytes)) expect(out).toBe(new TextDecoder().decode(bytes));
        else {
          expect(out).toBe(text);
          expect(out).not.toContain("\ufffd");
        }
      }),
      { numRuns: 300 },
    );
  });
});

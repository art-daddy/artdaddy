import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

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

// index-windows-1252.txt of the WHATWG Encoding Standard (https://encoding.spec.whatwg.org/index-windows-1252.txt,
// identifier e56d49d9176e9a41, 18 Sep 2024), copied from that file by a script: entry n is the code point of byte
// 0x80 + n, and bytes 0x00-0x7F are ASCII. It is what Chromium's TextDecoder("windows-1252") gives.
const WHATWG_WINDOWS_1252 = `
  20AC 0081 201A 0192 201E 2026 2020 2021 02C6 2030 0160 2039 0152 008D 017D 008F
  0090 2018 2019 201C 201D 2022 2013 2014 02DC 2122 0161 203A 0153 009D 017E 0178
  00A0 00A1 00A2 00A3 00A4 00A5 00A6 00A7 00A8 00A9 00AA 00AB 00AC 00AD 00AE 00AF
  00B0 00B1 00B2 00B3 00B4 00B5 00B6 00B7 00B8 00B9 00BA 00BB 00BC 00BD 00BE 00BF
  00C0 00C1 00C2 00C3 00C4 00C5 00C6 00C7 00C8 00C9 00CA 00CB 00CC 00CD 00CE 00CF
  00D0 00D1 00D2 00D3 00D4 00D5 00D6 00D7 00D8 00D9 00DA 00DB 00DC 00DD 00DE 00DF
  00E0 00E1 00E2 00E3 00E4 00E5 00E6 00E7 00E8 00E9 00EA 00EB 00EC 00ED 00EE 00EF
  00F0 00F1 00F2 00F3 00F4 00F5 00F6 00F7 00F8 00F9 00FA 00FB 00FC 00FD 00FE 00FF
`
  .trim()
  .split(/\s+/)
  .map((hex) => parseInt(hex, 16));
const standard = (byte: number): string =>
  String.fromCodePoint(byte < 0x80 ? byte : WHATWG_WINDOWS_1252[byte - 0x80]);
const codes = (s: string): string =>
  Array.from(s, (c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(
    " ",
  );

// TextDecoder as CI's Node 20.20.2 has it (and Node 22.15): "windows-1252" reads each byte as the code point
// of the same number (ISO-8859-1), so bytes 0x80-0x9F come out as the C1 controls, not €, …, “, – and the rest.
class Iso88591TextDecoder extends TextDecoder {
  override decode(...args: Parameters<TextDecoder["decode"]>): string {
    const [input] = args;
    if (this.encoding !== "windows-1252" || !input) return super.decode(...args);
    const bytes = ArrayBuffer.isView(input)
      ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
      : new Uint8Array(input);
    return Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  }
}

// A fresh copy of decodeText's module, loaded while `decoder` is the global TextDecoder.
async function decodeTextUnder(decoder: typeof TextDecoder): Promise<typeof decodeText> {
  vi.stubGlobal("TextDecoder", decoder);
  vi.resetModules();
  return (await import("./decodeText")).decodeText;
}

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

describe("decodeText: Windows-1252 as the Encoding Standard reads it, whatever the runtime's TextDecoder does", () => {
  const decoders: [string, typeof TextDecoder][] = [
    ["this runtime's TextDecoder", TextDecoder],
    [
      "a TextDecoder that reads windows-1252 as ISO-8859-1, as Node 20.20.2's does",
      Iso88591TextDecoder,
    ],
  ];

  for (const [name, decoder] of decoders) {
    it(`gives each of the 256 byte values the character of the standard's index, with ${name}`, async () => {
      expect(WHATWG_WINDOWS_1252).toHaveLength(128);
      const decode = await decodeTextUnder(decoder);
      const wrong: string[] = [];
      for (let byte = 0; byte < 256; byte++) {
        // 0xFF is never UTF-8, so the three bytes are read as Windows-1252; the "A" first keeps them from being a BOM.
        const want = `A${standard(byte)}${standard(0xff)}`;
        const got = decode(Uint8Array.of(0x41, byte, 0xff));
        if (got !== want)
          wrong.push(`0x${byte.toString(16).toUpperCase()}: ${codes(got)}, not ${codes(want)}`);
      }
      expect(wrong).toEqual([]);
    });

    it(`reads all 256 byte values in one file, in order, none dropped or merged, with ${name}`, async () => {
      const decode = await decodeTextUnder(decoder);
      const all = Uint8Array.from({ length: 256 }, (_, byte) => byte);
      expect(codes(decode(all))).toBe(codes(Array.from(all, standard).join("")));
    });

    it(`reads a Windows-1252 file of many thousand bytes whole, every byte where it was, with ${name}`, async () => {
      const decode = await decodeTextUnder(decoder);
      const big = Uint8Array.from({ length: 70_001 }, (_, i) => i % 256);
      const want = Array.from(big, standard).join("");
      const got = decode(big);
      const firstWrong = Array.from(want).findIndex((c, i) => got[i] !== c);
      expect({ length: got.length, firstWrong }).toEqual({ length: want.length, firstWrong: -1 });
    });
  }
});

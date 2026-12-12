// The one place the bytes of a text file become text, for read_file (a path, an attached
// document, a folder search) and for describing a document when it is attached.
// A byte order mark decides UTF-16. Otherwise the bytes are UTF-8 when they are valid UTF-8,
// with a UTF-8 byte order mark dropped, and that is never second-guessed. Bytes that are not
// valid UTF-8 come from a program that wrote the Windows code page, so they are read as
// Windows-1252: every byte is a character there, and none is replaced with U+FFFD.
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// Windows-1252 is read here, not by TextDecoder("windows-1252"): Node 20.20.2's reads it as
// ISO-8859-1, which makes bytes 0x80-0x9F the C1 controls instead of €, …, “, – and the rest.
// Bytes 0x80-0x9F get the characters of the WHATWG Encoding Standard's index-windows-1252, as
// Chromium decodes them; the five the code page leaves unused (0x81, 0x8D, 0x8F, 0x90 and 0x9D)
// get U+0081, U+008D, U+008F, U+0090 and U+009D, as the index gives them. Every other byte is
// the code point of the same number.
const CHARACTERS_80_9F = [
  0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039,
  0x0152, 0x008d, 0x017d, 0x008f, 0x0090, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];
const WINDOWS_1252 = Array.from({ length: 256 }, (_, byte) =>
  byte >= 0x80 && byte < 0xa0 ? CHARACTERS_80_9F[byte - 0x80] : byte,
);
// String.fromCharCode takes the characters as arguments, so a long file goes in pieces.
const CHUNK = 8192;

function windows1252(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    const codes = new Array<number>(end - start);
    for (let i = start; i < end; i++) codes[i - start] = WINDOWS_1252[bytes[i]];
    text += String.fromCharCode.apply(null, codes);
  }
  return text;
}

export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return UTF8.decode(bytes);
  } catch {
    return windows1252(bytes);
  }
}

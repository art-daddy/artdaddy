// The one place the bytes of a text file become text, for read_file (a path, an attached
// document, a folder search) and for describing a document when it is attached.
// A byte order mark decides UTF-16. Otherwise the bytes are UTF-8 when they are valid UTF-8,
// with a UTF-8 byte order mark dropped, and that is never second-guessed. Bytes that are not
// valid UTF-8 come from a program that wrote the Windows code page, so they are read as
// Windows-1252: every byte is a character there, and none is replaced with U+FFFD.
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const WINDOWS_1252 = new TextDecoder("windows-1252");

export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return UTF8.decode(bytes);
  } catch {
    return WINDOWS_1252.decode(bytes);
  }
}

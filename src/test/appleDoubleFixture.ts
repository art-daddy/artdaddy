// What a Mac writes beside a clip it copies to a memory card or a Windows disk: `._C0001.MP4`, an AppleDouble file of
// 4096 bytes laid out as macOS writes one (its Finder notes, then an empty resource fork), with no video in it. The
// layout is AppleDouble version 2 (RFC 1740): a magic number, a version, 16 bytes of filler, the number of entries,
// then each entry's id, offset and length.
const SIZE = 4096;

function u32(bytes: Uint8Array, at: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(at, v);
}

/** A fresh copy of a Mac's hidden companion file, as found beside a clip on a card. */
export function appleDoubleBytes(): Uint8Array {
  const b = new Uint8Array(SIZE);
  u32(b, 0, 0x00051607); // AppleDouble
  u32(b, 4, 0x00020000); // version 2
  b.set(new TextEncoder().encode("Mac OS X        "), 8);
  b[24] = 0;
  b[25] = 2; // two entries
  // Finder info (id 9), with the extended attributes macOS appends to it.
  u32(b, 26, 9);
  u32(b, 30, 50);
  u32(b, 34, 3760);
  // Resource fork (id 2): its header, the line macOS writes into an empty one, and its empty map at the very end.
  u32(b, 38, 2);
  u32(b, 42, 3810);
  u32(b, 46, 286);
  b.set(new TextEncoder().encode("ATTR"), 84);
  u32(b, 3810, 0x100); // where the resource data starts
  u32(b, 3814, 0x100); // where the map starts
  u32(b, 3818, 0); // no resource data
  u32(b, 3822, 0x1e); // the map's length
  b.set(new TextEncoder().encode("This resource fork intentionally left blank   "), 3810 + 16);
  return b;
}

/** AppleSingle, the one-file form of the same notes (magic 00 05 16 00), version 1. */
export function appleSingleBytes(): Uint8Array {
  const b = appleDoubleBytes();
  u32(b, 0, 0x00051600);
  u32(b, 4, 0x00010000);
  return b;
}

// Whether an ISOBMFF file (MP4, MOV) keeps its sample index in movie fragments.
//
// The preview's reader (videoSource.ts) takes a video's sample index from its moov, and stops reading the index once it
// holds any samples. A fragmented file (a moov with an `mvex`, then `moof`+`mdat` pairs through the file: OBS's
// fragmented MP4, a browser MediaRecorder's MP4 as Edge 158 and the Mac recording fixture's WebKit write it, some phone
// and screen recorder apps, ffmpeg's `-movflags frag_keyframe`) keeps its index in fragments spread through the file,
// so the reader indexed only the fragments in the first megabyte it read: the picture stopped there, or nothing showed
// (`no_index`), and an approved original had no copy behind it (art-daddy/backlog#294, the review of #104). Until the
// reader reads every fragment, such a file is copied, whatever its codec (mediaProxy.ts).
//
// Read by box headers alone: one small read at the start of each top-level box, then at each of the moov's children,
// never the media.

/** `length` bytes of the file from `offset` (fewer at its end, none past it), or null when it cannot be read. */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array | null>;

/** Boxes walked at the top level, and in the moov, before giving up. A file with more before its moov is not told. */
export const MAX_BOXES = 1024;

interface BoxHeader {
  type: string;
  /** The whole box, its header included; 0 when it runs to the end of the file. */
  size: number;
  /** 8, or 16 with a 64-bit size. */
  headerSize: number;
}

/** The box header at the start of `head`, or null when `head` holds none (too short, or a size smaller than its own
 *  header). */
export function boxHeader(head: Uint8Array): BoxHeader | null {
  if (head.length < 8) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const size32 = view.getUint32(0);
  const type = String.fromCharCode(head[4], head[5], head[6], head[7]);
  if (size32 === 1) {
    if (head.length < 16) return null;
    const size = Number(view.getBigUint64(8));
    return size >= 16 ? { type, size, headerSize: 16 } : null;
  }
  if (size32 === 0) return { type, size: 0, headerSize: 8 };
  return size32 >= 8 ? { type, size: size32, headerSize: 8 } : null;
}

/** True when the file is fragmented: its moov declares movie fragments (an `mvex`), or a `moof` comes before any moov.
 *  False when its whole sample index is in its moov. Null when that cannot be told: a read failed, the file ended or
 *  went wrong before a moov, or there were more than MAX_BOXES boxes to walk. */
export async function fragmentedMp4(read: ReadAt): Promise<boolean | null> {
  let pos = 0;
  for (let n = 0; n < MAX_BOXES; n++) {
    const head = await read(pos, 16);
    if (!head) return null;
    const box = boxHeader(head);
    if (!box) return null;
    if (box.type === "moof") return true;
    if (box.type === "moov") return moovDeclaresFragments(read, pos, box);
    if (box.size === 0) return null; // runs to the end of the file, with no moov before it
    pos += box.size;
  }
  return null;
}

/** Whether the moov at `start` holds an `mvex`, which a file with movie fragments must have (ISO/IEC 14496-12). */
async function moovDeclaresFragments(
  read: ReadAt,
  start: number,
  moov: BoxHeader,
): Promise<boolean | null> {
  if (moov.size === 0) return null; // a moov that runs to the end of the file is not one this can walk
  const end = start + moov.size;
  let pos = start + moov.headerSize;
  for (let n = 0; n < MAX_BOXES && pos < end; n++) {
    const head = await read(pos, 16);
    if (!head) return null;
    const child = boxHeader(head);
    if (!child || child.size === 0) return null;
    if (child.type === "mvex") return true;
    pos += child.size;
  }
  return pos >= end ? false : null;
}

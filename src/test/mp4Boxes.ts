// An MP4 with something in its index that no tool at hand writes there, for tests of what a reader makes of it.

/** Where an MP4 describes the pictures of its first track. */
export const DESCRIPTIONS = ["moov", "trak", "mdia", "minf", "stbl", "stsd"];

/** `file` with `box` at the end of the box these names lead to. Its pictures are still found where the index says when
 *  they lie before it, as in every file ffmpeg writes without `+faststart`. */
export function withBox(file: Buffer, names: readonly string[], box: Buffer): Buffer {
  const bytes = Buffer.from(file);
  let at = 0;
  for (const name of names) {
    at = bytes.indexOf(name, at);
    bytes.writeUInt32BE(bytes.readUInt32BE(at - 4) + box.length, at - 4);
  }
  const end = at - 4 + file.readUInt32BE(at - 4);
  return Buffer.concat([bytes.subarray(0, end), box, bytes.subarray(end)]);
}

/** `file`, a video in H.264, saying that only the middle of its picture is meant to be seen: `w` by `h` pixels. */
export function withCleanAperture(file: Buffer, w: number, h: number): Buffer {
  const clap = Buffer.alloc(40);
  clap.writeUInt32BE(clap.length, 0);
  clap.write("clap", 4, "latin1");
  [w, 1, h, 1, 0, 1, 0, 1].forEach((n, i) => clap.writeUInt32BE(n, 8 + 4 * i));
  return withBox(file, [...DESCRIPTIONS, "avc1"], clap);
}

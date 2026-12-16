// What a picture with transparency is laid on before a model sees it (art-daddy/backlog#346). Pure: the probe's
// arguments, the reading of what it returns, and the graph that lays a picture on its background, so the rule is walked
// over generated pictures and every encoder draws the same way (media/seenPicture.ts runs it).
//
// Every still a model is shown leaves as a JPEG or inside a video (tools/geminiEncode.ts, tools/mediaFrames.ts), and
// neither has transparency: the clear parts of a picture came out as whatever colour the file keeps under them, mostly
// black, so a black logo on nothing reached the model as a black square. A picture with any transparency is therefore
// laid on a plain background first, the way the open vision models' own preprocessing lays one on white (transformers'
// `convert_to_rgb`): white, unless what can be seen of it is on average lighter than mid-grey, then black, so a white
// logo does not vanish into white either. It is still a JPEG of the same size, so no request grows. Transparency itself
// never reaches a vendor, where an image-edit model may read it as the area to repaint. An opaque picture is not
// touched: it is sent exactly as before.

/** The edge of the square grid the probe reads a picture at. Each cell is the mean of the pixels under it, so a clear
 *  patch anywhere shows (one fully clear pixel among the 256 under a cell of a 4096-pixel picture lowers its mean). */
export const SEEN_PROBE_EDGE = 256;
/** The bytes a probe returns: two SEEN_PROBE_EDGE squares of RGB, one above the other. */
export const SEEN_PROBE_BYTES = SEEN_PROBE_EDGE * SEEN_PROBE_EDGE * 2 * 3;

export type SeenBackground = "white" | "black";

/** A graph (for `-filter_complex`) that lays `input` on `background`, then goes on with `then` (a filter chain, or
 *  nothing), and names what comes out `[out]`. Each pixel becomes its colour where it shows and the background where
 *  it is clear, in proportion to its alpha; every frame of an animated picture is laid the same way. */
export function seenGraph(
  background: SeenBackground,
  then = "",
  out = "seen",
  input = "[0:v]",
): string {
  return (
    `${input}format=rgba,split[${out}_a][${out}_b];[${out}_a]drawbox=c=${background}:t=fill:replace=1[${out}_k];` +
    `[${out}_k][${out}_b]overlay=format=rgb,format=rgb24${then ? `,${then}` : ""}[${out}]`
  );
}

/** ffmpeg arguments (between the global options and the output file) that read the first frame of the picture at
 *  `abs` as raw RGB: on top, the picture laid on black (each pixel's colour times its alpha), and below it, its alpha.
 *  Each is the mean over the pixels under a cell, so neither depends on the colour a file keeps under its clear parts. */
export function seenProbeArgs(abs: string): string[] {
  const cells = `scale=${SEEN_PROBE_EDGE}:${SEEN_PROBE_EDGE}:flags=area`;
  return [
    "-i",
    abs,
    "-filter_complex",
    `[0:v]format=rgba,split[probe_p][probe_a];${seenGraph("black", cells, "probe_on", "[probe_p]")};` +
      `[probe_a]alphaextract,${cells},format=rgb24[probe_alpha];[probe_on][probe_alpha]vstack[probe]`,
    "-map",
    "[probe]",
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
  ];
}

/** What a picture is laid on before a model sees it, from what its probe returned (seenProbeArgs): null when it has no
 *  transparency (it is sent as it is), or when the probe did not return what it reads. Otherwise white, unless what can
 *  be seen of it, its lightness weighted by how much of each pixel shows, is lighter than mid-grey: then black. */
export function seenBackground(probe: Uint8Array): SeenBackground | null {
  if (probe.length !== SEEN_PROBE_BYTES) return null;
  const cells = SEEN_PROBE_EDGE * SEEN_PROBE_EDGE;
  let clear = false;
  let shown = 0; // how much shows, cell by cell (0..255 each)
  let light = 0; // the lightness of what shows, cell by cell (0..255 each, already weighted by how much shows)
  for (let i = 0; i < cells; i++) {
    const alpha = probe[(cells + i) * 3];
    if (alpha < 255) clear = true;
    shown += alpha;
    const at = i * 3;
    light += 0.2126 * probe[at] + 0.7152 * probe[at + 1] + 0.0722 * probe[at + 2];
  }
  if (!clear) return null;
  return light > shown / 2 ? "black" : "white";
}

/** How much of a picture opaqueByHeader is given to read: past a PNG's notes (an ICC profile is a few kilobytes) to the
 *  chunk that says whether any of it is clear. */
export const SEEN_HEAD_BYTES = 64 * 1024;

/** Whether a picture's own header says none of it can be clear, so it is sent as it is without a probe: a PNG of grey,
 *  colour or a palette with no transparency chunk before its pixels, a lossy WebP, or one whose header says it has no
 *  alpha. False when it may have transparency, and whenever the header does not say: another format, or a PNG whose
 *  notes run past `head`. */
export function opaqueByHeader(head: Uint8Array): boolean {
  const ascii = (at: number, n: number) => String.fromCharCode(...head.subarray(at, at + n));
  const u32be = (at: number) =>
    ((head[at] << 24) | (head[at + 1] << 16) | (head[at + 2] << 8) | head[at + 3]) >>> 0;
  if (head.length >= 33 && ascii(1, 3) === "PNG" && head[0] === 0x89 && ascii(12, 4) === "IHDR") {
    // Colour type: 0 grey, 2 colour, 3 a palette are opaque but for a tRNS chunk; 4 and 6 carry alpha.
    if (![0, 2, 3].includes(head[25])) return false;
    for (let at = 8; at + 8 <= head.length; at += 12 + u32be(at)) {
      const type = ascii(at + 4, 4);
      if (type === "tRNS") return false;
      if (type === "IDAT") return true;
    }
    return false;
  }
  if (head.length >= 21 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
    const chunk = ascii(12, 4);
    if (chunk === "VP8 ") return true; // lossy, with no alpha of its own
    if (chunk === "VP8X") return (head[20] & 0x10) === 0; // the header's own word for "some of it is clear"
    if (chunk === "VP8L" && head.length >= 25 && head[20] === 0x2f)
      return ((head[24] >> 4) & 1) === 0; // alpha_is_used
  }
  return false;
}

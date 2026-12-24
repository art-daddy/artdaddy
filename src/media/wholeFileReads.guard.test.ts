// Nothing may pull a media file into the webview heap unbounded.
//
// This rule has now been broken FIVE times by five different modules, and every time the
// symptom was the same: the app died with 0xE0000008 (Chromium's out-of-memory code) in
// app.exe, because on desktop the asset protocol serves a range-less request by reading the
// whole file into the RUST process first. A 1.84 GB screen recording killed the editor from
// the video demuxer, then the audio engine, then — after both were fixed — from a decorative
// timeline WAVEFORM. Fixing them one at a time is what let the next one ship. The fifth was the
// fix for the second and third (art-daddy/backlog#268): both read the ffmpeg extract of the
// clip's window whole, and a window is as long as the clip — a 2-hour clip's is 1.4 GB.
//
// So the list is pinned here. A module that materialises bytes must say which bound keeps it
// finite; a new one fails this test until it does. The bounds that count are: a Range request
// for a bounded span, or a hard size ceiling checked from a stat. A conform of the clip's window
// is NOT one on its own: it bounds the bytes by the clip, and a clip can run for hours.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

/** file -> why its whole-buffer read cannot grow with the source file. */
const BOUNDED = new Map<string, string>([
  [
    "preview/rangeRead.ts",
    "readRange (video): Range requests, each answered with at most ~1 MB by the asset protocol; a " +
      "URL that ignores Range answers whole (data: and blob: URLs: the inlined 1.7 KB check clip, a " +
      "web upload already in memory), and that body is read as it streams in, only as far as the " +
      "span asked for, the rest cancelled unread. readExactRange (sound): reads only a 206 " +
      "whose Content-Range is the span asked for, and cancels any other answer unread",
  ],
  [
    "preview/wavChunks.ts",
    "reads an extract whole only where its file server refuses ranges and a stat puts it within " +
      "MAX_PREVIEW_MEDIA_BYTES (unknown counts as too big); otherwise by range, a chunk at a time",
  ],
  [
    "preview/audioEngine.ts",
    "desktop reads the conformed extract by range, a 10 s chunk at a time, holding at most " +
      "CACHED_CHUNKS; only the web build (no ffmpeg) reads the source whole, refused over " +
      "MAX_PREVIEW_MEDIA_BYTES from a stat",
  ],
  [
    "components/ClipWaveform.tsx",
    "desktop scans the same extract by range, a chunk at a time (scanPeaks); only the web build " +
      "reads the source whole, refused over MAX_PREVIEW_MEDIA_BYTES from a stat",
  ],
  [
    "preview/straightBitmap.ts",
    "an image must be whole to decode; import bounds dimensions (imageDims) and TIFF/HEIC " +
      "go through a generated PNG stand-in. Its other callers hand it one frame of an animated " +
      "still's own pack (preview/stillAnimation.ts, below) or a title's own canvas",
  ],
  ["preview/renderer.ts", "reads back a canvas blob the renderer itself just produced"],
  [
    "media/svgDraw.ts",
    "reads back the PNG its own canvas just drew, at most 4096 pixels a side (SVG_MAX_EDGE); the SVG " +
      "it draws was read under SVG_MAX_BYTES, checked from a stat first",
  ],
  ["lib/upload.ts", "staged by path in chunks; the whole-file read is the small-file branch"],
  ["tools/import.ts", "downloads have their own byte cap before the buffer is taken"],
  [
    "components/RecordDialog.tsx",
    "the take is capped at MAX_RECORDING_BYTES as chunks arrive; the recorder stops itself",
  ],
  ["preview/__probe_video.ts", "dev-only probe page, not in the production bundle"],
  [
    "preview/__probeStream.ts",
    "dev-only probe decodes only the worker's own JPEG capture capped at a 160-pixel edge, never source media",
  ],
  [
    "preview/stillAnimation.ts",
    "fetches the frame pack our own generator wrote, never the source: packSize caps its frames " +
      "at 64 M pixels together (media/stillFrames.ts), and each frame is decoded on its own",
  ],
]);

const READS_BYTES = /\.arrayBuffer\(\)|createImageBitmap\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules") walk(p, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$|\.e2e\.ts$/.test(name)) {
      out.push(p);
    }
  }
  return out;
}

describe("whole-file reads into the webview", () => {
  it("every module that materialises bytes states what bounds it", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = file.slice(SRC.length + 1).replace(/\\/g, "/");
      if (!READS_BYTES.test(readFileSync(file, "utf8"))) continue;
      if (!BOUNDED.has(rel)) offenders.push(rel);
    }
    expect(
      offenders,
      `These read a whole buffer into the webview. On desktop the asset protocol answers a ` +
        `range-less request by reading the ENTIRE file in the Rust process, so an oversized ` +
        `source is an app crash, not a slow load. Bound it with a Range request, an ffmpeg ` +
        `conform of the clip's window, or a size ceiling from a stat — then record which, here.`,
    ).toEqual([]);
    // Reads every source file: ~0.1 s alone, over vitest's 5 s default under a full parallel run.
  }, 30_000);

  it("...and the list has no stale entries hiding a module that stopped reading bytes", () => {
    const stale = [...BOUNDED.keys()].filter(
      (rel) => !READS_BYTES.test(readFileSync(join(SRC, rel), "utf8")),
    );
    expect(stale, "these no longer read whole buffers; drop them so the list stays honest").toEqual(
      [],
    );
  });
});

// art-daddy/backlog#268. The byte-range reader the preview's sound needs refuses any answer other than
// the range it asked for. The video reader must not: a production build inlines the H.264 calibration
// clip (1,666 bytes, under the bundler's 4 KB inline limit) as a data: URL, and a data: URL answers
// 200 with the whole file. Refusing it failed the calibration, so every H.264 video waited for a
// preview copy. These hold VideoSource to what it opened before the sound's reader changed.
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { VideoSource } from "./videoSource";

const CLIP = new Uint8Array(readFileSync(path.resolve("src/preview/h264Calibration.mp4")));
/** What a production build hands VideoSource for `new URL("./h264Calibration.mp4", import.meta.url)`. */
const DATA_URL = `data:video/mp4;base64,${Buffer.from(CLIP).toString("base64")}`;

/** Open `url` and read its picture size, as the calibration does before decoding a frame. */
async function opened(url: string): Promise<{ w: number; h: number }> {
  const source = new VideoSource(url);
  try {
    await source.whenReady();
    return { w: source.dims.w, h: source.dims.h };
  } finally {
    source.close();
  }
}

describe("VideoSource opens what it opened before the sound's strict byte ranges", () => {
  it("opens the H.264 calibration clip from the data: URL a production build inlines", async () => {
    // The runtime's own fetch: a data: URL ignores Range and answers 200 with the whole file.
    const dims = await opened(DATA_URL);
    expect(dims.w).toBeGreaterThan(0);
    expect(dims.h).toBeGreaterThan(0);
  });

  it("and opens it the same from a file server that answers ranges", async () => {
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]) + 1, CLIP.length);
      return new Response(CLIP.slice(start, end), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end - 1}/${CLIP.length}` },
      });
    });
    const fromServer = await opened("C:/Program Files/ArtDaddy/h264Calibration.mp4");
    vi.unstubAllGlobals();
    expect(fromServer).toEqual(await opened(DATA_URL));
  });
});

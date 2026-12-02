// The H.264 check as a release build runs it (art-daddy/backlog#294). A production build inlines the four-colour check
// clip (1,666 bytes, under the bundler's 4 KB inline limit) as a `data:` URL, and a `data:` URL answers a byte-range
// request with the whole file (status 200, no Content-Range: measured in Chromium 149, Edge 158 and the app's own
// WebView2 158 on the lab PC). The video reader took that whole file for the range it asked for, so the decoder was
// handed the file's first bytes as the clip's first frame, decoded nothing, and the check failed: every H.264 video
// then waited for a preview copy. Here the real check reads the real clip through this runtime's own `data:` URL
// fetch; only the decoder and the canvas are stand-ins, and the decoder decodes nothing but the clip's real frames.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CLIP = new Uint8Array(readFileSync(path.resolve("src/preview/h264Calibration.mp4")));
/** What a production build hands the check for `new URL("./h264Calibration.mp4", import.meta.url)`. */
const DATA_URL = `data:video/mp4;base64,${Buffer.from(CLIP).toString("base64")}`;
/** The clip's two frames where the shipped ffprobe finds them (`-show_packets`: pos 865 size 785, pos 1650 size 16). */
const FRAMES = [
  { key: true, bytes: CLIP.subarray(865, 865 + 785) },
  { key: false, bytes: CLIP.subarray(1650, 1650 + 16) },
];
/** Its four quadrants as a correct decoder draws them, at the points the check reads. */
const TRUE_COLOURS = {
  topLeft: [224, 16, 16],
  topRight: [16, 224, 16],
  bottomLeft: [16, 16, 224],
  bottomRight: [240, 240, 240],
};

const realFetch = globalThis.fetch;
const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

interface Chunk {
  type: string;
  timestamp: number;
  data: Uint8Array;
}
let handed: Chunk[] = [];

/** A decoder that decodes the clip's real frames, and fails on anything else as a real one does on garbage. */
class FramesOnlyDecoder {
  state = "unconfigured";
  constructor(
    private readonly init: { output: (frame: unknown) => void; error: (e: Error) => void },
  ) {}
  configure(): void {
    this.state = "configured";
  }
  decode(chunk: Chunk): void {
    handed.push(chunk);
    const frame = FRAMES.find((f) => same(f.bytes, chunk.data));
    if (!frame || frame.key !== (chunk.type === "key")) {
      this.state = "closed";
      queueMicrotask(() => this.init.error(new Error("EncodingError: Decoding error.")));
      return;
    }
    const picture = {
      timestamp: chunk.timestamp,
      displayWidth: 160,
      displayHeight: 96,
      colours: TRUE_COLOURS,
      close() {},
    };
    queueMicrotask(() => this.init.output(picture));
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  close(): void {
    this.state = "closed";
  }
}

class Chunked {
  readonly type: string;
  readonly timestamp: number;
  readonly data: Uint8Array;
  constructor(init: Chunk) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = new Uint8Array(init.data); // a real EncodedVideoChunk copies its bytes too
  }
}

/** Reads back the colour of whichever quadrant a point falls in, from the picture drawn on it. */
class QuadrantCanvas {
  private picture: { colours: Record<string, number[]> } | null = null;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
  getContext() {
    return {
      drawImage: (picture: { colours: Record<string, number[]> }) => {
        this.picture = picture;
      },
      getImageData: (x: number, y: number) => {
        const quadrant = `${y < this.height / 2 ? "top" : "bottom"}${x < this.width / 2 ? "Left" : "Right"}`;
        return { data: new Uint8ClampedArray([...this.picture!.colours[quadrant], 255]) };
      },
    };
  }
}

/** Every read of the check clip is answered as `answer` answers it. */
function serveClip(answer: (init?: RequestInit) => Promise<Response>): void {
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
    String(url).endsWith("h264Calibration.mp4") ? answer(init) : realFetch(url, init),
  );
}

async function freshCheck(): Promise<boolean> {
  vi.resetModules(); // the answer is kept for the session: each case needs a fresh one
  const { highH264DecodesCorrectly } = await import("./h264Support");
  return highH264DecodesCorrectly();
}

beforeEach(() => {
  handed = [];
  vi.stubGlobal("VideoDecoder", FramesOnlyDecoder);
  vi.stubGlobal("EncodedVideoChunk", Chunked);
  vi.stubGlobal("OffscreenCanvas", QuadrantCanvas);
});
afterEach(() => vi.unstubAllGlobals());

describe("the H.264 check, on the check clip as a release build stores it", () => {
  it("is the clip the frame table was read from, and this runtime answers its data: URL as the web view does", async () => {
    expect(createHash("sha256").update(CLIP).digest("hex")).toBe(
      "303f854468f4754733554f9c907366499a1f5a2241ac22b6f8f35bb7ffe4a096",
    );
    // Without this the case below could not fail: a runtime that honoured the range would hide the bug.
    const answer = await realFetch(DATA_URL, { headers: { Range: "bytes=865-1665" } });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-range")).toBeNull();
    expect(new Uint8Array(await answer.arrayBuffer())).toEqual(CLIP);
  });

  it("decodes the clip from its data: URL, so H.264 is trusted", async () => {
    serveClip((init) => realFetch(DATA_URL, init));
    expect(await freshCheck()).toBe(true);
    expect(handed[0]?.type).toBe("key");
    expect(
      same(handed[0].data, FRAMES[0].bytes),
      "the decoder was not handed the clip's first frame",
    ).toBe(true);
  });

  it("decodes it the same where the clip is read by range, as a dev build serves it", async () => {
    serveClip(async (init) => {
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range") ?? "")!;
      const end = Math.min(Number(to), CLIP.length - 1);
      return new Response(CLIP.slice(Number(from), end + 1), {
        status: 206,
        headers: { "Content-Range": `bytes ${from}-${end}/${CLIP.length}` },
      });
    });
    expect(await freshCheck()).toBe(true);
    expect(same(handed[0].data, FRAMES[0].bytes)).toBe(true);
  });

  // The failure direction: a decoder handed the clip's real frames still has to draw them in their true colours.
  it("still distrusts a decoder that draws the clip's real frames in the wrong colours", async () => {
    serveClip((init) => realFetch(DATA_URL, init));
    TRUE_COLOURS.topLeft = [128, 128, 128];
    try {
      expect(await freshCheck()).toBe(false);
      expect(same(handed[0].data, FRAMES[0].bytes)).toBe(true);
    } finally {
      TRUE_COLOURS.topLeft = [224, 16, 16];
    }
  });
});

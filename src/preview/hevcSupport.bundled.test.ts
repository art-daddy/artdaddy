// The HEVC check as a release build runs it (art-daddy/backlog#294, the owner's P1 of 2 Dec). A production build
// inlines the four-colour HEVC check clip (1,024 bytes, under the bundler's 4 KB inline limit) as a `data:` URL, which
// answers a byte-range request with the whole file: the reader fixed for the H.264 check reads it as the range asked
// for. Here the real check reads the real clip through this runtime's own `data:` URL fetch; only the decoder and the
// canvas are stand-ins, and the decoder decodes nothing but the clip's real frames, given the clip's real hvcC.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const CLIP = new Uint8Array(readFileSync(path.resolve("src/preview/hevcCheck.mp4")));
/** What a production build hands the check for `new URL("./hevcCheck.mp4", import.meta.url)`. */
const DATA_URL = `data:video/mp4;base64,${Buffer.from(CLIP).toString("base64")}`;
/** The clip's two frames where the shipped ffprobe finds them (`-show_packets`: pos 936 size 69, pos 1005 size 19). */
const FRAMES = [
  { key: true, bytes: CLIP.subarray(936, 936 + 69) },
  { key: false, bytes: CLIP.subarray(1005, 1005 + 19) },
];
/** The clip's hvcC payload, found by its box's name in the file's bytes. */
const HVCC = (() => {
  for (let at = 4; at + 4 <= CLIP.length; at++) {
    if (String.fromCharCode(...CLIP.subarray(at, at + 4)) !== "hvcC") continue;
    const size =
      ((CLIP[at - 4] << 24) | (CLIP[at - 3] << 16) | (CLIP[at - 2] << 8) | CLIP[at - 1]) >>> 0;
    return CLIP.subarray(at + 4, at - 4 + size);
  }
  throw new Error("no hvcC box");
})();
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
let configured: VideoDecoderConfig[] = [];
/** What the stand-in web view answers when asked whether it decodes HEVC. */
let supported = true;

/** A decoder that decodes the clip's real frames, given the clip's real hvcC, and fails on anything else. */
class FramesOnlyDecoder {
  static isConfigSupported = async () => ({ supported });
  state = "unconfigured";
  private description = new Uint8Array();
  constructor(
    private readonly init: { output: (frame: unknown) => void; error: (e: Error) => void },
  ) {}
  configure(config: VideoDecoderConfig): void {
    configured.push(config);
    this.description = new Uint8Array(config.description as Uint8Array);
    this.state = "configured";
  }
  decode(chunk: Chunk): void {
    handed.push(chunk);
    const frame = FRAMES.find((f) => same(f.bytes, chunk.data));
    if (!same(this.description, HVCC) || !frame || frame.key !== (chunk.type === "key")) {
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
    this.data = new Uint8Array(init.data);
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

async function freshCheck(): Promise<{ passes: boolean; refused: boolean }> {
  vi.resetModules(); // the answer is kept for the session: each case needs a fresh one
  const { hevcDecodesCorrectly, hevcRefused } = await import("./hevcSupport");
  return { passes: await hevcDecodesCorrectly(), refused: await hevcRefused() };
}

beforeEach(() => {
  handed = [];
  configured = [];
  supported = true;
  vi.stubGlobal("fetch", (url: string | URL, init?: RequestInit) =>
    String(url).endsWith("hevcCheck.mp4") ? realFetch(DATA_URL, init) : realFetch(url, init),
  );
  vi.stubGlobal("VideoDecoder", FramesOnlyDecoder);
  vi.stubGlobal("EncodedVideoChunk", Chunked);
  vi.stubGlobal("OffscreenCanvas", QuadrantCanvas);
});
afterEach(() => vi.unstubAllGlobals());

describe("the HEVC check, on its clip as a release build stores it", () => {
  it("is the clip the frame table was read from: 8-bit Main HEVC in an hvc1 entry, under the inline limit", () => {
    expect(createHash("sha256").update(CLIP).digest("hex")).toBe(
      "54fe76d93f9eb988cc61e80e663a28c337d24c64b39989067ce67964164b372a",
    );
    expect(CLIP.length).toBeLessThan(4096);
    expect(HVCC[1] & 0x1f, "general_profile_idc: Main").toBe(1);
  });

  it("decodes the clip from its data: URL, handed its hvcC and its first frame, so HEVC is trusted", async () => {
    expect(await freshCheck()).toEqual({ passes: true, refused: false });
    expect(configured[0]?.codec).toMatch(/^hvc1\./);
    expect(same(new Uint8Array(configured[0].description as Uint8Array), HVCC)).toBe(true);
    expect(handed[0]?.type).toBe("key");
    expect(same(handed[0].data, FRAMES[0].bytes), "not handed the clip's first frame").toBe(true);
  });

  // The lab PC: its web view says it does not decode HEVC. The check fails without starting a decoder, and the
  // failure says it was refused: nothing wrong can show, so a video not looked at yet need not wait (nativeDecode.ts).
  it("fails, as refused, where the web view says it does not decode HEVC", async () => {
    supported = false;
    expect(await freshCheck()).toEqual({ passes: false, refused: true });
    expect(configured, "a decoder was started").toEqual([]);
  });

  it("fails, and not as refused, where the decoder draws the clip's real frames in the wrong colours", async () => {
    TRUE_COLOURS.topLeft = [128, 128, 128];
    try {
      expect(await freshCheck()).toEqual({ passes: false, refused: false });
      expect(same(handed[0].data, FRAMES[0].bytes)).toBe(true);
    } finally {
      TRUE_COLOURS.topLeft = [224, 16, 16];
    }
  });
});

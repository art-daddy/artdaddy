// The WebKit model the seam tests render with (webkitSource.ts), held to what WebKit really played.
// In QA of art-daddy/artdaddy#67, CI's WebKit (Ubuntu, Playwright's WebKit 26.5, an AudioContext at
// 44.1 kHz) recorded a click where the two 10 s pieces of a trimmed clip's sound met: one step of
// 0.25754496455192566, the same to the last digit in CI runs 46552827572 and 46570991472. The sound
// was QA's stepped tone (e2e/ui/preview/lib/sound.ts), trimmed to start at its third second and
// extracted by the bundled ffmpeg with the preview's conform recipe; its samples around the 10 s
// mark, alike in both channels, are below.
import { describe, expect, it } from "vitest";

import { frameTime } from "../preview/audioEngine";
import { webkitPlays } from "./webkitSource";

/** The extract's frames 479,990 to 479,999 (the end of its first chunk) and 480,000 to 480,009. */
const END_OF_FIRST = [10517, 11083, 11440, 11580, 11503, 11209, 10703, 9995, 9099, 8031];
const START_OF_SECOND = [6812, 5464, 4014, 2487, 914, -677, -2255, -3790, -5254, -6619];
/** What CI's recording tap heard around the step, to four places. */
const RECORDED = [0.3108, 0.2825, 0.248, 0.4204, 0.1628, 0.1143, 0.0632, 0.0107];

describe("the WebKit model", () => {
  it("plays what CI's WebKit played where a clip's two 10 s pieces met at 44.1 kHz", () => {
    const CHUNK = 480_000;
    const RATE = 44_100;
    const piece = (at: number, samples: number[]) => {
      const data = new Float32Array(CHUNK);
      data.set(
        samples.map((s) => s / 32768),
        at,
      );
      return { length: CHUNK, sampleRate: 48_000, getChannelData: () => data };
    };
    // As 36b56313 started them: the clip played from its start, sound frame 0 due on context frame
    // 63,997; its first chunk came 7,536 frames late, so the first piece starts that far in, on the
    // context frame those frames come to; the second where the first chunk's 480,000 frames end.
    const origin = 63_997;
    const late = 7_536;
    const at = (frames: number): number => frameTime(origin + (frames * RATE) / 48_000, RATE);
    const seam = origin + 441_000;
    const out = new Float32Array(seam + 8);
    const hits = new Uint8Array(seam + 8);
    webkitPlays(
      {
        buffer: piece(CHUNK - 10, END_OF_FIRST),
        playbackRate: 1,
        when: at(late),
        offset: late / 48_000,
        duration: (CHUNK - late) / 48_000,
      },
      RATE,
      0,
      out,
      hits,
    );
    webkitPlays(
      {
        buffer: piece(0, START_OF_SECOND),
        playbackRate: 1,
        when: at(CHUNK),
        offset: 0,
        duration: CHUNK / 48_000,
      },
      RATE,
      0,
      out,
      hits,
    );
    const heard = Array.from(out.subarray(seam - 3, seam + 5), (v) => Math.round(v * 1e4) / 1e4);
    expect(heard).toEqual(RECORDED);
    expect(Math.abs(out[seam + 1] - out[seam])).toBe(0.25754496455192566);
    // The cause: the first piece plays the frame the second one starts on.
    expect([...hits.subarray(seam - 1, seam + 2)]).toEqual([1, 2, 1]);
  });
});

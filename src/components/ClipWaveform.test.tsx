// The third door onto the same crash: a decorative timeline waveform fetched the WHOLE source
// to draw peaks, so a 1.84 GB recording took the editor down (0xE0000008 — out of memory in
// the Rust process that serves the asset) after the video and audio paths had both been fixed.
// It now reads the ffmpeg-conformed extract of the clip's window instead.
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ resolved: [] as string[] }));

vi.mock("../preview/resolve", () => ({
  resolveSourceUrl: vi.fn(async (_s: unknown, ref: string) => {
    h.resolved.push(ref);
    return `mem:${ref}`;
  }),
}));

import { ClipWaveform } from "./ClipWaveform";
import { conformWindow, setPreviewAudioRunner } from "../preview/conformAudio";
import { computePeaks, peaksToPath } from "../preview/waveform";
import { DATA_OFFSET, MemDisk, ffmpegLike, serveDisk, wavSample } from "../test/conformDisk";
import { type AssetRead, ignoringRanges, serveLikeTauri, virtualWav } from "../test/wavAsset";
import { ProjectStoreAccess } from "../tools/store";

const SOURCE = "media_9a07ca3d8344";
const HUGE = 1_840_198_666;

/** A store over a multi-GB source whose files exist once ffmpeg "writes" them. */
function storeOver(size: number | null) {
  const written = new Set<string>();
  return {
    written,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store: {
      projectDir: "/p",
      resolveRef: async (r: string) => (r.startsWith("/p/") ? r : `C:/Downloads/${r}.mp4`),
      byteSize: async () => size,
      prepareArtifact: async (rel: string) => `/p/internals/cache/${rel}`,
      exists: async (p: string) => written.has(p),
    } as any,
  };
}

beforeEach(() => {
  h.resolved = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).AudioContext = function () {
    return {
      decodeAudioData: async () => ({ getChannelData: () => new Float32Array(2048) }),
      close: async () => undefined,
    };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(8) })),
  );
});

describe("ClipWaveform — bounded by the clip, not the file", () => {
  it("draws from the conformed WINDOW and never fetches the multi-GB source", async () => {
    const ran: string[][] = [];
    const { store, written } = storeOver(HUGE);
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            ran.push(args);
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    // The extract reads as the desktop app serves it, so the one read is not failed and tried again.
    vi.stubGlobal(
      "fetch",
      serveLikeTauri(
        virtualWav(3 * 48_000, () => 0),
        [],
      ),
    );

    render(<ClipWaveform store={store} source={SOURCE} inSec={2} outSec={5} />);

    await waitFor(() => expect(h.resolved.length).toBeGreaterThan(0));
    // The OUTCOME: what it asked to read is the extract, not the recording.
    expect(h.resolved).toHaveLength(1);
    expect(h.resolved[0]).toContain("/internals/cache/preview/audio_");
    expect(h.resolved[0]).not.toContain(SOURCE);
    // ...and it asked ffmpeg for exactly the clip's 3 seconds.
    expect(ran[0][ran[0].indexOf("-ss") + 1]).toBe("2.000");
    expect(ran[0][ran[0].indexOf("-t") + 1]).toBe("3.000");
  });

  // The failure direction: with no ffmpeg the source WOULD be read whole, so an oversized one
  // is refused rather than drawn. A waveform is decorative; crashing the editor for it is not.
  it("refuses an oversized source where there is no ffmpeg to conform with", async () => {
    setPreviewAudioRunner(async () => null);
    const { store } = storeOver(HUGE);
    render(<ClipWaveform store={store} source={SOURCE} inSec={0} outSec={5} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(h.resolved).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("...but still draws an ordinary file there — the ceiling is not refusing everything", async () => {
    setPreviewAudioRunner(async () => null);
    const { store } = storeOver(4_000_000);
    render(<ClipWaveform store={store} source={SOURCE} inSec={0} outSec={5} />);
    await waitFor(() => expect(h.resolved).toEqual([SOURCE]));
  });
});

// art-daddy/backlog#268: the extract of a long window is itself too big to read in one piece (about
// 11.5 MB a minute; a 3-hour clip's is 2.2 GB, and reading it whole took the app down). The
// waveform reads it a chunk at a time, and still draws every peak of it.
describe("ClipWaveform — the window's extract is read a piece at a time (art-daddy/backlog#268)", () => {
  const RATE = 48_000;
  const CHUNK_BYTES = 10 * RATE * 4;

  /** Serve the extract as a WAV of `seconds` like the desktop app does; ffmpeg "writes" it. */
  function extract(seconds: number, sample: (f: number, ch: number) => number) {
    const reads: AssetRead[] = [];
    vi.stubGlobal("fetch", serveLikeTauri(virtualWav(seconds * RATE, sample), reads));
    const { store, written } = storeOver(HUGE);
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    return { reads, store };
  }

  it("draws every peak of the window from chunked reads, never reading the extract whole", async () => {
    // A different level each second, so a waveform drawn from the wrong part of the file, or
    // from nothing, cannot match.
    const level = (f: number, ch: number) =>
      ch === 0 ? ((Math.floor(f / RATE) * 997) % 32768) - 16384 : 0;
    const { reads, store } = extract(70, level);
    const { container } = render(
      <ClipWaveform store={store} source={SOURCE} inSec={0} outSec={70} />,
    );
    await waitFor(() => expect(container.querySelector("path")).not.toBeNull(), {
      timeout: 10_000,
    });
    const whole = Float32Array.from({ length: 70 * RATE }, (_, f) => level(f, 0) / 32768);
    expect(container.querySelector("path")!.getAttribute("d")).toBe(
      peaksToPath(computePeaks(whole, 400), 100),
    );
    expect(reads.filter((r) => !r.ranged)).toEqual([]);
    expect(Math.max(...reads.map((r) => r.to - r.from + 1))).toBeLessThanOrEqual(CHUNK_BYTES);
  });

  it("stops reading a 3-hour extract once its clip leaves the timeline", async () => {
    const { reads, store } = extract(11_400, () => 0);
    // Each answer comes back in a later task, as the app's own file server's do.
    const served = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      await new Promise((r) => setTimeout(r, 0));
      return served(url, init);
    });
    const { unmount } = render(
      <ClipWaveform store={store} source={SOURCE} inSec={0} outSec={11_400} />,
    );
    await waitFor(() => expect(reads.length).toBeGreaterThan(0));
    expect(reads.filter((r) => !r.ranged)).toEqual([]); // the bug read all 2.2 GB here
    await waitFor(() => expect(reads.some((r) => r.from > 0)).toBe(true));
    unmount();
    const atUnmount = reads.length;
    await new Promise((r) => setTimeout(r, 100));
    // The chunk being read when it went may finish; nothing after it is asked for.
    expect(reads.length - atUnmount).toBeLessThanOrEqual(2);
    expect(reads.filter((r) => !r.ranged)).toEqual([]);
  });

  it("draws nothing for a 3-hour extract where the file server ignores ranges, and never reads it whole", async () => {
    const { store } = extract(1, () => 0);
    const server = ignoringRanges(virtualWav(11_400 * RATE, () => 0));
    vi.stubGlobal("fetch", server.fetch);
    const { container } = render(
      <ClipWaveform store={store} source={SOURCE} inSec={0} outSec={11_400} />,
    );
    await waitFor(() => expect(server.seen.requests).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 50));
    expect(server.seen.consumed).toBe(0); // the bug read all 2.2 GB here
    expect(server.seen.cancelled).toBeGreaterThan(0);
    expect(container.querySelector("path")).toBeNull();
  });
});

// art-daddy/backlog#146: the waveform reads the same extract the sound engine plays, and met it torn the
// same way. An extract found torn on disk (left by an older version, which wrote it in place) is made
// again, and the waveform drawn is the whole window's.
describe("ClipWaveform — a window's extract found torn on disk (art-daddy/backlog#146)", () => {
  it("is made again, and the waveform drawn is the whole window's", async () => {
    const RATE = 48_000;
    const source = "C:/footage/talk.mp4";
    const disk = new MemDisk();
    disk.put(source, new Uint8Array(64));
    const store = new ProjectStoreAccess("C:/projects/waveform", disk);
    const ffmpeg = ffmpegLike(disk);
    const wav = (await conformWindow({ store, runner: ffmpeg }, source, 0, 2))!.wav;
    // As a second run leaves it: the whole length, zeros up to 1 s in but for the two sizes.
    const torn = disk.bytes(wav)!;
    const sizes = [torn.slice(4, 8), torn.slice(DATA_OFFSET - 4, DATA_OFFSET)];
    torn.fill(0, 0, DATA_OFFSET + RATE * 4);
    torn.set(sizes[0], 4);
    torn.set(sizes[1], DATA_OFFSET - 4);
    disk.put(wav, torn);
    setPreviewAudioRunner(async () => ffmpeg);
    vi.stubGlobal("fetch", serveDisk(disk));

    const { container } = render(
      <ClipWaveform store={store} source={source} inSec={0} outSec={2} />,
    );
    await waitFor(() => expect(container.querySelector("path")).not.toBeNull());
    const whole = Float32Array.from({ length: 2 * RATE }, (_, f) => wavSample(f, 0) / 32768);
    expect(container.querySelector("path")!.getAttribute("d")).toBe(
      peaksToPath(computePeaks(whole, 400), 100),
    );
    expect(ffmpeg.outputs).toHaveLength(2);
  });
});

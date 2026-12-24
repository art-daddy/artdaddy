import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import fc from "fast-check";
import MP4Box, { type MP4ArrayBuffer } from "mp4box";
import { PreviewFailureError } from "./previewFailure";
import { VideoSource, bytesOf, indexedVideoSamples } from "./videoSource";
import { H264_KINDS, h264KindPath } from "../test/h264Kinds";
import { HEVC_KINDS, hevcKindPath } from "../test/hevcKinds";

afterEach(() => vi.unstubAllGlobals());

it("every indexed video packet matches the independent reader in the retained Mac recording", () => {
  const fixture = path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4");
  const data = readFileSync(fixture);
  const file = MP4Box.createFile();
  let samples: ReturnType<typeof indexedVideoSamples> = [];
  file.onReady = (info) => {
    samples = indexedVideoSamples(file, info.videoTracks[0].id);
  };
  const bytes = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength,
  ) as MP4ArrayBuffer;
  bytes.fileStart = 0;
  file.appendBuffer(bytes);
  expect(createHash("sha256").update(data).digest("hex")).toBe(
    "bc112240be3dc61e81f8c6b2cdb58160d19a4cdc96a84d193f9c0860142db6fb",
  );
  expect(samples).toHaveLength(84);
  const packets = samples.map((sample) => ({
    offset: sample.offset,
    size: sample.size,
    cts: sample.cts,
    duration: sample.duration,
    isSync: sample.isSync,
    hash: `SHA256:${createHash("sha256")
      .update(data.subarray(sample.offset, sample.offset + sample.size))
      .digest("hex")}`,
  }));
  expect(createHash("sha256").update(JSON.stringify(packets)).digest("hex")).toBe(
    "96c37d02c928effb579804874004e654b4c64568833af79d0f56e2ac45226a22",
  );
});

it("a paused seek reaches later frames without exhausting a small native frame pool", async () => {
  const sources = new Set<{ timestamp: number; close: () => void }>();
  let queue: Array<{ timestamp: number }> = [];
  let output: (frame: unknown) => void = () => undefined;
  let scheduled = false;
  const drain = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      while (queue.length && sources.size < 4) {
        const chunk = queue.shift()!;
        const frame = {
          timestamp: chunk.timestamp,
          close: () => {
            sources.delete(frame);
            drain();
          },
        };
        sources.add(frame);
        output(frame);
      }
    });
  };
  vi.stubGlobal(
    "VideoDecoder",
    class {
      state = "configured";
      constructor(options: { output: (frame: unknown) => void }) {
        output = options.output;
      }
      configure() {}
      decode(chunk: { timestamp: number }) {
        queue.push(chunk);
        drain();
      }
      flush() {
        drain();
        return Promise.resolve();
      }
      reset() {
        queue = [];
      }
      close() {
        this.state = "closed";
        queue = [];
      }
    },
  );
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      constructor(public input: { timestamp: number }) {}
      get timestamp() {
        return this.input.timestamp;
      }
    },
  );
  const source = Object.create(VideoSource.prototype) as VideoSource;
  Object.assign(source, {
    samples: Array.from({ length: 100 }, (_, index) => ({
      cts: index,
      duration: 1,
      isSync: index === 0,
      offset: index,
      size: 1,
    })),
    timescale: 30,
    startCts: 0,
    ready: Promise.resolve(),
    config: { codec: "avc1.42001e" },
    buffer: new Map(),
    decoder: null,
    fedIndex: -1,
    requestedIndex: -1,
    feeding: Promise.resolve(),
    feedEpoch: 0,
    drainedRun: -1,
    runStart: -1,
    pending: null,
    maxOutputTs: -1,
    keepTs: -1,
    decoderStarts: 0,
    readRange: async (start: number, end: number) => ({
      bytes: new Uint8Array(end - start + 1),
      start,
      total: 100,
    }),
  });
  try {
    const later = await source.frameAt(2);
    expect(later?.timestamp).toBe(2000000);
    const early = await source.frameAt(0.4);
    expect(early?.timestamp).toBe(400000);
    expect(sources.size).toBeLessThanOrEqual(4);
  } finally {
    source.close();
  }
  expect(sources.size).toBe(0);
});

it.each([2, 4, 8])(
  "live rewind recovers with a %i-frame pool without restarting cached frames",
  async (capacity) => {
    const data = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));
    const live = new Set<{ timestamp: number; close: () => void }>();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]) + 1, data.length);
      return new Response(new Uint8Array(data.subarray(start, end)), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end - 1}/${data.length}` },
      });
    });
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        constructor(public input: { timestamp: number }) {}
        get timestamp() {
          return this.input.timestamp;
        }
      },
    );
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "configured";
        private queue: Array<{ timestamp: number }> = [];
        private scheduled = false;
        constructor(private options: { output: (frame: unknown) => void }) {}
        configure() {}
        decode(chunk: { timestamp: number }) {
          this.queue.push(chunk);
          this.drain();
        }
        flush() {
          this.drain();
          return Promise.resolve();
        }
        reset() {
          this.queue = [];
        }
        close() {
          this.state = "closed";
          this.queue = [];
        }
        private drain() {
          if (this.scheduled || this.state === "closed") return;
          this.scheduled = true;
          queueMicrotask(() => {
            this.scheduled = false;
            while (this.state !== "closed" && this.queue.length && live.size < capacity) {
              const chunk = this.queue.shift()!;
              const frame = {
                timestamp: chunk.timestamp,
                close: () => {
                  live.delete(frame);
                  this.drain();
                },
              };
              live.add(frame);
              this.options.output(frame);
            }
          });
        }
      },
    );
    const source = new VideoSource("fixture.mp4");
    const at = async (seconds: number) =>
      vi.waitFor(() => {
        source.pump(seconds);
        const timestamp = source.nearestFrame(seconds)?.timestamp;
        expect(timestamp).toBeGreaterThanOrEqual((seconds - 0.05) * 1e6);
        return timestamp!;
      });
    try {
      await source.whenReady();
      const early = await at(0.4);
      for (let frame = 13; frame <= 60; frame++) await at(frame / 30);
      expect(await at(0.4)).toBe(early);
      const starts = source.decoderStarts;
      for (let repeat = 0; repeat < 4; repeat++) expect(await at(0.4)).toBe(early);
      expect(source.decoderStarts).toBe(starts);
      source.pump(2);
      source.pump(0.4);
      source.pump(2);
      expect(await at(2)).toBeGreaterThan(early);
      source.idle();
      expect(live.size).toBe(0);
      expect(await at(0.4)).toBe(early);
      expect(live.size).toBeLessThanOrEqual(capacity);
    } finally {
      source.close();
    }
    expect(live.size).toBe(0);
  },
);

// A file the preview cannot open used to be a console.warn nobody reads. Each way it can fail is now one word (typed where
// it is known), and a decoder that stops with an error says so. Driven through the real mp4box reader with real bytes.
describe("a file the preview cannot open says why, in a word", () => {
  const whole = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));
  const serve = (data: Uint8Array) =>
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]) + 1, data.length);
      return new Response(new Uint8Array(data.subarray(start, end)), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end - 1}/${data.length}` },
      });
    });
  const outcome = async (onFailure?: (reason: string) => void) => {
    const source = new VideoSource("C:/Users/me/My Holiday.mp4", onFailure as never);
    try {
      await source.whenReady();
      return { ok: true as const, source };
    } catch (error) {
      return { ok: false as const, error };
    }
  };

  it("opens a good file and knows its codec family", async () => {
    serve(whole);
    const result = await outcome();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source.codecFamily).toMatch(/^[a-z0-9]{1,12}$/);
      expect(result.source.codecFamily).toBe("avc1");
    }
  });

  it("a file cut off before its index is `no_index`, and the message may say where it was but the word does not", async () => {
    serve(whole.subarray(0, 1200));
    const result = await outcome();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(PreviewFailureError);
      expect((result.error as PreviewFailureError).reason).toBe("no_index");
    }
  });

  it("bytes that are not a video at all are `no_index`", async () => {
    serve(new Uint8Array(5000).map((_, i) => (i * 31) & 0xff));
    const result = await outcome();
    expect(!result.ok && (result.error as PreviewFailureError).reason).toBe("no_index");
  });

  it("a read the server refuses is `read_failed`", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    const result = await outcome();
    expect(!result.ok && (result.error as PreviewFailureError).reason).toBe("read_failed");
  });

  it("a connection that drops is `read_failed`, whatever the network said", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch C:/Users/me/My Holiday.mp4");
    });
    const result = await outcome();
    expect(!result.ok && (result.error as PreviewFailureError).reason).toBe("read_failed");
  });

  it("a decoder that stops with an error tells the owner once per death, and the source carries on", async () => {
    serve(whole);
    let onDecoderError: (() => void) | undefined;
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "configured";
        constructor(options: { error: () => void }) {
          onDecoderError = options.error;
        }
        configure() {}
        decode() {}
        flush() {
          return Promise.resolve();
        }
        close() {
          this.state = "closed";
        }
      },
    );
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        constructor(public input: { timestamp: number }) {}
      },
    );
    const told: string[] = [];
    const result = await outcome((reason) => told.push(reason));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    result.source.pump(0.1);
    expect(onDecoderError).toBeDefined();
    onDecoderError?.();
    expect(told).toEqual(["decoder_error"]);
    result.source.pump(0.2); // a new decoder is built; the source did not die with the old one
    onDecoderError?.();
    expect(told).toEqual(["decoder_error", "decoder_error"]);
    result.source.close();
  });

  // art-daddy/backlog#294: handed a stream it cannot decode (a 4K HEVC original while its copy was made, in Edge 158),
  // the preview started a decoder that failed on every frame and re-read the file to feed it: 250 to 305 range reads.
  describe("a stream this web view says it cannot decode", () => {
    const decoderAnswering = (answer: () => Promise<{ supported: boolean }>) => {
      const started: unknown[] = [];
      vi.stubGlobal(
        "VideoDecoder",
        class {
          static isConfigSupported = answer;
          state = "configured";
          constructor() {
            started.push(this);
          }
          configure() {}
          decode() {}
          flush() {
            return Promise.resolve();
          }
          close() {
            this.state = "closed";
          }
        },
      );
      vi.stubGlobal("EncodedVideoChunk", class {});
      return started;
    };
    const reads = () => (fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    const serveCounted = () =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init: RequestInit) => {
          const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
          const start = Number(range[1]);
          const end = Math.min(Number(range[2]) + 1, whole.length);
          return new Response(new Uint8Array(whole.subarray(start, end)), {
            status: 206,
            headers: { "Content-Range": `bytes ${start}-${end - 1}/${whole.length}` },
          });
        }),
      );

    it("fails once, as unsupported, and reads nothing more however often it is asked for frames", async () => {
      serveCounted();
      const started = decoderAnswering(async () => ({ supported: false }));
      const source = new VideoSource("C:/Users/me/My Holiday.mp4");
      const failure = await source.whenReady().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(PreviewFailureError);
      expect(failure).toMatchObject({ reason: "unsupported" });
      expect(source.codecFamily, "the failure still says which codec").toBe("avc1");
      const afterIndex = reads();
      expect(afterIndex, "its index was read").toBeGreaterThan(0);
      for (let frame = 0; frame < 30; frame++) source.pump(frame / 30);
      await new Promise((r) => setTimeout(r, 20));
      expect(reads(), "the file was read again to feed a decoder").toBe(afterIndex);
      expect(started, "a decoder was started for it").toEqual([]);
      source.close();
    });

    it("but an answer of supported, or no answer at all, tries the decoder as before", async () => {
      for (const answer of [
        async () => ({ supported: true }),
        async () => {
          throw new TypeError("no check here");
        },
      ]) {
        serveCounted();
        decoderAnswering(answer);
        const result = await outcome();
        expect(result.ok).toBe(true);
        if (result.ok) result.source.close();
      }
    });

    // The draw loop pumps a source as soon as it has samples. One pumped while the web view's answer was still on its
    // way (its start time not yet known) was left showing its first frame after a seek, in 2 of 8 production runs.
    it("is not pumped, read or decoded before the web view has answered", async () => {
      serveCounted();
      let answer!: (a: { supported: boolean }) => void;
      const started = decoderAnswering(() => new Promise((r) => (answer = r)));
      const source = new VideoSource("C:/Users/me/My Holiday.mp4");
      await vi.waitFor(() => expect(answer).toBeDefined());
      const afterIndex = reads();
      for (let frame = 0; frame < 10; frame++) source.pump(frame / 30);
      await new Promise((r) => setTimeout(r, 20));
      expect(started, "a decoder was started before the answer").toEqual([]);
      expect(reads(), "samples were read before the answer").toBe(afterIndex);
      answer({ supported: true });
      await source.whenReady();
      source.pump(0);
      expect(started).toHaveLength(1);
      source.close();
    });
  });

  // art-daddy/backlog#294: one clip proves one kind of stream. A file not looked at yet is tried as it is, so the reader
  // itself refuses an H.264 of a profile the check does not prove, even where this web view would decode it: no colours
  // nobody checked are shown before the file's copy is decided. It never refuses a kind the approval proves.
  describe("the reader decodes only the kind of H.264 a check proves", () => {
    const willingDecoder = () => {
      const started: unknown[] = [];
      vi.stubGlobal(
        "VideoDecoder",
        class {
          static isConfigSupported = async () => ({ supported: true });
          state = "configured";
          constructor() {
            started.push(this);
          }
          configure() {}
          decode() {}
          flush() {
            return Promise.resolve();
          }
          close() {
            this.state = "closed";
          }
        },
      );
      vi.stubGlobal("EncodedVideoChunk", class {});
      return started;
    };

    it.each(
      H264_KINDS.filter((kind) => kind.file !== null).map(
        (kind) => [`${kind.facts.profile} ${kind.made}`, kind] as const,
      ),
    )("%s", async (_name, kind) => {
      serve(new Uint8Array(readFileSync(h264KindPath(kind.file!))));
      const started = willingDecoder();
      const result = await outcome();
      if (kind.reader === "plays") {
        expect(result.ok, "an approvable kind was refused").toBe(true);
        if (result.ok) result.source.close();
        return;
      }
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatchObject({ reason: "unsupported" });
      expect(started, "a decoder was started for it").toEqual([]);
    });

    it("refuses no kind the approval proves", () => {
      expect(H264_KINDS.filter((kind) => kind.proven && kind.reader !== "plays")).toEqual([]);
    });
  });

  // The HEVC check: the reader hands WebCodecs an HEVC stream's own decoder description (its hvcC) and its codec string,
  // from MP4 and from QuickTime, turned as a phone held upright turns it; and it refuses, before decoding, an HEVC no
  // check proves (Main 10, an iPhone's HLG video, 4:2:2, an hev1 entry).
  describe("the reader hands an HEVC to the decoder as the check clip proves it, and refuses any other", () => {
    /** The payload of `file`'s hvcC box, found by walking its bytes for the box's name: what WebCodecs must be given. */
    const hvcC = (file: Uint8Array): Uint8Array => {
      for (let at = 4; at + 4 <= file.length; at++) {
        if (String.fromCharCode(...file.subarray(at, at + 4)) !== "hvcC") continue;
        const size =
          ((file[at - 4] << 24) | (file[at - 3] << 16) | (file[at - 2] << 8) | file[at - 1]) >>> 0;
        return file.subarray(at + 4, at - 4 + size);
      }
      throw new Error("no hvcC box");
    };
    const recordingDecoder = () => {
      const configured: VideoDecoderConfig[] = [];
      vi.stubGlobal(
        "VideoDecoder",
        class {
          static isConfigSupported = async () => ({ supported: true });
          state = "unconfigured";
          configure(config: VideoDecoderConfig) {
            configured.push(config);
            this.state = "configured";
          }
          decode() {}
          flush() {
            return Promise.resolve();
          }
          close() {
            this.state = "closed";
          }
        },
      );
      vi.stubGlobal("EncodedVideoChunk", class {});
      return configured;
    };

    it.each(
      HEVC_KINDS.filter((kind) => kind.file !== null).map((kind) => [kind.made, kind] as const),
    )("%s", async (_name, kind) => {
      const bytes = new Uint8Array(readFileSync(hevcKindPath(kind.file!)));
      serve(bytes);
      const configured = recordingDecoder();
      const result = await outcome();
      if (kind.reader === "refuses") {
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatchObject({ reason: "unsupported" });
        expect(configured, "a decoder was configured for it").toEqual([]);
        return;
      }
      expect(result.ok, "an approvable kind was refused").toBe(true);
      if (!result.ok) return;
      expect(result.source.codecFamily).toBe("hvc1");
      result.source.pump(0);
      await vi.waitFor(() => expect(configured).toHaveLength(1));
      expect(configured[0].codec).toMatch(/^hvc1\./);
      expect(new Uint8Array(configured[0].description as Uint8Array)).toEqual(hvcC(bytes));
      result.source.close();
    });

    it("turns a phone's upright HEVC .mov as the phone held it", async () => {
      const file = hevcKindPath("src/test/__fixtures__/hevckinds/main_rot90.mov");
      serve(new Uint8Array(readFileSync(file)));
      recordingDecoder();
      const result = await outcome();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.source.dims, "stored 160x96, shown upright").toEqual({ w: 96, h: 160 });
      result.source.close();
    });

    it("refuses no kind the approval proves", () => {
      expect(HEVC_KINDS.filter((kind) => kind.proven && kind.reader !== "plays")).toEqual([]);
    });
  });

  // An open GOP: x265 puts a CRA keyframe at each scene cut, and the pictures decoded just after it but shown before it
  // (RASL) refer to the GOP before. On macOS 15 CI the HEVC phone clip (red, green, blue; keyframes at 0, 1 and 2 s)
  // showed red for good in WebKit after a click at 1.5 s: a decoder started at the 1 s keyframe was handed those
  // pictures, failed, and was started there again. Chrome's decoder drops them itself.
  describe("a seek into an open GOP", () => {
    /** A decoder as WebKit's behaves: a picture shown before the keyframe it was started from is an error. */
    const strictDecoder = () => {
      const failures: number[] = [];
      vi.stubGlobal(
        "VideoDecoder",
        class {
          static isConfigSupported = async () => ({ supported: true });
          state = "unconfigured";
          private from = -Infinity;
          private run = 0;
          constructor(
            private readonly init: { output: (frame: unknown) => void; error: (e: Error) => void },
          ) {}
          configure() {
            this.state = "configured";
          }
          decode(chunk: { type: string; timestamp: number }) {
            if (this.state !== "configured") return;
            if (this.from === -Infinity) this.from = chunk.timestamp;
            if (chunk.timestamp < this.from) {
              failures.push(chunk.timestamp);
              this.state = "closed";
              queueMicrotask(() => this.init.error(new Error("EncodingError: Decoding error.")));
              return;
            }
            const frame = { timestamp: chunk.timestamp, close() {} };
            const { run } = this;
            queueMicrotask(() => run === this.run && this.init.output(frame));
          }
          /** Emptied: no picture of what it was handed before comes any more. */
          reset() {
            this.state = "unconfigured";
            this.from = -Infinity;
            this.run += 1;
          }
          flush() {
            return Promise.resolve();
          }
          close() {
            this.state = "closed";
          }
        },
      );
      vi.stubGlobal(
        "EncodedVideoChunk",
        class {
          constructor(readonly input: { type: string; timestamp: number }) {}
          get type() {
            return this.input.type;
          }
          get timestamp() {
            return this.input.timestamp;
          }
        },
      );
      return failures;
    };
    const opened = async () => {
      serve(new Uint8Array(readFileSync("e2e/ui/media-library/fixtures/media/rgb_3s.hevc.mp4")));
      const failures = strictDecoder();
      const result = await outcome();
      if (!result.ok) throw result.error;
      const first = await result.source.frameAt(0);
      return { source: result.source, failures, first: first!.timestamp };
    };
    const ms = (timestamp: number, first: number) => Math.round((timestamp - first) / 1000);

    it("shows the moment sought, from the keyframe before it, with no picture that leads that keyframe", async () => {
      const { source, failures, first } = await opened();
      try {
        const later = await source.frameAt(1.5);
        expect(later, "nothing was shown at 1.5 s").not.toBeNull();
        expect(ms(later!.timestamp, first)).toBe(1500);
        expect(failures, "a decoder was handed a picture shown before its keyframe").toEqual([]);
      } finally {
        source.close();
      }
    });

    it("decodes a picture that leads a keyframe from the keyframe before, where it can be", async () => {
      const { source, failures, first } = await opened();
      try {
        await source.frameAt(2.5); // a run started at the 2 s keyframe
        const leading = await source.frameAt(0.95); // shown at 0.933 s, decoded after the 1 s keyframe
        expect(leading, "nothing was shown at 0.95 s").not.toBeNull();
        expect(ms(leading!.timestamp, first)).toBe(933);
        expect(failures).toEqual([]);
      } finally {
        source.close();
      }
    });
  });

  it("takes a box's bytes from the parts of the file read so far, across parts, and says when they do not hold them", () => {
    const parts = [
      { start: 10, bytes: Uint8Array.of(1, 2, 3, 4) },
      { start: 14, bytes: Uint8Array.of(5, 6) },
    ];
    expect(bytesOf(parts, 11, 16)).toEqual(Uint8Array.of(2, 3, 4, 5, 6));
    expect(bytesOf(parts, 9, 12), "a byte before the first part").toBeNull();
    expect(bytesOf(parts, 15, 17), "a byte after the last part").toBeNull();
    expect(bytesOf([parts[0], { start: 15, bytes: Uint8Array.of(6) }], 10, 16), "a gap").toBeNull();
    expect(bytesOf([...parts, { start: 12, bytes: Uint8Array.of(3, 4, 5) }], 10, 16)).toEqual(
      Uint8Array.of(1, 2, 3, 4, 5, 6),
    );
  });
});

// art-daddy/backlog#500: each layer of the preview has a reader of its own, asked several times on every turn of the draw loop.
describe("many readers at once", () => {
  /** Decoders that give each picture as soon as they are handed it, and the bytes asked for so far. */
  const decoding = () => {
    const data = readFileSync(path.resolve("e2e/ui/fixtures/mac-recording-preview.mp4"));
    const live = new Set<unknown>();
    const reads: number[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range")!.match(/bytes=(\d+)-(\d+)/)!;
      const start = Number(range[1]);
      const end = Math.min(Number(range[2]) + 1, data.length);
      reads.push(start);
      return new Response(new Uint8Array(data.subarray(start, end)), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end - 1}/${data.length}` },
      });
    });
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        timestamp: number;
        constructor(input: { timestamp: number }) {
          this.timestamp = input.timestamp;
        }
      },
    );
    let fail: () => void = () => undefined;
    vi.stubGlobal(
      "VideoDecoder",
      class {
        state = "configured";
        constructor(private to: { output: (frame: unknown) => void; error: () => void }) {
          live.add(this);
          fail = () => {
            this.close();
            to.error();
          };
        }
        configure() {}
        reset() {}
        decode({ timestamp }: { timestamp: number }) {
          this.to.output({ timestamp, close() {} });
        }
        flush() {
          return Promise.resolve();
        }
        close() {
          this.state = "closed";
          live.delete(this);
        }
      },
    );
    return { live, reads, fail: () => fail() };
  };
  const shows = (source: VideoSource, seconds: number) =>
    vi.waitFor(() => {
      source.pump(seconds);
      const frame = source.nearestFrame(seconds);
      expect(frame?.timestamp).toBe(source.pictureAt(seconds));
      return frame!.timestamp;
    });

  it("a second reader of a file reads no index, and neither disturbs the other", async () => {
    const { reads } = decoding();
    const one = new VideoSource("talk.mp4");
    await one.whenReady();
    const indexed = reads.length;
    const two = one.another();
    await two.whenReady();
    expect(reads).toHaveLength(indexed);
    expect({ dims: two.dims, end: two.end, codec: two.codecFamily }).toEqual({
      dims: one.dims,
      end: one.end,
      codec: one.codecFamily,
    });
    try {
      for (let n = 0; n < 10; n += 1)
        expect(await shows(two, 1.5 + n / 30)).toBeGreaterThan(await shows(one, n / 30));
      expect([one.decoderStarts, two.decoderStarts]).toEqual([1, 1]);
      one.close();
      expect(await shows(two, 2)).toBeGreaterThan(1.9e6);
    } finally {
      one.close();
      two.close();
    }
  });

  it("no decoder is made while there is no room for one, one that runs goes on after a seek, and each is given back", async () => {
    const { live, fail } = decoding();
    let room = false;
    let held = 0;
    let starts = 0;
    const source = new VideoSource("talk.mp4", undefined, {
      mayStart: () => room && (held += 1) > 0,
      started: () => (starts += 1),
      stopped: () => (held -= 1),
    });
    await source.whenReady();
    for (let n = 0; n < 20; n += 1) source.pump(0.4);
    expect(await source.frameAt(0.4)).toBeNull();
    expect(live.size).toBe(0);
    room = true;
    const early = await shows(source, 0.4);
    expect([held, live.size]).toEqual([1, 1]);
    expect(await shows(source, 2)).toBeGreaterThan(early);
    const [first] = live;
    const before = starts;
    room = false; // another layer took what was left
    expect(await shows(source, 0.4)).toBe(early);
    expect(starts).toBe(before + 1);
    expect([held, ...live]).toEqual([1, first]);
    room = true;
    for (const end of [fail, () => source.idle(), () => source.close()]) {
      if (!live.size) await shows(source, 0.4);
      end();
      expect([held, live.size]).toEqual([0, 0]);
    }
  });

  it("finds the picture of a moment, and the keyframe before it, as a look at every picture of the file does", async () => {
    const { reads } = decoding();
    await fc.assert(
      fc.asyncProperty(
        // Any order of times: pictures decoded before others that are shown first, two at one time, pictures that lead a keyframe.
        fc.array(fc.record({ cts: fc.integer({ min: 0, max: 40 }), isSync: fc.boolean() }), {
          minLength: 1,
          maxLength: 40,
        }),
        fc.integer({ min: 0, max: 45 }),
        async (pictures, at) => {
          const from = Math.min(...pictures.map(({ cts }) => cts));
          let picture = 0;
          let best = -Infinity;
          for (const [n, { cts }] of pictures.entries())
            if (cts <= from + at && cts > best) [picture, best] = [n, cts];
          let key = picture;
          while (key > 0 && !(pictures[key].isSync && pictures[key].cts <= best)) key -= 1;

          reads.length = 0;
          const index = {
            samples: pictures.map((one, n) => ({ ...one, duration: 1, offset: n, size: 1 })),
            timescale: 1,
            startCts: from,
            config: { codec: "avc1.42001e" },
            ready: Promise.resolve(),
          } as unknown as VideoSource;
          const source = new VideoSource("talk.mp4", undefined, undefined, index);
          expect(source.pictureAt(at)).toBe(best * 1e6);
          source.pump(at);
          await new Promise((resolve) => setImmediate(resolve));
          expect(reads[0]).toBe(key);
          source.close();
        },
      ),
    );
  });
});

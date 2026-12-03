// art-daddy/backlog#268: a byte range is read only from an answer that is that range. A server that
// ignores Range answers 200 with the whole file, and reading that body is the multi-GB allocation
// the range was there to avoid, so the answer must be dropped unread.
import { describe, expect, it, vi } from "vitest";

import { readExactRange, readRange } from "./rangeRead";

/** Answer every request with `status` and `headers`, noting whether the body was read or dropped. */
function answer(status: number, headers: Record<string, string>) {
  const seen = { read: false, cancelled: false };
  vi.stubGlobal("fetch", async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: {
      cancel: async () => {
        seen.cancelled = true;
      },
    },
    arrayBuffer: async () => {
      seen.read = true;
      return new ArrayBuffer(10);
    },
  }));
  return seen;
}

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as Error,
  );

describe("readExactRange, the sound's reader", () => {
  it("drops the whole 2.19 GB file unread when the server ignores the range", async () => {
    const seen = answer(200, { "content-length": "2188873806" });
    const err = await failure(readExactRange("asset://long.wav", 0, 4095));
    expect(seen.read).toBe(false);
    expect(seen.cancelled).toBe(true);
    expect(err?.name).toBe("RangeIgnoredError");
  });

  it.each([
    ["no Content-Range", {}],
    ["a Content-Range of the wrong form", { "content-range": "bytes */2188873806" }],
    ["a range at another offset", { "content-range": "bytes 4096-8191/2188873806" }],
    ["more than was asked for", { "content-range": "bytes 0-2188873805/2188873806" }],
    ["an end before its start", { "content-range": "bytes 9-0/100" }],
  ])("drops a 206 with %s unread", async (_what, headers) => {
    const seen = answer(206, headers);
    const err = await failure(readExactRange("asset://long.wav", 0, 4095));
    expect(seen.read).toBe(false);
    expect(seen.cancelled).toBe(true);
    expect(err?.name).toBe("RangeIgnoredError");
  });

  it("still reads the range it asked for, with the file's length or without it", async () => {
    for (const length of ["100", "*"]) {
      const seen = answer(206, { "content-range": `bytes 0-9/${length}` });
      const got = await readExactRange("asset://a.wav", 0, 9);
      expect(seen.read).toBe(true);
      expect(got.bytes.length).toBe(10);
      expect(got.total).toBe(length === "*" ? Number.POSITIVE_INFINITY : 100);
    }
  });

  it("a refusal stays a plain read failure, and its body is not read either", async () => {
    const seen = answer(404, {});
    const err = await failure(readExactRange("asset://gone.wav", 0, 9));
    expect(seen.read).toBe(false);
    expect((err as { reason?: string } | null)?.reason).toBe("read_failed");
    expect(err?.name).not.toBe("RangeIgnoredError");
  });
});

describe("readRange, the video's reader", () => {
  it("takes a file whole from an answer that ignores the range, as it always has", async () => {
    // data: and blob: URLs answer this way; the H.264 calibration clip is a data: URL in a build. A real body:
    // readRange reads a whole-file answer as it streams in, only as far as the range asked for goes.
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(10), { status: 200 }));
    const got = await readRange("data:video/mp4;base64,AAAA", 0, 1023);
    expect(got.bytes.length).toBe(10);
    expect(got.total).toBe(10);
  });
});

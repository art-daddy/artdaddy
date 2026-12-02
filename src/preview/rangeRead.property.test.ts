// The range reader's one rule, in both directions (art-daddy/backlog#294): whatever answers a byte-range read, the
// reader returns exactly the bytes asked for, or fewer only where the file ends, and never other bytes in their
// place. A whole-file answer (a `data:` URL, a server that ignores Range) is sliced to the range and read only as far
// as it goes; a partial answer that holds the range is left as it came; one that holds none of it is refused.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PreviewFailureError } from "./previewFailure";
import { parseContentRange, planRangeAnswer, readRange } from "./rangeRead";

afterEach(() => vi.unstubAllGlobals());

const fileArb = fc.uint8Array({ minLength: 0, maxLength: 300 });
/** A span to ask for: its start may lie past the file's end, and its end usually does. */
const spanArb = fc
  .tuple(fc.nat(340), fc.nat(340))
  .map(([a, b]) => [Math.min(a, b), Math.max(a, b)]);
const chunkArb = fc.integer({ min: 1, max: 64 });

/** A body that streams `bytes` in chunks of `chunk` bytes, counting how many chunks were pulled. */
function streamed(bytes: Uint8Array, chunk: number, pulls = { n: 0 }): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      pulls.n += 1;
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

/** Answer every read with `answer(at, end)`, recording the ranges asked for. */
function serve(answer: (at: number, end: number) => Response): Array<[number, number]> {
  const asked: Array<[number, number]> = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get("Range") ?? "")!;
    asked.push([Number(a), Number(b)]);
    return answer(Number(a), Number(b));
  });
  return asked;
}

const own = (bytes: Uint8Array) =>
  bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.length;

describe("a whole-file answer is sliced to exactly the range asked for", () => {
  it("whatever the file, the span and how the body streams in", async () => {
    await fc.assert(
      fc.asyncProperty(fileArb, spanArb, chunkArb, async (file, [at, end], chunk) => {
        const asked = serve(() => new Response(streamed(file, chunk), { status: 200 }));
        const got = await readRange("data:video/mp4;base64,", at, end);
        expect([...got.bytes]).toEqual([...file.slice(at, end + 1)]);
        expect(own(got.bytes), "mp4box is handed bytes.buffer itself").toBe(true);
        expect(got.start).toBe(at);
        // The file's length is known once the body ended inside the read, and never guessed before it did.
        if (end + 1 > file.length) expect(got.total).toBe(file.length);
        else if (end + 1 < file.length) expect(got.total).toBe(Number.POSITIVE_INFINITY);
        else expect([file.length, Number.POSITIVE_INFINITY]).toContain(got.total);
        expect(asked).toEqual([[at, end]]); // one answer held all the file has of the span
      }),
      { numRuns: 400 },
    );
  });

  it("reads such a body only as far as the range: an endless one still ends", async () => {
    await fc.assert(
      fc.asyncProperty(spanArb, chunkArb, async ([at, end], chunk) => {
        const pulls = { n: 0 };
        let position = 0;
        const endless = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls.n += 1;
            controller.enqueue(Uint8Array.from({ length: chunk }, (_, i) => (position + i) % 251));
            position += chunk;
          },
        });
        serve(() => new Response(endless, { status: 200 }));
        const got = await readRange("http://ignores-range.test/big.mp4", at, end);
        expect([...got.bytes]).toEqual(
          Array.from({ length: end - at + 1 }, (_, i) => (at + i) % 251),
        );
        expect(pulls.n).toBeLessThanOrEqual(Math.ceil((end + 1) / chunk) + 2);
      }),
    );
  });
});

describe("a correct partial answer is left alone", () => {
  it("the bytes are the bodies as they came, whatever the server's cap on one answer", async () => {
    await fc.assert(
      fc.asyncProperty(
        fileArb.filter((f) => f.length > 0),
        spanArb,
        fc.integer({ min: 1, max: 80 }),
        chunkArb,
        async (file, [rawAt, end], cap, chunk) => {
          const at = rawAt % file.length;
          const bodies: Uint8Array[] = [];
          serve((a, b) => {
            const last = Math.min(b, a + cap - 1, file.length - 1);
            const body = file.slice(a, last + 1);
            bodies.push(body);
            return new Response(streamed(body, chunk), {
              status: 206,
              headers: { "Content-Range": `bytes ${a}-${last}/${file.length}` },
            });
          });
          const got = await readRange("asset://localhost/clip.mp4", at, end);
          expect([...got.bytes]).toEqual(bodies.flatMap((body) => [...body]));
          expect([...got.bytes]).toEqual([...file.slice(at, end + 1)]);
          expect(got.total).toBe(file.length);
          expect(own(got.bytes)).toBe(true);
        },
      ),
    );
  });

  it("a partial answer that names no range is taken as the span asked for, as before", async () => {
    serve((a) => new Response(Uint8Array.of(a, a + 1, a + 2), { status: 206 }));
    const got = await readRange("asset://localhost/clip.mp4", 7, 9);
    expect([...got.bytes]).toEqual([7, 8, 9]);
  });
});

describe("a partial answer holding another range", () => {
  it("is sliced where it holds the start asked for (a server that aligns its ranges)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fileArb.filter((f) => f.length > 0),
        spanArb,
        fc.integer({ min: 1, max: 64 }),
        async (file, [rawAt, end], block) => {
          const at = rawAt % file.length;
          serve((a, b) => {
            const first = a - (a % block);
            const last = Math.min(b, file.length - 1);
            return new Response(file.slice(first, last + 1), {
              status: 206,
              headers: { "Content-Range": `bytes ${first}-${last}/${file.length}` },
            });
          });
          const got = await readRange("http://aligned.test/clip.mp4", at, end);
          expect([...got.bytes]).toEqual([...file.slice(at, end + 1)]);
        },
      ),
    );
  });

  it("is refused where it holds none of the bytes asked for, never read in their place", async () => {
    for (const range of ["bytes 10-19/100", "bytes 0-4/100"]) {
      serve(
        () =>
          new Response(new Uint8Array(10), { status: 206, headers: { "Content-Range": range } }),
      );
      const read = readRange("http://wrong.test/clip.mp4", 5, 9);
      await expect(read).rejects.toBeInstanceOf(PreviewFailureError);
      await expect(read).rejects.toMatchObject({ reason: "read_failed" });
    }
  });
});

describe("the plan for one answer", () => {
  it("any answer but a partial one holds the file from its first byte", () => {
    fc.assert(
      fc.property(fc.integer({ min: 200, max: 299 }), spanArb, (status, [at, end]) => {
        fc.pre(status !== 206);
        expect(planRangeAnswer(status, `bytes ${at}-${end}/999`, at, end)).toEqual({
          skip: at,
          take: end - at + 1,
          total: null,
          whole: true,
        });
      }),
    );
  });

  it("a partial answer is used exactly when its range holds the start asked for", () => {
    fc.assert(
      fc.property(fc.nat(500), fc.nat(500), spanArb, (a, len, [at, end]) => {
        const b = a + len;
        const plan = planRangeAnswer(206, `bytes ${a}-${b}/${b + 1}`, at, end);
        if (a > at || b < at) expect(plan).toBeNull();
        else
          expect(plan).toEqual({
            skip: at - a,
            take: Math.min(b, end) - at + 1,
            total: b + 1,
            whole: false,
          });
      }),
    );
  });

  it("reads a Content-Range only in its one form", () => {
    expect(parseContentRange("bytes 0-9/100")).toEqual({ from: 0, to: 9, total: 100 });
    expect(parseContentRange(" bytes 5-5/* ")).toEqual({ from: 5, to: 5, total: null });
    for (const bad of [
      null,
      "",
      "bytes */100",
      "bytes 9-0/100",
      "bytes 0-100/100",
      "0-9/100",
      "bytes 0-9",
    ])
      expect(parseContentRange(bad), String(bad)).toBeNull();
  });
});

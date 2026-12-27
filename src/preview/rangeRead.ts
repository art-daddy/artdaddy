// One byte range of a file the preview reads through the asset protocol, and what an answer to a byte-range request
// holds, whoever sent it.
//
// On desktop the asset protocol is served by the app's own process. A request with no Range header makes it read the
// WHOLE file into one buffer, which the webview then copies, so reading a multi-GB file that way is an out-of-memory
// crash before any script can catch it. A ranged request is answered with at most about 1 MB. The preview reads media
// only through here.
//
// Not every transport honours a range. A `data:` URL always answers 200 with the whole file, and a production build
// inlines the small H.264 check clip as one (it is under the bundler's 4 KB inline limit); a file server may ignore
// Range too. Reading such a whole-file answer as the range asked for handed the decoder the file's first bytes as its
// first frame, so in every release build the H.264 check decoded nothing and every H.264 video waited for a preview
// copy (art-daddy/backlog#294). So the video's reader, readRange, reads an answer by what it says it holds: a partial
// answer (206) holds the span its Content-Range names, any other answer the whole file from its first byte. Only the
// bytes asked for are kept, and a body is read only as far as they go: a whole-file answer is never held whole. The
// sound's reader, readExactRange, reads only an answer that is exactly the span asked for (art-daddy/backlog#268).
import { PreviewFailureError } from "./previewFailure";

/** Read [start,end] inclusive: exactly those bytes of the file, fewer only where the file ends. Ranges come back
 *  SHORT by design — Tauri's asset protocol caps a range response at ~1 MB — so this loops until the span is
 *  complete rather than silently decoding a truncated sample. `total` is the file's length once an answer says it.
 *  `signal` ends the read once nobody wants it any more. */
export async function readRange(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; start: number; total: number }> {
  const out: Uint8Array[] = [];
  let at = start;
  let total = Number.POSITIVE_INFINITY;
  while (at <= end) {
    const resp = await fetch(url, { headers: { Range: `bytes=${at}-${end}` }, signal });
    if (!resp.ok) throw new PreviewFailureError("read_failed", `range read failed: ${resp.status}`);
    const contentRange = resp.headers.get("content-range");
    const plan = planRangeAnswer(resp.status, contentRange, at, end);
    if (!plan) {
      void resp.body?.cancel().catch(() => undefined);
      throw new PreviewFailureError(
        "read_failed",
        `a read of bytes ${at}-${end} was answered with ${contentRange}`,
      );
    }
    const { bytes: part, length } = await readPlanned(resp, plan);
    // A whole-file answer (a `data:` URL, a server that ignores Range) gives the file's length once its body ends
    // inside the read; either way it held all the file has of the span, so the loop ends with it.
    if (plan.total !== null) total = plan.total;
    else if (plan.whole && length !== null) total = length;
    if (!part.length) break;
    out.push(part);
    at += part.length;
    if (Number.isFinite(total) && at >= total) break;
  }
  return { bytes: out.length === 1 ? out[0] : joined(out), start, total };
}

/** How to read one answer to `Range: bytes=<at>-<end>`: skip `skip` bytes of its body, then keep at most `take`. */
export interface RangePlan {
  skip: number;
  take: number;
  /** The file's length as a partial answer's Content-Range gives it; null when the answer does not say. */
  total: number | null;
  /** The answer is the whole file (any status but 206): its body starts at the file's first byte. */
  whole: boolean;
}

/** `bytes <first>-<last>/<length or *>`, or null for anything else. */
export function parseContentRange(
  value: string | null,
): { from: number; to: number; total: number | null } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((value ?? "").trim());
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  const total = m[3] === "*" ? null : Number(m[3]);
  if (to < from || (total !== null && to >= total)) return null;
  return { from, to, total };
}

/** How to read an answer with `status` and `contentRange` to a request for bytes `at` to `end`, inclusive. A partial
 *  answer holds what its Content-Range names (one that names nothing usable is taken to start where it was asked,
 *  as range servers answer); any other answer holds the whole file. Null when the answer holds none of the bytes
 *  asked for: reading it would put other bytes in their place. */
export function planRangeAnswer(
  status: number,
  contentRange: string | null,
  at: number,
  end: number,
): RangePlan | null {
  if (status !== 206) return { skip: at, take: end - at + 1, total: null, whole: true };
  const span = parseContentRange(contentRange);
  if (!span) return { skip: 0, take: end - at + 1, total: null, whole: false };
  if (span.from > at || span.to < at) return null;
  return {
    skip: at - span.from,
    take: Math.min(span.to, end) - at + 1,
    total: span.total,
    whole: false,
  };
}

/** The bytes `plan` names of `resp`'s body. A partial answer holds a span the server capped (Tauri: about 1 MB), so it
 *  is read whole, the quick way, and a correct one is handed on as it came. A whole-file answer can be the file
 *  itself, of any size, so it is read as it streams in, only as far as the span goes, and the rest is cancelled
 *  unread. `length` is the body's whole length when it ended within the read, else null. The bytes are their own
 *  buffer (offset 0, exact length): mp4box is handed `bytes.buffer` itself. */
export async function readPlanned(
  resp: Response,
  plan: RangePlan,
): Promise<{ bytes: Uint8Array; length: number | null }> {
  // A partial answer is capped (about 1 MB), so it is read whole, the quick way: streaming it chunk by chunk would add
  // a round trip per chunk to every seek. Only a whole-file answer, which can be the file itself, is streamed.
  const reader = plan.whole ? resp.body?.getReader() : undefined;
  if (!reader) {
    const body = new Uint8Array(await resp.arrayBuffer());
    const asIs = plan.skip === 0 && body.length <= plan.take;
    return {
      bytes: asIs ? body : body.slice(plan.skip, plan.skip + plan.take),
      length: body.length,
    };
  }
  const parts: Uint8Array[] = [];
  let kept = 0;
  let seen = 0;
  try {
    while (kept < plan.take) {
      const { done, value } = await reader.read();
      if (done) return { bytes: joined(parts, kept), length: seen };
      const from = Math.min(value.length, Math.max(0, plan.skip - seen));
      seen += value.length;
      const part = value.subarray(from, from + plan.take - kept);
      if (part.length) {
        // Only a chunk that holds part of the range is kept: an empty view would still hold its chunk's memory.
        parts.push(part);
        kept += part.length;
      }
    }
    return { bytes: joined(parts, kept), length: null };
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

function joined(
  parts: Uint8Array[],
  length = parts.reduce((n, part) => n + part.length, 0),
): Uint8Array {
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** The server did not answer a byte-range request with that range: it sent the whole file, or a
 *  range nobody asked for. Its body was cancelled unread, since reading it could mean holding a
 *  multi-GB file in one piece, the very allocation the range was there to avoid. */
export class RangeIgnoredError extends PreviewFailureError {
  constructor(readonly status: number) {
    super("read_failed", `the file server did not honour a byte range (status ${status})`);
    this.name = "RangeIgnoredError";
  }
}

/** readRange for a file that may be gigabytes long, where any answer other than the range asked for
 *  must not be read (art-daddy/backlog#268): only a 206 whose Content-Range is that span is read;
 *  anything else is cancelled unread and rejected with RangeIgnoredError. The preview's sound reads
 *  through this. The video reader keeps readRange, which also reads an answer that ignores the range
 *  (a data: or blob: URL answers that way, and a production build inlines the H.264 check clip as
 *  one) and keeps only the span asked for. */
export async function readExactRange(
  url: string,
  start: number,
  end: number,
): Promise<{ bytes: Uint8Array; start: number; total: number }> {
  const out: Uint8Array[] = [];
  let at = start;
  let total = Number.POSITIVE_INFINITY;
  while (at <= end) {
    const resp = await fetch(url, { headers: { Range: `bytes=${at}-${end}` } });
    const span = resp.status === 206 ? parseContentRange(resp.headers.get("content-range")) : null;
    if (!span || span.from !== at || span.to > end) {
      void resp.body?.cancel().catch(() => undefined);
      if (!resp.ok)
        throw new PreviewFailureError("read_failed", `range read failed: ${resp.status}`);
      throw new RangeIgnoredError(resp.status);
    }
    const part = new Uint8Array(await resp.arrayBuffer());
    if (part.length !== span.to - span.from + 1)
      throw new PreviewFailureError(
        "read_failed",
        `range read came back with ${part.length} of ${span.to - span.from + 1} bytes`,
      );
    out.push(part);
    at += part.length;
    total = span.total ?? Number.POSITIVE_INFINITY;
    if (at >= total) break;
  }
  const bytes = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of out) {
    bytes.set(p, o);
    o += p.length;
  }
  return { bytes, start, total };
}

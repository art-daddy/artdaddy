// One byte range of a file the preview reads through the asset protocol.
//
// On desktop the asset protocol is served by the app's own process. A request with no Range header
// makes it read the WHOLE file into one buffer, which the webview then copies, so reading a
// multi-GB file that way is an out-of-memory crash before any script can catch it. A ranged request
// is answered with at most about 1 MB. The preview reads media only through here.
import { PreviewFailureError } from "./previewFailure";

/** The server did not answer a byte-range request with that range: it sent the whole file, or a
 *  range nobody asked for. Its body was cancelled unread, since reading it could mean holding a
 *  multi-GB file in one piece, the very allocation the range was there to avoid. */
export class RangeIgnoredError extends PreviewFailureError {
  constructor(readonly status: number) {
    super("read_failed", `the file server did not honour a byte range (status ${status})`);
    this.name = "RangeIgnoredError";
  }
}

/** `bytes <first>-<last>/<length or *>`, or null for anything else. */
function contentRange(value: string | null): { from: number; to: number; total: number } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((value ?? "").trim());
  if (!m) return null;
  const from = Number(m[1]);
  const to = Number(m[2]);
  const total = m[3] === "*" ? Number.POSITIVE_INFINITY : Number(m[3]);
  return to >= from && to < total ? { from, to, total } : null;
}

/** Read [start,end] inclusive. Ranges come back SHORT by design — Tauri's asset protocol
 *  caps a range response at ~1 MB — so this loops until the span is complete rather than
 *  silently decoding a truncated sample. `total` is the file's length as the server reported it.
 *  Only a 206 whose Content-Range is the range asked for is read: anything else is cancelled
 *  unread and rejected (RangeIgnoredError), so no answer can bring in more than was asked for. */
export async function readRange(
  url: string,
  start: number,
  end: number,
): Promise<{ bytes: Uint8Array; start: number; total: number }> {
  const out: Uint8Array[] = [];
  let at = start;
  let total = Number.POSITIVE_INFINITY;
  while (at <= end) {
    const resp = await fetch(url, { headers: { Range: `bytes=${at}-${end}` } });
    const span = resp.status === 206 ? contentRange(resp.headers.get("content-range")) : null;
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
    total = span.total;
    if (at >= total) break;
  }
  if (out.length === 1) return { bytes: out[0], start, total };
  const merged = new Uint8Array(out.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of out) {
    merged.set(p, o);
    o += p.length;
  }
  return { bytes: merged, start, total };
}

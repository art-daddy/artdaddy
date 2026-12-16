// What the probe of a picture returns (media/seenBackground.ts seenProbeArgs), made without ffmpeg, for the fakes that
// stand in for it and for the rule's own tests.
import { SEEN_PROBE_EDGE } from "../media/seenBackground";

export type ProbeCell = { rgb: readonly [number, number, number]; alpha: number };

/** The probe of a picture whose cell `i` (row by row, SEEN_PROBE_EDGE a side) is `cell(i)`: on top, the colour laid on
 *  black (times its alpha, as the probe's graph lays it), below, the alpha. */
export function probeOf(cell: (i: number) => ProbeCell): Uint8Array {
  const n = SEEN_PROBE_EDGE * SEEN_PROBE_EDGE;
  const out = new Uint8Array(n * 6);
  for (let i = 0; i < n; i++) {
    const { rgb, alpha } = cell(i);
    for (let k = 0; k < 3; k++) out[i * 3 + k] = Math.round((rgb[k] * alpha) / 255);
    out.fill(alpha, (n + i) * 3, (n + i) * 3 + 3);
  }
  return out;
}

/** A picture every part of which shows. */
export const OPAQUE_PROBE = probeOf(() => ({ rgb: [40, 90, 200], alpha: 255 }));
/** A black logo on its left quarter, the rest clear. */
export const DARK_ON_CLEAR_PROBE = probeOf((i) => ({
  rgb: [0, 0, 0],
  alpha: i % SEEN_PROBE_EDGE < SEEN_PROBE_EDGE / 4 ? 255 : 0,
}));
/** A white logo on its left quarter, the rest clear. */
export const LIGHT_ON_CLEAR_PROBE = probeOf((i) => ({
  rgb: [255, 255, 255],
  alpha: i % SEEN_PROBE_EDGE < SEEN_PROBE_EDGE / 4 ? 255 : 0,
}));

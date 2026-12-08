// Fix 4 of the faster exports (art-daddy/backlog#474): single-layer spans joined end to end. An export lays every clip over a black
// picture, one `overlay` per clip, on every frame. Where a span of the export shows exactly one layer that may stand alone (opaque,
// filling the canvas, nothing about it drawn over another picture) and nothing else is drawn there, that span can be the layer's own
// picture, cut out of its stream and joined end to end with the spans around it; every other span (a gap, a crossfade, a caption, two
// layers at once) keeps the black picture and the overlays. Pure: render.ts decides which layers may stand alone, from the same records
// it draws them with, and where a caption may show; this file only cuts the export's frames into spans.

/** One layer of the export, in the order the export draws them. */
export interface SpanLayer {
  /** The frames the layer is on canvas, `first` through `end - 1` (renderPlan.ts `framesOf`: the one rule the preview, the export and an
   *  inspect frame share). */
  readonly first: number;
  readonly end: number;
  /** The layer may be the picture by itself wherever it is the only one on canvas. */
  readonly alone: boolean;
}

/** Frames something that is not a layer may draw on (a caption band), `first` through `end - 1`. */
export interface SpanCover {
  readonly first: number;
  readonly end: number;
}

/** A span of the export, `from` through `to - 1`: the picture of one layer by itself, or drawn as today (the black picture with the
 *  `layers` on canvas there laid over it, in the export's order). */
export type JoinedSpan =
  | { readonly kind: "clip"; readonly layer: number; readonly from: number; readonly to: number }
  | {
      readonly kind: "drawn";
      readonly from: number;
      readonly to: number;
      readonly layers: readonly number[];
    };

/** How many frames ffmpeg's colour source makes when asked for `duration` seconds at `fps`: it prints the duration to the microsecond, and
 *  makes frame k while k's time in whole microseconds (rounded to the nearest, halves away from zero) is below it (vsrc_testsrc.c). The
 *  black picture of a whole export has this many frames, so its spans must cover exactly these. */
export function colourSourceFrames(duration: number, fps: number): number {
  const us = Math.round(Number(duration.toFixed(6)) * 1e6);
  const timeOf = (frame: number): number => Math.floor((2 * frame * 1e6 + fps) / (2 * fps));
  let frame = Math.max(0, Math.floor((us * fps) / 1e6) - 1);
  while (frame > 0 && timeOf(frame - 1) >= us) frame--;
  while (timeOf(frame) < us) frame++;
  return frame;
}

/** The export's frames `window.from` through `window.to - 1` cut into spans, in order: every frame where exactly one layer is on canvas,
 *  that layer may stand alone and no cover reaches is in a span of that layer, every other frame is drawn, and neighbouring spans of the
 *  same kind (the same layer, or both drawn) are one span. Null when no frame can be a layer by itself: the export is drawn as it was. */
export function joinedSpans(
  window: { readonly from: number; readonly to: number },
  layers: readonly SpanLayer[],
  covers: readonly SpanCover[],
): JoinedSpan[] | null {
  const from = Math.trunc(window.from);
  const to = Math.trunc(window.to);
  if (!(to > from)) return null;
  const clamp = (frame: number): number => Math.min(to, Math.max(from, Math.trunc(frame)));
  // Each layer and cover becomes two events, where it starts and where it stops counting.
  const events = new Map<number, { layers: number[]; covers: number }>();
  const at = (frame: number) => {
    let event = events.get(frame);
    if (!event) events.set(frame, (event = { layers: [], covers: 0 }));
    return event;
  };
  layers.forEach((layer, index) => {
    const first = clamp(layer.first);
    const end = clamp(layer.end);
    if (!(end > first)) return;
    at(first).layers.push(index + 1);
    at(end).layers.push(-(index + 1));
  });
  for (const cover of covers) {
    const first = clamp(cover.first);
    const end = clamp(cover.end);
    if (!(end > first)) continue;
    at(first).covers++;
    at(end).covers--;
  }
  at(from);
  at(to);
  const frames = [...events.keys()].sort((a, b) => a - b);
  const active = new Set<number>();
  let covered = 0;
  const spans: { kind: "clip" | "drawn"; layer: number; from: number; to: number }[] = [];
  for (let k = 0; k < frames.length - 1; k++) {
    const event = events.get(frames[k])!;
    for (const change of event.layers) {
      if (change > 0) active.add(change - 1);
      else active.delete(-change - 1);
    }
    covered += event.covers;
    const start = frames[k];
    const stop = frames[k + 1];
    if (stop <= start) continue;
    const only = active.size === 1 ? active.values().next().value! : -1;
    const kind = covered === 0 && only >= 0 && layers[only].alone ? "clip" : "drawn";
    const layer = kind === "clip" ? only : -1;
    const last = spans[spans.length - 1];
    if (last && last.kind === kind && last.layer === layer && last.to === start) last.to = stop;
    else spans.push({ kind, layer, from: start, to: stop });
  }
  if (!spans.some((span) => span.kind === "clip")) return null;
  return spans.map((span) =>
    span.kind === "clip"
      ? { kind: "clip", layer: span.layer, from: span.from, to: span.to }
      : {
          kind: "drawn",
          from: span.from,
          to: span.to,
          layers: layers.flatMap((layer, index) =>
            Math.max(span.from, clamp(layer.first)) < Math.min(span.to, clamp(layer.end))
              ? [index]
              : [],
          ),
        },
  );
}

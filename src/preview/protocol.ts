// Message protocol between the main thread and the preview worker, plus the
// pure helper that lists a timeline's media sources so the main thread knows
// what to resolve to fetchable URLs (Tauri asset URLs) for the worker. The
// worker itself is browser-only (OffscreenCanvas + WebCodecs) and excluded from
// unit coverage; this contract is pure and tested.
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";
import type { StillTiming } from "../media/stillFrames";
import type { PreviewFailure } from "../api/editorEvents";
import type { Chip, PictureFacts, Step } from "./firstPicture";
import type { TextLayer } from "./scene";
import type { PictureClock } from "./videoSource";

/** An animated still's frames: one fetch of PNGs written back to back, and when each shows. */
export interface StillAnimation {
  url: string;
  timing: StillTiming;
}

export interface PreviewInit {
  type: "init";
  canvas: OffscreenCanvas | HTMLCanvasElement;
}
export interface PreviewProbe {
  type: "probe";
}
export interface PreviewRenderMsg {
  type: "render";
  timeline: Timeline;
  time: number;
  /** source -> fetchable URL, pre-resolved on the main thread. */
  urls: Record<string, string>;
  /** source -> its generated first-frame poster, for sources that have one. Stood in until the
   *  decoder produces a real frame, so a cold start shows a picture instead of black. */
  posters?: Record<string, string>;
  /** source -> its frames, for an animated still whose frames have been made. Until then (and for
   *  every other still) the picture at `urls` is drawn unmoving. */
  animations?: Record<string, StillAnimation>;
  /** The sources whose `urls` entry is a lighter copy (lighterCopy.ts) and not the file itself, each with how its file is
   *  shown: the clip keeps the shape, the effects and the moments it has with the original. Absent when there is none. */
  lighter?: Record<string, LighterShown>;
}
/** How the original of a lighter copy is shown: at this size, by this clock. */
export interface LighterShown {
  w: number;
  h: number;
  clock: PictureClock;
}
/** Lightweight time-only update (playback/scrub). Avoids re-cloning the whole
 *  timeline across the worker boundary every frame; the worker reuses the last
 *  render's timeline + urls. */
export interface PreviewSeekMsg {
  type: "seek";
  time: number;
}
/** Grab the CURRENT composited frame as a JPEG (project thumbnail). The worker
 *  renders the last timeline+time, then encodes; the reply carries the bytes. */
export interface PreviewCaptureMsg {
  type: "capture";
  requestId: number;
  /** Longest-edge cap in px for the thumbnail (the worker downscales). */
  maxEdge?: number;
}
/** A text layer rasterized ON THE MAIN THREAD, in reply to `needText`. */
export interface PreviewTextBitmapMsg {
  type: "textBitmap";
  key: string;
  /** Omitted when rasterization failed; the worker just skips that layer. */
  bitmap?: ImageBitmap;
}
/** The end of the preview: close every decoder and every picture, then answer `disposed`. */
export interface PreviewDispose {
  type: "dispose";
}
export type PreviewInbound =
  | PreviewProbe
  | PreviewInit
  | PreviewRenderMsg
  | PreviewSeekMsg
  | PreviewCaptureMsg
  | PreviewTextBitmapMsg
  | PreviewDispose;

export interface PreviewRendered {
  type: "rendered";
  time: number;
}
export interface PreviewCapabilities {
  type: "capabilities";
  webgl2: boolean;
  /** Who made the graphics chip behind it. */
  chip?: Chip;
}
/** Caption text must be rasterized on the MAIN thread: a FontFace added to a
 *  worker's FontFaceSet loads fine but is NOT applied to OffscreenCanvas text
 *  (measured — metrics stay identical to the fallback), so rasterizing here would
 *  silently draw every caption in Times instead of the bundled family. */
export interface PreviewNeedText {
  type: "needText";
  key: string;
  layer: TextLayer;
}
export interface PreviewErrored {
  type: "error";
  message: string;
}
export interface PreviewCaptured {
  type: "captured";
  requestId: number;
  /** JPEG bytes of the composited frame, or omitted when `error` is set. */
  bytes?: ArrayBuffer;
  error?: string;
}
/** An asset's real pixel size, once the worker's decoder knows it. The stage overlay
 *  draws its box where the PICTURE lands, which needs the source aspect — and the
 *  decoders that know it live here, so this is the one place the size is discovered. */
export interface PreviewDims {
  type: "dims";
  source: string;
  w: number;
  h: number;
}
/** Whether a visible video layer currently has NO decoded frame to show. Edge-triggered.
 *  The playhead is driven on the main thread, which cannot otherwise know the picture is
 *  behind it — without this the clock runs on over frames nobody ever sees. Sources that
 *  failed to load are excluded, or an undecodable file would hold playback forever. */
export interface PreviewStalled {
  type: "stalled";
  stalled: boolean;
}
/** A decoded picture of this video is on the stage and none of it was there before: the first time, and
 *  again after its picture had to go. There was no way to tell how long the first picture takes -- the
 *  black at the start of playback was reported by a user and could only be guessed at -- and the worker
 *  owns the moment it happens. */
export interface PreviewFirstFrame {
  type: "firstFrame";
  source: string;
}
/** How far the picture of a video that has come under the playhead has got (firstPicture.ts), each
 *  step once, for the app's own log on this PC. `at` is on the clock the page and its worker share;
 *  `facts` come with the last step, `drawn`. */
export interface PreviewPicture {
  type: "picture";
  source: string;
  step: Step;
  at: number;
  facts?: PictureFacts;
}
/** A source the preview could not show: why, as a word of PREVIEW_FAILURES, and the codec family of what it was (`avc1`, `hev1`;
 *  empty when the file could not even be read far enough to say). `source` is the library id, used only to tell one source's
 *  failure from another's here; nothing of it is reported. */
export interface PreviewFailureMsg {
  type: "failure";
  source: string;
  reason: PreviewFailure;
  codec: string;
}
/** The lighter copy at `url` could not be read or decoded. Not a failure of the source: its original is asked for and
 *  plays. */
export interface PreviewLighterFailed {
  type: "lighterFailed";
  source: string;
  url: string;
}
/** The last thing a preview says, in answer to `dispose`: nothing is open any more, and its worker can be ended. */
export interface PreviewDisposed {
  type: "disposed";
}
export type PreviewOutbound =
  | PreviewCapabilities
  | PreviewRendered
  | PreviewErrored
  | PreviewCaptured
  | PreviewNeedText
  | PreviewDims
  | PreviewStalled
  | PreviewFirstFrame
  | PreviewPicture
  | PreviewFailureMsg
  | PreviewLighterFailed
  | PreviewDisposed;

export interface PreviewEndpoint {
  postMessage(message: PreviewInbound, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PreviewOutbound>) => void) | null;
  terminate(): void;
}

/** Distinct image/video sources referenced by the timeline, in first-seen
 *  order (audio/text and non-media sources are skipped), or `only` its videos. */
export function timelineSources(timeline: Timeline | null | undefined, only?: "video"): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tr of timeline?.tracks ?? []) {
    for (const c of tr.clips ?? []) {
      if (c.kind === "audio" || c.kind === "text") continue;
      const src = typeof c.media_ref === "string" ? c.media_ref : "";
      if (!src || seen.has(src)) continue;
      const k = clipKind(c);
      if (k === "video" || (k === "image" && !only)) {
        seen.add(src);
        out.push(src);
      }
    }
  }
  return out;
}

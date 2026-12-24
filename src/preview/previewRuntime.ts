import { loadImage } from "./loader";
import { DecoderSwap } from "./decoderSwap";
import type {
  LighterShown,
  PreviewEndpoint,
  PreviewInbound,
  PreviewOutbound,
  StillAnimation,
} from "./protocol";
import { previewFailureOf } from "./previewFailure";
import type { PreviewFailure } from "../api/editorEvents";
import {
  type Chip,
  chipMaker,
  decoderKind,
  type PictureFacts,
  PictureSteps,
  sharedNow,
  sizeWord,
} from "./firstPicture";
import { PreviewRenderer } from "./renderer";
import { type AssetDims, buildScene, type Layer, textLayerToImageLayer } from "./scene";
import { AnimatedStill } from "./stillAnimation";
import { textKey } from "./text";
import { VideoSource } from "./videoSource";
import { canvasFps } from "../timeline/frames";
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";

export interface PreviewScope {
  postMessage(message: PreviewOutbound, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PreviewInbound>) => void) | null;
}

export function createMainThreadPreview(): PreviewEndpoint {
  let disposed = false;
  const scope: PreviewScope = {
    onmessage: null,
    postMessage(message) {
      queueMicrotask(() => {
        if (!disposed) endpoint.onmessage?.({ data: message } as MessageEvent<PreviewOutbound>);
      });
    },
  };
  const dispose = startPreviewRuntime(scope);
  const endpoint: PreviewEndpoint = {
    onmessage: null,
    postMessage(message) {
      queueMicrotask(() => {
        if (!disposed) scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
        else if (message.type === "textBitmap") message.bitmap?.close();
      });
    },
    terminate() {
      if (disposed) return;
      disposed = true;
      endpoint.onmessage = null;
      dispose();
    },
  };
  return endpoint;
}

export function startPreviewRuntime(scope: PreviewScope): () => void {
  let renderer: PreviewRenderer | null = null;
  const dims = new Map<string, AssetDims>();
  const videos = new Map<string, VideoSource>();
  const prepared = new Map<string, string>();
  const uploaded = new Map<string, number>();
  /** Which poster was last stood in for a source, so one poster is loaded once however many render messages repeat it. */
  const posterShown = new Map<string, string>();
  /** The shape (pixels) of the poster standing in for a source, used as the source's shape until the decoder gives the real one. */
  const posterSize = new Map<string, { w: number; h: number }>();
  const failed = new Set<string>();
  const stills = new Map<string, AnimatedStill>();
  const textPending = new Set<string>();
  let timeline: Timeline | null = null;
  let urls: Record<string, string> = {};
  let posters: Record<string, string> = {};
  let animations: Record<string, StillAnimation> = {};
  /** The sources whose `urls` entry is a lighter copy, each with how its original is shown (protocol.ts). */
  let lighter: Record<string, LighterShown> = {};
  /** What each decoder reads: its address and, for a lighter copy, the size its picture is shown at. */
  const reads = new WeakMap<VideoSource, { url: string; shown?: { w: number; h: number } }>();
  /** The decoders that take over from what plays when a video changes between its file and its lighter copy. */
  const swap = new DecoderSwap<VideoSource>(takeOver);
  let time = 0;
  let dirty = true;
  let lastTime = NaN;
  let lastTimeline: Timeline | null = null;
  let looping = false;
  let stalled = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const post = (message: PreviewOutbound, transfer: Transferable[] = []): void => {
    if (!disposed) scope.postMessage(message, transfer);
  };
  // Said once for a source and a reason: a decoder that dies again on every seek is one failure, not a hundred.
  const failureSaid = new Set<string>();
  const reportFailure = (source: string, reason: PreviewFailure, codec = ""): void => {
    const key = `${source}\u0000${reason}`;
    if (failureSaid.has(key)) return;
    failureSaid.add(key);
    post({ type: "failure", source, reason, codec });
  };
  // How far each video that has come under the playhead has got to its first picture, for the page's log.
  const steps = new PictureSteps((source, step) =>
    post({ type: "picture", source, step, at: sharedNow() }),
  );
  const current = (source: string, url: string): boolean =>
    !disposed && prepared.get(source) === url;

  scope.onmessage = (event) => {
    const message = event.data;
    if (disposed) {
      if (message.type === "textBitmap") message.bitmap?.close();
      return;
    }
    if (message.type === "probe") {
      let webgl2 = false;
      let chip: Chip = "unknown";
      try {
        const context = new OffscreenCanvas(1, 1).getContext("webgl2");
        webgl2 = Boolean(context);
        const names = context?.getExtension("WEBGL_debug_renderer_info");
        if (context && names)
          chip = chipMaker(String(context.getParameter(names.UNMASKED_RENDERER_WEBGL) ?? ""));
        context?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {}
      post({ type: "capabilities", webgl2, chip });
    } else if (message.type === "init") {
      try {
        renderer = new PreviewRenderer(message.canvas, comeBack);
      } catch (error) {
        post({ type: "error", message: String(error) });
        return;
      }
      if (!looping) {
        looping = true;
        loop();
      }
    } else if (message.type === "render") {
      timeline = message.timeline;
      urls = message.urls;
      posters = message.posters ?? {};
      animations = message.animations ?? {};
      lighter = message.lighter ?? {};
      time = message.time;
      prepare();
    } else if (message.type === "seek") {
      time = message.time;
    } else if (message.type === "capture") {
      void captureThumbnail(message.requestId, message.maxEdge);
    } else if (message.type === "textBitmap") {
      textPending.delete(message.key);
      if (message.bitmap) {
        try {
          renderer?.setTexture(message.key, message.bitmap);
          dirty = true;
        } finally {
          message.bitmap.close();
        }
      }
    }
  };

  async function captureThumbnail(requestId: number, maxEdge?: number): Promise<void> {
    try {
      if (!renderer || !timeline?.canvas) throw new Error("nothing to render yet");
      dirty = true;
      render();
      const bytes = await renderer.captureJpeg(maxEdge ?? 480);
      post({ type: "captured", requestId, bytes }, [bytes]);
    } catch (error) {
      post({ type: "captured", requestId, error: String(error) });
    }
  }

  /** The web view took the graphics context away and has given it back. All that was on it is gone, and so may be the
   *  pictures the decoders hold, which can sit in the same memory: every one of them is asked for again. */
  function comeBack(): void {
    if (disposed) return;
    for (const video of videos.values()) video.idle();
    for (const still of stills.values()) still.forget();
    uploaded.clear();
    posterShown.clear();
    for (const source of [...prepared.keys()]) if (!videos.has(source)) prepared.delete(source);
    dirty = true;
    prepare();
  }

  function prepare(): void {
    for (const [source, still] of stills) {
      if (animations[source]?.url === still.url) continue;
      still.close();
      stills.delete(source);
    }
    for (const [source, animation] of Object.entries(animations)) {
      if (stills.has(source)) continue;
      stills.set(
        source,
        new AnimatedStill(
          source,
          animation.url,
          animation.timing,
          () => (disposed ? null : renderer),
          () => {
            if (!disposed) dirty = true;
          },
        ),
      );
    }
    for (const track of timeline?.tracks ?? []) {
      for (const clip of track.clips ?? []) {
        if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
          continue;
        const source = clip.media_ref;
        const url = urls[source];
        if (!url || prepared.get(source) === url) continue;
        const reloaded = prepared.has(source);
        prepared.set(source, url);
        if (handOver(source, url)) continue;
        if (reloaded) {
          swap.drop(source);
          videos.get(source)?.close();
          videos.delete(source);
          dims.delete(source);
          uploaded.delete(source);
          failed.delete(source);
          steps.again(source);
        }
        const kind = clipKind(clip);
        if (kind === "image") {
          void loadImage(url)
            .then(({ bitmap, dims: size }) => {
              try {
                if (!current(source, url)) return;
                renderer?.setTexture(source, bitmap);
                dims.set(source, size);
                post({ type: "dims", source, w: size.w, h: size.h });
                dirty = true;
              } finally {
                bitmap.close();
              }
            })
            .catch((error) => {
              if (!current(source, url)) return;
              console.warn(`[preview] image load failed: ${source}`, error);
              reportFailure(source, "image_failed");
              prepared.delete(source);
            });
        } else if (kind === "video") {
          videos.set(source, open(source, url));
        }
      }
    }
    standInPosters();
  }

  /** A decoder of `source` that reads `url`. One of a lighter copy that cannot be read or decoded says so to the page,
   *  which answers with the original's address; what is on screen stays until that one has a picture. */
  function open(source: string, url: string): VideoSource {
    const shown = lighter[source];
    const video: VideoSource = shown
      ? new VideoSource(
          url,
          () => refuse(source, url, video),
          () => refuse(source, url, video),
          shown.clock,
        )
      : new VideoSource(url, (reason) => reportFailure(source, reason, video.codecFamily));
    reads.set(video, { url, ...(shown ? { shown: { w: shown.w, h: shown.h } } : {}) });
    void video
      .whenReady()
      .then(() => {
        if (!disposed && videos.get(source) === video) measured(source, video);
      })
      .catch((error) => {
        if (!holds(source, video)) return;
        if (shown) return refuse(source, url, video);
        console.warn(`[preview] video not decodable (needs an H.264 proxy?): ${source}`, error);
        if (swap.next(source) === video) {
          swap.drop(source);
          // The copy it was to replace may be of a file that is gone: what it drew last stays, and nothing new of it.
          videos.get(source)?.close();
          videos.delete(source);
        }
        failed.add(source);
        reportFailure(source, previewFailureOf(error), video.codecFamily);
      });
    return video;
  }

  /** What the decoder that plays `source` says of it: the size it is shown at, and where its picture ends. */
  function measured(source: string, video: VideoSource): void {
    const { w, h } = reads.get(video)?.shown ?? video.dims;
    dims.set(source, { w, h, end: video.end });
    post({ type: "dims", source, w, h });
    dirty = true;
  }

  /** Whether `video` is the one `source` plays from, or the one that is to take over from it. */
  function holds(source: string, video: VideoSource): boolean {
    return !disposed && (videos.get(source) === video || swap.next(source) === video);
  }

  function refuse(source: string, url: string, video: VideoSource): void {
    if (!holds(source, video)) return;
    if (swap.next(source) === video) swap.drop(source);
    else video.close();
    post({ type: "lighterFailed", source, url });
  }

  /** `source` is to be read from `url` from now on: between a video's file and its lighter copy that is no reload. What
   *  plays goes on until the next one has the picture of the same moment (decoderSwap.ts). False when it is one. */
  function handOver(source: string, url: string): boolean {
    const playing = videos.get(source);
    const read = playing && reads.get(playing);
    if (!read) return false;
    // Back to what still plays, because the one that waited is not wanted after all: nothing to open again.
    if (read.url === url) swap.drop(source);
    // A copy that plays and is asked for no more is not to be shown any more, whatever comes after it.
    else if (read.shown || lighter[source])
      swap.wait(source, open(source, url), read.shown !== undefined);
    else return false;
    return true;
  }

  /** `next` plays `source` from now on. What is on screen stays until its first picture is drawn. */
  function takeOver(source: string, next: VideoSource): void {
    videos.get(source)?.close();
    videos.set(source, next);
    failed.delete(source);
    if (uploaded.has(source)) uploaded.set(source, NaN); // drawn again even at the same timestamp
    measured(source, next);
  }

  /** A video's poster stands in for its picture until its first real frame is uploaded. It is tried on EVERY render message, not only when the source is first prepared:
   *  the poster of a long clip is made in seconds but its preview copy takes minutes, so the poster arrives AFTER the source was prepared, or for a source that has no URL
   *  at all yet because its codec cannot be decoded here. Both used to be ignored, which left the stage black for the whole wait (UJ-091). A real frame is never replaced
   *  by a poster, however late the poster finishes loading, and one poster is loaded once. */
  function standInPosters(): void {
    for (const track of timeline?.tracks ?? []) {
      for (const clip of track.clips ?? []) {
        if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
          continue;
        const source = clip.media_ref;
        const poster = posters[source];
        if (!poster || clipKind(clip) !== "video") continue;
        // A reload of the source's URL forgot the shape the poster was drawn with, and it is still what is on screen.
        const shape = posterSize.get(source);
        if (shape && !uploaded.has(source) && !dims.has(source)) dims.set(source, shape);
        if (uploaded.has(source) || posterShown.get(source) === poster) continue;
        posterShown.set(source, poster);
        void loadImage(poster)
          .then(({ bitmap, dims: size }) => {
            try {
              if (disposed || uploaded.has(source) || posters[source] !== poster) return;
              if (!renderer) {
                if (posterShown.get(source) === poster) posterShown.delete(source); // nothing to draw on yet: a later render tries again
                return;
              }
              renderer.setTexture(source, bitmap);
              // The picture's own shape stands for the source's until the decoder's index gives the real one (never posted to the page): without any,
              // the scene stretches the poster over the whole clip box, whatever its aspect.
              posterSize.set(source, { w: size.w, h: size.h });
              if (!dims.has(source)) dims.set(source, { w: size.w, h: size.h });
              dirty = true;
            } finally {
              bitmap.close();
            }
          })
          .catch(() => {
            if (posterShown.get(source) === poster) posterShown.delete(source); // a later render may try again
          });
      }
    }
  }

  function loop(): void {
    if (disposed) return;
    try {
      render();
    } catch (error) {
      looping = false;
      post({ type: "error", message: String(error) });
      return;
    }
    timer = setTimeout(loop, 16);
  }

  function render(): void {
    if (disposed || !renderer || !timeline?.canvas) return;
    const drawn = timeline;
    const at = time;
    let changed = dirty || at !== lastTime || drawn !== lastTimeline;
    dirty = false;
    lastTime = at;
    lastTimeline = drawn;
    const scene = buildScene(drawn, at, dims);
    if (swap.busy) {
      const moments = new Map<string, number[]>();
      for (const layer of scene.layers)
        if (layer.kind === "video")
          moments.set(layer.source, [...(moments.get(layer.source) ?? []), layer.sourceTime ?? 0]);
      for (const [source, places] of moments) swap.onScreen(source, places);
    }
    const visible = new Set<string>();
    const came: Array<{ source: string; facts: PictureFacts }> = []; // the first pictures in this draw
    let starving = false;
    const fps = canvasFps(drawn);
    for (const layer of scene.layers) {
      if (layer.kind === "image") {
        const key = layer.still ? stills.get(layer.source)?.keyFor(fps, layer.still) : undefined;
        if (key) layer.source = key;
        continue;
      }
      if (layer.kind !== "video") continue;
      visible.add(layer.source);
      const video = videos.get(layer.source);
      if (!video) {
        if (!failed.has(layer.source)) starving = true;
        steps.reached(layer.source, "address");
        continue;
      }
      video.pump(layer.sourceTime ?? 0);
      const frame = video.nearestFrame(layer.sourceTime ?? 0);
      if (!uploaded.has(layer.source))
        steps.reached(layer.source, frame ? "draw" : video.waitsFor);
      if (frame && uploaded.get(layer.source) !== frame.timestamp) {
        const shown = reads.get(video)?.shown;
        if (shown) renderer.setTexture(layer.source, frame, video.orientation, shown);
        else renderer.setTexture(layer.source, frame, video.orientation);
        if (!renderer.lost) {
          if (!uploaded.has(layer.source))
            came.push({
              source: layer.source,
              facts: {
                codec: video.codecFamily,
                size: sizeWord(video.dims.w, video.dims.h),
                decoder: decoderKind(frame.format, /Chrome\//.test(navigator.userAgent)),
                kept: video.keptBack,
              },
            });
          uploaded.set(layer.source, frame.timestamp);
          changed = true;
        }
      }
      if (!frame && !failed.has(layer.source)) starving = true;
    }
    steps.only(visible);
    if (starving !== stalled) {
      stalled = starving;
      post({ type: "stalled", stalled });
    }
    for (const [source, video] of videos) {
      if (!visible.has(source)) {
        video.idle();
        uploaded.delete(source);
        swap.offScreen(source);
      }
    }
    const textLayers: Layer[] = [];
    for (const text of scene.textLayers) {
      const key = textKey(text);
      if (!renderer.hasTexture(key) && !textPending.has(key) && !renderer.lost) {
        textPending.add(key);
        post({ type: "needText", key, layer: text });
      }
      if (renderer.hasTexture(key)) textLayers.push(textLayerToImageLayer(text, key));
    }
    if (!changed) return;
    const layers = [...scene.layers, ...textLayers].sort((left, right) => left.z - right.z);
    renderer.render({ ...scene, layers });
    if (renderer.lost) return; // nothing was drawn: what the page hears of is what is on the stage
    for (const { source, facts } of came) {
      post({ type: "picture", source, step: "drawn", at: sharedNow(), facts });
      post({ type: "firstFrame", source });
    }
    post({ type: "rendered", time: at });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    scope.onmessage = null;
    swap.close();
    for (const video of videos.values()) video.close();
    for (const still of stills.values()) still.close();
    renderer?.dispose();
    renderer = null;
    videos.clear();
    stills.clear();
    prepared.clear();
    uploaded.clear();
    dims.clear();
    failed.clear();
    textPending.clear();
    timeline = null;
  };
}

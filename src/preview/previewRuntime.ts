import { loadImage } from "./loader";
import type { PreviewEndpoint, PreviewInbound, PreviewOutbound, StillAnimation } from "./protocol";
import { previewFailureOf } from "./previewFailure";
import type { PreviewFailure } from "../api/editorEvents";
import { PreviewRenderer } from "./renderer";
import { previewBudget, textureBytes } from "./previewBudget";
import { type AssetDims, buildScene, type Layer, textLayerToImageLayer } from "./scene";
import { AnimatedStill } from "./stillAnimation";
import { comingUp, StillPictures } from "./stillPictures";
import { textKey } from "./text";
import { TextureShelf } from "./textureShelf";
import { VideoPlaces } from "./videoPlaces";
import { VideoSource } from "./videoSource";
import { canvasFps } from "../timeline/frames";
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";

export interface PreviewScope {
  postMessage(message: PreviewOutbound, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PreviewInbound>) => void) | null;
}

/** How long before it comes on the canvas a photo is read, and a poster read again, in seconds of the timeline. */
const SOON_S = 2;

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

export function startPreviewRuntime(
  scope: PreviewScope,
  /** What all layers, photos and captions may hold together (previewBudget.ts). */
  budget = previewBudget(),
): () => void {
  let renderer: PreviewRenderer | null = null;
  const dims = new Map<string, AssetDims>();
  const prepared = new Map<string, string>();
  /** Which poster was last stood in for a source, so one poster is loaded once however many render messages repeat it. */
  const posterShown = new Map<string, string>();
  /** Posters dropped for want of room, read again when their video comes up. */
  const postersLost = new Set<string>();
  /** The shape (pixels) of the poster standing in for a source, used as the source's shape until the decoder gives the real one. */
  const posterSize = new Map<string, { w: number; h: number }>();
  const failed = new Set<string>();
  const stills = new Map<string, AnimatedStill>();
  const textPending = new Set<string>();
  let timeline: Timeline | null = null;
  let urls: Record<string, string> = {};
  let posters: Record<string, string> = {};
  let animations: Record<string, StillAnimation> = {};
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
  const current = (source: string, url: string): boolean =>
    !disposed && prepared.get(source) === url;
  const shelf: TextureShelf = new TextureShelf(
    () => renderer,
    budget,
    () => places.heldBytes,
    (key) => {
      places.dropped(key);
      for (const still of stills.values()) still.dropped(key);
      if (posterShown.delete(key)) postersLost.add(key);
    },
  );
  const places = new VideoPlaces(shelf, budget, {
    firstFrame: (source) => post({ type: "firstFrame", source }),
    failed: (source) => failed.has(source),
  });
  const pictures = new StillPictures(shelf, {
    read(source, size, first) {
      dims.set(source, size);
      if (first) post({ type: "dims", source, w: size.w, h: size.h });
      dirty = true;
    },
    failed(source, error) {
      console.warn(`[preview] image load failed: ${source}`, error);
      reportFailure(source, "image_failed");
      prepared.delete(source);
    },
  });
  /** Where an animated still puts its frames. */
  const frames = {
    setTexture: (key: string, image: TexImageSource) => shelf.put(key, image, "picture"),
    dropTextures: (match: (key: string) => boolean) => shelf.drop(match),
  };

  scope.onmessage = (event) => {
    const message = event.data;
    if (disposed) {
      if (message.type === "textBitmap") message.bitmap?.close();
      return;
    }
    if (message.type === "probe") {
      let webgl2 = false;
      try {
        const context = new OffscreenCanvas(1, 1).getContext("webgl2");
        webgl2 = Boolean(context);
        context?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {}
      post({ type: "capabilities", webgl2 });
    } else if (message.type === "init") {
      try {
        renderer = new PreviewRenderer(message.canvas);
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
          shelf.put(message.key, message.bitmap, "caption");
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
          () => (disposed || !renderer ? null : frames),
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
        if (reloaded) {
          places.remove(source);
          pictures.remove(source);
          dims.delete(source);
          failed.delete(source);
        }
        const kind = clipKind(clip);
        if (kind === "image") pictures.add(source, url);
        else if (kind === "video") {
          const video: VideoSource = places.add(
            source,
            (lease) =>
              new VideoSource(
                url,
                (reason) => reportFailure(source, reason, video.codecFamily),
                lease,
              ),
          );
          void video
            .whenReady()
            .then(() => {
              if (!current(source, url) || places.reader(source) !== video) return;
              dims.set(source, { ...video.dims, end: video.end });
              post({ type: "dims", source, w: video.dims.w, h: video.dims.h });
              dirty = true;
            })
            .catch((error) => {
              if (!current(source, url)) return;
              console.warn(
                `[preview] video not decodable (needs an H.264 proxy?): ${source}`,
                error,
              );
              failed.add(source);
              reportFailure(source, previewFailureOf(error), video.codecFamily);
            });
        }
      }
    }
    if (timeline)
      pictures.look(comingUp(timeline, time, 0).photos, comingUp(timeline, time, SOON_S).photos);
    standInPosters();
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
        if (clipKind(clip) === "video") standIn(clip.media_ref);
      }
    }
  }

  function standIn(source: string): void {
    const poster = posters[source];
    if (!poster || places.hasPicture(source)) return;
    // A reload of the source's URL forgot the shape the poster was drawn with, and it is still what is on screen.
    const shape = posterSize.get(source);
    if (shape && !dims.has(source)) dims.set(source, shape);
    if (posterShown.get(source) === poster) return;
    posterShown.set(source, poster);
    void loadImage(poster)
      .then(({ bitmap, dims: size }) => {
        try {
          if (disposed || places.hasPicture(source) || posters[source] !== poster) return;
          if (!renderer) {
            if (posterShown.get(source) === poster) posterShown.delete(source); // nothing to draw on yet: a later render tries again
            return;
          }
          shelf.put(source, bitmap, "picture");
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

  function loop(): void {
    if (disposed) return;
    places.turn();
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
    const changed = dirty || at !== lastTime || drawn !== lastTimeline;
    dirty = false;
    lastTime = at;
    lastTimeline = drawn;
    const scene = buildScene(drawn, at, dims);
    const fps = canvasFps(drawn);
    /** The key of every texture this turn draws, whether it is there yet or not. */
    const onCanvas = new Set<string>();
    const photos = new Set<string>();
    const videoLayers: Layer[] = [];
    for (const layer of scene.layers) {
      if (layer.kind === "video") {
        videoLayers.push(layer);
        continue;
      }
      const key = layer.still ? stills.get(layer.source)?.keyFor(fps, layer.still) : undefined;
      if (key) layer.source = key;
      else photos.add(layer.source);
      onCanvas.add(layer.source);
    }
    const textLayers: Layer[] = [];
    for (const text of scene.textLayers) {
      const key = textKey(text);
      onCanvas.add(key);
      if (!renderer.hasTexture(key) && !textPending.has(key)) {
        textPending.add(key);
        post({ type: "needText", key, layer: text });
      }
      if (renderer.hasTexture(key)) textLayers.push(textLayerToImageLayer(text, key));
    }
    const filmed = new Set(videoLayers.map(({ source }) => source));
    for (const key of places.arrange(videoLayers, at)) onCanvas.add(key);
    const soon = comingUp(drawn, at, SOON_S);
    shelf.look(onCanvas, new Set([...soon.photos, ...soon.videos]));
    pictures.look(photos, soon.photos);
    for (const source of postersLost) {
      if (shelf.has(source) || places.hasPicture(source)) continue;
      const bytes = textureBytes(posterSize.get(source) ?? { w: 0, h: 0 });
      if (!filmed.has(source) && !(soon.videos.has(source) && shelf.hasRoomFor(bytes, true)))
        continue;
      postersLost.delete(source);
      standIn(source);
    }
    const { changed: moved, starving } = places.show({ w: scene.width, h: scene.height });
    if (starving !== stalled) {
      stalled = starving;
      post({ type: "stalled", stalled });
    }
    if (!changed && !moved) return;
    const layers = [...scene.layers, ...textLayers].sort((left, right) => left.z - right.z);
    renderer.render({ ...scene, layers });
    post({ type: "rendered", time: at });
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    scope.onmessage = null;
    places.closeAll();
    pictures.close();
    for (const still of stills.values()) still.close();
    renderer?.dispose();
    renderer = null;
    stills.clear();
    prepared.clear();
    dims.clear();
    failed.clear();
    textPending.clear();
    timeline = null;
  };
}

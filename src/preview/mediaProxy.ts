// Import-time media processing (desktop): generate a poster frame (timeline
// thumbnail) and, when a clip can't be decoded faithfully by the in-app WebCodecs
// preview, a Baseline H.264 PREVIEW PROXY. The timeline keeps the
// ORIGINAL as the clip source — the client renders from it; only the preview
// swaps in the proxy (see resolve.resolvePreviewUrl). Idempotent: existing
// outputs are skipped. Runs ffmpeg via the Tauri sidecar, so it's excluded from
// unit coverage. Unverified originals are withheld on failing decoder runtimes.
import type { CommandRunner } from "../tools/command";
import { probePath } from "../tools/media";
import { projectIdOfDir } from "../tools/dataRoot";
import { recordMedia, type ProxyState } from "../api/editorEvents";
import type { ProjectStoreAccess } from "../tools/store";
import {
  imageProxyName,
  posterName,
  proxyKey,
  proxyName,
  webNoName,
  webOkName,
} from "./proxyPaths";
import { decodeAnswers, decodesHere } from "./nativeDecode";
import type { StreamFacts } from "./decodeKinds";
import { fragmentedMp4 } from "./mp4Fragments";
import { announceMediaDerived } from "./mediaDerived";
import { makeStillFramePack } from "./stillFramePack";

import { extAlternation, kindOf, needsPreviewProxy } from "../media/formats";
import { isMadeStill, stillPicture, stillPicturePath } from "../media/stillPicture";
import { transcode } from "../media/transcode";

const VID_RE = new RegExp(`\\.(${extAlternation("video")})$`, "i");

/** What the app found out about a video it looked at for the first time, and what became of its preview copy: its codec, its
 *  size in pixels, its length and size (rounded to bands before they leave) and, when a copy had to be made, how long that took.
 *  Said once for a file under one session's decode answers, because this path only runs for one with no marker for them: a
 *  file copied while the H.264 check failed says "none" once more when its original is approved (art-daddy/backlog#294).
 *  Words and numbers only; never the file's name or where it is. */
function reportMedia(
  store: ProjectStoreAccess,
  probe: Record<string, unknown>,
  proxy: ProxyState,
  ms: number,
): void {
  try {
    const video = (probe.video ?? null) as Record<string, unknown> | null;
    recordMedia(
      {
        media: "video",
        codec: String(video?.codec ?? ""),
        width: Number(video?.width) || 0,
        height: Number(video?.height) || 0,
        seconds: Number(probe.duration_s) || 0,
        bytes: Number(probe.size_bytes) || 0,
        proxy,
        ms,
      },
      projectIdOfDir(store.projectDir),
    );
  } catch {
    /* a record is a beacon, not a feature: it must never fail the preview copy it describes */
  }
}
// Video codecs the in-app WebCodecs preview can decode in the WebView; one with a runtime check
// (nativeDecode.ts: H.264, HEVC) only where that check passed, and only of the kind its clip proves (decodeKinds.ts).
// HEVC is here for the web views that decode it (a Mac's, a Windows PC with a licensed HEVC Video Extension): its
// check fails everywhere else, and there it keeps its copy.
const WEB_VIDEO_OK = new Set(["h264", "hevc", "vp8", "vp9", "av1"]);
// ...and the containers our demuxer reads. mp4box parses ISOBMFF ONLY, so h264-in-Matroska
// is undecodable here despite the codec being fine — which is exactly what a screen recording
// named ".mp4" turned out to be. Judged from ffprobe's format, never the filename: that file
// lied about its container and a name-based check would have cleared it.
const WEB_CONTAINER_OK = /(?:^|,)(?:mov|mp4|m4a|3gp|3g2|mj2)(?:,|$)/i;

/** What a caller can watch while one source's artifacts are made. */
export interface DeriveHooks {
  /** The library ids that name the source, asked when what was made is announced: a view may hold only the id. */
  refs?: () => readonly string[];
  /** Finished artifacts (the poster) are on disk and a long preview copy follows: refresh what is on screen NOW, not when the copy is done. */
  onArtifacts?: () => void;
  /** A preview copy of a VIDEO is about to be made (minutes), as opposed to a still's stand-in (a moment, which also calls `onTranscode`). */
  onCopy?: () => void;
  /** The preview copy's progress, from ffmpeg's own report. `totalMs` is the source's length (0 when it could not be read). */
  onProgress?: (p: { outMs: number; totalMs: number; speed: number; done: boolean }) => void;
}

/** True once a preview proxy exists for this source (or none is needed). */
export async function processImportedMedia(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  source: string,
  onTranscode?: () => void,
  signal?: AbortSignal,
  hooks?: DeriveHooks,
): Promise<boolean> {
  const changed = await deriveArtifacts(store, runner, source, onTranscode, signal, hooks);
  // Anything already on screen looked for these BEFORE they existed. Nothing else tells it
  // they arrived, and it will not look again on its own.
  if (changed) announceMediaDerived(source, hooks?.refs?.());
  return changed;
}

async function deriveArtifacts(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  source: string,
  onTranscode?: () => void,
  signal?: AbortSignal,
  hooks?: DeriveHooks,
): Promise<boolean> {
  if (kindOf(source) === "image") return processImage(store, runner, source, onTranscode, signal);
  if (!VID_RE.test(source)) return false;
  const abs = await store.resolveRef(source);
  if (!abs) return false;
  const key = proxyKey(source);
  console.debug(`[mediaProxy] processImported source=${source} key=${key} abs=${abs}`);
  let changed = false;

  // Poster for the timeline thumbnail — if missing.
  const poster = await store.prepareArtifact(`posters/${posterName(source)}`);
  if (!(await store.exists(poster))) {
    // NOT frame 0. Films routinely open on black — Tears of Steel is black for its first 8
    // seconds — and a black tile is indistinguishable from a broken thumbnail. Seek ~10% in
    // (capped, so a feature-length seek stays quick), drop frames that are ≥90% black, and let
    // `thumbnail` pick the most representative of what is left. Scale BEFORE those filters so
    // they buffer small frames rather than full-resolution ones. The probe runs at most once
    // per asset, because the poster is written once.
    const dur = Number((await probePath(runner, abs)).duration_s) || 0;
    const seek = dur > 4 ? Math.min(dur * 0.1, 60) : 0;
    const args = (vf: string): string[] => [
      ...(seek > 0 ? ["-ss", seek.toFixed(2)] : []),
      "-i",
      abs,
      "-frames:v",
      "1",
      "-vf",
      vf,
      "-q:v",
      "4",
    ];
    const SKIP_BLACK =
      "scale=-2:360,blackframe=amount=0," +
      "metadata=select:key=lavfi.blackframe.pblack:value=90:function=less,thumbnail=n=40";
    let made = await transcode(store, runner, poster, args(SKIP_BLACK), signal);
    // A wholly black clip has no non-black frame to find, and the filtered pass writes NOTHING
    // at all — so it needs a plain second attempt or it would end up with no poster.
    if (!made) made = await transcode(store, runner, poster, args("scale=-2:360"), signal);
    if (made) changed = true;
  }

  // H.264 preview proxy — if the source codec isn't web-decodable here.
  // A `.webok` marker records "examined, web-decodable, no proxy needed" so a
  // web-codec clip isn't re-probed on every load (matters for big timelines); a
  // `.webno` marker records that a copy is needed. Both are named by this session's
  // decode answers and the approval rule's revision (proxyPaths.ts): a source looked at under
  // other answers or an older rule is looked at again, so a
  // copy made while the H.264 check was failing (art-daddy/backlog#294) stops being
  // used once the original is approved. That copy stays on disk for the media GC.
  const proxy = await store.prepareArtifact(`proxies/${proxyName(source)}`);
  const answers = await decodeAnswers();
  if (signal?.aborted) return changed;
  const webOk = await store.prepareArtifact(`proxies/${webOkName(source, answers)}`);
  const webNo = await store.prepareArtifact(`proxies/${webNoName(source, answers)}`);
  const copied = await store.exists(proxy);
  if (!(await store.exists(webOk)) && !(copied && (await store.exists(webNo)))) {
    const probe = await probePath(runner, abs, { decodeFacts: true });
    const video = (probe.video ?? null) as Record<string, unknown> | null;
    const codec = String(video?.codec ?? "").toLowerCase();
    const container = String(probe.format ?? "");
    if (signal?.aborted) return changed;
    const said = (field: string): string | null =>
      typeof video?.[field] === "string" ? (video[field] as string) : null;
    const stream: StreamFacts = {
      codec,
      profile: said("profile"),
      pix_fmt: said("pix_fmt"),
      field_order: said("field_order"),
      color_range: said("color_range"),
      codec_tag: said("codec_tag"),
      color_transfer: said("color_transfer"),
      color_primaries: said("color_primaries"),
    };
    const decodable =
      WEB_VIDEO_OK.has(codec) && WEB_CONTAINER_OK.test(container) && decodesHere(stream, answers);
    // ...and its whole sample index sits where the preview's reader takes it from, its moov. A fragmented MP4 keeps its
    // index in movie fragments through the file, of which the reader read only those in the first megabyte: the
    // picture stopped there, or never came (mp4Fragments.ts, art-daddy/backlog#294). Such a file is copied whatever
    // its codec, and so is one whose layout cannot be read: it is not known to be readable.
    const fragmented = decodable
      ? await fragmentedMp4((offset, length) => store.readRange(abs, offset, length))
      : null;
    if (signal?.aborted) return changed;
    const playable = decodable && fragmented === false;
    console.debug(
      `[mediaProxy] proxy check key=${key} codec=${codec || "?"} container=${container || "?"} fragmented=${fragmented ?? "?"} needsProxy=${!!codec && !playable}`,
    );
    if (codec && !playable) {
      // Marked when it is decided: the preview then stops trying the original (decoding nothing, re-reading it on
      // every frame) and shows the poster while the copy is made; and a copy, once there, is not looked at again
      // under these answers.
      const marked = await markCopyNeeded(store, webNo);
      if (copied) return changed;
      if (marked) changed = true;
      // The poster made a moment ago is on disk now and the copy is minutes away: the stage and the
      // library tile can show it NOW. Announcing only at the end of the job (as this once did) kept a
      // finished picture off the screen for as long as the slowest artifact of the same job took:
      // 162 of 168 seconds in the 12-minute 4K HEVC replay.
      if (changed) {
        announceMediaDerived(source, hooks?.refs?.());
        hooks?.onArtifacts?.();
      }
      onTranscode?.();
      hooks?.onCopy?.();
      const began = performance.now();
      const totalMs = (Number(probe.duration_s) || 0) * 1000;
      const onProgress = hooks?.onProgress;
      const made = await transcode(
        store,
        runner,
        proxy,
        [
          "-i",
          abs,
          "-vf",
          "scale=-2:'max(2,trunc(min(720,ih)/2)*2)'",
          "-c:v",
          "libx264",
          "-profile:v",
          "baseline",
          "-preset",
          "veryfast",
          "-crf",
          "24",
          "-pix_fmt",
          "yuv420p",
          "-g",
          "15", // ~0.5s keyframe interval so a seek/play only decodes a few frames (x264 default is ~250)
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-movflags",
          "+faststart",
        ],
        signal,
        onProgress
          ? (p) => onProgress({ outMs: p.outMs, totalMs, speed: p.speed, done: p.done })
          : undefined,
      );
      if (made) changed = true;
      if (!signal?.aborted)
        reportMedia(store, probe, made ? "built" : "failed", performance.now() - began);
    } else if (codec || (!video && probe.audio && WEB_CONTAINER_OK.test(container))) {
      if (codec) reportMedia(store, probe, "none", 0);
      try {
        await store.writeText(webOk, "");
        changed = true;
      } catch {
        /* marker is best-effort */
      }
    }
  }
  return changed;
}

/** Best-effort: without the marker the source is only looked at again on the next load. True when it was written. */
async function markCopyNeeded(store: ProjectStoreAccess, webNo: string): Promise<boolean> {
  try {
    await store.writeText(webNo, "");
    return true;
  } catch {
    return false;
  }
}

/** Stills the WebView has no decoder for (TIFF) get a PNG stand-in, and a HEIF-family still or an SVG
 *  is drawn from its made picture; each gets the poster the timeline thumbnail reads. Otherwise an
 *  imported still is simply invisible everywhere in the app while exporting perfectly well.
 *  An animated still gets the frames the preview animates it with (stillFramePack.ts). */
async function processImage(
  store: ProjectStoreAccess,
  runner: CommandRunner,
  source: string,
  onTranscode?: () => void,
  signal?: AbortSignal,
): Promise<boolean> {
  // Any image may be one: ffmpeg goes by content, so a GIF saved as .png animates in the export.
  // Not behind the importing overlay: the still already draws, unmoving, until its frames land.
  const animated = await makeStillFramePack(store, runner, source, signal).catch(() => false);
  if (!needsPreviewProxy(source)) return animated;
  const abs = await store.resolveRef(source);
  if (!abs) return animated;
  let changed = animated;
  // What the poster is cut from: the original, or (HEIF, SVG) its made picture, or nothing when that
  // cannot be made (a poster from the raw file would be a tile, or nothing).
  let from: string | null = abs;
  if (isMadeStill(abs)) {
    // The decoded picture IS the stand-in, so the preview draws the very file the export renders.
    const had = await store.exists(await stillPicturePath(store, abs));
    if (!had) onTranscode?.();
    const picture = await stillPicture(store, runner, abs, signal);
    from = "path" in picture ? picture.path : null;
    if (from && !had) changed = true;
  } else {
    const proxy = await store.prepareArtifact(`proxies/${imageProxyName(source)}`);
    if (!(await store.exists(proxy))) {
      onTranscode?.();
      // Bounded on the long edge: a camera TIFF can exceed what a GPU texture (or
      // av_image_check_size2) will take, and the preview never needs more than the canvas.
      if (
        await transcode(
          store,
          runner,
          proxy,
          ["-i", abs, "-frames:v", "1", "-vf", "scale='min(3840,iw)':-1"],
          signal,
        )
      )
        changed = true;
    }
  }
  const poster = await store.prepareArtifact(`posters/${posterName(source)}`);
  if (from && !(await store.exists(poster))) {
    // A PNG poster (an SVG's, proxyPaths.ts posterName) keeps the picture's transparency; -q:v is the JPEG's.
    const quality = poster.endsWith(".png") ? [] : ["-q:v", "4"];
    if (
      await transcode(
        store,
        runner,
        poster,
        ["-i", from, "-frames:v", "1", "-vf", "scale=-2:360", ...quality],
        signal,
      )
    )
      changed = true;
  }
  return changed;
}

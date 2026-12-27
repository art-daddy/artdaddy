// Where the preview looks for a clip's generated PROXY / POSTER, keyed by a hash
// of the (project-relative) clip source. Pure so it's shared by the generator
// (mediaProxy), the preview resolver (resolve), and the timeline thumbnail
// (ClipThumbnail) without any of them depending on ffmpeg.
import { shortHash } from "../tools/hash";
import { INTERNAL_DIR } from "../tools/store";
import { isSvgStill } from "../media/svgPicture";
import type { DecodeAnswers } from "./nativeDecode";

/** Canonical form of a clip source for proxy/poster keying, so the SAME library
 *  file referenced as an ABSOLUTE path (…/library/x.mp4, e.g. added by the agent)
 *  or a PROJECT-RELATIVE path (library/x.mp4, e.g. a manual drag) maps to ONE
 *  proxy/poster instead of two — otherwise the preview looks up a proxy under a
 *  hash that no generator ever wrote. */
function canonicalSource(source: string): string {
  const s = (source ?? "").replace(/\\/g, "/").trim();
  const m = /(?:^|\/)(library\/.+)$/i.exec(s);
  return m ? m[1] : s;
}

/** Stable per-source key shared by the proxy + poster paths. */
export function proxyKey(source: string): string {
  return shortHash(canonicalSource(source));
}

/** One spelling for the file a source names, only to tell whether two sources may name one file: a Windows path reaches
 *  the app with either slash and in either letter case. Never a path to open, nor part of an artifact's name
 *  ({@link proxyKey} keeps the case). */
export function sourceFile(source: string): string {
  return canonicalSource(source).toLowerCase();
}

/** The decode answers a marker was written under, as they appear in its name: `h264-1`. */
function answersTag(answers: DecodeAnswers): string {
  return Object.entries(answers)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([codec, passed]) => `${codec}-${Number(passed)}`)
    .join(".");
}

// Bump when the rule for which originals play changes (decodeKinds.ts, mediaProxy.ts), so every marker written under the
// old rule is looked at again rather than approving under it. m2: an H.264 plays from its original only as the kind its
// check clip proves; markers without an `m` were written while any H.264 passed under a passing check, a 10-bit one
// included. m3: a fragmented MP4 plays from its copy, whatever its codec; an m2 marker could approve one, whose picture
// then stopped after the fragments the reader had read, with no copy behind it (art-daddy/backlog#294).
const MARKER_REV = 3;

/** Marks a source looked at under `answers` whose original the preview plays as it is: no copy is needed. */
export function webOkName(source: string, answers: DecodeAnswers): string {
  return `${proxyKey(source)}.r${PROXY_REV}.m${MARKER_REV}.${answersTag(answers)}.webok`;
}

export function webOkRel(source: string, answers: DecodeAnswers): string {
  return `${INTERNAL_DIR}/cache/proxies/${webOkName(source, answers)}`;
}

/** Marks a source looked at under `answers` whose original the preview cannot play: its copy is needed. Written when
 *  that is decided, so the preview stops trying the original while the copy is made, and kept so a source with a copy
 *  is looked at once per set of answers, not on every load. */
export function webNoName(source: string, answers: DecodeAnswers): string {
  return `${proxyKey(source)}.r${PROXY_REV}.m${MARKER_REV}.${answersTag(answers)}.webno`;
}

export function webNoRel(source: string, answers: DecodeAnswers): string {
  return `${INTERNAL_DIR}/cache/proxies/${webNoName(source, answers)}`;
}

// Bump when the proxy transcode RECIPE changes (codec/scale/GOP/…) so existing
// proxies are treated as stale and regenerated instead of being reused as-is.
const PROXY_REV = 4;

// Same idea for the first-frame POSTER extraction recipe.
// r2: pick a representative frame ~10% in instead of frame 0, so a film that opens on black
// stops producing a black tile that reads as a missing thumbnail.
const POSTER_REV = 2;

/** Versioned proxy filename — a recipe change re-generates instead of reusing an
 *  old proxy (e.g. a keyframe-interval change that affects seek/scrub latency). */
export function proxyName(source: string): string {
  return `${proxyKey(source)}.r${PROXY_REV}.mp4`;
}

/** H.264 preview proxy for a source that the WebCodecs pipeline can't decode. */
export function proxyRel(source: string): string {
  return `${INTERNAL_DIR}/cache/proxies/${proxyName(source)}`;
}

// Same idea for the still-image stand-in recipe.
// r2: the HEIF family is decoded by media/stillPicture.ts (primary item, whole tile grid, alpha,
// long edge bounded upright); r1 HEIF stand-ins could be a tile, a thumbnail, or alpha-less.
const IMAGE_PROXY_REV = 2;

/** PNG stand-in for an image the preview cannot draw itself (TIFF), and the decoded picture of a
 *  HEIF-family still, which every consumer reads (media/stillPicture.ts). */
export function imageProxyName(source: string): string {
  return `${proxyKey(source)}.r${IMAGE_PROXY_REV}.png`;
}

export function imageProxyRel(source: string): string {
  return `${INTERNAL_DIR}/cache/proxies/${imageProxyName(source)}`;
}

// The preview's frames of an animated still (GIF, APNG, animated WebP): every frame, decoded once
// by ffmpeg into transparent PNGs written back to back, and an index saying when each shows
// (media/stillFrames.ts). Two FLAT files carrying the source's key, so the cache GC keeps them while
// the asset lives and collects them after (it never descends into a directory). r2: a still plays the
// passes its file says (r1 looped every GIF, and a WebP whose count sat behind a big colour profile).
const ANIM_REV = 2;

export function animPackName(source: string): string {
  return `${proxyKey(source)}.anim.r${ANIM_REV}.png`;
}

/** Written LAST: its presence says the pack beside it is complete. */
export function animIndexName(source: string): string {
  return `${proxyKey(source)}.anim.r${ANIM_REV}.json`;
}

export function animPackRel(source: string): string {
  return `${INTERNAL_DIR}/cache/proxies/${animPackName(source)}`;
}

export function animIndexRel(source: string): string {
  return `${INTERNAL_DIR}/cache/proxies/${animIndexName(source)}`;
}

/** Versioned poster filename — shared by the generator (mediaProxy) and the
 *  reader (posterRel) so a recipe bump re-generates instead of both sides
 *  silently disagreeing on the path (generator writes X, reader looks for Y).
 *  An SVG's is a PNG: it is usually drawn on nothing, and a JPEG would turn the clear parts black, so a black icon's
 *  thumbnail would be a black square. */
export function posterName(source: string): string {
  return `${proxyKey(source)}.r${POSTER_REV}.${isSvgStill(source) ? "png" : "jpg"}`;
}

/** First-frame poster used as the timeline clip thumbnail. */
export function posterRel(source: string): string {
  return `${INTERNAL_DIR}/cache/posters/${posterName(source)}`;
}
